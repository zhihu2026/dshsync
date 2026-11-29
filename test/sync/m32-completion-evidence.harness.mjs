import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, digestFile, makeFixture, makeLiveHost, requestWith } from '../desktop/helpers.mjs';
import { fileItem } from './helpers/items.mjs';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const upgraded = '0.2.2-rc.6';

async function fixture(t) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const localFile = join(roots['dsh-home'], 'AGENTS.md');
  const pullFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(localFile, 'local base\n');
  await writeFile(pullFile, 'shared base\n');
  const transaction = await createTransaction(files, { host: makeLiveHost(files) });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  const world = await setupWorld(t, { desktopB: port });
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
  return { files, port, world, engine, publish, localFile, pullFile };
}

function davWrites(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE', 'LOCK', 'UNLOCK']);
}

async function applyPull(engine) {
  const preview = await engine.preview();
  assert.match(preview.status, /^(ready|noop)$/);
  return engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

for (const otherPending of [false, true]) {
  test(`an in-call ordinary lost reply ${otherPending ? 'never consumes a proof observed with an active journal' : 'settles a matching proof'}`, async (t) => {
    const { files, port, world, engine, publish, pullFile } = await fixture(t);
    const head = await publish('approved pulled bytes\n');
    const independent = await createTransaction(files, { newId: () => 'independent-journal' });
    let afterWriter = false;
    let writerCalls = 0;
    let statusReads = 0;
    let applyRequest = null;
    const desktop = {
      ...port,
      async apply(request) {
        writerCalls += 1;
        applyRequest = request;
        const completed = await port.apply(request);
        assert.equal(completed.status, 'committed');
        afterWriter = true;
        return { status: 'unknown' };
      },
      async status() {
        const observed = await port.status();
        if (!afterWriter) return observed;
        statusReads += 1;
        assert.equal(observed.lastCommitted.proof.verificationState, 'verified');
        assert.equal(observed.lastCommitted.proof.planRevision, applyRequest.planRevision);
        assert.equal(observed.lastCommitted.proof.rawAfterDigest, await port.localDigest());
        if (statusReads <= 2 || !otherPending) assert.equal(observed.transaction, null);
        else assert.equal(observed.transaction.id, 'independent-journal');
        if (statusReads === 2 && otherPending) {
          // The independent transaction appears between the observations.
          const data = 'independent untracked file\n';
          const staged = await independent.apply(requestWith({
            planRevision: 'independent-request',
            files: { writes: [{ root: 'agents-home', path: 'local-only.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
          }));
          assert.equal(staged.status, 'restart-pending', JSON.stringify(staged));
        }
        return observed;
      },
    };
    const writesBefore = davWrites(world);
    const result = await applyPull(engine(desktop));
    const after = await world.stateOf(B);
    assert.equal(davWrites(world), writesBefore, 'no republish');
    assert.equal(writerCalls, 1, 'exactly one writer call');
    assert.equal(await readFile(pullFile, 'utf8'), 'approved pulled bytes\n');
    if (otherPending) {
      const desktopState = await port.status();
      assert.equal(desktopState.transaction.id, 'independent-journal');
      assert.equal(desktopState.lastCommitted.proof.verificationState, 'verified');
      assert.notEqual(result.status, 'applied', JSON.stringify({ status: result.status, code: result.code, statusReads, base: after.baseRevisionId, undo: Boolean(after.undo), pending: Boolean(after.operation) }));
      assert.equal(after.baseRevisionId, null, 'an unclaimed effect must not advance the base');
      assert.equal(after.undo, null, 'an unclaimed effect must not expose an undo');
      assert.ok(after.operation, 'the pending record is kept');
    } else {
      assert.equal(result.status, 'applied', JSON.stringify(result));
      assert.equal(after.operation, null);
      assert.equal(after.baseRevisionId, head.revision);
      assert.ok(after.undo);
    }
  });
}

for (const lateCommit of [false, true]) {
  test(`a moved head ${lateCommit ? 'never discards a WAL after seeing the original commit' : 'clears a demonstrably unstarted pull'}`, async (t) => {
    const { port, world, engine, publish, pullFile } = await fixture(t);
    const approvedHead = await publish('approved pulled bytes\n');
    let delayedRequest = null;
    const pending = await applyPull(engine({ ...port, async apply(request) { delayedRequest = request; return { status: 'unknown' }; } }));
    assert.notEqual(pending.status, 'applied');
    const before = await world.stateOf(B);
    assert.ok(before.operation);
    assert.equal(await readFile(pullFile, 'utf8'), 'shared base\n');
    const newerHead = await publish('newer server bytes\n');
    assert.equal(newerHead.parent, approvedHead.revision);

    let statusReads = 0;
    let actual = null;
    let extraWriter = 0;
    const recoveryPort = {
      ...port,
      async status() {
        statusReads += 1;
        if (statusReads === 1 && lateCommit) {
          // The original request commits while the recovery observes.
          actual = await port.apply(delayedRequest);
          assert.equal(actual.status, 'committed');
        }
        const observed = await port.status();
        assert.equal(observed.transaction, null);
        if (lateCommit) {
          assert.equal(observed.lastCommitted.proof.id, actual.transactionId);
          assert.equal(observed.lastCommitted.proof.verificationState, 'verified');
          assert.equal(observed.lastCommitted.proof.planRevision, delayedRequest.planRevision);
          assert.equal(observed.lastCommitted.proof.rawAfterDigest, await port.localDigest());
        }
        return observed;
      },
      async apply() { extraWriter += 1; throw new Error('unexpected replay'); },
      async recover() { extraWriter += 1; throw new Error('unexpected recovery'); },
    };
    const writesBefore = davWrites(world);
    const recovered = await engine(recoveryPort).recover();
    const after = await world.stateOf(B);
    assert.equal(davWrites(world), writesBefore, 'no republish');
    assert.equal(extraWriter, 0, 'no replay');
    assert.equal(await readFile(pullFile, 'utf8'), lateCommit ? 'approved pulled bytes\n' : 'shared base\n');
    if (lateCommit) {
      assert.ok(after.operation || (recovered.status === 'applied' && after.baseRevisionId === approvedHead.revision && after.undo),
        JSON.stringify({ recovered, statusReads, base: after.baseRevisionId, undo: Boolean(after.undo), pending: Boolean(after.operation) }));
    } else {
      assert.equal(recovered.code, 'remote-superseded', JSON.stringify(recovered));
      assert.equal(after.operation, null);
      assert.equal(after.baseRevisionId, null);
      assert.equal(after.undo, null);
    }
  });
}

for (const hops of [1, 2]) {
  test(`an aligned mixed operation settles at the original published base with ${hops} genuine descendant(s)`, async (t) => {
    const { port, world, engine, publish, localFile, pullFile } = await fixture(t);
    await publish('shared base\n');
    await world.engines[B].configure({ mode: 'bidirectional' });
    assert.match((await applyPull(world.engines[B])).status, /^(applied|noop)$/);
    await writeFile(localFile, 'publish local edit\n');
    await publish('pull server edit\n');
    let writesToDesktop = 0;
    const lossy = {
      ...port,
      async apply(request) {
        writesToDesktop += 1;
        assert.equal((await port.apply(request)).status, 'committed');
        return { status: 'unknown' };
      },
      async status() { throw new Error('temporarily unavailable status'); },
    };
    const pending = await applyPull(engine(lossy));
    assert.equal(pending.code, 'desktop-status-unreadable');
    const before = await world.stateOf(B);
    const candidate = before.operation.target.revisionId;
    assert.equal(before.operation.committed.revision, candidate);
    assert.equal((await port.status()).lastCommitted.proof.verificationState, 'verified');
    let parent = candidate;
    for (let index = 0; index < hops; index += 1) {
      const head = await publish(`subsequent edit ${index}\n`);
      assert.equal(head.parent, parent);
      parent = head.revision;
    }
    await world.registerVersion(A, upgraded);
    await world.registerVersion(B, upgraded);
    const readOnly = {
      ...port,
      async capture(options) { return { ...await port.capture(options), dshVersion: upgraded }; },
      async apply() { writesToDesktop += 1; throw new Error('unexpected replay'); },
      async recover() { writesToDesktop += 1; throw new Error('unexpected recovery'); },
    };
    const writesBefore = davWrites(world);
    const result = await engine(readOnly, upgraded).recover();
    const after = await world.stateOf(B);
    assert.equal(result.code, 'desktop-commit-proof-verified', JSON.stringify(result));
    assert.equal(after.baseRevisionId, candidate, 'the base stays at the published revision');
    assert.equal(after.operation, null);
    assert.ok(after.undo);
    assert.equal((await world.stores[B].readHead()).head.revision, parent, 'the current pointer is kept');
    assert.equal(davWrites(world), writesBefore, 'no republish');
    assert.equal(writesToDesktop, 1, 'no duplicated local effect');
    assert.equal(await readFile(pullFile, 'utf8'), 'pull server edit\n');
  });
}

test('a repaired head with the same revision cannot replace the publish outcome before its first read-back', async (t) => {
  const { port, world, engine, publish, localFile, pullFile } = await fixture(t);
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
      assert.equal(expected.revisionToken, result.revisionToken);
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
});
