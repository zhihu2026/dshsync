import test from 'node:test';
import assert from 'node:assert/strict';
import { captureReplica, emptyReplica, materializeReplica, mergeReplicas } from '../../src/plan/replica.mjs';
import { itemFingerprint, sha256Digest, snapshotEntries, snapshotFromEntries, SNAPSHOT_SCHEMA } from '../../src/snapshot/index.mjs';
import { createSnapshotDocumentCodec, decodeSyncArchive } from '../../src/sync/documents.mjs';
import { packSnapshot, unpackSnapshot, ZIP_LIMITS } from '../../src/vault/index.mjs';

const codec = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema: SNAPSHOT_SCHEMA });
const source = { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'darwin', profile: 'desktop' };
const passphrase = 'isolated revision fixture passphrase';

function portableArchive(items = [], blobs = new Map()) {
  return snapshotEntries({ schema: SNAPSHOT_SCHEMA, source, items, omissions: [], blobs });
}

function replicaEntry(manifest) {
  return { path: 'replica.json', data: Buffer.from(JSON.stringify(manifest)), mode: 0o644 };
}

test('the public decoder reads a sealed M4 snapshot with no recorded coverage', async () => {
  const bytes = Buffer.from('legacy instruction\n');
  const contentDigest = sha256Digest(bytes);
  const value = { root: 'dsh-home', path: 'AGENTS.md', mode: 0o755, contentDigest };
  const item = {
    key: 'file:instruction/dsh-home/AGENTS.md', kind: 'file', category: 'instruction',
    value, fingerprint: itemFingerprint('file', value), ref: `blob:${contentDigest}`,
  };
  const legacy = portableArchive([item], new Map([[contentDigest, bytes]]));
  const sealed = packSnapshot(legacy, passphrase);
  const entries = unpackSnapshot(sealed, passphrase);

  const snapshot = await decodeSyncArchive(entries);
  assert.deepEqual(snapshot.items, [item]);
  assert.deepEqual(snapshot.blobs.get(contentDigest), bytes);
  assert.deepEqual(snapshot.source, source);
  assert.equal(snapshot.replica, undefined);
  assert.equal(snapshot.categories, undefined);
  assert.deepEqual(await codec.decode(entries), { items: [item], snapshot });
});

test('encoding explicit coverage requires a ledger', async () => {
  await assert.rejects(
    () => codec.encode({ items: [], categories: [], source, readBlob: () => assert.fail('no files') }),
    { code: 'snapshot-invalid' },
  );
});

test('malformed replica metadata fails closed at the revision boundary', async (t) => {
  const header = { formatVersion: 2, replica: {}, categories: ['instruction'] };
  const cases = {
    'unknown version': [{ ...header, formatVersion: 3 }, 'INVALID_REPLICA_MANIFEST'],
    'string version': [{ ...header, formatVersion: '2' }, 'INVALID_REPLICA_MANIFEST'],
    'unknown manifest field': [{ ...header, extra: [] }, 'INVALID_REPLICA_MANIFEST'],
    'missing coverage': [{ formatVersion: 2, replica: {} }, 'INVALID_REPLICA_MANIFEST'],
    'null coverage': [{ ...header, categories: null }, 'INVALID_REPLICA_COVERAGE'],
    'unknown category': [{ ...header, categories: ['profile'] }, 'INVALID_REPLICA_COVERAGE'],
    'repeated category': [{ ...header, categories: ['skill', 'skill'] }, 'INVALID_REPLICA_COVERAGE'],
    'null ledger': [{ ...header, replica: null }, 'INVALID_REPLICA_MANIFEST'],
  };
  for (const [name, [manifest, reason]] of Object.entries(cases)) {
    await t.test(name, async () => {
      await assert.rejects(
        () => codec.decode([...portableArchive(), replicaEntry(manifest)]),
        { code: 'snapshot-invalid', details: { reason } },
      );
    });
  }
});

test('a duplicate replica entry cannot conceal a second ledger', async () => {
  const entry = replicaEntry({ formatVersion: 2, replica: {}, categories: [] });
  await assert.rejects(
    () => codec.decode([...portableArchive(), entry, entry]),
    { code: 'snapshot-invalid', details: { reason: 'DUPLICATE_ENTRY' } },
  );
});

