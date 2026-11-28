import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  BackupError,
  DEFAULT_BACKUP_SETTINGS,
  createLocalBackupService,
  readBackupSettings,
  validateBackupDirectory,
} from '../../src/backup/index.mjs';
import {
  inspectSealHeader,
  readZip,
  unseal,
} from '../../src/vault/index.mjs';
import { snapshotEntries } from '../../src/snapshot/index.mjs';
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

async function archiveNames(directory) {
  const names = await readdir(directory);
  return names.filter((name) => name.endsWith('.dshbackup')).sort();
}

test('capture and backup writes one sealed portable archive a fresh service can reopen', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { directory, service } = await makeBackupService(t);
  const version = await service.captureAndBackup(profile.captureOptions);

  assert.equal(dirname(version.path), directory);
  assert.match(version.id, /^dshsync-backup-\d{8}T\d{6}Z-\d{4,}-[0-9a-f]{8}\.dshbackup$/);
  assert.equal(version.dshVersion, DSH_VERSION);
  assert.equal(version.itemCount > 0, true);
  assert.equal(version.durable, true);
  assert.equal(version.retention.skipped, null);

  const raw = await readFile(version.path);
  assert.equal(raw.subarray(0, 8).toString('ascii'), 'DSHSEAL1');
  assert.equal(inspectSealHeader(raw).cipher, 'AES-256-GCM');
  const entries = readZip(unseal(raw, PASSPHRASE));
  assert.equal(entries[0].path, 'snapshot.json');
  const agents = entries.find((entry) => entry.path === 'files/instruction/agents-home/AGENTS.md');
  assert.equal(
    Buffer.from(agents.data).toString('utf8'),
    '# Agents\n\nPortable test instructions.\n',
  );
  assert.deepEqual(await archiveNames(directory), [version.id]);

  const recreated = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  const listed = await recreated.listVersions();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, version.id);
  assert.equal(listed[0].status, 'ok');
  assert.equal(listed[0].sizeBytes, raw.length);

  const opened = await recreated.openVersion(version.id);
  assert.equal(opened.snapshot.source.dshVersion, DSH_VERSION);
  assert.equal(opened.metadata.id, version.id);
  assert.equal(opened.metadata.itemCount, version.itemCount);
  assert.equal(opened.metadata.schema, 'dshsync/snapshot@1');
});

test('identical content in the same second never overwrites an existing version', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { directory, service } = await makeBackupService(t);
  const first = await service.captureAndBackup(profile.captureOptions);
  const second = await service.captureAndBackup(profile.captureOptions);

  assert.notEqual(first.id, second.id);
  assert.equal(first.createdAtIso, second.createdAtIso);
  assert.deepEqual(await archiveNames(directory), [first.id, second.id].sort());
  await service.openVersion(first.id);
  await service.openVersion(second.id);
});

test('list reports corrupt own-named files but never touches foreign files', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { directory, service } = await makeBackupService(t);
  const version = await service.captureAndBackup(profile.captureOptions);

  await writeText(join(directory, 'notes.txt'), 'keep me\n');
  await writeText(join(directory, 'dshsync-backup-lookalike.txt'), 'keep me too\n');
  const corruptId = 'dshsync-backup-20200101T000000Z-0001-deadbeef.dshbackup';
  await writeText(join(directory, corruptId), 'not a sealed archive\n');

  const listed = await service.listVersions();
  assert.deepEqual(listed.map((entry) => entry.id).sort(), [version.id, corruptId].sort());
  assert.equal(listed.find((entry) => entry.id === version.id).status, 'ok');
  assert.equal(listed.find((entry) => entry.id === corruptId).status, 'corrupt');
  assert.equal(await exists(join(directory, 'notes.txt')), true);
  assert.equal(await exists(join(directory, 'dshsync-backup-lookalike.txt')), true);
  await assert.rejects(service.openVersion(corruptId), isBackupError('CORRUPT_ARCHIVE'));
});

