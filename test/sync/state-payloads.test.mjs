import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { captureReplica, materializeReplica, mergeReplicas } from '../../src/plan/replica.mjs';
import { itemFingerprint, sha256Digest } from '../../src/snapshot/canonical.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createFileStateStore, createInitialState, normalizeState, STATE_MAX_BYTES } from '../../src/sync/state.mjs';
import { createVaultStore, createWebDavTransport } from '../../src/vault/webdav.mjs';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';
import { DOCUMENTS_PORT, PLAN_PORT, SNAPSHOT_PORT } from './helpers/world.mjs';

const categories = ['skill'];
const deviceId = 'device-payloads';
const vaultId = 'vault-payloads';
const dshVersion = '0.2.2-rc.5';
const passphrase = 'isolated state payload fixture seal passphrase';
const source = { kind: 'dsh-desktop', dshVersion, os: 'darwin', profile: 'payload-fixture' };
const limits = { maxManifestBytes: 24 * 1024 };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const payloadDirectory = (directory) => join(directory, '.coordinator-payloads');
const blobFile = (directory, digest) => join(payloadDirectory(directory), `${digest.replace(/^sha256:/, '')}.bin`);

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dshsync-state-payloads-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function file(path, bytes) {
  const value = { root: 'agents-home', path, mode: 0o644, contentDigest: sha256Digest(bytes) };
  return {
    bytes,
    item: {
      key: `file:skill/agents-home/${path}`, kind: 'file', category: 'skill', value,
      fingerprint: itemFingerprint('file', value), ref: `blob:${value.contentDigest}`,
    },
  };
}

function capture(device, files, base) {
  return captureReplica({ base, deviceId: device, categories, items: files.map(({ item }) => item),
    blobs: new Map(files.map(({ item, bytes }) => [item.value.contentDigest, bytes])) });
}

function threeCandidates(size = 32 * 1024, fileCount = 1) {
  const makeFiles = (fill) => Array.from({ length: fileCount }, (_, index) => (
    file(`shared-${index}.md`, Buffer.alloc(size, fill + index))
  ));
  const seed = capture('seed', makeFiles(0));
  const a = capture('alpha', makeFiles(1), seed);
  const b = capture('beta', makeFiles(20), seed);
  const c = capture('gamma', makeFiles(40), seed);
  return mergeReplicas(mergeReplicas(a, b), c);
}

async function archive(replica, parentRevision = null) {
  const entries = await DOCUMENTS_PORT.encode({ ...materializeReplica(replica), replica, categories, source,
    publication: { vaultId, deviceId, parentRevision } });
  const bytes = await SNAPSHOT_PORT.pack(entries, passphrase);
  return { bytes, revision: hash(bytes), seal: bytes.toString('base64') };
}

function coordinatorState(base, pending, original, target) {
  const { revision } = original;
  return normalizeState({ ...createInitialState({ deviceId }), vaultId,
    replicaSync: {
      vaultId, connectionId: null, deviceId, adopted: { skill: revision }, bases: { [revision]: base },
      pending: { skill: pending }, pendingBases: { skill: revision },
      appliedRevision: revision, remoteRevision: revision, legacyRevision: null, installFailure: null,
      lastVerifiedSeal: { revision, seal: original.seal },
    },
    operation: {
      id: 'op-payloads', kind: 'apply', phase: 'remote-pending', vaultId, deviceId,
      localActions: [], approvedSnapshotDigest: 'before-image', expectedAfterSnapshotDigest: 'after-image',
      target: { revisionId: target.revision, sealedDigest: target.revision, seal: target.seal },
      remoteBefore: { revision, rawDigest: revision },
      replicaAdoption: { replica: pending, categories, legacy: false },
      replicaDispatch: 'pending', requestedCategories: categories,
    },
  });
}

async function fixture(size, fileCount) {
  const base = threeCandidates(size, fileCount);
  const small = file('small.md', Buffer.from('small edit'));
  const live = materializeReplica(base);
  const pending = capture(deviceId, [...live.items.map((item) => ({ item, bytes: live.blobs.get(item.value.contentDigest) })), small], base);
  const original = await archive(base);
  const target = await archive(pending, original.revision);
  return { base, pending, original, target, state: coordinatorState(base, pending, original, target), small };
}

