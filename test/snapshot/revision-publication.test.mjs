import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyReplica } from '../../src/plan/replica.mjs';
import { snapshotEntries, snapshotFromEntries, SNAPSHOT_SCHEMA } from '../../src/snapshot/index.mjs';
import { createSnapshotDocumentCodec, decodeSyncArchive } from '../../src/sync/documents.mjs';
import { packSnapshot, unpackSnapshot } from '../../src/vault/index.mjs';

const codec = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema: SNAPSHOT_SCHEMA });
const source = { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'darwin', profile: 'desktop' };
const passphrase = 'publication fixture shared between both spaces';
const replica = emptyReplica();
const publication = { vaultId: 'fixture-vault-one', deviceId: 'fixture-device-one', parentRevision: null };
const v2 = { source, items: [], categories: ['instruction'], replica };
const invalidPublication = { code: 'snapshot-invalid', details: { reason: 'INVALID_PUBLICATION' } };

function jsonEntry(path, value) {
  return { path, mode: 0o644, data: Buffer.from(JSON.stringify(value)) };
}

function v1Entries() {
  return snapshotEntries({ source, items: [], blobs: new Map() });
}

test('overwriting dshsync.seal with the same key preserves the publication space and parent inside each seal', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dshsync-publication-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'dshsync.seal');

  async function replace(value) {
    const encoded = await codec.encode({ ...v2, publication: value });
    assert.deepEqual(encoded.map(({ path }) => path).sort(), ['replica.json', 'snapshot.json']);
    await writeFile(path, packSnapshot(encoded, passphrase), { mode: 0o600 });
    const bytes = await readFile(path);
    assert.equal(bytes.includes(value.vaultId), false);
    const entries = unpackSnapshot(bytes, passphrase);
    assert.deepEqual((await codec.decode(entries)).snapshot.publication, value);
    const snapshot = await decodeSyncArchive(entries);
    assert.deepEqual(snapshot.publication, value);
    return { bytes, snapshot };
  }

  const first = await replace(publication);
  const nextPublication = {
    ...publication,
    deviceId: 'fixture-device-two',
    parentRevision: createHash('sha256').update(first.bytes).digest('hex'),
  };
  const next = await replace(nextPublication);
  const other = await replace({ ...publication, vaultId: 'fixture-vault-two' });
  assert.notEqual(next.snapshot.publication.vaultId, other.snapshot.publication.vaultId);
  assert.equal(other.snapshot.publication.parentRevision, null);
  assert.deepEqual(await readdir(directory), ['dshsync.seal']);
});

test('a v2 archive may omit publication metadata for file import', async () => {
  const entries = await codec.encode(v2);
  const snapshot = await decodeSyncArchive(unpackSnapshot(packSnapshot(entries, passphrase), passphrase));
  assert.equal(Object.hasOwn(snapshot, 'publication'), false);
  assert.deepEqual(snapshot.categories, ['instruction']);
  assert.deepEqual(snapshot.items, []);
});

test('the publication has exactly the three supported fields in both directions', async (t) => {
  const cases = {
    'null publication': null,
    'array publication': [publication],
    'extra field': { ...publication, extra: true },
    'implicit parent': { vaultId: publication.vaultId, deviceId: publication.deviceId },
    'short vault id': { ...publication, vaultId: 'ab' },
    'invalid device id': { ...publication, deviceId: '../fixture' },
    'non-string device id': { ...publication, deviceId: 42 },
    'vault id over the WebDAV bound': { ...publication, vaultId: 'v'.repeat(65) },
    'wrong parent type': { ...publication, parentRevision: 42 },
    'short parent': { ...publication, parentRevision: 'a'.repeat(63) },
    'prefixed parent': { ...publication, parentRevision: `sha256:${'a'.repeat(64)}` },
    'uppercase parent': { ...publication, parentRevision: 'F'.repeat(64) },
    'non-hex parent': { ...publication, parentRevision: 'g'.repeat(64) },
  };
  for (const [name, value] of Object.entries(cases)) {
    await t.test(name, async () => {
      await assert.rejects(() => codec.encode({ ...v2, publication: value }), invalidPublication);
      const entries = [...v1Entries(), jsonEntry('replica.json', {
        formatVersion: 2, categories: ['instruction'], replica, publication: value,
      })];
      await assert.rejects(() => decodeSyncArchive(entries), invalidPublication);
    });
  }
});

test('publication metadata requires the v2 encode input', async () => {
  const readBlob = () => assert.fail('archive is empty');
  await assert.rejects(() => codec.encode({ items: [], source, readBlob, publication }), invalidPublication);
  await assert.rejects(() => codec.encode({ items: [], source: { ...source, publication }, readBlob }), invalidPublication);
});

test('a legacy portable manifest cannot assert the encrypted publication identity', async () => {
  const [entry] = v1Entries();
  const portable = JSON.parse(entry.data.toString('utf8'));
  for (const manifest of [
    { ...portable, publication },
    { ...portable, source: { ...portable.source, publication } },
  ]) {
    const entries = [jsonEntry('snapshot.json', manifest)];
    await assert.rejects(
      () => decodeSyncArchive(unpackSnapshot(packSnapshot(entries, passphrase), passphrase)),
      invalidPublication,
    );
  }

  const entries = [entry, jsonEntry('replica.json', { formatVersion: 1, publication })];
  await assert.rejects(() => codec.decode(entries), {
    code: 'snapshot-invalid', details: { reason: 'INVALID_REPLICA_MANIFEST' },
  });
});