test('retention keeps the newest 3 identified versions and preserves everything else', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { directory, service, clock } = await makeBackupService(t, {
    settings: { enabled: false, frequency: 'off', retain: 3 },
  });
  await writeText(join(directory, 'user-notes.md'), 'unrelated\n');
  const corruptForeignId = 'other-tool-20260101.backup';
  await writeText(join(directory, corruptForeignId), 'foreign backup\n');
  const corruptOwnId = 'dshsync-backup-20200101T000000Z-0009-deadbeef.dshbackup';
  await writeText(join(directory, corruptOwnId), 'truncated seal\n');

  const versions = [];
  for (let index = 0; index < 5; index += 1) {
    await profile.setAgents(`# Agents ${index}\n`);
    clock.current = BASE_TIME + index * HOUR;
    versions.push(await service.captureAndBackup(profile.captureOptions));
  }

  const listed = await service.listVersions();
  const okIds = listed.filter((entry) => entry.status === 'ok').map((entry) => entry.id);
  assert.equal(okIds.length, 3);
  assert.deepEqual(okIds, versions.slice(-3).reverse().map((version) => version.id));

  for (const old of versions.slice(0, 2)) assert.equal(await exists(old.path), false);
  for (const kept of versions.slice(-3)) assert.equal(await exists(kept.path), true);
  assert.equal(await exists(join(directory, 'user-notes.md')), true);
  assert.equal(await exists(join(directory, corruptForeignId)), true);
  assert.equal(await exists(join(directory, corruptOwnId)), true);
  assert.ok(listed.some((entry) => entry.id === corruptOwnId && entry.status === 'corrupt'));
});

test('disabled scheduling never captures, never prunes and leaves every old version intact', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, clock } = await makeBackupService(t, {
    settings: { enabled: false, frequency: '6h', retain: 30 },
  });
  const versions = [];
  for (let index = 0; index < 4; index += 1) {
    await profile.setAgents(`# Agents ${index}\n`);
    clock.current = BASE_TIME + index * HOUR;
    versions.push(await service.captureAndBackup(profile.captureOptions));
  }

  const disabled = await service.runScheduledBackup({ captureOptions: profile.captureOptions });
  assert.equal(disabled.ran, false);
  assert.equal(disabled.reason, 'disabled');
  assert.equal((await service.listVersions()).length, 4);
  for (const version of versions) assert.equal(await exists(version.path), true);

  await service.updateSettings({ enabled: true, frequency: '6h' });
  const early = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME + 3 * HOUR + 10 * 60 * 1000,
  });
  assert.equal(early.ran, false);
  assert.equal(early.reason, 'not-due');
  assert.equal((await service.listVersions()).length, 4);
  for (const version of versions) assert.equal(await exists(version.path), true);
});

test('a failed write keeps the previous archive and leaves no temporary file', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { directory, service, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: 'off', retain: 3 },
  });
  clock.current = BASE_TIME;
  const first = await service.captureAndBackup(profile.captureOptions);

  await chmod(directory, 0o500);
  try {
    clock.current = BASE_TIME + HOUR;
    await assert.rejects(service.captureAndBackup(profile.captureOptions));
  } finally {
    await chmod(directory, 0o700);
  }
  assert.equal((await service.listVersions()).length, 1);
  assert.equal(await exists(first.path), true);
  const leftovers = (await readdir(directory)).filter((name) => name.startsWith('.'));
  assert.deepEqual(leftovers, []);

  await assert.rejects(
    service.captureAndBackup({ ...profile.captureOptions, policy: 'widened' }),
    isBackupError('INVALID_CAPTURE_OPTIONS'),
  );
  assert.equal((await service.listVersions()).length, 1);
  assert.equal(await exists(first.path), true);
});

test('settings persist in the backup folder without passphrase or WebDAV state', async (t) => {
  const { root, directory, service } = await makeBackupService(t);
  assert.deepEqual(service.settings, DEFAULT_BACKUP_SETTINGS);

  const updated = await service.updateSettings({ enabled: true, frequency: '1d', retain: 14 });
  assert.deepEqual(updated, { enabled: true, frequency: '1d', retain: 14 });

  const settingsPath = join(directory, 'backup-settings.json');
  const text = await readFile(settingsPath, 'utf8');
  assert.equal(text.includes(PASSPHRASE), false);
  assert.equal(/passphrase|webdav|remote|url/i.test(text), false);
  const raw = JSON.parse(text);
  assert.equal(raw.schema, 'dshsync/backup-settings@1');
  assert.deepEqual(raw.settings, { enabled: true, frequency: '1d', retain: 14 });
  assert.equal((await stat(settingsPath)).mode & 0o077, 0);

  const recreated = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.deepEqual(recreated.settings, { enabled: true, frequency: '1d', retain: 14 });

  const emptyDirectory = join(root, 'empty');
  await mkdir(emptyDirectory);
  assert.deepEqual(await readBackupSettings(emptyDirectory), DEFAULT_BACKUP_SETTINGS);

  await writeText(settingsPath, '{not json');
  await assert.rejects(
    createLocalBackupService({ directory, passphrase: PASSPHRASE, dshVersion: DSH_VERSION }),
    isBackupError('INVALID_SETTINGS_FILE'),
  );
});

