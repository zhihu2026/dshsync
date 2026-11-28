import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, readFile, rename, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BackupError,
  createLocalBackupService,
  validateBackupImport,
} from '../../src/backup/index.mjs';
import { classifyBackupArchive } from '../../src/backup/classify.mjs';
import { createBackupArchiveStore } from '../../src/backup/store.mjs';
import { createZip, packSnapshot, seal } from '../../src/vault/index.mjs';
import { snapshotEntries } from '../../src/snapshot/index.mjs';
import {
  DSH_VERSION,
  PASSPHRASE,
  installArchive,
  makeBackupService,
  makeCaptureProfile,
  makeSnapshot,
  makeTemp,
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

test('on-disk replacement with the same size and timestamp is not trusted or pruned', async (t) => {
  const directory = await makeTemp(t, 'replacement-identity');
  const versions = [];
  for (let index = 0; index < 3; index += 1) {
    versions.push(await installArchive(directory, {
      snapshot: makeSnapshot({ agentsText: `# identity ${index}\n` }),
      createdAt: new Date(BASE_TIME - (3 - index) * HOUR),
      sequence: 1,
    }));
  }
  const store = createBackupArchiveStore({
    directory,
    classify: ({ bytes, name }) => classifyBackupArchive({
      bytes,
      name,
      passphrase: PASSPHRASE,
      expectedDshVersion: DSH_VERSION,
    }),
  });
  const target = versions[0];
  const stamped = new Date(BASE_TIME - 3 * HOUR);
  await utimes(target.path, stamped, stamped);
  assert.equal((await store.list()).filter((row) => row.status === 'ok').length, 3);

  const info = await lstat(target.path);
  const damaged = await readFile(target.path);
  damaged[damaged.length - 1] ^= 0xff;
  const temporary = `${target.path}.replacement`;
  await writeFile(temporary, damaged);
  await utimes(temporary, info.atime, info.mtime);
  await rename(temporary, target.path);

  const listed = await store.list();
  assert.equal(listed.find((row) => row.id === target.id).status, 'corrupt');
  await store.commit(
    packSnapshot(snapshotEntries(makeSnapshot({ agentsText: '# replacement commit\n' })), PASSPHRASE),
    { createdAt: new Date(BASE_TIME), retain: 3 },
  );
  assert.equal(await exists(target.path), true);
});

test('retention and direct verification ignore a stale presentation cache', async (t) => {
  const directory = await makeTemp(t, 'cache-retention');
  const versions = [];
  for (let index = 0; index < 3; index += 1) {
    versions.push(await installArchive(directory, {
      snapshot: makeSnapshot({ agentsText: `# cached ${index}\n` }),
      createdAt: new Date(BASE_TIME - (3 - index) * HOUR),
      sequence: 1,
    }));
  }
  const existingIds = new Set(versions.map((version) => version.id));
  let corruptExisting = false;
  const store = createBackupArchiveStore({
    directory,
    classify: async ({ name }) => ({
      status: corruptExisting && existingIds.has(name) ? 'corrupt' : 'ok',
      reason: corruptExisting && existingIds.has(name) ? 'injected-damage' : undefined,
    }),
  });

  const warm = await store.list();
  assert.equal(warm.filter((row) => row.status === 'ok').length, 3);
  corruptExisting = true;

  const verified = await store.classifyVersion(versions[0].id);
  assert.equal(verified.status, 'corrupt');
  const reconciled = await store.list();
  assert.equal(reconciled.find((row) => row.id === versions[0].id).status, 'corrupt');

  const replacement = packSnapshot(
    snapshotEntries(makeSnapshot({ agentsText: '# replacement\n' })),
    PASSPHRASE,
  );
  const result = await store.commit(replacement, { createdAt: new Date(BASE_TIME), retain: 3 });
  assert.equal(result.skipped, null);
  for (const version of versions) assert.equal(await exists(version.path), true);
  assert.deepEqual(result.prune.pruned, []);
  assert.equal((await store.list()).filter((row) => row.status === 'ok').length, 1);
});

test('a stale open service cannot publish or prune after the folder is disabled', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service: first, directory, clock } = await makeBackupService(t);
  await first.updateSettings({ enabled: true, frequency: '1h', retain: 3 });
  const second = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  await first.updateSettings({ enabled: false, frequency: '1h', retain: 30 });

  for (let index = 0; index < 4; index += 1) {
    await profile.setAgents(`# manual while disabled ${index}\n`);
    clock.current = BASE_TIME + index * HOUR;
    await first.captureAndBackup(profile.captureOptions);
  }
  assert.equal((await first.listVersions()).length, 4);

  const tick = await second.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME + 5 * HOUR,
  });
  assert.equal(tick.ran, false);
  assert.equal(tick.reason, 'disabled');
  assert.equal((await second.listVersions()).length, 4);

  const raw = JSON.parse(await readFile(join(directory, 'backup-settings.json'), 'utf8'));
  assert.deepEqual(raw.settings, { enabled: false, frequency: '1h', retain: 30 });
});

