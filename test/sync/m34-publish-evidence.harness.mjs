import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { fileItem } from './helpers/items.mjs';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';

async function fixture(t, transport) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const localFile = join(roots['dsh-home'], 'AGENTS.md');
  const pullFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(localFile, 'local base\n');
  await writeFile(pullFile, 'shared base\n');
  const transaction = await createTransaction(files, { host: makeLiveHost(files), newId: () => 'approved-transaction' });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  const serverOptions = transport === 'lock'
    ? { lockDav: true, weakEtags: true, putReturnsEtag: true }
    : { weakEtags: false, putReturnsEtag: true };
  const world = await setupWorld(t, { desktopB: port, serverOptions });
  function engine(desktop = port, dshVersion = version, store = world.stores[B], stateStore = world.states[B]) {
    return createSyncEngine({
      plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
      store, peers: world.peerRegistries[B], stateStore, desktop,
      deviceId: B, vaultId: world.vaultId, dshVersion, passphraseProvider: async () => world.passphrase, now: world.clock,
    });
  }
  async function publish(text) {
    const prior = await world.readRemoteItems() ?? await port.capture();
    const { item, blob } = fileItem('instruction', 'agents-home', 'AGENTS.md', text);
    item.fingerprint = snapshot.itemFingerprint(item.kind, item.value);
    const blobs = new Map(prior.snapshot?.blobs ?? prior.blobs);
    blobs.set(item.value.contentDigest, blob);
    const result = await world.publishDirect({ items: [...prior.items.filter((old) => old.key !== item.key), item], blobs });
    assert.equal(result.status, 'applied');
    return result.head;
  }
  async function applyPull(target) {
    const preview = await target.preview();
    assert.match(preview.status, /^(ready|noop)$/);
    return target.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  }
  return { files, port, world, engine, publish, applyPull, localFile, pullFile };
}

function davWrites(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE', 'LOCK', 'UNLOCK']);
}

const headPath = (world) => `/dshsync/v1/${world.vaultId}/snapshots/head.json`;

/** A mixed plan whose conditional write is followed by a repair of the same revision. */
async function repairedPointer(f, expected) {
  const { world } = f;
  world.server.seedFile(headPath(world), Buffer.from('{"truncated":'));
  const repairStore = world.stores[A];
  const invalid = (await repairStore.readHead()).invalid;
  assert.ok(invalid);
  const attempt = repairStore.prepareHeadRepair({
    kind: 'invalid-head', invalid,
    newHead: { format: expected.head.format, revision: expected.revisionId, parent: null, deviceId: A, createdAt: world.clock().toISOString() },
  });
  assert.match((await repairStore.repairHead({ attempt })).status, /^(applied|exact-landed)$/);
  const repaired = await world.stores[B].readHead();
  assert.equal(repaired.head.revision, expected.head.revision);
  assert.notEqual(repaired.head.generation, expected.head.generation);
  return repaired;
}

