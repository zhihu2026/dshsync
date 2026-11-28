import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createLocalBackupService,
  validateBackupImport,
  versionFileName,
} from '../../src/backup/index.mjs';
import { packSnapshot } from '../../src/vault/index.mjs';
import { captureSnapshot, snapshotEntries } from '../../src/snapshot/index.mjs';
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
import { mkdir } from 'node:fs/promises';

const BASE_TIME = Date.parse('2026-11-28T06:00:00Z');


/**
 * Capture with the unchanged public M4 encoder, then strip the optional stats
 * block so `snapshotManifest`'s omitted-stats fallback produces the genuine
 * legacy archive: the encoder writes `totalFileBytes: 0` even when validated
 * file entries exist.
 */
async function captureLegacyStatsSnapshot(t) {
  const profile = await makeCaptureProfile(t);
  const snapshot = await captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: DSH_VERSION,
    hostCwd: profile.home,
    hostHome: profile.home,
  });
  const { stats, ...rest } = snapshot;
  return { ...rest, blobs: snapshot.blobs };
}

async function installLegacyArchive(directory, snapshot, createdAt = new Date(BASE_TIME)) {
  const bytes = packSnapshot(snapshotEntries(snapshot), PASSPHRASE);
  const digest8 = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex').slice(0, 8);
  const id = versionFileName({ createdAt, sequence: 1, digest8 });
  const path = join(directory, id);
  await (await import('node:fs/promises')).writeFile(path, bytes, { mode: 0o600 });
  return { id, path, bytes };
}

test('a genuine M4 legacy zero-placeholder archive lists, opens, exports and imports', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  const legacy = await captureLegacyStatsSnapshot(t);
  const manifestStats = JSON.parse(
    Buffer.from(
      snapshotEntries(legacy).find((entry) => entry.path === 'snapshot.json').data,
    ).toString('utf8'),
  ).stats;
  assert.equal(manifestStats.totalFileBytes, 0);
  assert.ok(manifestStats.itemCount > 0);

  const archive = await installLegacyArchive(directory, legacy);
  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === archive.id).status, 'ok');

  const opened = await service.openVersion(archive.id);
  assert.equal(opened.metadata.id, archive.id);
  assert.equal(opened.metadata.schema, 'dshsync/snapshot@1');
  assert.ok(opened.metadata.itemCount > 0);

  const exported = await service.exportVersion(archive.id);
  assert.equal(exported.bytes.subarray(0, 8).toString('ascii'), 'DSHSEAL1');
  assert.deepEqual(exported.bytes, archive.bytes);

  const preview = await service.validateImport(archive.bytes);
  assert.equal(preview.ok, true);
  assert.equal(preview.applyPlan, null);
  assert.equal(preview.preview.fileCount, 1);
  assert.ok(preview.preview.totalFileBytes > 0);

  clock.current = BASE_TIME;
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal(version.durable, true);
  const after = await service.listVersions();
  assert.equal(after.find((row) => row.id === archive.id).status, 'ok');
});

test('legacy zero-placeholder import derives preview bytes from validated entries', async (t) => {
  const legacy = await captureLegacyStatsSnapshot(t);
  const bytes = packSnapshot(snapshotEntries(legacy), PASSPHRASE);
  const result = await validateBackupImport(bytes, {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(result.ok, true);
  assert.equal(result.preview.fileCount, 1);
  const entryBytes = result.preview.entries
    .filter((entry) => entry.path !== 'snapshot.json')
    .reduce((total, entry) => total + entry.sizeBytes, 0);
  assert.equal(result.preview.totalFileBytes, entryBytes);
  assert.ok(result.preview.totalFileBytes > 0);
});

test('true-stat archives and malformed stats are still classified strictly', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory } = await makeBackupService(t);
  const accurate = makeSnapshot({ agentsText: '# accurate stats\n' });
  const accurateArchive = await installArchive(directory, {
    snapshot: accurate,
    createdAt: new Date(BASE_TIME),
    sequence: 1,
  });
  assert.equal((await service.listVersions()).find((row) => row.id === accurateArchive.id).status, 'ok');
  const imported = await service.validateImport(accurateArchive.bytes);
  assert.equal(imported.ok, true);

  const wrongBytes = makeSnapshot({ agentsText: '# wrong bytes\n' });
  wrongBytes.stats = { ...wrongBytes.stats, totalFileBytes: 12345 };
  const wrongArchive = await installLegacyArchive(directory, wrongBytes, new Date(BASE_TIME - 1000));
  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === wrongArchive.id).status, 'corrupt');
  await assert.rejects(service.openVersion(wrongArchive.id), (error) => error?.code === 'CORRUPT_ARCHIVE');

  const wrongCount = makeSnapshot({ agentsText: '# wrong count\n' });
  wrongCount.stats = { ...wrongCount.stats, itemCount: 99 };
  const countArchive = await installLegacyArchive(directory, wrongCount, new Date(BASE_TIME - 2000));
  assert.equal((await service.listVersions()).find((row) => row.id === countArchive.id).status, 'corrupt');
});
