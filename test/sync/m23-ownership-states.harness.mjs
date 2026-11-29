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
    newId: () => `tx-r22-${++transactionCount}`,
  });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  return { port, profileFile, transaction, files };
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

function writes(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']);
}

function activation(files) {
  let boot = 0;
  return async () => ({ pid: process.pid, profileDir: files.profileDir, bootId: `fixture-boot-${++boot}`, inventory: await files.inventory() });
}

for (const scenario of ['parked', 'committed', 'committed then recovered']) {
  test(`an unknown coordinator write does not claim a separate real M5 write: ${scenario}`, async (t) => {
    const { port, profileFile, transaction } = await fixture(t, scenario !== 'parked');
    const world = await setupWorld(t, { desktopB: port });
    const head = await publishFile(world, 'approved pull\n');
    let privateRequest;
    let otherResult;
    let suppressNextCapture = false;
    const wrapped = {
      ...port,
      async apply(request) {
        privateRequest = request;
        const wal = (await world.stateOf(B)).operation;
        assert.equal(request.planRevision, `${wal.planRevision}#${wal.desktopAttemptId}`);
        assert.equal(request.expectedLocalDigest, wal.approvedTransactionDigest);
        assert.equal(wal.desktopTransactionId ?? null, null);
        otherResult = await port.apply({ ...request, planRevision: 'independent-approved-plan', syncAttempt: undefined });
        suppressNextCapture = scenario === 'committed then recovered';
        return { status: 'unknown' };
      },
      async capture(options) {
        if (suppressNextCapture) {
          suppressNextCapture = false;
          throw new Error('temporary local capture failure');
        }
        return port.capture(options);
      },
    };
    const before = await transaction.status();
    assert.equal(before.transaction, null);
    assert.equal(before.lastCommitted, null);
    const dav = writes(world);
    const result = await pull(engine(world, wrapped));
    assert.ok(privateRequest, 'the wrapper observed the coordinator call');
    assert.equal(otherResult.status, scenario === 'parked' ? 'restart-pending' : 'committed');
    assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
    const local = await transaction.status();
    const intermediate = await world.stateOf(B);
    if (scenario === 'parked') {
      assert.equal(local.transaction.planRevision, 'independent-approved-plan');
      assert.equal(local.lastCommitted, null);
    } else {
      assert.equal(local.transaction, null);
      assert.equal(local.lastCommitted.transactionId, otherResult.transactionId);
      assert.equal(local.lastCommitted.receipt ?? null, null);
    }
    const recovered = scenario === 'committed then recovered' ? await engine(world, wrapped).recover() : null;
    const final = await world.stateOf(B);
    assert.equal(writes(world), dav);
    assert.equal((await world.stores[B].readHead()).head.revision, head.revision);
    const evidence = JSON.stringify({ result: result.status, code: result.code, recovered: recovered?.status, recoveryCode: recovered?.code, adoptedId: intermediate.operation?.desktopTransactionId, otherId: otherResult.transactionId, staged: local.transaction?.id, base: final.baseRevisionId, undo: Boolean(final.undo) });
    assert.notEqual(recovered?.status ?? result.status, 'applied', evidence);
    assert.ok(final.operation, evidence);
    assert.equal(final.baseRevisionId, null, evidence);
    assert.equal(final.undo, null, evidence);
  });
}

