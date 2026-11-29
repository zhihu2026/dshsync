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

async function fixture(t) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const profileFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(profileFile, 'original\n');
  let transactionCount = 0;
  const transaction = await createTransaction(files, {
    host: makeLiveHost(files),
    newId: () => `tx-m30-${++transactionCount}`,
  });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  return { port, profileFile, transaction, files, roots };
}

function engine(world, desktop, dshVersion = version) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store: world.stores[B], peers: world.peerRegistries[B], stateStore: world.states[B], desktop,
    deviceId: B, vaultId: world.vaultId, dshVersion, passphraseProvider: async () => world.passphrase, now: world.clock,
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
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  return coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

function davWrites(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']);
}

/**
 * A legacy durable record: written before the per-call attempt identity
 * existed, with no bound transaction either.
 *
 * The record is produced by the current engine and then reduced to that
 * shape, which is what a coordinator from before the per-call identity
 * persisted.
 */
async function legacyUnboundRecord(t) {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let request = null;
  const desktop = {
    ...port,
    async apply(input) {
      request = input;
      return { status: 'unknown' };
    },
  };
  assert.notEqual((await pull(engine(world, desktop))).status, 'applied');
  const before = await world.stateOf(B);
  assert.ok(before.operation, 'the fixture must leave a pending record');
  assert.equal(before.operation.desktopTransactionId ?? null, null);
  before.operation.desktopAttemptId = undefined;
  before.operation.desktopSyncAttempt = undefined;
  before.operation.desktopDispatch = undefined;
  await world.states[B].write(before);
  const legacy = await world.stateOf(B);
  assert.equal(legacy.operation.desktopAttemptId, undefined);
  assert.equal(legacy.operation.desktopTransactionId ?? null, null);
  return { world, port, profileFile, head, request, operation: legacy.operation };
}

test('a legacy unbound record never claims an independently committed ordinary write', async (t) => {
  const bound = await legacyUnboundRecord(t);
  // An independent call that copies the coordinator's own request but goes to
  // the writer under the bare approved plan revision: no call identity, so
  // nothing names this call.
  const independent = await bound.port.apply({ ...bound.request, planRevision: bound.operation.planRevision, syncAttempt: undefined });
  assert.equal(independent.status, 'committed', JSON.stringify(independent));
  const status = await bound.port.status();
  assert.equal(status.transaction, null);
  const proof = status.lastCommitted.proof;
  assert.equal(proof.verificationState, 'verified');
  assert.equal(proof.id, independent.transactionId);
  assert.equal(proof.planRevision, bound.operation.planRevision);
  assert.equal(proof.rawBeforeDigest, bound.operation.approvedTransactionDigest);
  assert.equal(proof.rawAfterDigest, await bound.port.localDigest());
  for (const field of ['approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest']) {
    assert.equal(proof[field], bound.operation[field], field);
  }

  const writes = davWrites(bound.world);
  const outcome = await engine(bound.world, bound.port).recover();
  const after = await bound.world.stateOf(B);
  assert.equal(davWrites(bound.world), writes, 'the recovery must not republish');
  assert.notEqual(outcome.status, 'applied', JSON.stringify({ outcome, base: after.baseRevisionId, undo: Boolean(after.undo) }));
  assert.equal(after.baseRevisionId, null, 'an unclaimed commit must not advance the base');
  assert.equal(after.undo, null, 'an unclaimed commit must not expose an undo');
  assert.ok(after.operation, 'an unclaimed commit keeps the operation pending');
  assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
});

test('a legacy bound record still settles the commit it is bound to', async (t) => {
  const bound = await legacyUnboundRecord(t);
  const independent = await bound.port.apply({ ...bound.request, planRevision: bound.operation.planRevision, syncAttempt: undefined });
  assert.equal(independent.status, 'committed', JSON.stringify(independent));
  // The legacy record is bound to that very transaction: the identity is the
  // one thing that can name this call for it.
  const state = await bound.world.stateOf(B);
  state.operation.desktopTransactionId = independent.transactionId;
  state.operation.desktopIdentitySource = 'writer';
  await bound.world.states[B].write(state);

  const outcome = await engine(bound.world, bound.port).recover();
  assert.equal(outcome.status, 'applied', JSON.stringify(outcome));
  const after = await bound.world.stateOf(B);
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, bound.head.revision);
  assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
});

/**
 * A committed ordinary pull whose reply was lost, recovered after both
 * authenticated peers moved to the same version.
 */
async function lostReplyPull(t) {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let statusAvailable = false;
  const running = { version };
  let attempts = 0;
  const lossy = {
    ...port,
    async capture(options) { return { ...await port.capture(options), dshVersion: running.version }; },
    async apply(request) {
      attempts += 1;
      assert.equal((await port.apply(request)).status, 'committed');
      return { status: 'unknown' };
    },
    async status() {
      if (!statusAvailable) throw new Error('temporary Desktop status outage');
      return port.status();
    },
  };
  assert.notEqual((await pull(engine(world, lossy))).status, 'applied');
  const before = await world.stateOf(B);
  assert.ok(before.operation, 'the fixture must leave a pending record');
  assert.equal(before.baseRevisionId, null);
  assert.equal(before.undo, null);
  const proof = (await port.status()).lastCommitted.proof;
  assert.equal(proof.verificationState, 'verified');
  assert.equal(proof.planRevision, `${before.operation.planRevision}#${before.operation.desktopAttemptId}`);
  assert.equal(proof.rawAfterDigest, await port.localDigest());
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
  statusAvailable = true;
  return { world, port, profileFile, head, lossy, running, before, attempts: () => attempts };
}

