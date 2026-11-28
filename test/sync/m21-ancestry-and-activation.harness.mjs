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
    newId: () => `tx-r21-${++transactionCount}`,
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

/** Makes the vault's history PUT fail, the way a temporary outage does. */
async function withoutHistory(world, work) {
  world.server.faults.onRequest = ({ method, path }) => (
    method === 'PUT' && path.includes('/history/') ? { status: 503 } : null
  );
  try { return await work(); } finally { delete world.server.faults.onRequest; }
}

/** A pure remote publish whose reply was lost after the commit. */
async function lostPublish(world, port, { seed = true, complete = false, historyFails = false } = {}) {
  let outcome;
  let reads = 0;
  const store = {
    ...world.stores[B],
    async publish(options) {
      const publish = () => world.stores[B].publish(options);
      outcome = await (historyFails ? withoutHistory(world, publish) : publish());
      assert.equal(outcome.status, 'applied');
      return outcome;
    },
    async readHead(options) {
      if (outcome && ++reads > (complete ? 1 : 0)) throw new Error('temporary coordinator read-back failure');
      return world.stores[B].readHead(options);
    },
  };
  const coordinator = engine(world, port, store);
  const preview = await coordinator.preview();
  assert.equal(preview.status, 'ready');
  const applied = await coordinator.apply({ revision: preview.observation.planRevision, seed });
  assert.equal(applied.status, 'unknown', JSON.stringify(applied));
  const { operation } = await world.stateOf(B);
  assert.deepEqual(operation.localActions, []);
  assert.equal(operation.phase, complete ? 'remote-committed' : 'remote-pending');
  assert.equal(operation.target.revisionId, outcome.revisionId);
  assert.equal(outcome.historyRecorded, !historyFails);
  return outcome.head;
}

/** A compatible durable record that carries only the committed revision. */
async function compatibleObservation(world) {
  const before = await world.states[B].read();
  assert.ok(before.operation.committed.generation && before.operation.committed.validator && before.operation.committed.rawDigest);
  before.operation.committed = { revision: before.operation.committed.revision };
  await world.states[B].write(before);
  assert.deepEqual((await world.stateOf(B)).operation.committed, before.operation.committed);
}