test('a compact state keeps three candidates and two seals under the manifest limit without copying an old blob', async (t) => {
  const directory = await temporaryDirectory(t);
  const { base, original, target, state, small } = await fixture();
  const legacySize = Buffer.byteLength(JSON.stringify(state, null, 2));
  assert.ok(legacySize > limits.maxManifestBytes * 8, 'the inline format cannot fit in this manifest');
  const store = await createFileStateStore({ directory, limits });
  assert.deepEqual(await store.write(state), state);
  assert.ok((await stat(store.file)).size < limits.maxManifestBytes);
  assert.deepEqual(await store.read(), state);
  const files = await readdir(payloadDirectory(directory));
  assert.equal(files.filter((name) => name.endsWith('.bin')).length, 6);
  const oldBlob = blobFile(directory, Object.keys(base.blobs)[0]);
  const oldIdentity = await stat(oldBlob, { bigint: true });

  const next = await store.read();
  next.lastResult = { status: 'waiting-for-retry' };
  await store.write(next);
  assert.deepEqual(await readdir(payloadDirectory(directory)), files);
  assert.equal((await stat(oldBlob, { bigint: true })).ino, oldIdentity.ino);
  assert.equal((await stat(oldBlob, { bigint: true })).mtimeNs, oldIdentity.mtimeNs);
  const reopened = await createFileStateStore({ directory, limits });
  const restored = await reopened.read();
  assert.deepEqual(restored, next);
  assert.equal(restored.operation.target.seal, target.seal);
  assert.equal(restored.replicaSync.lastVerifiedSeal.seal, original.seal);
  assert.ok(restored.operation.replicaAdoption.replica.blobs[small.item.value.contentDigest]);
  restored.operation.replicaAdoption.replica.generations.length = 0;
  assert.deepEqual(await reopened.read(), next, 'caller mutation cannot change cached data or retained proofs');
});

test('a previously inlined v1 coordinator state migrates on write without changing its hydrated values', async (t) => {
  const directory = await temporaryDirectory(t);
  const { state } = await fixture();
  const store = await createFileStateStore({ directory });
  const inline = `${JSON.stringify(state, null, 2)}\n`;
  await writeFile(store.file, inline, { mode: 0o600 });
  assert.deepEqual(await store.read(), state);
  assert.equal(await readFile(store.file, 'utf8'), inline, 'a read does not rewrite legacy state');
  await store.write(state);
  assert.ok((await stat(store.file)).size < limits.maxManifestBytes);
  assert.deepEqual(await (await createFileStateStore({ directory })).read(), state);
});

test('a warm reader refuses missing, replaced and symlinked payloads', async (t) => {
  const { state, target } = await fixture();
  for (const reason of ['missing', 'same-size replacement', 'symlink']) {
    await t.test(reason, async (t) => {
      const directory = await temporaryDirectory(t);
      const store = await createFileStateStore({ directory, limits });
      await store.write(state);
      assert.deepEqual(await store.read(), state);
      const path = blobFile(directory, target.revision);
      const info = await stat(path);
      if (reason === 'same-size replacement') await writeFile(path, Buffer.alloc(info.size), { mode: 0o600 });
      else {
        await unlink(path);
        if (reason === 'symlink') {
          const other = join(directory, 'other.seal');
          await writeFile(other, target.bytes, { mode: 0o600 });
          await symlink(other, path);
        }
      }
      await assert.rejects(store.read(), { code: reason === 'missing' ? 'STATE_PAYLOAD_MISSING' : 'STATE_PAYLOAD_INVALID' });
      await assert.rejects((await createFileStateStore({ directory, limits })).read(), { code: reason === 'missing' ? 'STATE_PAYLOAD_MISSING' : 'STATE_PAYLOAD_INVALID' });
    });
  }
});