for (const failFirstStatus of [false, true]) {
  test(`the true journal is recovered, undone and followed by another pull after ${failFirstStatus ? 'both' : 'second'} status failure`, async (t) => {
    const { port, profileFile, transaction, files } = await fixture(t, false);
    const world = await setupWorld(t, { desktopB: port });
    const head = await publishFile(world, 'approved pull\n');
    let failuresOn = false;
    let statusCalls = 0;
    let recoverCalls = 0;
    let writesSeen = 0;
    const wrapped = {
      ...port,
      async apply(request) {
        writesSeen++;
        const op = (await world.stateOf(B)).operation;
        assert.equal(request.planRevision, `${op.planRevision}#${op.desktopAttemptId}`);
        assert.equal(request.expectedLocalDigest, op.approvedTransactionDigest);
        const applied = await port.apply(request);
        assert.equal(applied.status, 'restart-pending');
        failuresOn = true;
        return { status: 'unknown' };
      },
      async status() {
        if (failuresOn && (++statusCalls > 1 || failFirstStatus)) throw new Error('temporary status failure');
        return port.status();
      },
      async recover(request) {
        if (!request?.expectedTransaction) return port.recover(request);
        recoverCalls++;
        const op = (await world.stateOf(B)).operation;
        assert.equal(op.desktopTransactionId, request.expectedTransaction.id);
        assert.equal(op.approvedTransactionDigest, request.expectedTransaction.rawBeforeDigest);
        assert.equal(op.desktopRawAfterDigest, request.expectedTransaction.rawAfterDigest);
        return port.recover(request);
      },
    };
    const dav = writes(world);
    const first = await pull(engine(world, wrapped));
    assert.equal(first.code, 'desktop-status-unreadable');
    const journal = (await transaction.status()).transaction;
    assert.equal((await world.stateOf(B)).operation.desktopTransactionId ?? null, failFirstStatus ? null : journal.id);
    failuresOn = false;
    const recovered = await engine(world, wrapped).recover({ runningHostProvider: activation(files) });
    assert.ok(['desktop-commit-proof-verified', 'desktop-commit-verified'].includes(recovered.code), JSON.stringify(recovered));
    const desktopStatus = await transaction.status();
    assert.equal(desktopStatus.transaction, null);
    assert.equal(desktopStatus.lastCommitted.transactionId, journal.id);
    assert.equal(desktopStatus.lastCommitted.receipt ?? null, null);
    assert.equal(await transaction.localDigest(), journal.rawAfterDigest);
    assert.equal((await world.stateOf(B)).baseRevisionId, head.revision);
    assert.equal((await world.stateOf(B)).operation, null);
    assert.equal(recoverCalls, 1);
    assert.equal(writesSeen, 1);
    assert.equal(writes(world), dav);
    const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
    const live = await createTransaction(files, { host: makeLiveHost(files) });
    const livePort = buildDesktopPort({
      profileDir: files.profileDir, dshVersion: version, transaction: live, projectSnapshot: snapshot.projectSnapshot,
      captureSnapshot: () => snapshot.captureSnapshot({
        profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
        inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
      }),
      target: { roots, installed: [], localMappings: [], rows: [] },
    });
    const normal = engine(world, livePort);
    assert.equal((await normal.undo({ revision: recovered.undoRevision })).status, 'undone');
    assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
    assert.equal(writes(world), dav);
    const nextHead = await publishFile(world, 'next server change\n');
    const nextDav = writes(world);
    assert.equal((await pull(normal)).status, 'applied');
    assert.equal(await readFile(profileFile, 'utf8'), 'next server change\n');
    assert.equal((await world.stateOf(B)).baseRevisionId, nextHead.revision);
    assert.equal(writes(world), nextDav);
  });
}

test('a retry from an unchanged approved before-image reuses the persisted wire revision and writes once', async (t) => {
  const { port, profileFile, transaction } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  const requests = [];
  let writesSeen = 0;
  const wrapped = {
    ...port,
    async apply(request) {
      const op = (await world.stateOf(B)).operation;
      assert.equal(request.planRevision, `${op.planRevision}#${op.desktopAttemptId}`);
      assert.equal(request.expectedLocalDigest, op.approvedTransactionDigest);
      requests.push(request.planRevision);
      if (requests.length === 1) return { status: 'unknown' };
      writesSeen++;
      return port.apply(request);
    },
  };
  const dav = writes(world);
  const first = await pull(engine(world, wrapped));
  assert.equal(first.code, 'local-apply-unknown');
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
  const recovered = await engine(world, wrapped).recover();
  assert.equal(recovered.code, 'local-resumed', JSON.stringify(recovered));
  assert.deepEqual(requests, [requests[0], requests[0]]);
  assert.equal(writesSeen, 1);
  assert.equal((await transaction.status()).lastCommitted.transactionId, 'tx-r22-1');
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
  assert.equal((await world.stateOf(B)).baseRevisionId, head.revision);
  assert.equal(writes(world), dav);
});

test('recovery does not call M5 without an expected identity after seeing no active journal', async (t) => {
  const { port, profileFile, transaction, files } = await fixture(t, false);
  const world = await setupWorld(t, { desktopB: port });
  await publishFile(world, 'approved pull\n');
  let request;
  let externalWrite = null;
  let unguardedRecoveryCalls = 0;
  let recoveryInput;
  const wrapped = {
    ...port,
    async apply(input) { request = input; return { status: 'unknown' }; },
    async recover(options) {
      if (!request) return port.recover(options);
      recoveryInput = options;
      if (!options?.expectedTransaction) unguardedRecoveryCalls++;
      return port.recover(options);
    },
    async status() {
      const observed = await port.status();
      if (request && externalWrite === null && (await world.stateOf(B)).operation.phase === 'local-unknown') {
        assert.equal(observed.transaction, null);
        externalWrite = await port.apply({ ...request, planRevision: 'a-separate-plan', syncAttempt: undefined });
        assert.equal(externalWrite.status, 'restart-pending');
      }
      return observed;
    },
  };
  const coordinator = engine(world, wrapped);
  assert.equal((await pull(coordinator)).code, 'local-apply-unknown');
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
  const dav = writes(world);
  const outcome = await coordinator.recover({ runningHostProvider: activation(files) });
  const desktop = await transaction.status();
  const state = await world.stateOf(B);
  assert.equal(writes(world), dav);
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
  assert.equal(state.baseRevisionId, null);
  assert.equal(state.undo, null);
  assert.ok(externalWrite);
  const evidence = JSON.stringify({ status: outcome.status, code: outcome.code, unguardedRecoveryCalls, hasExpected: Boolean(recoveryInput?.expectedTransaction), committed: desktop.lastCommitted?.transactionId, pending: desktop.transaction?.id, foreign: externalWrite.transactionId });
  assert.equal(unguardedRecoveryCalls, 0, evidence);
  assert.equal(desktop.transaction?.id, externalWrite.transactionId, evidence);
  assert.equal(desktop.lastCommitted, null, evidence);
});

