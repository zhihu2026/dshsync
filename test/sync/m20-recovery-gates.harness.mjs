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

async function fixture(t, online = true) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const profileFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(profileFile, 'original\n');
  let transactionCount = 0;
  const transaction = await createTransaction(files, {
    host: online ? makeLiveHost(files) : undefined,
    newId: () => `tx-review-m-${++transactionCount}`,
  });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  return { port, profileFile, transaction };
}

function engine(world, desktop, store = world.stores[B], peers = world.peerRegistries[B], dshVersion = version) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store, peers, stateStore: world.states[B], desktop, deviceId: B, vaultId: world.vaultId,
    dshVersion, passphraseProvider: async () => world.passphrase, now: world.clock,
  });
}

async function publishFile(world, text, root = 'agents-home') {
  const previous = await world.readRemoteItems() ?? await world.desktops[B].capture();
  const { item, blob } = fileItem('instruction', root, 'AGENTS.md', text);
  item.fingerprint = snapshot.itemFingerprint(item.kind, item.value);
  const blobs = new Map(previous.snapshot?.blobs ?? previous.blobs ?? []);
  blobs.set(item.value.contentDigest, blob);
  const result = await world.publishDirect({ items: [...previous.items.filter((entry) => entry.key !== item.key), item], blobs });
  assert.equal(result.status, 'applied');
  return result.head;
}

