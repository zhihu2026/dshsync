import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, symlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BACKUP_SETTINGS_SCHEMA,
  BackupError,
  createLocalBackupService,
  versionFileName,
} from '../../src/backup/index.mjs';
import { createBackupArchiveStore } from '../../src/backup/store.mjs';
import { classifyBackupArchive } from '../../src/backup/classify.mjs';
import { packSnapshot, createZip, readZip, seal, unseal } from '../../src/vault/index.mjs';
import { snapshotEntries } from '../../src/snapshot/index.mjs';
import {
  DSH_VERSION,
  PASSPHRASE,
  installArchive,
  makeBackupService,
  makeCaptureProfile,
  makeSnapshot,
  makeTemp,
  writeJson,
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

test('the public backup module exposes no raw archive store or writer', async () => {
  const api = await import('../../src/backup/index.mjs');
  assert.equal(api.createBackupArchiveStore, undefined);
});

test('retention requires the sealed replacement to verify before pruning', async (t) => {
  const root = await makeTemp(t, 'replacement');
  const directory = join(root, 'backups');
  await mkdir(directory);
  const snapshots = [0, 1, 2].map((index) => makeSnapshot({ agentsText: `# prior ${index}\n` }));
  for (const [index, snapshot] of snapshots.entries()) {
    await installArchive(directory, {
      snapshot,
      createdAt: new Date(BASE_TIME + index * HOUR),
      sequence: 1,
    });
  }
  const replacementSnapshot = makeSnapshot({ agentsText: '# replacement\n' });
  const bytes = packSnapshot(snapshotEntries(replacementSnapshot), PASSPHRASE);
  const store = createBackupArchiveStore({
    directory,
    classify: async () => ({ status: 'corrupt', reason: 'injected' }),
  });
  const result = await store.commit(bytes, { createdAt: new Date(BASE_TIME + 3 * HOUR), retain: 3 });
  assert.equal(result.skipped, 'replacement-unverified');
  assert.deepEqual(result.prune.pruned, []);
  assert.equal(await exists(result.record.path), true);
  assert.equal((await readdir(directory)).filter((name) => name.endsWith('.dshbackup')).length, 4);
});

test('an abandoned lock entry is never deleted and busy remains bounded', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory } = await makeBackupService(t, { lockWaitMs: 10 });
  const lockPath = join(directory, '.dshsync-backup.lock');
  const content = 'ordinary foreign file, never delete me\n';
  await writeText(lockPath, content);
  const old = new Date(Date.now() - 2 * HOUR);
  await utimes(lockPath, old, old);

  await assert.rejects(service.captureAndBackup(profile.captureOptions), isBackupError('BACKUP_BUSY'));
  assert.equal(await readFile(lockPath, 'utf8'), content);
  assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith('.dshbackup')), []);
});

test('an ambiguous lock directory is refused within the bounded wait', { timeout: 3000 }, async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory } = await makeBackupService(t, { lockWaitMs: 20 });
  const lockPath = join(directory, '.dshsync-backup.lock');
  await mkdir(lockPath);
  const old = new Date(Date.now() - 2 * HOUR);
  await utimes(lockPath, old, old);

  await assert.rejects(service.captureAndBackup(profile.captureOptions), isBackupError('BACKUP_BUSY'));
  assert.equal(await exists(lockPath), true);
  assert.equal((await lstat(lockPath)).isDirectory(), true);
});

test('settings files need the complete owned shape and a regular file', async (t) => {
  const root = await makeTemp(t, 'settings-b');
  const directory = join(root, 'backups');
  await mkdir(directory);
  const settingsPath = join(directory, 'backup-settings.json');
  const incomplete = `${JSON.stringify({ schema: BACKUP_SETTINGS_SCHEMA, note: 'keep this note' })}\n`;
  await writeText(settingsPath, incomplete);
  await assert.rejects(
    createLocalBackupService({ directory, passphrase: PASSPHRASE, dshVersion: DSH_VERSION }),
    isBackupError('INVALID_SETTINGS_FILE'),
  );
  assert.equal(await readFile(settingsPath, 'utf8'), incomplete);

  const partial = join(root, 'partial');
  await mkdir(partial);
  await writeText(join(partial, 'backup-settings.json'), `${JSON.stringify({
    schema: BACKUP_SETTINGS_SCHEMA,
    settings: { retain: 7 },
  })}\n`);
  await assert.rejects(
    createLocalBackupService({ directory: partial, passphrase: PASSPHRASE, dshVersion: DSH_VERSION }),
    isBackupError('INVALID_SETTINGS_FILE'),
  );

  const owned = join(root, 'owned.json');
  await writeJson(owned, {
    schema: BACKUP_SETTINGS_SCHEMA,
    settings: { enabled: false, frequency: 'off', retain: 7 },
  });
  const linkedDirectory = join(root, 'linked');
  await mkdir(linkedDirectory);
  await symlink(owned, join(linkedDirectory, 'backup-settings.json'));
  await assert.rejects(
    createLocalBackupService({ directory: linkedDirectory, passphrase: PASSPHRASE, dshVersion: DSH_VERSION }),
    isBackupError('INVALID_SETTINGS_FILE'),
  );
});