for (const transport of ['etag', 'lock']) {
  test(`the ${transport} contract keeps the fence of an older refused record`, async (t) => {
    const f = await fixture(t, transport);
    const { port, world, engine, publish, applyPull, localFile, pullFile } = f;
    await publish('shared base\n');
    await world.engines[B].configure({ mode: 'bidirectional' });
    assert.match((await applyPull(world.engines[B])).status, /^(applied|noop)$/);
    const before = await world.stateOf(B);
    await writeFile(localFile, 'publish local edit\n');
    await publish('pull server edit\n');
    const actual = world.stores[B];
    let published = null;
    let writerCalls = 0;
    const store = {
      ...actual,
      async publish(options) {
        published = await actual.publish(options);
        assert.equal(published.status, 'applied');
        await repairedPointer(f, published);
        return published;
      },
    };
    const desktop = { ...port, async apply(request) { writerCalls += 1; return port.apply(request); } };
    const applied = await applyPull(engine(desktop, version, store));
    const initial = await world.stateOf(B);
    assert.ok(published);
    assert.equal(applied.status, 'unknown', JSON.stringify(applied));
    assert.equal(writerCalls, 0, 'no local write may run');
    assert.equal(initial.baseRevisionId, before.baseRevisionId);
    assert.deepEqual(initial.undo, before.undo);
    assert.ok(initial.operation, 'the record is kept');
    assert.equal(initial.operation.reason, 'head-representation-changed');
    assert.equal(initial.operation.committed, null);
    assert.equal(initial.operation.target.revisionId, published.revisionId);

    // An older record does not carry the identity of the successful write.
    delete initial.operation.publishIdentity;
    delete initial.operation.publishStrategy;
    await world.states[B].write(initial);

    const davBefore = davWrites(world);
    const recovered = await engine(desktop, version, actual).recover();
    const after = await world.stateOf(B);
    assert.equal(davWrites(world), davBefore, 'the recovery must not write to the server');
    assert.equal(writerCalls, 0, JSON.stringify({ recovered, writerCalls, base: after.baseRevisionId, undo: Boolean(after.undo) }));
    assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
    assert.equal(after.baseRevisionId, before.baseRevisionId);
    assert.deepEqual(after.undo, before.undo);
    assert.ok(after.operation, 'the record is still pending');
    assert.equal(after.operation.target.revisionId, published.revisionId);
    assert.equal(after.operation.committed, null);
    assert.equal(await readFile(pullFile, 'utf8'), 'shared base\n');
  });

  test(`the ${transport} contract keeps the published candidate when the read back is unreadable`, async (t) => {
    const f = await fixture(t, transport);
    const { port, world, engine, publish, applyPull, localFile, pullFile } = f;
    await publish('shared base\n');
    await world.engines[B].configure({ mode: 'bidirectional' });
    assert.match((await applyPull(world.engines[B])).status, /^(applied|noop)$/);
    const before = await world.stateOf(B);
    await writeFile(localFile, 'publish local edit\n');
    await publish('pull server edit\n');
    const actual = world.stores[B];
    let published = null;
    let original = null;
    let writerCalls = 0;
    let writerAttempt = null;
    const store = {
      ...actual,
      async publish(options) {
        published = await actual.publish(options);
        assert.equal(published.status, 'applied');
        // The pointer becomes unreadable right after the successful write.
        original = world.server.files.get(headPath(world));
        world.server.seedFile(headPath(world), Buffer.from('{"truncated":'));
        return published;
      },
    };
    const desktop = { ...port, async apply(request) { writerCalls += 1; writerAttempt = request.syncAttempt; return port.apply(request); } };
    const applied = await applyPull(engine(desktop, version, store));
    const initial = await world.stateOf(B);
    assert.ok(published);
    assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
    assert.equal(writerCalls, 0, 'no local write may run');
    assert.equal(initial.baseRevisionId, before.baseRevisionId);
    assert.deepEqual(initial.undo, before.undo);
    assert.ok(initial.operation, 'the published candidate is kept');
    assert.equal(initial.operation.target.revisionId, published.revisionId);
    assert.equal(initial.operation.committed, null);
    assert.equal(initial.operation.publishIdentity.revision, published.revisionId);
    assert.equal(initial.operation.publishIdentity.generation, published.head.generation);

    // Restoring the exact pointer lets the record settle once.
    world.server.files.set(headPath(world), original);
    const davBefore = davWrites(world);
    const recovered = await engine(desktop, version, actual).recover();
    const after = await world.stateOf(B);
    assert.equal(davWrites(world), davBefore);
    assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
    assert.equal(writerCalls, 1, 'the local effect is applied exactly once');
    assert.equal(typeof writerAttempt?.token, 'string', 'the first Desktop dispatch must carry a writer-issued token');
    assert.equal(after.baseRevisionId, published.revisionId);
    assert.equal(after.operation, null);
    assert.equal(await readFile(pullFile, 'utf8'), 'pull server edit\n');
  });
}

