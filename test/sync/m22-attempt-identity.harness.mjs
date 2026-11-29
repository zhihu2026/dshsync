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

/**
 * The coordinator never reaches the M5 writer, so the durable operation has
 * no transaction identity. A journal that belongs to another call must not be
 * adopted, however well its semantic digests match.
 */
for (const variant of ['different plan', 'same plan, different raw approval', 'same plan, same raw, independent call']) {
  test(`the recovery keeps its fence for a real M5 journal from ${variant}`, async (t) => {
    const { port, profileFile, transaction, files } = await fixture(t, false);
    const world = await setupWorld(t, { desktopB: port });
    await publishFile(world, 'approved pull\n');
    let capturedRequest;
    let exposeStatus = true;
    let recoverCalls = 0;
    const coordinator = engine(world, {
      ...port,
      async apply(request) {
        capturedRequest = request;
        exposeStatus = false;
        return { status: 'unknown', code: 'offline-before-writer' };
      },
      async status() {
        if (!exposeStatus) throw new Error('status unavailable');
        return port.status();
      },
      async recover(input) {
        if (input?.expectedTransaction) recoverCalls++;
        return port.recover(input);
      },
    });
    const outcome = await pull(coordinator);
    assert.equal(outcome.code, 'local-apply-unknown');
    assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
    const before = await world.stateOf(B);
    const op = before.operation;
    assert.equal(op.desktopTransactionId ?? null, null);
    assert.equal(op.approvedTransactionDigest, await transaction.localDigest());

    const unrelatedRequest = { ...capturedRequest, syncAttempt: undefined };
    if (variant === 'different plan') {
      unrelatedRequest.planRevision = 'separate-approved-plan';
    } else if (variant === 'same plan, different raw approval') {
      unrelatedRequest.planRevision = `${op.planRevision}#independent-call`;
      const patchPath = join(files.profileDir, 'cordis.patch.yml');
      const patch = await readFile(patchPath, 'utf8');
      await writeFile(patchPath, `# unrelated local control edit\n${patch}`);
      unrelatedRequest.expectedLocalDigest = await transaction.localDigest();
      assert.notEqual(unrelatedRequest.expectedLocalDigest, op.approvedTransactionDigest);
    } else {
      // An independent normal M5 call with the same plan and the same raw
      // bytes: it does not carry this call's persisted attempt identity.
      unrelatedRequest.planRevision = op.planRevision;
      unrelatedRequest.expectedLocalDigest = op.approvedTransactionDigest;
    }
    const separateApplied = await port.apply(unrelatedRequest);
    assert.equal(separateApplied.status, 'restart-pending', JSON.stringify(separateApplied));
    const foreign = (await transaction.status()).transaction;
    assert.equal(foreign.planRevision, unrelatedRequest.planRevision);
    assert.equal(foreign.rawBeforeDigest, unrelatedRequest.expectedLocalDigest);
    for (const field of ['approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest']) {
      assert.equal(foreign[field], op[field]);
    }
    exposeStatus = true;
    const davWrites = writes(world);
    const recovered = await coordinator.recover({ runningHostProvider: activation(files) });
    const after = await world.stateOf(B);
    const status = await transaction.status();
    assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
    assert.equal(writes(world), davWrites);
    const evidence = {
      code: recovered.code ?? null, status: recovered.status, recoverCalls,
      operationId: after.operation?.desktopTransactionId ?? null, baseRevisionId: after.baseRevisionId,
      undo: Boolean(after.undo), desktopJournal: status.transaction?.id ?? null,
      desktopCommittedId: status.lastCommitted?.transactionId ?? null,
      approvedRaw: op.approvedTransactionDigest, journalRaw: foreign.rawBeforeDigest,
    };
    assert.notEqual(recovered.status, 'applied', JSON.stringify(evidence));
    assert.equal(recoverCalls, 0, JSON.stringify(evidence));
    assert.deepEqual(after, before, JSON.stringify(evidence));
    assert.equal(status.transaction?.id, foreign.id);
    const next = await coordinator.apply({ revision: op.planRevision, confirmFirstPull: true });
    assert.equal(next.code, 'operation-pending', JSON.stringify(next));
  });
}