test('dropping a required payload pointer refuses the state instead of dropping its recovery proof', async (t) => {
  const directory = await temporaryDirectory(t);
  const { state } = await fixture();
  const store = await createFileStateStore({ directory, limits });
  await store.write(state);
  const manifest = JSON.parse(await readFile(store.file, 'utf8'));
  delete manifest.operation.target.seal;
  await writeFile(store.file, JSON.stringify(manifest), { mode: 0o600 });
  await assert.rejects(store.read(), { code: 'STATE_PAYLOAD_INVALID' });
});

test('a detached ledger cannot pass as an inline state if the payload index is lost', async (t) => {
  const directory = await temporaryDirectory(t);
  const { state } = await fixture();
  const store = await createFileStateStore({ directory, limits });
  await store.write({ ...state, operation: null, replicaSync: {
    ...state.replicaSync, pending: {}, pendingBases: {}, lastVerifiedSeal: null,
  } });
  const manifest = JSON.parse(await readFile(store.file, 'utf8'));
  delete manifest.coordinatorPayloads;
  await writeFile(store.file, JSON.stringify(manifest), { mode: 0o600 });
  await assert.rejects(store.read(), { code: 'STATE_PAYLOAD_INVALID' });
});

test('an over-limit write leaves the old manifest intact and cleanup preserves only live references', async (t) => {
  const directory = await temporaryDirectory(t);
  const { base, original, target, state } = await fixture();
  const store = await createFileStateStore({ directory, limits });
  await store.write(state);
  const manifest = await readFile(store.file, 'utf8');
  const before = await readdir(payloadDirectory(directory));
  const unrelated = join(payloadDirectory(directory), 'unrelated');
  await writeFile(unrelated, 'untouched');
  const interrupted = Buffer.from('payload staged before an interrupted index switch');
  const orphan = blobFile(directory, hash(interrupted));
  await writeFile(orphan, interrupted, { mode: 0o600 });
  const replacement = await archive(state.replicaSync.pending.skill, original.revision);
  const next = { ...state, operation: { ...state.operation,
    target: { revisionId: replacement.revision, sealedDigest: replacement.revision, seal: replacement.seal } },
  lastResult: { detail: 'x'.repeat(limits.maxManifestBytes) } };
  await assert.rejects(store.write(next), { code: 'STATE_TOO_LARGE' });
  await assert.rejects(stat(orphan), { code: 'ENOENT' });
  assert.equal(await readFile(store.file, 'utf8'), manifest);
  assert.deepEqual(await store.read(), state);
  assert.deepEqual((await readdir(payloadDirectory(directory))).filter((name) => name !== 'unrelated'), before);

  await store.write({ ...state, operation: null, replicaSync: { ...state.replicaSync, pending: {}, pendingBases: {} } });
  await assert.rejects(stat(blobFile(directory, target.revision)), { code: 'ENOENT' });
  await stat(blobFile(directory, original.revision));
  for (const digest of Object.keys(base.blobs)) await stat(blobFile(directory, digest));
  assert.equal(await readFile(unrelated, 'utf8'), 'untouched');
});