for (const scenario of ['complete', 'current', 'direct parent', 'multi-step', 'missing target', 'missing older suffix', 'compat multi-step', 'missing intermediate', 'intermediate read outage']) {
  test(`remote proof with ${scenario}`, async (t) => {
    const { port, profileFile } = await fixture(t);
    const world = await setupWorld(t, { desktopB: port });
    let base = null;
    if (scenario === 'missing older suffix') {
      base = await withoutHistory(world, () => publishFile(world, 'first common file\n'));
      assert.equal((await pull(engine(world, port))).status, 'applied');
      assert.equal((await world.stateOf(B)).baseRevisionId, base.revision);
      await writeFile(profileFile, 'new locally approved contents\n');
    }
    await engine(world, port).configure({ mode: 'bidirectional' });
    const candidate = await lostPublish(world, port, {
      seed: base === null,
      complete: ['complete', 'current', 'direct parent', 'compat multi-step'].includes(scenario),
      historyFails: scenario === 'missing target',
    });
    if (base) assert.equal(candidate.parent, base.revision);
    if (['current', 'direct parent', 'compat multi-step'].includes(scenario)) await compatibleObservation(world);
    let child;
    let newest = candidate;
    if (scenario !== 'current') {
      const publish = () => publishFile(world, 'next committed file\n', 'dsh-home');
      child = await (scenario === 'missing intermediate' ? withoutHistory(world, publish) : publish());
      assert.equal(child.parent, candidate.revision);
      newest = child;
    }
    if (child && scenario !== 'direct parent') {
      newest = await publishFile(world, 'newest committed file\n', 'dsh-home');
      assert.equal(newest.parent, child.revision);
    }
    const history = await world.stores[B].listHistory();
    const find = (head) => history.find((entry) => entry.head?.revision === head.revision && entry.invalidReason === null);
    if (child && scenario !== 'missing intermediate') assert.equal(find(child).head.parent, candidate.revision);
    if (scenario === 'missing target') assert.equal(find(candidate), undefined);
    if (scenario === 'missing older suffix') assert.equal(find(base), undefined);
    if (scenario === 'missing intermediate') assert.equal(find(child), undefined);
    assert.equal((await world.stores[B].readRevision(candidate.revision)).id, candidate.revision);
    await writeFile(profileFile, 'later local work\n');
    const writer = { captures: 0, writes: 0 };
    const noLocal = {
      ...port,
      async capture() { writer.captures++; throw new Error('remote only'); },
      async apply() { writer.writes++; throw new Error('remote only'); },
    };
    const writes = () => world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']);
    const startWrites = writes();
    const before = await world.stateOf(B);
    if (scenario === 'intermediate read outage') {
      const intermediateId = find(child).id;
      world.server.faults.onRequest = ({ method, path }) => method === 'GET' && path.endsWith(`/history/${intermediateId}.json`) ? { status: 503 } : null;
    }
    const recovery = await engine(world, noLocal).recover();
    const whileFaulted = await world.stateOf(B);
    const shouldStayPending = ['intermediate read outage', 'missing intermediate'].includes(scenario);
    if (shouldStayPending) {
      assert.equal(recovery.code, 'remote-commit-unverified');
      assert.deepEqual(whileFaulted, before);
      if (scenario === 'missing intermediate') {
        const fresh = engine(world, port);
        const preview = await fresh.preview();
        const again = await fresh.recover();
        assert.equal(again.code, 'remote-commit-unverified');
        assert.equal((await fresh.apply({ revision: preview.observation.planRevision })).code, 'operation-pending');
      }
      delete world.server.faults.onRequest;
    }
    const recovered = scenario === 'intermediate read outage' ? await engine(world, noLocal).recover() : recovery;
    assert.equal(writes(), startWrites, 'no remote write is repeated');
    assert.deepEqual(writer, { captures: 0, writes: 0 }, 'no local capture or write happens');
    assert.equal((await world.stores[B].readHead()).head.revision, newest.revision);
    assert.equal(await readFile(profileFile, 'utf8'), 'later local work\n');
    if (scenario === 'missing intermediate') return;
    const state = await world.stateOf(B);
    let nextRecovery;
    let nextApply;
    if (recovered.status === 'unknown') {
      const fresh = engine(world, port);
      nextRecovery = (await fresh.recover()).code ?? null;
      const preview = await fresh.preview();
      nextApply = (await fresh.apply({ revision: preview.observation.planRevision })).code ?? null;
      assert.equal(await readFile(profileFile, 'utf8'), 'later local work\n');
      assert.equal(writes(), startWrites);
    }
    assert.equal(recovered.status, 'applied', JSON.stringify({ code: recovered.code ?? null, nextRecovery, nextApply, base: state.baseRevisionId, pending: state.operation?.phase, candidate: candidate.revision }));
    assert.equal(state.baseRevisionId, candidate.revision);
    assert.equal(state.operation, null);
    assert.equal((await engine(world, noLocal).recover()).code, 'nothing-to-recover');
    if (scenario === 'multi-step') {
      const nextCoordinator = engine(world, port);
      const preview = await nextCoordinator.preview();
      assert.equal(preview.status, 'ready', JSON.stringify(preview));
      const next = await nextCoordinator.apply({ revision: preview.observation.planRevision });
      assert.equal(next.status, 'applied', JSON.stringify(next));
      assert.equal(await readFile(profileFile, 'utf8'), 'later local work\n');
    }
  });
}

/**
 * A parked M5 write stays pending while the Desktop status cannot be read,
 * and the recovery settles it once the status is observable again.
 */