async function pull(coordinator) {
  const preview = await coordinator.preview();
  assert.equal(preview.status, 'ready');
  return coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

/**
 * A pure remote publish whose reply was lost. With `observedCommit` the
 * coordinator also recorded the complete committed observation before the
 * post-commit pointer read failed.
 */
async function unknownPublish(world, port, { observedCommit = false } = {}) {
  await engine(world, port).configure({ mode: 'bidirectional' });
  let remotePublished = false;
  let readsAfterPublish = 0;
  const wrapped = {
    ...world.stores[B],
    async publish(options) {
      const result = await world.stores[B].publish(options);
      assert.equal(result.status, 'applied');
      remotePublished = true;
      return result;
    },
    async readHead(options) {
      if (remotePublished && (!observedCommit || ++readsAfterPublish > 1)) {
        throw new Error('temporary fixture pointer read unavailable');
      }
      return world.stores[B].readHead(options);
    },
  };
  const coordinator = engine(world, port, wrapped);
  const preview = await coordinator.preview();
  assert.equal(preview.status, 'ready');
  assert.equal((await coordinator.apply({ revision: preview.observation.planRevision, seed: true })).status, 'unknown');
  const operation = (await world.stateOf(B)).operation;
  assert.deepEqual(operation.localActions, []);
  assert.equal(operation.phase, observedCommit ? 'remote-committed' : 'remote-pending');
  assert.equal((await world.stores[B].readHead()).head.revision, operation.target.revisionId);
  return operation.target.revisionId;
}

/**
 * An unreadable Desktop status is not "there is no pending transaction". Both
 * orderings below leave a real `restart-pending` journal behind, so the local
 * bytes must not be treated as completion.
 */
for (const boundary of ['after-call status throws', 'later status read throws']) {
  test(`an M5 write stays pending when ${boundary}`, async (t) => {
    const { port, profileFile, transaction } = await fixture(t, false);
    const world = await setupWorld(t, { desktopB: port });
    const head = await publishFile(world, 'server pending\n');
    let afterApply = false;
    let actual;
    let statusReads = 0;
    const wrapped = {
      ...port,
      async apply(request) {
        actual = await port.apply(request);
        afterApply = true;
        return { status: 'unknown' };
      },
      async status() {
        if (afterApply) {
          statusReads++;
          if (boundary === 'after-call status throws' || statusReads === 2) throw new Error('temporary fixture status unavailable');
        }
        return transaction.status();
      },
    };
    const applied = await pull(engine(world, wrapped));
    assert.equal(actual.status, 'restart-pending');
    const disk = await transaction.status();
    assert.equal(disk.transaction.state, 'restart-pending');
    // The Desktop journal carries this call's identity: the approved preview
    // plan revision plus the attempt id persisted before the write.
    const attemptId = (await world.stateOf(B)).operation.desktopAttemptId;
    assert.equal(disk.transaction.planRevision, `${applied.planRevision}#${attemptId}`);
    assert.equal(await readFile(profileFile, 'utf8'), 'server pending\n');
    const state = await world.stateOf(B);
    const evidence = {
      result: applied.status, code: applied.code ?? null, m5: disk.transaction.state, statusReads,
      adopted: state.baseRevisionId === head.revision, undo: state.undo !== null, wal: state.operation?.phase ?? null,
    };
    assert.ok(['pending', 'unknown'].includes(applied.status), JSON.stringify(evidence));
    assert.ok(state.operation, JSON.stringify(evidence));
    assert.equal(evidence.adopted, false, JSON.stringify(evidence));
    assert.equal(evidence.undo, false, JSON.stringify(evidence));
  });
}

test('a remote-only publish survives two later committed heads through the committed chain', async (t) => {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const candidate = await unknownPublish(world, port);
  const child = await publishFile(world, 'other file: child\n', 'dsh-home');
  const grandchild = await publishFile(world, 'other file: grandchild\n', 'dsh-home');
  assert.equal(child.parent, candidate);
  assert.equal(grandchild.parent, child.revision);
  const history = await world.stores[B].listHistory();
  assert.ok(history.some((row) => row.invalidReason === null && row.head.revision === child.revision && row.head.parent === candidate));
  assert.equal((await world.stores[B].readRevision(candidate)).id, candidate);
  await writeFile(profileFile, 'later local work\n');
  const coordinator = engine(world, port);
  const recovered = await coordinator.recover();
  const again = await coordinator.recover();
  const next = await coordinator.preview();
  const nextSync = recovered.status !== 'applied' ? await coordinator.apply({ revision: next.observation.planRevision }) : null;
  assert.equal(await readFile(profileFile, 'utf8'), 'later local work\n', 'no local content is overwritten');
  const state = await world.stateOf(B);
  assert.equal(recovered.status, 'applied', JSON.stringify({
    recovery: recovered.code ?? null, nextRecovery: again?.code ?? null, nextSync: nextSync?.code ?? null,
    base: state.baseRevisionId, candidate, wal: state.operation?.phase ?? null,
  }));
  assert.equal(state.baseRevisionId, candidate);
  assert.equal(state.operation, null);
});

test('an ambiguous committed chain fails closed instead of guessing', async (t) => {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const candidate = await unknownPublish(world, port);
  const child = await publishFile(world, 'other file: child\n', 'dsh-home');
  const grandchild = await publishFile(world, 'other file: grandchild\n', 'dsh-home');
  assert.equal(child.parent, candidate);
  assert.equal(grandchild.parent, child.revision);
  const realHistory = await world.stores[B].listHistory();
  const childRecord = realHistory.find((row) => row.head?.revision === child.revision);
  assert.ok(childRecord, 'the intermediate committed head must be recorded');
  const ambiguous = {
    ...world.stores[B],
    // Two committed heads claim the same revision with different parents, so
    // the ancestry identity is no longer unique and must not be used. The
    // candidate is then only reachable through the ambiguous link.
    async listHistory() {
      const rows = await world.stores[B].listHistory();
      const conflicting = { ...childRecord, head: { ...childRecord.head, parent: candidate + 'x' } };
      return [...rows, conflicting];
    },
  };
  await writeFile(profileFile, 'later local work\n');
  const recovered = await engine(world, port, ambiguous).recover();
  const state = await world.stateOf(B);
  assert.notEqual(recovered.status, 'applied', JSON.stringify({ code: recovered.code ?? null, base: state.baseRevisionId }));
  assert.equal((await world.stores[B].readHead()).head.revision, grandchild.revision, 'no re-publish or overwrite');
  assert.equal(await readFile(profileFile, 'utf8'), 'later local work\n');
  assert.equal(state.operation !== null, true, 'the operation stays pending');
  assert.equal(state.baseRevisionId, null, 'the base does not advance on ambiguous evidence');
});

test('an aligned authenticated DSH upgrade settles an already-proven remote-only operation', async (t) => {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const candidate = await unknownPublish(world, port, { observedCommit: true });
  const newer = '0.2.2-rc.6';
  await world.registerVersion(A, newer);
  const skew = await engine(world, port).recover();
  assert.equal(skew.code, 'recovery-peer-version-mismatch', JSON.stringify(skew));
  await world.registerVersion(B, newer);
  let captures = 0;
  const upgraded = {
    ...port,
    async capture() { captures++; throw new Error('no local work expected for remote-only settlement'); },
  };
  const coordinator = engine(world, upgraded, world.stores[B], world.peerRegistries[B], newer);
  const recovered = await coordinator.recover();
  const state = await world.stateOf(B);
  assert.equal((await world.stores[B].readHead()).head.revision, candidate);
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n', 'no local apply happens');
  assert.equal(captures, 0, 'remote-only settlement reads no local bytes');
  assert.equal(recovered.status, 'applied', JSON.stringify({ result: recovered.code ?? null, base: state.baseRevisionId, wal: state.operation?.phase ?? null, captures }));
  assert.equal(state.baseRevisionId, candidate);
});

test('an ordinary restored-file undo is recovered offline without any DAV call', async (t) => {
  const { port, transaction, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  await publishFile(world, 'restored server file\n');
  const regular = engine(world, port);
  const preview = await regular.preview();
  assert.equal(preview.status, 'ready');
  const restored = await regular.restore({ expectedHeadGeneration: preview.observation.headGeneration, confirmationTag: preview.observation.confirmationTag });
  assert.equal(restored.status, 'restored');
  const before = (await world.stateOf(B)).baseRevisionId;
  let captureUnavailable = false;
  let writes = 0;
  const wrapped = {
    ...port,
    async apply(request) { writes++; const result = await port.apply(request); captureUnavailable = true; return result; },
    async capture(options) {
      if (captureUnavailable) { captureUnavailable = false; throw new Error('temporary fixture capture unavailable after commit'); }
      return port.capture(options);
    },
  };
  const undone = await engine(world, wrapped).restoreUndo({ restoreRevision: restored.restoreRevision });
  assert.equal(undone.status, 'unknown');
  const status = await transaction.status();
  assert.equal((await world.stateOf(B)).operation.desktopTransactionId, status.lastCommitted.transactionId);
  const calls = [];
  const unreachable = (name) => async () => { calls.push(name); throw new Error('unexpected call'); };
  const offlineStore = { ...world.stores[B], readHead: unreachable('head'), readRevision: unreachable('revision'), publish: unreachable('publish') };
  const offlinePeers = { ...world.peerRegistries[B], list: unreachable('peer list') };
  const recovered = await engine(world, wrapped, offlineStore, offlinePeers).recover();
  const state = await world.stateOf(B);
  assert.ok(['desktop-commit-proof-verified', 'desktop-commit-verified'].includes(recovered.code), JSON.stringify(recovered));
  assert.deepEqual(calls, []);
  assert.equal(writes, 1);
  assert.equal(state.operation, null);
  assert.equal(state.restoreUndo, null);
  assert.equal(state.baseRevisionId, before);
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
});

test('a successful ordinary M5 replay settles immediately without reapplying', async (t) => {
  const { port, transaction, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'replay server file\n');
  let writeCalls = 0;
  let actual;
  const wrapped = {
    ...port,
    async apply(request) {
      if (++writeCalls === 1) return { status: 'unknown' };
      actual = await port.apply(request);
      return actual;
    },
  };
  const coordinator = engine(world, wrapped);
  assert.equal((await pull(coordinator)).status, 'unknown');
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
  const first = await coordinator.recover();
  const operation = (await world.stateOf(B)).operation;
  assert.equal(actual.status, 'committed');
  assert.equal((await transaction.status()).lastCommitted.transactionId, actual.transactionId);
  assert.equal(await readFile(profileFile, 'utf8'), 'replay server file\n');
  const second = await coordinator.recover();
  assert.equal(writeCalls, 2);
  assert.equal((await world.stateOf(B)).baseRevisionId, head.revision);
  assert.equal(first.status, 'applied', JSON.stringify({
    first: first.code ?? null, second: second.code ?? null,
    distinctProofDigests: operation?.expectedAfterDigest !== operation?.expectedAfterSnapshotDigest,
    actual: actual.status, writeCalls,
  }));
});