test('replica.json must be a normal UTF-8 JSON file with mode 0644', async (t) => {
  const entry = replicaEntry({ formatVersion: 2, replica: {}, categories: [] });
  const invalidUtf8 = Buffer.concat([Buffer.from('{"description":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  const cases = {
    executable: { ...entry, mode: 0o755 },
    directory: { ...entry, type: 'directory' },
    'malformed JSON': { ...entry, data: Buffer.from('{') },
    'invalid UTF-8': { ...entry, data: invalidUtf8 },
  };
  for (const [name, invalid] of Object.entries(cases)) {
    await t.test(name, async () => {
      await assert.rejects(
        () => codec.decode([...portableArchive(), invalid]),
        { code: 'snapshot-invalid', details: { reason: 'INVALID_REPLICA_MANIFEST' } },
      );
    });
  }
});

test('an oversized replica entry is rejected before its JSON is read', async () => {
  const entry = { path: 'replica.json', data: Buffer.alloc(ZIP_LIMITS.maxEntryBytes + 1), mode: 0o644 };
  await assert.rejects(
    () => codec.decode([...portableArchive(), entry]),
    { code: 'snapshot-too-large', details: { reason: 'ENTRY_TOO_LARGE' } },
  );
});

test('a sealed archive directory cannot stand in for an empty portable file', async () => {
  const contentDigest = sha256Digest(Buffer.alloc(0));
  const value = { root: 'agents-home', path: 'AGENTS.md', mode: 0o755, contentDigest };
  const item = {
    key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction',
    value, fingerprint: itemFingerprint('file', value), ref: `blob:${contentDigest}`,
  };
  const [manifest, file] = portableArchive([item], new Map([[contentDigest, Buffer.alloc(0)]]));
  const sealed = packSnapshot([manifest, { ...file, type: 'directory' }], passphrase);
  await assert.rejects(() => codec.decode(unpackSnapshot(sealed, passphrase)), { code: 'INVALID_ARCHIVE' });
});

function fileFixture(category, root, path, bytes, mode = 0o644) {
  const contentDigest = sha256Digest(bytes);
  const value = { root, path, mode, contentDigest };
  return {
    key: `file:${category}/${root}/${path}`, kind: 'file', category,
    value, fingerprint: itemFingerprint('file', value), ref: `blob:${contentDigest}`,
  };
}

function observed(itemsAndBytes) {
  return {
    items: itemsAndBytes.map(([item]) => item),
    blobs: new Map(itemsAndBytes.map(([item, bytes]) => [item.value.contentDigest, bytes])),
  };
}

test('a v2 seal carries both the portable snapshot and all concurrent versions', async () => {
  const early = Buffer.from([0xff, 0x02]);
  const late = Buffer.from([0xfe, 0x03]);
  const path = 'AGENTS.md';
  const first = fileFixture('instruction', 'dsh-home', path, early, 0o644);
  const second = fileFixture('instruction', 'dsh-home', path, late, 0o755);
  const categories = ['instruction'];
  const original = Buffer.from('base instruction\n');
  const base = captureReplica({
    base: emptyReplica(), previous: null, deviceId: 'seed-revision', categories,
    ...observed([[fileFixture('instruction', 'dsh-home', path, original), original]]),
  });
  const left = captureReplica({
    base, previous: null, deviceId: 'device-alpha', categories,
    ...observed([[first, early]]), editTimes: { [first.key]: 100 },
  });
  const right = captureReplica({
    base, previous: null, deviceId: 'device-beta', categories,
    ...observed([[second, late]]), editTimes: { [second.key]: 200 },
  });
  const replica = mergeReplicas(left, right);
  const entries = await codec.encode({ items: [second], source, replica, categories });
  const sealedEntries = unpackSnapshot(packSnapshot(entries, passphrase), passphrase);
  assert.deepEqual(sealedEntries.map((entry) => entry.path).sort(), [
    'files/instruction/dsh-home/AGENTS.md', 'replica.json', 'snapshot.json',
  ]);
  const manifest = JSON.parse(sealedEntries.find((entry) => entry.path === 'replica.json').data.toString('utf8'));
  assert.equal(manifest.formatVersion, 2);
  assert.deepEqual(manifest.categories, ['instruction']);
  const portable = await snapshotFromEntries(sealedEntries.filter((entry) => entry.path !== 'replica.json'));
  assert.deepEqual(portable.items, [second]);

  const snapshot = await decodeSyncArchive(sealedEntries);
  assert.deepEqual(snapshot.items, [second]);
  assert.deepEqual(snapshot.blobs.get(second.value.contentDigest), late);
  assert.deepEqual(snapshot.replica, JSON.parse(JSON.stringify(replica)));
  assert.ok(JSON.stringify(snapshot.replica).includes(first.value.contentDigest));
  assert.deepEqual(snapshot.categories, ['instruction']);
  assert.deepEqual(await codec.decode(sealedEntries), { items: [second], snapshot });
  assert.deepEqual(materializeReplica(snapshot.replica).items, [second]);

  const incomplete = structuredClone(manifest);
  delete incomplete.replica.blobs[first.value.contentDigest];
  await assert.rejects(() => decodeSyncArchive([
    ...sealedEntries.filter((entry) => entry.path !== 'replica.json'), replicaEntry(incomplete),
  ]), { code: 'snapshot-invalid', details: { reason: 'INVALID_REPLICA' } });
});

test('empty revision coverage is explicit and omission uncertainty survives round-trip', async () => {
  const knownOmission = { category: 'skill', scope: 'dsh-home', path: 'alpha', reason: 'root-unreadable' };
  const excludedOmission = { category: 'instruction', scope: 'dsh-home', reason: 'root-unreadable' };
  const unknownOmission = { subject: 'unknown-fixture', path: '/private/fixture' };
  const entries = await codec.encode({
    items: [], source, replica: emptyReplica(), categories: ['skill'],
    omissions: [knownOmission, excludedOmission, unknownOmission],
  });
  const snapshot = await decodeSyncArchive(entries);
  assert.deepEqual(snapshot.items, []);
  assert.deepEqual(snapshot.categories, ['skill']);
  assert.deepEqual(snapshot.omissions, [knownOmission, { category: 'global', scope: '$', reason: 'coverage-unavailable' }]);
  assert.equal(entries.find((entry) => entry.path === 'snapshot.json').data.includes('/private/fixture'), false);

  const empty = await decodeSyncArchive(await codec.encode({
    items: [], source, replica: emptyReplica(), categories: [],
  }));
  assert.deepEqual(empty.categories, []);
  assert.deepEqual(empty.omissions, []);
});

test('a scoped edit preserves previously covered disabled categories and their contents', async () => {
  const categories = ['instruction', 'plugin', 'skill'];
  const instruction = Buffer.from('remote instruction that must stay\n');
  const localInstruction = Buffer.from('device-local disabled category edit\n');
  const baseSkill = Buffer.from('old skill\n');
  const newSkill = Buffer.from('updated skill\n');
  const remote = fileFixture('instruction', 'agents-home', 'AGENTS.md', instruction);
  const disabled = fileFixture('instruction', 'agents-home', 'AGENTS.md', localInstruction);
  const first = fileFixture('skill', 'dsh-home', 'alpha.md', baseSkill);
  const second = fileFixture('skill', 'dsh-home', 'alpha.md', newSkill);
  const initial = observed([[remote, instruction], [first, baseSkill]]);
  const base = captureReplica({ base: emptyReplica(), previous: null, deviceId: 'device-alpha', categories, ...initial });
  const previous = await decodeSyncArchive(await codec.encode({
    items: initial.items, source, replica: base, categories: ['skill', 'plugin', 'instruction'],
  }));
  const replica = captureReplica({
    base: previous.replica, previous: null, deviceId: 'device-beta', categories: ['skill'],
    ...observed([[disabled, localInstruction], [second, newSkill]]),
  });
  const encoded = await codec.encode({
    items: materializeReplica(replica).items, previous, source, replica, categories: ['skill'],
  });
  const snapshot = await decodeSyncArchive(encoded);
  assert.deepEqual(snapshot.categories, categories);
  assert.deepEqual(snapshot.items, [remote, second]);
  assert.deepEqual(snapshot.blobs.get(remote.value.contentDigest), instruction);
  assert.deepEqual(snapshot.blobs.get(second.value.contentDigest), newSkill);
  assert.equal(snapshot.blobs.has(disabled.value.contentDigest), false);
});

test('v2 rejects a valid portable snapshot whose live data disagrees with the ledger', async () => {
  const bytes = Buffer.from('agreed value\n');
  const otherBytes = Buffer.from('other value\n');
  const item = fileFixture('skill', 'dsh-home', 'alpha.md', bytes);
  const other = fileFixture('skill', 'dsh-home', 'alpha.md', otherBytes);
  const categories = ['skill'];
  const replica = captureReplica({
    base: emptyReplica(), previous: null, deviceId: 'device-alpha', categories, ...observed([[item, bytes]]),
  });
  const mismatch = { code: 'snapshot-invalid', details: { reason: 'REPLICA_SNAPSHOT_MISMATCH' } };
  await assert.rejects(() => codec.encode({ items: [other], source, replica, categories }), mismatch);
  await assert.rejects(
    () => codec.decode([...portableArchive([other], new Map([[other.value.contentDigest, otherBytes]])),
      replicaEntry({ formatVersion: 2, categories, replica })]),
    mismatch,
  );
});

test('coverage excludes unknown categories and v2 still rejects extra portable entries', async () => {
  const bytes = Buffer.from('skill\n');
  const item = fileFixture('skill', 'dsh-home', 'alpha.md', bytes);
  const observation = observed([[item, bytes]]);
  const replica = captureReplica({
    base: emptyReplica(), previous: null, deviceId: 'device-alpha', categories: ['skill'], ...observation,
  });
  const portable = portableArchive(observation.items, observation.blobs);
  await assert.rejects(
    () => codec.decode([...portable, replicaEntry({ formatVersion: 2, categories: ['instruction'], replica })]),
    { code: 'snapshot-invalid', details: { reason: 'INVALID_REPLICA_COVERAGE' } },
  );
  const extra = { path: 'unexpected.bin', data: Buffer.from('payload'), mode: 0o644 };
  await assert.rejects(
    () => codec.decode([...portable, replicaEntry({ formatVersion: 2, categories: ['skill'], replica }), extra]),
    { code: 'UNEXPECTED_ENTRY' },
  );
});

test('an explicitly invalid omissions field cannot be read as verified-empty', async () => {
  const [entry] = portableArchive();
  const manifest = JSON.parse(entry.data.toString('utf8'));
  const invalid = [{ ...entry, data: Buffer.from(JSON.stringify({ ...manifest, omissions: null })) }];
  await assert.rejects(() => codec.decode(invalid), { code: 'INVALID_MANIFEST' });
});

test('v2 coverage must include the categories of retained deletion records', async () => {
  const bytes = Buffer.from('deleted instruction\n');
  const item = fileFixture('instruction', 'dsh-home', 'AGENTS.md', bytes);
  const categories = ['instruction'];
  const base = captureReplica({
    base: emptyReplica(), previous: null, deviceId: 'device-alpha', categories, ...observed([[item, bytes]]),
  });
  const replica = captureReplica({
    base, previous: null, deviceId: 'device-alpha', categories, items: [], blobs: new Map(),
  });
  const entries = [...portableArchive(), replicaEntry({ formatVersion: 2, categories: ['skill'], replica })];
  await assert.rejects(() => codec.decode(entries), {
    code: 'snapshot-invalid', details: { reason: 'INVALID_REPLICA_COVERAGE' },
  });
  const snapshot = await decodeSyncArchive(await codec.encode({ items: [], source, replica, categories }));
  assert.deepEqual(snapshot.items, []);
  assert.deepEqual(snapshot.categories, ['instruction']);
});

test('encoding a scoped change refuses to drop a previously covered disabled item', async () => {
  const bytes = Buffer.from('published instruction\n');
  const item = fileFixture('instruction', 'dsh-home', 'AGENTS.md', bytes);
  const categories = ['instruction', 'skill'];
  const base = captureReplica({
    base: emptyReplica(), previous: null, deviceId: 'device-alpha', categories, ...observed([[item, bytes]]),
  });
  const previous = await decodeSyncArchive(await codec.encode({ items: [item], source, replica: base, categories }));
  await assert.rejects(
    () => codec.encode({ items: [], previous, source, replica: emptyReplica(), categories: ['skill'] }),
    { code: 'snapshot-invalid', details: { reason: 'REPLICA_SNAPSHOT_MISMATCH' } },
  );
});

test('encoding a scoped change preserves a disabled category’s deletion history', async () => {
  const bytes = Buffer.from('formerly published instruction\n');
  const item = fileFixture('instruction', 'dsh-home', 'AGENTS.md', bytes);
  const categories = ['instruction', 'skill'];
  const base = captureReplica({
    base: emptyReplica(), previous: null, deviceId: 'device-alpha', categories, ...observed([[item, bytes]]),
  });
  const deleted = captureReplica({ base, deviceId: 'device-alpha', categories, items: [], blobs: new Map() });
  const previous = await decodeSyncArchive(await codec.encode({ items: [], source, replica: deleted, categories }));
  await assert.rejects(
    () => codec.encode({ items: [], previous, source, replica: emptyReplica(), categories: ['skill'] }),
    { code: 'snapshot-invalid', details: { reason: 'REPLICA_SNAPSHOT_MISMATCH' } },
  );
});

test('a scoped observation preserves disabled categories’ recorded omissions', async () => {
  const replica = emptyReplica();
  const omitted = { category: 'instruction', scope: 'dsh-home', path: 'AGENTS.md', reason: 'broken-symlink' };
  const previous = await decodeSyncArchive(await codec.encode({
    items: [], source, replica, categories: ['instruction', 'skill'], omissions: [omitted],
  }));
  const encoded = await codec.encode({ items: [], previous, replica, categories: ['skill'], omissions: [] });
  const snapshot = await decodeSyncArchive(encoded);
  assert.deepEqual(snapshot.categories, ['instruction', 'skill']);
  assert.deepEqual(snapshot.omissions, [omitted]);
});