/**
 * The genuine ordinary replay: the writer's reply carries the transaction id
 * of the write it just performed, so the coordinator can settle the operation
 * without any correlated proof.
 */
test('an ordinary replay that returns its transaction id settles the operation', async (t) => {
  const { port, profileFile, transaction } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let writeCalls = 0;
  const wrapped = {
    ...port,
    async apply(request) {
      writeCalls++;
      if (writeCalls === 1) return { status: 'unknown' };
      return port.apply(request);
    },
  };
  const coordinator = engine(world, wrapped);
  const first = await pull(coordinator);
  assert.equal(first.code, 'local-apply-unknown', JSON.stringify(first));
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
  const recovered = await coordinator.recover();
  assert.equal(recovered.code, 'local-resumed', JSON.stringify(recovered));
  assert.equal(writeCalls, 2);
  assert.equal((await transaction.status()).lastCommitted.transactionId, 'tx-r22-1');
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
  assert.equal((await world.stateOf(B)).baseRevisionId, head.revision);
  assert.equal((await world.stateOf(B)).operation, null);
});

/**
 * M13's ordinary proof correlates a committed record with the call that made
 * it: the wire plan revision, the approved digests and the raw images.
 */
test('an ordinary commit with M13 correlated proof settles the operation', async (t) => {
  const { port, profileFile, transaction } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let committed = null;
  const wrapped = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      committed = { ...result, request };
      return { status: 'unknown' };
    },
    async status() {
      const observed = await port.status();
      if (committed === null || observed.transaction !== null) return observed;
      const identity = committed.request ?? {};
      return {
        ...observed,
        lastCommitted: {
          ...observed.lastCommitted,
          proof: {
            identityVersion: 1,
            id: committed.transactionId,
            direction: 'apply',
            planRevision: identity.planRevision ?? null,
            dshVersion: identity.dshVersion ?? null,
            approvedSnapshotDigest: identity.approvedSnapshotDigest ?? null,
            approvedLocalDigest: identity.approvedLocalDigest ?? null,
            expectedAfterSnapshotDigest: identity.expectedAfterSnapshotDigest ?? null,
            rawBeforeDigest: identity.expectedLocalDigest ?? null,
            rawAfterDigest: await port.localDigest(),
            verificationState: 'verified',
          },
        },
      };
    },
    async localDigest() { return port.localDigest(); },
  };
  const coordinator = engine(world, wrapped);
  const applied = await pull(coordinator);
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal((await world.stateOf(B)).operation, null);
  assert.equal((await world.stateOf(B)).baseRevisionId, head.revision);
  assert.equal((await transaction.status()).lastCommitted.transactionId, committed.transactionId);
});

/**
 * A legacy durable record without an attempt identity cannot adopt a journal
 * that merely carries the same bare plan revision: that identity is
 * ambiguous, so the fence stays.
 */
test('a legacy unbound record never adopts a journal with the same bare plan revision', async (t) => {
  const { port, profileFile, transaction } = await fixture(t, false);
  const world = await setupWorld(t, { desktopB: port });
  await publishFile(world, 'approved pull\n');
  let approvedRequest = null;
  let exposeStatus = true;
  const coordinator = engine(world, {
    ...port,
    async apply(request) {
      approvedRequest = request;
      exposeStatus = false;
      return { status: 'unknown', code: 'offline-before-writer' };
    },
    async status() {
      if (!exposeStatus) throw new Error('status unavailable');
      return port.status();
    },
  });
  const outcome = await pull(coordinator);
  assert.equal(outcome.code, 'local-apply-unknown', JSON.stringify(outcome));
  const before = await world.stateOf(B);
  // A legacy record: no attempt identity.
  before.operation.desktopAttemptId = undefined;
  before.operation.desktopSyncAttempt = undefined;
  before.operation.desktopDispatch = undefined;
  await world.states[B].write(before);
  const legacy = await world.stateOf(B);
  assert.equal(legacy.operation.desktopAttemptId, undefined);
  assert.equal(legacy.operation.desktopTransactionId ?? null, null);
  // An independent call that carries the same bare plan revision.
  const independent = { ...approvedRequest, planRevision: legacy.operation.planRevision, syncAttempt: undefined };
  const applied = await port.apply(independent);
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied));
  const journal = (await transaction.status()).transaction;
  assert.equal(journal.planRevision, legacy.operation.planRevision);
  exposeStatus = true;
  const recovered = await engine(world, port).recover();
  const after = await world.stateOf(B);
  const evidence = JSON.stringify({ status: recovered.status, code: recovered.code, base: after.baseRevisionId, undo: Boolean(after.undo), journal: journal.id });
  assert.notEqual(recovered.status, 'applied', evidence);
  assert.equal(after.baseRevisionId, legacy.baseRevisionId, evidence);
  assert.equal((await transaction.status()).transaction?.id, journal.id, evidence);
});
