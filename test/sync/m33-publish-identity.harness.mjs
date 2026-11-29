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

/**
 * A profile with a local file that is published and a server file that is
 * pulled, so one plan mixes a real publish with a real local write.
 */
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
  function engine(desktop = port, dshVersion = version, store = world.stores[B]) {
    return createSyncEngine({
      plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
      store, peers: world.peerRegistries[B], stateStore: world.states[B], desktop,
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

for (const transport of ['etag', 'lock']) {
  test(`the ${transport} contract settles a healthy mixed publish with one write`, async (t) => {
    const { port, world, engine, publish, applyPull, localFile, pullFile } = await fixture(t, transport);
    await publish('shared base\n');
    await world.engines[B].configure({ mode: 'bidirectional' });
    assert.match((await applyPull(world.engines[B])).status, /^(applied|noop)$/);
    await writeFile(localFile, 'publish local edit\n');
    await publish('pull server edit\n');
    const actualStore = world.stores[B];
    let expected = null;
    let writerCalls = 0;
    const store = {
      ...actualStore,
      async publish(options) {
        const result = await actualStore.publish(options);
        expected = await actualStore.readHead();
        assert.equal(expected.head.revision, result.revisionId);
        assert.equal(expected.head.generation, result.head.generation);
        return result;
      },
    };
    const desktop = { ...port, async apply(request) { writerCalls += 1; return port.apply(request); } };
    const result = await applyPull(engine(desktop, version, store));
    const after = await world.stateOf(B);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(writerCalls, 1, 'exactly one writer call');
    assert.equal(after.baseRevisionId, expected.head.revision);
    assert.equal(after.operation, null);
    assert.ok(after.undo);
    assert.equal(await readFile(pullFile, 'utf8'), 'pull server edit\n');
    const writesBeforeRecovery = davWrites(world);
    assert.equal((await engine(desktop, version, actualStore).recover()).code, 'nothing-to-recover');
    assert.equal(davWrites(world), writesBeforeRecovery);
    assert.equal(writerCalls, 1);
  });

  test(`the ${transport} contract refuses a repaired pointer across restarts`, async (t) => {
    const { port, world, engine, publish, applyPull, localFile, pullFile } = await fixture(t, transport);
    await publish('shared base\n');
    await world.engines[B].configure({ mode: 'bidirectional' });
    assert.match((await applyPull(world.engines[B])).status, /^(applied|noop)$/);
    const before = await world.stateOf(B);
    await writeFile(localFile, 'publish local edit\n');
    await publish('pull server edit\n');
    const actualStore = world.stores[B];
    let expected = null;
    let repaired = null;
    let writerCalls = 0;
    const store = {
      ...actualStore,
      async publish(options) {
        const result = await actualStore.publish(options);
        assert.equal(result.status, 'applied');
        expected = await actualStore.readHead();
        assert.equal(expected.head.revision, result.revisionId);
        assert.equal(expected.head.generation, result.head.generation);
        // The pointer becomes unreadable and another device repairs it into a
        // new root that carries the same revision.
        world.server.seedFile(`/dshsync/v1/${world.vaultId}/snapshots/head.json`, Buffer.from('{"truncated":'));
        const repairStore = world.stores[A];
        const invalid = (await repairStore.readHead()).invalid;
        assert.ok(invalid);
        const attempt = repairStore.prepareHeadRepair({
          kind: 'invalid-head', invalid,
          newHead: { format: result.head.format, revision: result.revisionId, parent: null, deviceId: A, createdAt: world.clock().toISOString() },
        });
        assert.match((await repairStore.repairHead({ attempt })).status, /^(applied|exact-landed)$/);
        repaired = await actualStore.readHead();
        assert.equal(repaired.head.revision, expected.head.revision);
        assert.notEqual(repaired.head.generation, expected.head.generation);
        assert.notEqual(repaired.revisionToken, expected.revisionToken);
        assert.notDeepEqual(repaired.raw, expected.raw);
        return result;
      },
    };
    const desktop = { ...port, async apply(request) { writerCalls += 1; return port.apply(request); } };
    const result = await applyPull(engine(desktop, version, store));
    const after = await world.stateOf(B);
    assert.ok(expected && repaired);
    assert.equal((await actualStore.readHead()).head.generation, repaired.head.generation);
    assert.notEqual(result.status, 'applied', JSON.stringify({ status: result.status, publishedGeneration: expected.head.generation, repairedGeneration: repaired.head.generation, base: after.baseRevisionId, pending: Boolean(after.operation), writerCalls, file: await readFile(pullFile, 'utf8') }));
    assert.equal(writerCalls, 0, 'no local write may run under the old approval');
    assert.equal(await readFile(pullFile, 'utf8'), 'shared base\n');
    assert.equal(after.baseRevisionId, before.baseRevisionId);
    assert.deepEqual(after.undo, before.undo);
    assert.equal(after.operation.phase, 'remote-pending');
    assert.equal(after.operation.reason, 'head-representation-changed');
    assert.equal(after.operation.committed, null);

    // A rebuilt coordinator must refuse the same representation again, and a
    // second restart must not restart the stale local write either.
    const writesBeforeRecovery = davWrites(world);
    const recovered = await engine(desktop, version, actualStore).recover();
    const afterRecovery = await world.stateOf(B);
    assert.equal(davWrites(world), writesBeforeRecovery, 'the recovery must not write to the server');
    assert.deepEqual(await actualStore.readHead(), repaired, 'the pointer is left as it is');
    assert.equal(writerCalls, 0, JSON.stringify({ recovered, writerCalls, base: afterRecovery.baseRevisionId, undo: Boolean(afterRecovery.undo), pending: Boolean(afterRecovery.operation), file: await readFile(pullFile, 'utf8') }));
    assert.equal(await readFile(pullFile, 'utf8'), 'shared base\n');
    assert.equal(afterRecovery.baseRevisionId, before.baseRevisionId);
    assert.deepEqual(afterRecovery.undo, before.undo);
    assert.ok(afterRecovery.operation, 'the record is kept pending');

    const again = await engine(desktop, version, actualStore).recover();
    const afterAgain = await world.stateOf(B);
    assert.equal(davWrites(world), writesBeforeRecovery, 'a repeated restart must not write to the server');
    assert.equal(writerCalls, 0, JSON.stringify({ again, writerCalls }));
    assert.equal(await readFile(pullFile, 'utf8'), 'shared base\n');
    assert.equal(afterAgain.baseRevisionId, before.baseRevisionId);
    assert.deepEqual(afterAgain.undo, before.undo);
    assert.ok(afterAgain.operation);
  });
}