test('the lock contract owns the pointer by its content token, not by an incidental ETag', async (t) => {
  const f = await fixture(t, 'lock');
  const { port, world, engine, publish, applyPull, localFile } = f;
  await publish('shared base\n');
  await world.engines[B].configure({ mode: 'bidirectional' });
  assert.match((await applyPull(world.engines[B])).status, /^(applied|noop)$/);
  const before = await world.stateOf(B);
  await writeFile(localFile, 'publish local edit\n');
  await publish('pull server edit\n');
  const actual = world.stores[B];
  let published = null;
  let unreadable = false;
  let writerCalls = 0;
  const store = {
    ...actual,
    async readHead(...args) {
      if (unreadable) throw new Error('temporary head read failure');
      return actual.readHead(...args);
    },
    async publish(options) {
      published = await actual.publish(options);
      assert.equal(published.status, 'applied');
      unreadable = true;
      return published;
    },
  };
  const desktop = { ...port, async apply(request) { writerCalls += 1; return port.apply(request); } };
  const pending = await applyPull(engine(desktop, version, store));
  assert.equal(pending.status, 'unknown', JSON.stringify(pending));
  const state = await world.stateOf(B);
  assert.equal(state.operation.publishIdentity.revision, published.revisionId);
  assert.equal(state.operation.publishStrategy, 'lock', 'the write strategy in use is persisted');
  const exact = await actual.readHead();
  // Only the metadata ETag changes: the bytes, the revision, the generation
  // and the content token stay exactly as the successful response returned.
  world.server.setEtag(headPath(world), '"metadata-changed"');
  const observed = await actual.readHead();
  assert.notEqual(observed.etag, exact.etag);
  assert.equal(observed.revisionToken, published.revisionToken);
  assert.deepEqual(observed.head, exact.head);
  const davBefore = davWrites(world);
  const recovered = await engine(desktop, version, actual).recover();
  const after = await world.stateOf(B);
  assert.equal(davWrites(world), davBefore);
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(after.baseRevisionId, published.revisionId);
  assert.equal(after.operation, null);
  assert.equal(writerCalls, 1);
  assert.equal(after.baseRevisionId !== before.baseRevisionId, true);
});

test('a remote-only publish never adopts a substitute pointer as its own commit', async (t) => {
  const f = await fixture(t, 'etag');
  const { port, world, engine, publish, applyPull, localFile } = f;
  await publish('shared base\n');
  await world.engines[B].configure({ mode: 'bidirectional' });
  assert.match((await applyPull(world.engines[B])).status, /^(applied|noop)$/);
  const before = await world.stateOf(B);
  await writeFile(localFile, 'publish local edit only\n');
  const actual = world.stores[B];
  let published = null;
  let writerCalls = 0;
  const store = {
    ...actual,
    async publish(options) {
      published = await actual.publish(options);
      assert.equal(published.status, 'applied');
      await repairedPointer(f, published);
      return published;
    },
  };
  const desktop = { ...port, async apply(request) { writerCalls += 1; return port.apply(request); } };
  const applied = await applyPull(engine(desktop, version, store));
  assert.ok(published);
  assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(writerCalls, 0);
  const initial = await world.stateOf(B);
  assert.ok(initial.operation, 'the record is kept');
  assert.equal(initial.operation.target.revisionId, published.revisionId);
  assert.equal(initial.operation.committed, null);

  const davBefore = davWrites(world);
  const recovered = await engine(desktop, version, actual).recover();
  const after = await world.stateOf(B);
  assert.equal(davWrites(world), davBefore);
  assert.equal(writerCalls, 0, JSON.stringify({ recovered, writerCalls, base: after.baseRevisionId, undo: Boolean(after.undo) }));
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(after.baseRevisionId, before.baseRevisionId);
  assert.deepEqual(after.undo, before.undo);
  assert.ok(after.operation, 'the record is still pending');
  assert.equal(after.operation.committed, null);
});