test('a bound operation only accepts the journal of its own call', async (t) => {
  const { port, profileFile, transaction, files } = await fixture(t, false);
  const world = await setupWorld(t, { desktopB: port });
  await publishFile(world, 'approved pull\n');
  let exposeStatus = true;
  const coordinator = engine(world, {
    ...port,
    async apply(request) {
      exposeStatus = false;
      return { status: 'unknown', code: 'offline-before-writer' };
    },
    async status() {
      if (!exposeStatus) throw new Error('status unavailable');
      return port.status();
    },
  });
  const outcome = await pull(coordinator);
  assert.equal(outcome.code, 'local-apply-unknown');
  const before = await world.stateOf(B);
  assert.equal(before.operation.desktopTransactionId ?? null, null);
  // An independent call that copies the coordinator's own request, including
  // this call's persisted attempt identity, but writes against a different
  // local control image: the approved raw before-image still rejects it.
  const patchPath = join(files.profileDir, 'cordis.patch.yml');
  const patch = await readFile(patchPath, 'utf8');
  await writeFile(patchPath, `# unrelated local control edit\n${patch}`);
  const foreignRequest = { planRevision: before.operation.planRevision, expectedLocalDigest: await transaction.localDigest() };
  const foreign = await port.apply(foreignRequest);
  assert.equal(foreign.status, 'restart-pending');
  exposeStatus = true;
  const recovered = await coordinator.recover({ runningHostProvider: activation(files) });
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.deepEqual(await world.stateOf(B), before);
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
});

test('the recovery settles an activated ordinary M5 write and allows a later undo and sync', async (t) => {
  const { port, profileFile, transaction, files } = await fixture(t, false);
  const world = await setupWorld(t, { desktopB: port });
  const firstHead = await publishFile(world, 'approved pull\n');
  const initialDigest = await transaction.localDigest();
  let writeCalls = 0;
  let postApplyStatus = 0;
  let recoverCalls = 0;
  let failStatus = false;
  const coordinator = engine(world, {
    ...port,
    async apply(request) {
      writeCalls++;
      const result = await port.apply(request);
      assert.equal(result.status, 'restart-pending');
      failStatus = true;
      return { status: 'unknown' };
    },
    async status() {
      if (failStatus && ++postApplyStatus > 1) throw new Error('status unavailable');
      return port.status();
    },
    async recover(input) {
      if (input?.expectedTransaction) {
        recoverCalls++;
        const op = (await world.stateOf(B)).operation;
        assert.equal(op.desktopTransactionId, input.expectedTransaction.id);
        assert.equal(op.desktopRawAfterDigest, input.expectedTransaction.rawAfterDigest);
        assert.equal(op.approvedTransactionDigest, input.expectedTransaction.rawBeforeDigest);
      }
      return port.recover(input);
    },
  });
  const davWrites = writes(world);
  const first = await pull(coordinator);
  assert.equal(first.code, 'desktop-status-unreadable', JSON.stringify(first));
  const journal = (await transaction.status()).transaction;
  assert.equal(journal.rawBeforeDigest, initialDigest);
  assert.equal(journal.rawAfterDigest, await transaction.localDigest());
  failStatus = false;
  const recovered = await coordinator.recover({ runningHostProvider: activation(files) });
  assert.ok(['desktop-commit-proof-verified', 'desktop-commit-verified'].includes(recovered.code), JSON.stringify(recovered));
  const status = await transaction.status();
  assert.equal(status.transaction, null);
  assert.equal(status.lastCommitted.transactionId, journal.id);
  assert.equal(status.lastCommitted.receipt ?? null, null);
  assert.equal(await transaction.localDigest(), journal.rawAfterDigest);
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
  assert.equal(recoverCalls, 1);
  assert.equal(writeCalls, 1);
  assert.equal(writes(world), davWrites);
  const completed = await world.stateOf(B);
  assert.equal(completed.baseRevisionId, firstHead.revision);
  assert.equal(completed.operation, null);
  assert.equal(recovered.undoRevision, completed.undo.revision);

  // The undo and the next real sync both work afterwards.
  const followUpRoots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const liveTransaction = await createTransaction(files, {
    host: makeLiveHost(files),
    newId: (() => { let count = 0; return () => `tx-followup-${++count}`; })(),
  });
  const normalPort = {
    ...port,
    apply: (request) => buildDesktopPort({
      profileDir: files.profileDir, dshVersion: version, transaction: liveTransaction, projectSnapshot: snapshot.projectSnapshot,
      captureSnapshot: () => snapshot.captureSnapshot({
        profileDir: files.profileDir, dshVersion: version, dshHome: followUpRoots['dsh-home'], agentsHome: followUpRoots['agents-home'],
        inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
      }),
      target: { roots: followUpRoots, installed: [], localMappings: [], rows: [] },
    }).apply(request),
    status: () => liveTransaction.status(),
    recover: (input) => liveTransaction.recover(input),
  };
  const normal = engine(world, normalPort);
  const undone = await normal.undo({ revision: recovered.undoRevision });
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
  assert.equal((await world.stateOf(B)).baseRevisionId, firstHead.revision);
  assert.equal((await world.stateOf(B)).undo, null);
  assert.equal(writes(world), davWrites);
  const secondHead = await publishFile(world, 'subsequent sync\n');
  const afterPublish = writes(world);
  const next = await pull(normal);
  assert.equal(next.status, 'applied', JSON.stringify(next));
  assert.equal(await readFile(profileFile, 'utf8'), 'subsequent sync\n');
  assert.equal((await world.stateOf(B)).baseRevisionId, secondHead.revision);
  assert.equal((await world.stateOf(B)).operation, null);
  assert.equal(writes(world), afterPublish);
});