test('settings patches merge over the latest persisted record', async (t) => {
  const { service: first, directory } = await makeBackupService(t);
  const second = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  await first.updateSettings({ retain: 30 });
  await second.updateSettings({ enabled: true });

  const raw = JSON.parse(await readFile(join(directory, 'backup-settings.json'), 'utf8'));
  assert.deepEqual(raw.settings, { enabled: true, frequency: 'off', retain: 30 });
});

test('retention uses the current persisted retain value, not the instance snapshot', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service: first, directory, clock } = await makeBackupService(t);
  await first.updateSettings({ retain: 7 });
  for (let index = 0; index < 4; index += 1) {
    await profile.setAgents(`# retain fixture ${index}\n`);
    clock.current = BASE_TIME + index * HOUR;
    await first.captureAndBackup(profile.captureOptions);
  }
  const second = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  await first.updateSettings({ retain: 3 });

  await profile.setAgents('# fifth version\n');
  clock.current = BASE_TIME + 5 * HOUR;
  await second.captureAndBackup(profile.captureOptions);
  assert.equal((await second.listVersions()).length, 3);
});

test('an inconclusive capped cadence defers instead of treating the group as empty', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
    classificationLimit: 2,
  });
  await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# locked one\n' }),
    passphrase: 'another independent passphrase',
    createdAt: new Date(BASE_TIME - HOUR),
    sequence: 1,
  });
  await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# locked two\n' }),
    passphrase: 'another independent passphrase',
    createdAt: new Date(BASE_TIME - 2 * HOUR),
    sequence: 1,
  });
  const valid = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# older valid\n' }),
    createdAt: new Date(BASE_TIME - 3 * HOUR),
    sequence: 1,
  });

  clock.current = BASE_TIME;
  const tick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, false);
  assert.equal(tick.reason, 'classification-inconclusive');
  assert.equal(tick.cadence.status, 'inconclusive');
  assert.equal((await service.listVersions()).length, 3);

  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'inconclusive');

  const verified = await service.verifyVersion(valid.id);
  assert.equal(verified.status, 'ok');
  const retried = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(retried.ran, true);
  assert.equal((await service.listVersions()).length, 4);
});

test('explicit null omissions is malformed while omitted omissions stays compatible', async (t) => {
  const snapshot = makeSnapshot({ agentsText: '# metadata null\n' });
  const entries = snapshotEntries(snapshot);
  const manifestPath = 'snapshot.json';
  const manifestEntry = entries.find((entry) => entry.path === manifestPath);

  const withNull = JSON.parse(Buffer.from(manifestEntry.data).toString('utf8'));
  withNull.omissions = null;
  const nullEntries = entries.map((entry) => (
    entry.path === manifestPath
      ? { ...entry, data: Buffer.from(`${JSON.stringify(withNull)}\n`) }
      : entry
  ));
  const nullArchive = seal(createZip(nullEntries), PASSPHRASE);
  const nullResult = await validateBackupImport(nullArchive, {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(nullResult.ok, false);
  assert.equal(nullResult.code, 'MALFORMED_ARCHIVE');
  assert.equal(nullResult.preview, null);
  assert.equal(nullResult.applyPlan, null);

  const withoutOmissions = JSON.parse(Buffer.from(manifestEntry.data).toString('utf8'));
  delete withoutOmissions.omissions;
  const missingEntries = entries.map((entry) => (
    entry.path === manifestPath
      ? { ...entry, data: Buffer.from(`${JSON.stringify(withoutOmissions)}\n`) }
      : entry
  ));
  const missingArchive = seal(createZip(missingEntries), PASSPHRASE);
  const missingResult = await validateBackupImport(missingArchive, {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(missingResult.ok, true);
  assert.equal(missingResult.preview.omissionCount, 0);
});

test('settings file remains readable while folder listing is denied', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory } = await makeBackupService(t, {
    settings: { enabled: false, frequency: '6h', retain: 7 },
  });
  // Execute-only: known settings file is readable, readdir is denied.
  await chmod(directory, 0o100);
  try {
    const result = await service.runScheduledBackup({
      captureOptions: profile.captureOptions,
      now: BASE_TIME,
    });
    assert.equal(result.ran, false);
    assert.equal(result.reason, 'disabled');
  } finally {
    await chmod(directory, 0o700);
  }
});