test('a committed pull settles read-only once both authenticated peers agree', async (t) => {
  const bound = await lostReplyPull(t);
  const world = bound.world;
  const runningVersion = '0.2.2-rc.6';
  bound.running.version = runningVersion;
  await world.registerVersion(B, runningVersion, 2);
  const upgraded = engine(world, bound.lossy, runningVersion);
  // One peer has moved: the versions disagree, so the operation stays locked.
  const duringUpgrade = await upgraded.recover();
  assert.equal(duringUpgrade.code, 'recovery-peer-version-mismatch', JSON.stringify(duringUpgrade));
  assert.deepEqual(await world.stateOf(B), bound.before);

  await world.registerVersion(A, runningVersion, 2);
  const writes = davWrites(world);
  const preview = await upgraded.preview();
  assert.ok(['ready', 'noop'].includes(preview.status), JSON.stringify(preview));
  const recovered = await upgraded.recover();
  const after = await world.stateOf(B);
  assert.equal(davWrites(world), writes, 'the read-only settlement must not republish');
  assert.equal(bound.attempts(), 1, 'the read-only settlement must not replay the writer');
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-proof-verified', JSON.stringify(recovered));
  assert.equal(after.baseRevisionId, bound.head.revision);
  assert.equal(after.operation, null);
  assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
});

/**
 * An ordinary pull that landed, a later server revision, and an unrelated
 * Desktop transaction that is still waiting for activation.
 */
async function unrelatedPendingTransaction(t, movedHead, unrelated = true) {
  const { port, profileFile, files } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let statusAvailable = false;
  const lossy = {
    ...port,
    async apply(request) {
      assert.equal((await port.apply(request)).status, 'committed');
      return { status: 'unknown' };
    },
    async status() {
      if (!statusAvailable) throw new Error('temporary Desktop status outage');
      return port.status();
    },
  };
  assert.notEqual((await pull(engine(world, lossy))).status, 'applied');
  const before = await world.stateOf(B);
  assert.ok(before.operation, 'the fixture must leave a pending record');
  assert.equal(before.baseRevisionId, null);
  assert.equal(before.undo, null);

  let newest = null;
  if (movedHead) {
    newest = await publishFile(world, 'later server edit\n');
    assert.equal(newest.parent, head.revision);
  }
  if (unrelated) {
    const independent = await createTransaction(files, { newId: () => 'independent-pending' });
    const externalText = 'independent untracked file\n';
    const staged = await independent.apply({
      ...requestWith({
        planRevision: 'unrelated-standalone-request',
        files: { writes: [{ root: 'agents-home', path: 'local-only.md', data: externalText, contentDigest: digestFile(externalText), mode: 0o644 }] },
      }),
    });
    assert.equal(staged.status, 'restart-pending', JSON.stringify(staged));
    assert.equal(await readFile(join(files.agentsHome, 'local-only.md'), 'utf8'), externalText);
    const status = await port.status();
    assert.equal(status.transaction.id, 'independent-pending');
    assert.equal(status.transaction.planRevision, 'unrelated-standalone-request');
    assert.equal(status.lastCommitted.proof.verificationState, 'verified');
    assert.equal(status.lastCommitted.proof.rawAfterDigest, await port.localDigest());
  }
  statusAvailable = true;
  return { world, port, profileFile, files, head, newest, lossy, before };
}

for (const movedHead of [false, true]) {
  test(`an unrelated active Desktop transaction blocks the settlement with a ${movedHead ? 'moved' : 'stable'} head`, async (t) => {
    const bound = await unrelatedPendingTransaction(t, movedHead);
    const writes = davWrites(bound.world);
    const calls = { apply: 0, recover: 0 };
    const recovered = await engine(bound.world, {
      ...bound.lossy,
      async recover() { calls.recover += 1; throw new Error('unexpected Desktop recover'); },
      async apply() { calls.apply += 1; throw new Error('unexpected Desktop writer replay'); },
    }).recover();
    const after = await bound.world.stateOf(B);
    assert.equal(davWrites(bound.world), writes, 'a blocked settlement must not republish');
    assert.deepEqual(calls, { apply: 0, recover: 0 }, 'a blocked settlement must not touch the writer');
    assert.notEqual(recovered.status, 'applied', JSON.stringify({ recovered, base: after.baseRevisionId, undo: Boolean(after.undo), pending: Boolean(after.operation) }));
    assert.deepEqual(after, bound.before, 'the pending record, the base and the undo must be untouched');
    assert.equal((await bound.port.status()).transaction.id, 'independent-pending', 'the unrelated transaction stays pending');
    assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
  });
}

test('a moved head without an active Desktop transaction still settles the landed effect', async (t) => {
  // Nothing of the Desktop's own is pending, so the landed effect settles.
  const bound = await unrelatedPendingTransaction(t, true, false);
  const writes = davWrites(bound.world);
  const recovered = await engine(bound.world, bound.lossy).recover();
  const after = await bound.world.stateOf(B);
  assert.equal(davWrites(bound.world), writes, 'the settlement must not republish');
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, bound.head.revision);
  assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
});
