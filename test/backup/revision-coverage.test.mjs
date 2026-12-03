import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateBackupImport } from '../../src/backup/index.mjs';
import { captureReplica } from '../../src/plan/replica.mjs';
import { captureSnapshot, snapshotEntries, snapshotFromEntries, SNAPSHOT_SCHEMA } from '../../src/snapshot/index.mjs';
import { createSnapshotDocumentCodec } from '../../src/sync/documents.mjs';
import { packSnapshot, unpackSnapshot } from '../../src/vault/snapshot.mjs';
import { DSH_VERSION, makeBackupService, makeCaptureProfile, makeSnapshot, PASSPHRASE } from './helpers.mjs';

const partial = { category: 'global', scope: '$', reason: 'work-limit' };
const categories = ['instruction', 'plugin', 'skill'];

function manifestOf(entries) {
  return JSON.parse(entries.find((entry) => entry.path === 'snapshot.json').data.toString('utf8'));
}

function encodePortableManifest(snapshot, update) {
  const entries = snapshotEntries(snapshot);
  const manifest = manifestOf(entries);
  entries[0] = { ...entries[0], data: Buffer.from(JSON.stringify(update(manifest))) };
  return packSnapshot(entries, PASSPHRASE);
}

test('a real work-limited backup retains a pathless global omission in its v1 manifest', async (t) => {
  const source = await makeCaptureProfile(t, 'work-limit-archive-source');
  const skills = join(source.dshHome, 'skills');
  await mkdir(skills);
  await writeFile(join(source.dshHome, 'AGENTS.md'), 'verified instruction\n');
  for (const name of ['unvisited-alpha.md', 'unvisited-beta.md', 'unvisited-gamma.md']) {
    await writeFile(join(skills, name), 'unvisited portable contents\n');
  }
  const captureOptions = { ...source.captureOptions, limits: { maxVisitedEntries: 2 } };
  const captured = await captureSnapshot({ ...captureOptions, dshVersion: DSH_VERSION });
  assert.ok(captured.omissions.some(({ category, scope, reason }) => (
    category === 'skill' && scope === 'dsh-home' && reason === 'work-limit'
  )));

  const { service } = await makeBackupService(t);
  const version = await service.captureAndBackup(captureOptions);
  const bytes = await readFile(version.path);
  const entries = unpackSnapshot(bytes, PASSPHRASE);
  const manifest = manifestOf(entries);
  assert.equal(manifest.schema, 'dshsync/snapshot@1');
  assert.deepEqual(manifest.omissions, [partial]);
  assert.equal(manifest.backupCoverage, 1);
  assert.equal(manifest.stats.omissionCount, 1);
  assert.equal(version.fileCount, 1);
  const portable = await snapshotFromEntries(entries);
  assert.deepEqual(portable.omissions, [partial]);
  assert.deepEqual((await service.openVersion(version.id)).snapshot.omissions, [partial]);
  const imported = await validateBackupImport(bytes, { passphrase: PASSPHRASE, dshVersion: DSH_VERSION });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal(imported.preview.formatVersion, 1);
  assert.equal(imported.preview.snapshot.backupCoverage, 1);
  assert.deepEqual(imported.preview.snapshot.omissions, [partial]);
});

test('an authenticated v2 download uses the same pathless projection for a work limit', async () => {
  const snapshot = makeSnapshot();
  const raw = { category: 'skill', scope: 'dsh-home', path: 'fixture-private-name', reason: 'work-limit' };
  const replica = captureReplica({ items: snapshot.items, blobs: snapshot.blobs, deviceId: 'device-fixture', categories });
  const codec = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema: SNAPSHOT_SCHEMA });
  const entries = await codec.encode({
    items: snapshot.items, source: snapshot.source, categories, replica, omissions: [raw],
    publication: { vaultId: 'fixture-vault', deviceId: 'device-fixture', parentRevision: null },
  });
  assert.deepEqual(manifestOf(entries).omissions, [partial]);
  const downloaded = packSnapshot(entries, PASSPHRASE);
  const imported = await validateBackupImport(downloaded, { passphrase: PASSPHRASE, dshVersion: DSH_VERSION });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal(imported.preview.formatVersion, 2);
  assert.deepEqual(imported.preview.snapshot.categories, categories);
  assert.deepEqual(imported.preview.snapshot.omissions, [partial]);
});

test('coverage metadata must use the supported version and pathless global work-limit shape', async (t) => {
  const variants = {
    'false evidence': { backupCoverage: false },
    'unknown version': { backupCoverage: 2 },
    'string version': { backupCoverage: '1' },
    'missing omission list': { backupCoverage: 1, omissions: undefined },
    'invalid scope': { backupCoverage: 1, omissions: [{ ...partial, category: 'skill', scope: 'dsh-home' }] },
    'unexpected path': { backupCoverage: 1, omissions: [{ ...partial, path: 'fixture-private-name' }] },
  };
  for (const [name, patch] of Object.entries(variants)) {
    await t.test(name, async () => {
      const snapshot = makeSnapshot();
      const bytes = encodePortableManifest(snapshot, (manifest) => ({
        ...manifest,
        ...patch,
        stats: { ...manifest.stats, omissionCount: patch.omissions?.length ?? 0 },
      }));
      const checked = await validateBackupImport(bytes, { passphrase: PASSPHRASE, dshVersion: DSH_VERSION });
      assert.equal(checked.code, 'MALFORMED_ARCHIVE');
      assert.deepEqual(checked.issues.map(({ code }) => code), ['INVALID_METADATA']);
    });
  }
});