test('a clock rollback never deletes the just-committed restore point', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, clock } = await makeBackupService(t, {
    settings: { enabled: false, frequency: 'off', retain: 3 },
  });
  for (let index = 0; index < 3; index += 1) {
    await profile.setAgents(`# prior ${index}\n`);
    clock.current = BASE_TIME + (2 - index) * HOUR;
    await service.captureAndBackup(profile.captureOptions);
  }

  await profile.setAgents('# rolled back clock\n');
  clock.current = BASE_TIME - HOUR;
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal(version.durable, true);
  assert.equal(version.retention.pruned.includes(version.id), false);
  assert.equal(await exists(version.path), true);
  const opened = await service.openVersion(version.id);
  assert.equal(opened.metadata.id, version.id);
  const listed = await service.listVersions();
  assert.ok(listed.some((row) => row.id === version.id && row.status === 'ok'));
  assert.equal(listed.filter((row) => row.status === 'ok').length, 3);
});

test('subsecond writes reopen with the same durable timestamp and deadline', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
    start: BASE_TIME + 987,
  });
  const first = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME + 987,
  });
  assert.equal(first.ran, true);
  assert.equal(first.version.createdAt, BASE_TIME);
  assert.equal(first.version.createdAtIso, new Date(BASE_TIME).toISOString());
  assert.equal(first.nextDueAt, BASE_TIME + HOUR);

  const recreated = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  const listed = await recreated.listVersions();
  assert.equal(listed[0].createdAt, BASE_TIME);
  assert.equal(listed[0].createdAtIso, new Date(BASE_TIME).toISOString());
  const early = recreated.planSchedule({ now: BASE_TIME + HOUR - 400, lastBackupAt: first.version.createdAt });
  assert.equal(early.due, false);
});

test('disabled scheduling returns without scanning the folder', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory } = await makeBackupService(t, {
    settings: { enabled: false, frequency: '6h', retain: 7 },
  });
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

test('bounded list marks overflow rows unclassified while on-demand verification works', async (t) => {
  const root = await makeTemp(t, 'bounded');
  const directory = join(root, 'backups');
  await mkdir(directory);
  const older = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# older\n' }),
    createdAt: new Date(BASE_TIME - HOUR),
    sequence: 1,
  });
  const newer = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# newer\n' }),
    createdAt: new Date(BASE_TIME),
    sequence: 1,
  });
  const store = createBackupArchiveStore({
    directory,
    classificationLimit: 1,
    classify: ({ bytes, name }) => classifyBackupArchive({
      bytes,
      name,
      passphrase: PASSPHRASE,
      expectedDshVersion: DSH_VERSION,
    }),
  });
  const listed = await store.list();
  assert.equal(listed.find((row) => row.id === newer.id).status, 'ok');
  assert.equal(listed.find((row) => row.id === older.id).status, 'unclassified');

  const opened = await store.readEnvelope(older.id);
  assert.equal(opened.snapshot.source.dshVersion, DSH_VERSION);
  const exported = await store.exportVersion(older.id);
  assert.equal(exported.bytes.subarray(0, 8).toString('ascii'), 'DSHSEAL1');

  let classifyCalls = 0;
  const cadenceStore = createBackupArchiveStore({
    directory,
    classify: async (args) => {
      classifyCalls += 1;
      return classifyBackupArchive({
        ...args,
        passphrase: PASSPHRASE,
        expectedDshVersion: DSH_VERSION,
      });
    },
  });
  assert.equal(await cadenceStore.latestCreatedAt(), BASE_TIME);
  assert.equal(classifyCalls, 1);
});

test('import rejects malformed omission and stat metadata and derives preview counts', async (t) => {
  const { validateBackupImport } = await import('../../src/backup/index.mjs');
  const snapshot = makeSnapshot({ agentsText: '# metadata\n' });
  snapshot.omissions = [42];
  snapshot.stats = { itemCount: 1, fileCount: 1, totalFileBytes: 'unknown', omissionCount: 1 };
  const archive = packSnapshot(snapshotEntries(snapshot), PASSPHRASE);
  const result = await validateBackupImport(archive, {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MALFORMED_ARCHIVE');
  assert.equal(result.preview, null);
  assert.equal(result.applyPlan, null);

  const clean = makeSnapshot({ agentsText: '# clean metadata\n' });
  const cleanArchive = packSnapshot(snapshotEntries(clean), PASSPHRASE);
  const accepted = await validateBackupImport(cleanArchive, {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.preview.totalFileBytes, Buffer.byteLength('# clean metadata\n'));
  assert.equal(accepted.preview.entries.length, 2);
});

test('async classification matches the synchronous M2 reader', async () => {
  const snapshot = makeSnapshot({ agentsText: '# async reader\n' });
  const envelope = seal(createZipWith(snapshotEntries(snapshot)), PASSPHRASE);
  const syncEntries = readZip(unseal(envelope, PASSPHRASE));
  const classified = await classifyBackupArchive({
    bytes: envelope,
    name: versionFileName({
      createdAt: new Date(BASE_TIME),
      sequence: 1,
      digest8: digest8(envelope),
    }),
    passphrase: PASSPHRASE,
    expectedDshVersion: DSH_VERSION,
  });
  assert.equal(classified.status, 'ok');
  assert.deepEqual(classified.entries.map((entry) => entry.path), syncEntries.map((entry) => entry.path));
});

function digest8(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 8);
}

function createZipWith(entries) {
  return createZip(entries);
}