async function pendingPurePush(world, port, { land }) {
  let publishResult;
  const store = {
    ...world.stores[B],
    async publish(options) {
      if (!land) world.server.faults.putStatusEarly = ({ path }) => path.endsWith('/snapshots/head.json') ? { status: 503 } : undefined;
      try { publishResult = await world.stores[B].publish(options); } finally { delete world.server.faults.putStatusEarly; }
      return publishResult;
    },
    async readHead(options) {
      if (publishResult) throw new Error('pointer read unavailable to the coordinator');
      return world.stores[B].readHead(options);
    },
  };
  const coordinator = engine(world, port, store);
  const result = await coordinator.preview();
  assert.equal(result.status, 'ready');
  const applied = await coordinator.apply({ revision: result.observation.planRevision, seed: true });
  assert.equal(applied.status, 'unknown', JSON.stringify(applied));
  assert.equal(publishResult.status, land ? 'applied' : 'unknown');
  const op = (await world.stateOf(B)).operation;
  assert.deepEqual(op.localActions, []);
  assert.equal(op.phase, 'remote-pending');
  return op;
}

test('a known direct successor supersedes the attempt even without the older history', async (t) => {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  world.server.faults.onRequest = ({ method, path }) => (method === 'PUT' && path.includes('/history/') ? { status: 503 } : null);
  try {
    await publishFile(world, 'initial common contents\n');
  } finally {
    delete world.server.faults.onRequest;
  }
  const baseline = (await world.stores[B].readHead()).head;
  assert.ok(!(await world.stores[B].listHistory()).some((entry) => entry.head?.revision === baseline.revision));
  const coordinator = engine(world, port);
  assert.equal((await pull(coordinator)).status, 'applied');
  assert.equal((await world.stateOf(B)).baseRevisionId, baseline.revision);
  await coordinator.configure({ mode: 'bidirectional' });
  await writeFile(profileFile, 'draft to upload\n');
  const op = await pendingPurePush(world, port, { land: false });
  assert.equal(op.remoteBefore.revision, baseline.revision);
  assert.equal((await world.stores[B].readHead()).head.revision, baseline.revision);
  assert.equal((await world.stores[B].readRevision(op.target.revisionId)).id, op.target.revisionId);
  const child = await publishFile(world, 'other device changes different file\n', 'dsh-home');
  assert.equal(child.parent, baseline.revision);
  const history = await world.stores[B].listHistory();
  assert.deepEqual(history.filter((entry) => entry.head).map((entry) => entry.head.revision), [child.revision]);
  await writeFile(profileFile, 'local draft with further edits\n');
  const davBefore = writes(world);
  const first = await coordinator.recover();
  const second = await coordinator.recover();
  const after = await world.stateOf(B);
  assert.equal(writes(world), davBefore);
  assert.equal((await world.stores[B].readHead()).head.revision, child.revision);
  assert.equal(await readFile(profileFile, 'utf8'), 'local draft with further edits\n');
  assert.equal(after.baseRevisionId, baseline.revision);
  assert.equal(first.code, 'remote-superseded', JSON.stringify({ first: first.code, second: second.code, operation: after.operation?.phase }));
  assert.equal(after.operation, null);
  assert.equal(second.code, 'nothing-to-recover');
  const preview = await coordinator.preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const subsequent = await coordinator.apply({ revision: preview.observation.planRevision });
  assert.equal(subsequent.status, 'applied', JSON.stringify(subsequent));
});