for (const failFirstStatus of [false, true]) {
  test(`observable M5 recovery after ${failFirstStatus ? 'both status failures' : 'second status failure after binding'}`, async (t) => {
    const { port, profileFile, transaction, files } = await fixture(t, false);
    const world = await setupWorld(t, { desktopB: port });
    const head = await publishFile(world, 'server file pending activation\n');
    let applyCalls = 0;
    let failed = false;
    let postApplyStatus = 0;
    let desktopRecoveryCalls = 0;
    let actual;
    const wrapped = {
      ...port,
      async apply(request) {
        applyCalls++;
        actual = await port.apply(request);
        failed = true;
        return { status: 'unknown' };
      },
      async status() {
        if (failed) {
          postApplyStatus++;
          if (failFirstStatus || postApplyStatus > 1) throw new Error('temporary status fault');
        }
        return port.status();
      },
      async recover(request) { desktopRecoveryCalls++; return port.recover(request); },
    };
    const first = await pull(engine(world, wrapped));
    assert.equal(actual.status, 'restart-pending');
    assert.equal(first.code, 'desktop-status-unreadable');
    const journal = (await transaction.status()).transaction;
    assert.equal(await readFile(profileFile, 'utf8'), 'server file pending activation\n');
    // The Desktop journal carries this call's identity: the approved preview
    // plan revision plus the attempt id that was persisted before the write.
    const attempt = (await world.stateOf(B)).operation.desktopAttemptId;
    assert.equal(journal.planRevision, `${first.planRevision}#${attempt}`);
    const operation = (await world.stateOf(B)).operation;
    assert.equal(operation.desktopTransactionId ?? null, failFirstStatus ? null : journal.id);
    assert.equal((await world.stateOf(B)).baseRevisionId, null);
    assert.equal((await world.stateOf(B)).undo, null);
    failed = false;
    const provider = async () => ({ pid: process.pid, profileDir: files.profileDir, bootId: 'fixture-running-host-after', inventory: await files.inventory() });
    const coordinator = engine(world, wrapped);
    const recovered = await coordinator.recover({ runningHostProvider: provider });
    const disk = await transaction.status();
    if (!failFirstStatus) {
      assert.equal(disk.transaction, null, JSON.stringify(recovered));
      assert.equal(disk.lastCommitted.transactionId, journal.id);
      assert.equal(await transaction.localDigest(), operation.desktopRawAfterDigest, 'M5 after-image must match the bound WAL');
    }
    assert.equal(await readFile(profileFile, 'utf8'), 'server file pending activation\n');
    const again = await coordinator.recover({ runningHostProvider: provider });
    const evidence = {
      code: recovered.code ?? null, status: recovered.status, again: again.code ?? null,
      transaction: disk.transaction?.state ?? null, committed: disk.lastCommitted?.transactionId ?? null,
      receipt: Boolean(disk.lastCommitted?.receipt), desktopRecoveryCalls, applyCalls,
    };
    if (recovered.status !== 'applied') {
      assert.equal(again.code, recovered.code, JSON.stringify(evidence));
      assert.ok((await world.stateOf(B)).operation);
      assert.equal((await world.stateOf(B)).baseRevisionId, null);
      assert.equal((await world.stateOf(B)).undo, null);
      const preview = await coordinator.preview();
      assert.equal((await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true })).code, 'operation-pending');
    }
    assert.equal(recovered.status, 'applied', JSON.stringify(evidence));
    assert.equal(applyCalls, 1, 'the file is written once');
    assert.equal((await world.stateOf(B)).baseRevisionId, head.revision);
    assert.equal((await world.stateOf(B)).operation, null);
  });
}

test('aligned recovery still requires both authenticated paired records and matching running version', async (t) => {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  await engine(world, port).configure({ mode: 'bidirectional' });
  const candidate = await lostPublish(world, port, { complete: true });
  const newer = '0.2.2-rc.6';
  await world.registerVersion(A, newer);
  const before = await world.stateOf(B);
  assert.equal((await engine(world, port).recover()).code, 'recovery-peer-version-mismatch');
  assert.deepEqual(await world.stateOf(B), before);
  await world.registerVersion(B, newer);
  assert.equal((await engine(world, port).recover()).code, 'recovery-running-version-mismatch');
  assert.deepEqual(await world.stateOf(B), before);
  await world.removePeerRecord(A);
  let captures = 0;
  const noLocal = { ...port, async capture() { captures++; throw new Error('remote only'); } };
  const upgraded = engine(world, noLocal, world.stores[B], world.peerRegistries[B], newer);
  assert.equal((await upgraded.recover()).code, 'recovery-peer-version-missing');
  assert.deepEqual(await world.stateOf(B), before);
  await world.registerVersion(A, newer, 3);
  const settled = await upgraded.recover();
  assert.equal(settled.code, 'remote-only-recovered');
  assert.equal((await world.stateOf(B)).baseRevisionId, candidate.revision);
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
  assert.equal(captures, 0);
});