test('a small edit after a three-device merge recovers its lost WebDAV acknowledgement with a reopened state store', async (t) => {
  const directory = await temporaryDirectory(t);
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const store = createVaultStore({ transport: createWebDavTransport({ baseUrl: server.url }), vaultId, deviceId, formatVersion: 2,
    writeStrategy: 'etag', async inspectPublication(bytes) {
      return (await DOCUMENTS_PORT.decode(await SNAPSHOT_PORT.unpack(bytes, passphrase))).snapshot.publication;
    } });
  const original = await archive(threeCandidates());
  assert.equal((await store.publish({ sealedBytes: original.bytes })).status, 'applied');
  const local = createFakeDesktop({ dshVersion, committedProof: true });
  const stateStore = await createFileStateStore({ directory, limits });
  await stateStore.write({ ...createInitialState({ deviceId }), vaultId, settings: { mode: 'bidirectional', categories } });
  const engineWith = (state) => createSyncEngine({ plan: PLAN_PORT, store, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT,
    desktop: local, stateStore: state, vaultId, deviceId, dshVersion, passphraseProvider: async () => passphrase });
  const engine = engineWith(stateStore);
  const preview = await engine.preview();
  assert.equal(preview.confirmation?.requiredInput, 'confirmFirstPull', JSON.stringify(preview));
  assert.equal((await engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true })).status, 'applied');

  const { item, bytes } = file('after.md', Buffer.from('small edit after adoption'));
  local.setItem(item, bytes);
  const publish = store.publish;
  store.publish = async (...args) => {
    assert.equal((await publish(...args)).status, 'applied');
    throw Object.assign(new Error('fixture lost the already committed publish response'), { code: 'NETWORK' });
  };
  const waiting = await engine.syncNow();
  assert.equal(waiting.code, 'write-outcome-unknown', JSON.stringify(waiting));
  const persisted = await stateStore.read();
  assert.equal(persisted.operation.phase, 'remote-pending');
  assert.ok(Buffer.byteLength(JSON.stringify(persisted)) > limits.maxManifestBytes);
  assert.ok((await stat(stateStore.file)).size < limits.maxManifestBytes);
  assert.equal(hash(Buffer.from(persisted.operation.target.seal, 'base64')), persisted.operation.target.revisionId);
  const head = (await store.readHead()).head;
  store.publish = async () => assert.fail('recovery must not send another backup');
  const reopened = await createFileStateStore({ directory, limits });
  const recovered = await engineWith(reopened).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const settled = await reopened.read();
  assert.equal(settled.operation, null);
  assert.equal(settled.replicaSync.appliedRevision, head.revision);
  assert.equal((await store.readHead()).head.revision, head.revision);
});

test('the default file store retains proofs for two near-limit seals with 18 concurrent candidates', {
  skip: process.env.DSHSYNC_TEST_LARGE_STATE !== '1',
}, async (t) => {
  const directory = await temporaryDirectory(t);
  const mib = 1024 * 1024;
  const { base, original, target, state } = await fixture(2 * mib, 6);
  assert.equal(Object.keys(base.blobs).length, 18);
  const ledgers = [base, state.replicaSync.pending.skill, state.operation.replicaAdoption.replica];
  const inlineBytes = ledgers.reduce((total, replica) => (
    Object.values(replica.blobs).reduce((size, value) => size + value.length, total)
  ), original.seal.length + target.seal.length);
  assert.ok(inlineBytes > STATE_MAX_BYTES);

  const stateStore = await createFileStateStore({ directory });
  await stateStore.write(state);
  const manifestSize = (await stat(stateStore.file)).size;
  assert.ok(manifestSize < limits.maxManifestBytes);
  const reopened = await createFileStateStore({ directory });
  const restored = await reopened.read();
  const adopted = restored.replicaSync.bases[original.revision];
  assert.deepEqual(Object.keys(adopted.blobs).sort(), Object.keys(base.blobs).sort());
  assert.equal(hash(Buffer.from(restored.replicaSync.lastVerifiedSeal.seal, 'base64')), original.revision);
  assert.equal(hash(Buffer.from(restored.operation.target.seal, 'base64')), target.revision);
  assert.equal(Object.keys(restored.operation.replicaAdoption.replica.blobs).length, 19);
  let retainedBytes = 0;
  for (const name of await readdir(payloadDirectory(directory))) {
    retainedBytes += (await stat(join(payloadDirectory(directory), name))).size;
  }
  assert.ok(retainedBytes < 157 * mib);

  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const vault = createVaultStore({ transport, vaultId, deviceId, formatVersion: 2, async inspectPublication(bytes) {
    return (await DOCUMENTS_PORT.decode(await SNAPSHOT_PORT.unpack(bytes, passphrase))).snapshot.publication;
  } });
  for (const { bytes } of [original, target]) {
    assert.ok(bytes.length > 59 * mib && bytes.length <= transport.maxResponseBytes);
  }
  server.seedFile(vault.paths.backup, target.bytes);
  const { head, raw } = await vault.readHead();
  assert.equal(head.revision, target.revision);
  assert.equal(head.parent, original.revision);
  assert.equal(raw.length, target.bytes.length);
  t.diagnostic(`base seal ${original.bytes.length} B, target seal ${target.bytes.length} B, inline values ${inlineBytes} B, manifest ${manifestSize} B, retained payloads ${retainedBytes} B`);
});
