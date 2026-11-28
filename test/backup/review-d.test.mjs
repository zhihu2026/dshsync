import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  BackupError,
  validateBackupImport,
  versionFileName,
} from '../../src/backup/index.mjs';
import { createBackupArchiveStore } from '../../src/backup/store.mjs';
import { createZip, seal } from '../../src/vault/index.mjs';
import { snapshotEntries } from '../../src/snapshot/index.mjs';
import {
  DSH_VERSION,
  PASSPHRASE,
  installArchive,
  makeBackupService,
  makeCaptureProfile,
  makeSnapshot,
  makeTemp,
  writeBytes,
} from './helpers.mjs';

const HOUR = 60 * 60 * 1000;
const BASE_TIME = Date.parse('2026-11-28T06:00:00Z');

function isBackupError(code) {
  return (error) => error instanceof BackupError && error.code === code;
}

async function exists(path) {
  try {
    await (await import('node:fs/promises')).lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function sealManifestRoot(root) {
  const entries = snapshotEntries(makeSnapshot({ agentsText: '# root fixture\n' }));
  const index = entries.findIndex((entry) => entry.path === 'snapshot.json');
  entries[index] = {
    ...entries[index],
    data: Buffer.from(`${JSON.stringify(root)}\n`),
  };
  return seal(createZip(entries), PASSPHRASE);
}

async function installRootArchive(directory, root) {
  const bytes = sealManifestRoot(root);
  const digest8 = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
  const id = versionFileName({ createdAt: new Date(BASE_TIME), sequence: 1, digest8 });
  const path = join(directory, id);
  await writeBytes(path, bytes, 0o600);
  return { id, path, bytes };
}

test('malformed manifest roots are one typed import outcome for every root shape', async () => {
  for (const root of [null, 'scalar-root', 42, true, [], {}]) {
    const archive = sealManifestRoot(root);
    const result = await validateBackupImport(archive, {
      passphrase: PASSPHRASE,
      dshVersion: DSH_VERSION,
    });
    assert.equal(result.ok, false, `root ${JSON.stringify(root)}`);
    assert.equal(result.code, 'MALFORMED_ARCHIVE', `root ${JSON.stringify(root)}`);
    assert.equal(result.preview, null, `root ${JSON.stringify(root)}`);
    assert.equal(result.applyPlan, null, `root ${JSON.stringify(root)}`);
  }
});

test('a malformed root is a typed corrupt row and never fails a durable commit', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 3 },
  });
  const bad = await installRootArchive(directory, null);
  const good = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# good beside bad\n' }),
    createdAt: new Date(BASE_TIME - HOUR),
    sequence: 1,
  });

  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === bad.id).status, 'corrupt');
  assert.equal(listed.find((row) => row.id === good.id).status, 'ok');
  const verified = await service.verifyVersion(bad.id);
  assert.equal(verified.status, 'corrupt');
  await assert.rejects(service.exportVersion(bad.id), isBackupError('CORRUPT_ARCHIVE'));
  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'ok');

  await profile.setAgents('# durable commit past malformed root\n');
  clock.current = BASE_TIME;
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal(version.durable, true);
  const opened = await service.openVersion(version.id);
  assert.equal(opened.metadata.id, version.id);
  assert.equal(await exists(bad.path), true);
  assert.equal(await exists(good.path), true);
  const after = await service.listVersions();
  assert.equal(after.find((row) => row.id === bad.id).status, 'corrupt');
});

test('capped cadence stays inconclusive while a newer row is unresolved', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
    classificationLimit: 1,
  });
  const lockedNew = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# locked newest\n' }),
    passphrase: 'another independent passphrase',
    createdAt: new Date(BASE_TIME),
    sequence: 1,
  });
  const valid20s = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# valid 20s\n' }),
    createdAt: new Date(BASE_TIME - 20 * 1000),
    sequence: 1,
  });
  const valid2h = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# valid 2h\n' }),
    createdAt: new Date(BASE_TIME - 2 * HOUR),
    sequence: 1,
  });
  clock.current = BASE_TIME;

  const initial = await service.cadenceStatus();
  assert.equal(initial.status, 'inconclusive');
  const firstTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(firstTick.ran, false);
  assert.equal(firstTick.reason, 'classification-inconclusive');

  const oldVerified = await service.verifyVersion(valid2h.id);
  assert.equal(oldVerified.status, 'ok');
  const stillInconclusive = await service.cadenceStatus();
  assert.equal(stillInconclusive.status, 'inconclusive');
  const secondTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(secondTick.ran, false);
  assert.equal(secondTick.reason, 'classification-inconclusive');
  const projected = await service.listVersions();
  assert.equal(projected.find((row) => row.id === valid2h.id).status, 'ok');
  assert.equal(projected.find((row) => row.id === valid20s.id).status, 'unclassified');

  const recentVerified = await service.verifyVersion(valid20s.id);
  assert.equal(recentVerified.status, 'ok');
  const resolved = await service.cadenceStatus();
  assert.equal(resolved.status, 'ok');
  assert.equal(resolved.createdAt, BASE_TIME - 20 * 1000);
  const thirdTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(thirdTick.ran, false);
  assert.equal(thirdTick.reason, 'not-due');
  assert.equal((await service.listVersions()).length, 3);
});

test('fully verified nonmatching candidates resolve cadence empty', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
    classificationLimit: 1,
  });
  const lockedA = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# locked a\n' }),
    passphrase: 'another independent passphrase',
    createdAt: new Date(BASE_TIME),
    sequence: 1,
  });
  const lockedB = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# locked b\n' }),
    passphrase: 'another independent passphrase',
    createdAt: new Date(BASE_TIME - HOUR),
    sequence: 1,
  });
  clock.current = BASE_TIME;

  await service.verifyVersion(lockedA.id);
  const partial = await service.cadenceStatus();
  assert.equal(partial.status, 'inconclusive');
  await service.verifyVersion(lockedB.id);
  const empty = await service.cadenceStatus();
  assert.equal(empty.status, 'empty');
  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === lockedA.id).status, 'locked');
  assert.equal(listed.find((row) => row.id === lockedB.id).status, 'locked');

  const tick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, true);
});

test('capped list projects verified cache without extra fresh authentication', async (t) => {
  const directory = await makeTemp(t, 'projection');
  const newer = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# projection newer\n' }),
    createdAt: new Date(BASE_TIME),
    sequence: 1,
  });
  const older = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# projection older\n' }),
    createdAt: new Date(BASE_TIME - HOUR),
    sequence: 1,
  });
  let classifyCalls = 0;
  const store = createBackupArchiveStore({
    directory,
    classificationLimit: 1,
    classify: async () => {
      classifyCalls += 1;
      return { status: 'ok' };
    },
  });
  await store.list();
  assert.equal(classifyCalls, 1);
  assert.equal((await store.classifyVersion(older.id)).status, 'ok');
  assert.equal(classifyCalls, 2);
  const projected = await store.list();
  assert.equal(projected.find((row) => row.id === newer.id).status, 'ok');
  assert.equal(projected.find((row) => row.id === older.id).status, 'ok');
  assert.equal(classifyCalls, 2);
});
