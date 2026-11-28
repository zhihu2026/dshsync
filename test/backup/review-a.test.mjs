import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, truncate, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BackupError,
  createLocalBackupService,
  versionFileName,
} from '../../src/backup/index.mjs';
import {
  DSH_VERSION,
  PASSPHRASE,
  installArchive,
  makeBackupService,
  makeCaptureProfile,
  makeSnapshot,
  makeTemp,
  writeText,
} from './helpers.mjs';

const HOUR = 60 * 60 * 1000;
const BASE_TIME = Date.parse('2026-11-28T06:00:00Z');

function isBackupError(code) {
  return (error) => error instanceof BackupError && error.code === code;
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

test('truncated versions are corrupt and never exported, opened or scheduled', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  const version = await installArchive(directory, {
    snapshot: makeSnapshot(),
    createdAt: new Date(BASE_TIME),
    sequence: 1,
  });
  await truncate(version.path, version.bytes.length - 4);

  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === version.id).status, 'corrupt');
  await assert.rejects(service.exportVersion(version.id), isBackupError('CORRUPT_ARCHIVE'));
  await assert.rejects(service.openVersion(version.id), isBackupError('CORRUPT_ARCHIVE'));

  clock.current = BASE_TIME + HOUR;
  const scheduled = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: clock.current,
  });
  assert.equal(scheduled.ran, true);
  assert.equal(scheduled.plan.lastBackupAt, null);
});

test('a version whose filename digest disagrees with its bytes is corrupt everywhere', async (t) => {
  const { service, directory } = await makeBackupService(t);
  const version = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# digest fixture\n' }),
    createdAt: new Date(BASE_TIME),
    sequence: 1,
  });
  const bytes = await readFile(version.path);
  const wrongId = versionFileName({
    createdAt: new Date(BASE_TIME),
    sequence: 99,
    digest8: '00000000',
  });
  await writeFile(join(directory, wrongId), bytes, { mode: 0o600 });

  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === wrongId).status, 'corrupt');
  await assert.rejects(service.openVersion(wrongId), isBackupError('CORRUPT_ARCHIVE'));
  await assert.rejects(service.exportVersion(wrongId), isBackupError('CORRUPT_ARCHIVE'));
});

test('retention preserves restore points from another passphrase or DSH build', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 3 },
  });
  const foreignPassphrase = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# another passphrase\n' }),
    passphrase: 'an entirely different backup passphrase',
    createdAt: new Date(BASE_TIME - 2 * HOUR),
    sequence: 1,
  });
  const foreignBuild = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# another build\n', dshVersion: '0.2.2-rc.4' }),
    passphrase: PASSPHRASE,
    createdAt: new Date(BASE_TIME - HOUR),
    sequence: 1,
  });

  for (let index = 0; index < 4; index += 1) {
    await profile.setAgents(`# current build ${index}\n`);
    clock.current = BASE_TIME + index * HOUR;
    await service.captureAndBackup(profile.captureOptions);
  }

  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === foreignPassphrase.id).status, 'locked');
  assert.equal(listed.find((row) => row.id === foreignBuild.id).status, 'foreign');
  assert.equal(await exists(foreignPassphrase.path), true);
  assert.equal(await exists(foreignBuild.path), true);

  await profile.setAgents('# current build again\n');
  clock.current = BASE_TIME + 5 * HOUR;
  await service.captureAndBackup(profile.captureOptions);
  assert.equal(await exists(foreignPassphrase.path), true);
  assert.equal(await exists(foreignBuild.path), true);
  await assert.rejects(service.openVersion(foreignPassphrase.id), isBackupError('LOCKED_ARCHIVE'));
  await assert.rejects(service.openVersion(foreignBuild.id), isBackupError('FOREIGN_VERSION'));
  await assert.rejects(service.exportVersion(foreignBuild.id), isBackupError('FOREIGN_VERSION'));
});

test('retention waits for confirmed durability and reports a bounded outcome', async (t) => {
  const profile = await makeCaptureProfile(t);
  const failingSync = async () => {
    throw Object.assign(new Error('directory sync denied'), { code: 'EACCES' });
  };
  const { service, clock } = await makeBackupService(t, {
    settings: { enabled: false, frequency: 'off', retain: 3 },
    syncDirectory: failingSync,
  });
  const versions = [];
  for (let index = 0; index < 4; index += 1) {
    await profile.setAgents(`# durability ${index}\n`);
    clock.current = BASE_TIME + index * HOUR;
    versions.push(await service.captureAndBackup(profile.captureOptions));
  }

  const last = versions.at(-1);
  assert.equal(last.durable, false);
  assert.equal(last.durability.reason, 'EACCES');
  assert.equal(last.retention.skipped, 'durability-unconfirmed');
  assert.deepEqual(last.retention.pruned, []);
  for (const version of versions) assert.equal(await exists(version.path), true);
  assert.equal((await service.listVersions()).length, 4);
});