test('refuses a non-dedicated folder, missing folder and missing identity inputs', async (t) => {
  const root = await makeTemp(t);
  const existing = join(root, 'existing');
  await mkdir(existing);

  await assert.rejects(validateBackupDirectory('relative/backups'), isBackupError('INVALID_DIRECTORY'));
  await assert.rejects(validateBackupDirectory('/'), isBackupError('INVALID_DIRECTORY'));
  await assert.rejects(validateBackupDirectory(join(root, 'missing')), isBackupError('INVALID_DIRECTORY'));
  assert.equal(await validateBackupDirectory(existing), existing);

  await assert.rejects(
    createLocalBackupService({ directory: 'relative/backups', passphrase: PASSPHRASE, dshVersion: DSH_VERSION }),
    isBackupError('INVALID_DIRECTORY'),
  );
  await assert.rejects(
    createLocalBackupService({ directory: join(root, 'missing'), passphrase: PASSPHRASE, dshVersion: DSH_VERSION }),
    isBackupError('INVALID_DIRECTORY'),
  );
  await assert.rejects(
    createLocalBackupService({ directory: existing, passphrase: '', dshVersion: DSH_VERSION }),
    isBackupError('INVALID_PASSPHRASE'),
  );
  await assert.rejects(
    createLocalBackupService({ directory: existing, passphrase: PASSPHRASE }),
    isBackupError('INVALID_DSH_VERSION'),
  );
});

test('a due scheduled run captures once, commits and waits for the next interval', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { directory, service, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  const first = await service.runScheduledBackup({ captureOptions: profile.captureOptions, now: BASE_TIME });
  assert.equal(first.ran, true);
  assert.equal(first.version.createdAtIso, new Date(BASE_TIME).toISOString());
  assert.equal(first.nextDueAt, BASE_TIME + HOUR);
  assert.equal((await service.listVersions()).length, 1);

  clock.current = BASE_TIME + 30 * 60 * 1000;
  const early = await service.runScheduledBackup({ captureOptions: profile.captureOptions, now: clock.current });
  assert.equal(early.ran, false);
  assert.equal(early.reason, 'not-due');

  clock.current = BASE_TIME + 90 * 60 * 1000;
  const due = await service.runScheduledBackup({ captureOptions: profile.captureOptions, now: clock.current });
  assert.equal(due.ran, true);
  assert.equal(due.nextDueAt, clock.current + HOUR);
  const names = await archiveNames(directory);
  assert.equal(names.length, 2);
  assert.ok(due.version.id.length > 0);
});

test('open refuses another passphrase and unknown or traversal version ids', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { directory, service } = await makeBackupService(t);
  const version = await service.captureAndBackup(profile.captureOptions);
  const other = await createLocalBackupService({
    directory,
    passphrase: 'another independent passphrase 9b2e',
    dshVersion: DSH_VERSION,
  });
  await assert.rejects(other.openVersion(version.id), isBackupError('LOCKED_ARCHIVE'));
  assert.equal(await exists(version.path), true);

  for (const id of ['../outside.dshbackup', 'notes.txt', 'dshsync-backup-20200101T000000Z-1-deadbeef.dshbackup', '']) {
    await assert.rejects(service.openVersion(id), isBackupError('INVALID_VERSION_ID'));
  }
  await assert.rejects(
    service.openVersion('dshsync-backup-20260101T000000Z-0001-aabbccdd.dshbackup'),
    isBackupError('UNKNOWN_VERSION'),
  );
});

test('reopens an archive produced by the shared M2/M4 format, not only own writes', async (t) => {
  const { directory, service } = await makeBackupService(t);
  const legacySnapshot = makeSnapshot({ agentsText: '# legacy portable archive\n' });
  const archive = await installArchive(directory, {
    snapshot: legacySnapshot,
    createdAt: new Date('2026-01-02T03:04:05Z'),
    sequence: 1,
  });

  const listed = await service.listVersions();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].status, 'ok');
  const opened = await service.openVersion(archive.id);
  assert.deepEqual(opened.snapshot.items, legacySnapshot.items);
  assert.equal(opened.metadata.dshVersion, DSH_VERSION);
});

test('backup code never imports or writes WebDAV or remote state', async () => {
  const sourceDir = new URL('../../src/backup/', import.meta.url);
  const names = await readdir(sourceDir);
  for (const name of names.filter((entry) => entry.endsWith('.mjs'))) {
    const text = await readFile(new URL(name, sourceDir), 'utf8');
    assert.equal(/webdav/i.test(text), false, `${name} must not mention WebDAV`);
    assert.equal(/createVaultStore|dav-lock/i.test(text), false, `${name} must not use vault store code`);
  }
});