test('same-directory coordination makes a busy write bounded and retention-safe', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory } = await makeBackupService(t, { lockWaitMs: 0 });
  await writeText(join(directory, '.dshsync-backup.lock'), 'held by another writer\n');

  await assert.rejects(
    service.captureAndBackup(profile.captureOptions),
    isBackupError('BACKUP_BUSY'),
  );
  const names = await readdir(directory);
  assert.deepEqual(names.filter((name) => name.endsWith('.dshbackup')), []);
  assert.equal((await service.listVersions()).length, 0);
});

test('an abandoned stale lock is refused without deleting the entry', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: false, frequency: 'off', retain: 3 },
    lockWaitMs: 10,
  });
  let prior;
  for (let index = 0; index < 4; index += 1) {
    await profile.setAgents(`# prior restore point ${index}\n`);
    clock.current = BASE_TIME + index * HOUR;
    prior = await service.captureAndBackup(profile.captureOptions);
  }
  assert.equal((await service.listVersions()).length, 3);

  const lockPath = join(directory, '.dshsync-backup.lock');
  const content = 'abandoned writer, unresolved ownership\n';
  await writeText(lockPath, content);
  const old = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(lockPath, old, old);

  await profile.setAgents('# after abandoned lock\n');
  clock.current = BASE_TIME + 4 * HOUR;
  await assert.rejects(service.captureAndBackup(profile.captureOptions), isBackupError('BACKUP_BUSY'));
  assert.equal(await readFile(lockPath, 'utf8'), content);
  assert.equal(await exists(prior.path), true);
  assert.equal((await service.listVersions()).length, 3);
});

test('production writes only from internal bounded portable capture', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory } = await makeBackupService(t);
  assert.equal(service.backupNow, undefined);

  for (const key of ['os', 'profile', 'policy', 'dshVersion', 'source', 'snapshot']) {
    await assert.rejects(
      service.captureAndBackup({ ...profile.captureOptions, [key]: 'CANARY' }),
      isBackupError('INVALID_CAPTURE_OPTIONS'),
      `capture option ${key}`,
    );
  }
  assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith('.dshbackup')), []);

  await profile.setAgents('# trusted portable capture\n');
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal(version.dshVersion, DSH_VERSION);
});

test('foreign or conflicting settings files are never overwritten', async (t) => {
  const root = await makeTemp(t, 'settings');
  const directory = join(root, 'backups');
  await mkdir(directory);
  const settingsPath = join(directory, 'backup-settings.json');
  const foreign = '{"theme":"dark","notes":"do not overwrite"}\n';
  await writeText(settingsPath, foreign);

  await assert.rejects(
    createLocalBackupService({
      directory,
      passphrase: PASSPHRASE,
      dshVersion: DSH_VERSION,
      settings: { enabled: true, frequency: '1h', retain: 3 },
    }),
    isBackupError('INVALID_SETTINGS_FILE'),
  );
  await assert.rejects(
    createLocalBackupService({ directory, passphrase: PASSPHRASE, dshVersion: DSH_VERSION }),
    isBackupError('INVALID_SETTINGS_FILE'),
  );
  assert.equal(await readFile(settingsPath, 'utf8'), foreign);

  const ownedDirectory = join(root, 'owned');
  await mkdir(ownedDirectory);
  const service = await createLocalBackupService({
    directory: ownedDirectory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  await service.updateSettings({ enabled: true, frequency: '1h', retain: 14 });
  const owned = await readFile(join(ownedDirectory, 'backup-settings.json'), 'utf8');

  await assert.rejects(
    createLocalBackupService({
      directory: ownedDirectory,
      passphrase: PASSPHRASE,
      dshVersion: DSH_VERSION,
      settings: { enabled: false, frequency: 'off', retain: 3 },
    }),
    isBackupError('SETTINGS_CONFLICT'),
  );
  assert.equal(await readFile(join(ownedDirectory, 'backup-settings.json'), 'utf8'), owned);

  const replaced = '{"schema":"someone-else","settings":{}}\n';
  await writeText(join(ownedDirectory, 'backup-settings.json'), replaced);
  await assert.rejects(service.updateSettings({ retain: 3 }), isBackupError('INVALID_SETTINGS_FILE'));
  assert.equal(await readFile(join(ownedDirectory, 'backup-settings.json'), 'utf8'), replaced);
});

test('scheduled runs stamp the explicit now and return a post-commit deadline', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  clock.current = BASE_TIME;
  const first = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: clock.current,
  });
  assert.equal(first.ran, true);
  assert.equal(first.version.createdAtIso, new Date(BASE_TIME).toISOString());
  assert.equal(first.nextDueAt, BASE_TIME + HOUR);
  assert.equal(first.version.durable, true);

  await profile.setAgents('# late scheduled run\n');
  clock.current = BASE_TIME + 3 * HOUR;
  const late = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: clock.current,
  });
  assert.equal(late.ran, true);
  assert.equal(late.version.createdAtIso, new Date(clock.current).toISOString());
  assert.equal(late.nextDueAt, clock.current + HOUR);
  assert.ok(late.nextDueAt > clock.current);
});
