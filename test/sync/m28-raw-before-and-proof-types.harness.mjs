import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { fileItem } from './helpers/items.mjs';
import { DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const STALE = `sha256:${'0'.repeat(64)}`;
const OTHER = `sha256:${'1'.repeat(64)}`;

async function fixture(t) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const profileFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(profileFile, 'original\n');
  let transactionCount = 0;
  const transaction = await createTransaction(files, {
    host: makeLiveHost(files),
    newId: () => `tx-m28-${++transactionCount}`,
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

function engine(world, desktop) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store: world.stores[B], peers: world.peerRegistries[B], stateStore: world.states[B], desktop,
    deviceId: B, vaultId: world.vaultId, dshVersion: version, passphraseProvider: async () => world.passphrase, now: world.clock,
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

/**
 * The committed observation as the pending consumer sees it.
 *
 * `proof` is a function of the real last committed record, so a scenario can
 * keep the verified proof, mark it unverified, corrupt its shape, or withhold
 * it entirely.
 */
function observing(port, proof) {
  return {
    ...port,
    async status() {
      const observed = await port.status();
      const committed = observed.lastCommitted ?? null;
      if (!committed) return observed;
      const next = { ...observed, lastCommitted: { ...committed } };
      if (proof === undefined) delete next.lastCommitted.proof;
      else next.lastCommitted.proof = proof(committed.proof ?? null);
      return next;
    },
  };
}

/**
 * Performs the approved pull so that the real commit lands and its reply is
 * lost, then rewrites the durable record to the shape under test. The commit
 * is real in every case; only the evidence bound to it differs.
 */
async function bindRecord(t, shape = {}) {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let committedId = null;
  let hideCommitted = true;
  const lost = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      committedId = result?.transactionId ?? null;
      return { status: 'unknown' };
    },
    async status() {
      const observed = await port.status();
      // During the write the commit must not be observable, so the call
      // cannot settle in-line; recovery is what has to decide.
      if (hideCommitted && observed.lastCommitted) return { ...observed, lastCommitted: null };
      return observed;
    },
  };
  const first = await pull(engine(world, lost));
  assert.notEqual(first.status, 'applied', JSON.stringify(first));
  assert.equal(typeof committedId, 'string', 'the fixture commit must have happened');
  const state = await world.stateOf(B);
  const op = state.operation;
  assert.ok(op, `the fixture must leave a pending record: ${JSON.stringify(first)}`);
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
  const localDigest = await port.localDigest();
  assert.equal(op.approvedTransactionDigest, localDigest, 'the approved before-image must be the original image');

  op.desktopTransactionId = committedId;
  op.desktopIdentitySource = 'writer';
  if (shape.legacy) {
    op.desktopAttemptId = undefined;
    op.desktopSyncAttempt = undefined;
    op.desktopDispatch = undefined;
  }
  op.desktopRawAfterDigest = shape.after === 'live' ? localDigest : (shape.after ?? null);
  if (shape.before === 'approved') op.desktopRawBeforeDigest = op.approvedTransactionDigest;
  else if (shape.before !== undefined) op.desktopRawBeforeDigest = shape.before;
  if (shape.approvedTransactionDigest !== undefined) op.approvedTransactionDigest = shape.approvedTransactionDigest;
  await world.states[B].write(state);
  hideCommitted = false;
  return { world, port, profileFile, head, committedId, operation: (await world.stateOf(B)).operation, localDigest };
}

/**
 * The raw before-image of a proof must be compared strictly: two usable
 * digests, and equal. A missing or unusable digest on either side is not a
 * match.
 */
for (const scenario of [
  {
    name: 'a proof without a raw before-image',
    shape: { after: 'live' },
    proof: (proof) => { const next = { ...proof }; delete next.rawBeforeDigest; return next; },
    expected: 'desktop-commit-unproven',
  },
  {
    name: 'a proof whose raw before-image is not a digest',
    shape: { after: 'live' },
    proof: (proof) => ({ ...proof, rawBeforeDigest: 'not-a-digest' }),
    expected: 'desktop-commit-unproven',
  },
  {
    name: 'a proof whose raw before-image differs from the approved one',
    shape: { after: 'live' },
    proof: (proof) => ({ ...proof, rawBeforeDigest: OTHER }),
    expected: 'desktop-before-image-unverified',
  },
  {
    name: 'a proof whose raw before-image is null',
    shape: { after: 'live' },
    proof: (proof) => ({ ...proof, rawBeforeDigest: null }),
    expected: 'desktop-commit-unproven',
  },
]) {
  test(`${scenario.name} stays pending instead of completing the bound record`, async (t) => {
    const bound = await bindRecord(t, scenario.shape);
    const desktop = observing(bound.port, scenario.proof);
    const recovered = await engine(bound.world, desktop).recover();
    assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
    assert.equal(recovered.code, scenario.expected, JSON.stringify(recovered));
    const after = await bound.world.stateOf(B);
    assert.ok(after.operation, 'an unproven commit keeps the operation pending');
    assert.equal(after.baseRevisionId, null, 'an unproven commit must not advance the base');
    assert.equal(after.undo, null, 'an unproven commit must not expose an undo');
    assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
  });
}

/**
 * A proof that is present but structurally unusable must not be treated as
 * "no proof at all": that would let the writer's own id pass on its own.
 */
for (const scenario of [
  { name: 'a null proof', value: null },
  { name: 'a proof that is a string', value: 'verified' },
  { name: 'a proof that is a number', value: 1 },
  { name: 'a proof that is an array', value: [] },
  { name: 'a proof with a bad verification state', value: { verificationState: 'yes' } },
  { name: 'a proof with no fields at all', value: {} },
]) {
  test(`${scenario.name} never completes the bound record`, async (t) => {
    const bound = await bindRecord(t, { after: 'live' });
    const desktop = observing(bound.port, () => scenario.value);
    const recovered = await engine(bound.world, desktop).recover();
    assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
    assert.equal(recovered.code, 'desktop-commit-unproven', JSON.stringify(recovered));
    const after = await bound.world.stateOf(B);
    assert.ok(after.operation, 'an unusable proof keeps the operation pending');
    assert.equal(after.baseRevisionId, null);
    assert.equal(after.undo, null);
  });
}

/**
 * A legacy record whose commit the Desktop now reports with a proof: the
 * proof governs. An unverified or structurally invalid proof never falls back
 * to the historical evidence that the legacy gate would have accepted.
 */
for (const scenario of [
  { name: 'an unverified proof', value: { verificationState: 'unverified' } },
  { name: 'a null proof', value: null },
  { name: 'a string proof', value: 'verified' },
  { name: 'a proof with no fields at all', value: {} },
]) {
  test(`a legacy record with ${scenario.name} stays pending instead of using its historical evidence`, async (t) => {
    const bound = await bindRecord(t, { legacy: true, after: null, before: 'approved' });
    // The legacy gate alone would accept this record.
    assert.equal(bound.operation.desktopRawBeforeDigest, bound.operation.approvedTransactionDigest);
    const desktop = observing(bound.port, () => scenario.value);
    const recovered = await engine(bound.world, desktop).recover();
    assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
    assert.equal(recovered.code, 'desktop-commit-unproven', JSON.stringify(recovered));
    const after = await bound.world.stateOf(B);
    assert.ok(after.operation, 'a proof that cannot be used keeps the operation pending');
    assert.equal(after.baseRevisionId, null);
    assert.equal(after.undo, null);
    assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
  });
}

test('a legacy record whose Desktop reports no proof keeps its historical evidence', async (t) => {
  const bound = await bindRecord(t, { legacy: true, after: null, before: 'approved' });
  const recovered = await engine(bound.world, observing(bound.port, undefined)).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-verified');
  const after = await bound.world.stateOf(B);
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, bound.head.revision);
});

/**
 * A legacy durable record replayed through an upgraded writer.
 *
 * The record was written before the per-call attempt identity existed and its
 * local effect never landed, so recovery re-executes the write. The upgraded
 * writer speaks the ordinary proof contract, so the replay must carry its own
 * per-call identity — this call, not the bare approved plan revision that any
 * other call with the same plan could also use.
 */
async function legacyReplay(t) {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let approvedRevision = null;
  const bootstrap = {
    ...port,
    async apply() {
      // The writer never ran: the durable record keeps no transaction and
      // the local effect never landed.
      return { status: 'unknown', code: 'offline-before-writer' };
    },
  };
  const first = await pull(engine(world, bootstrap));
  assert.notEqual(first.status, 'applied', JSON.stringify(first));
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
  const state = await world.stateOf(B);
  const op = state.operation;
  assert.ok(op, `the fixture must leave a pending record: ${JSON.stringify(first)}`);
  approvedRevision = op.planRevision;
  // The record is what an older coordinator wrote: no per-call identity and
  // no bound transaction.
  op.desktopAttemptId = undefined;
  op.desktopSyncAttempt = undefined;
  op.desktopDispatch = undefined;
  op.desktopTransactionId = undefined;
  await world.states[B].write(state);
  assert.equal((await world.stateOf(B)).operation.desktopAttemptId, undefined);
  const localDigest = await port.localDigest();
  assert.equal((await world.stateOf(B)).operation.approvedTransactionDigest, localDigest);
  /**
   * Builds the recovery Desktop. `onWrite` observes the durable record at the
   * moment the writer is called and decides the reply.
   */
  const recoveryDesktop = (onWrite) => ({
    ...port,
    async apply(request) {
      const observed = await world.stateOf(B);
      return onWrite({ request, operation: observed.operation, identity: observed.operation?.desktopAttemptId });
    },
  });
  return { world, port, profileFile, head, approvedRevision, localDigest, recoveryDesktop };
}

/**
 * A legacy record that was already bound to a transaction, and whose local
 * effect still never landed, is replayed the same way. The replay is a new
 * transaction, so the old binding must not be mistaken for the replay's own
 * completion identity.
 */
test('a legacy bound record replayed into an upgraded writer drops the stale binding', async (t) => {
  const replay = await legacyReplay(t);
  const state = await replay.world.stateOf(B);
  // The old coordinator had bound this record to a transaction id.
  state.operation.desktopTransactionId = 'tx-legacy-bound';
  state.operation.desktopIdentitySource = 'journal';
  await replay.world.states[B].write(state);
  let seen = null;
  const desktop = replay.recoveryDesktop(async ({ request, identity, operation }) => {
    seen = { request, identity, operation };
    return replay.port.apply(request);
  });
  const recovered = await engine(replay.world, desktop).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.ok(seen, 'recovery must replay through the writer');
  assert.equal(typeof seen.identity, 'string', 'the replay must persist its own identity before the write');
  assert.equal(seen.request.planRevision, `${replay.approvedRevision}#${seen.identity}`);
  const after = await replay.world.stateOf(B);
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, replay.head.revision);
  assert.equal(await readFile(replay.profileFile, 'utf8'), 'approved pull\n');
});

test('a legacy record replayed into an upgraded writer carries a per-call identity', async (t) => {
  const replay = await legacyReplay(t);
  let seen = null;
  const desktop = replay.recoveryDesktop(async ({ request, identity }) => {
    seen = { request, identity };
    return replay.port.apply(request);
  });
  const recovered = await engine(replay.world, desktop).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.ok(seen, 'recovery must replay through the writer');
  assert.equal(typeof seen.identity, 'string', 'the replay identity must be persisted before the write');
  assert.notEqual(seen.identity.length, 0);
  assert.equal(seen.request.planRevision, `${replay.approvedRevision}#${seen.identity}`,
    'the replay must go to the writer under its own call identity');
  assert.notEqual(seen.request.planRevision, replay.approvedRevision);
  const after = await replay.world.stateOf(B);
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, replay.head.revision);
  assert.equal(await readFile(replay.profileFile, 'utf8'), 'approved pull\n');
});

test('a legacy replay whose reply is lost settles through the modern ordinary proof', async (t) => {
  const replay = await legacyReplay(t);
  let seen = null;
  const desktop = replay.recoveryDesktop(async ({ request, identity }) => {
    seen = { request, identity };
    // The replay commits for real, but its reply is lost.
    await replay.port.apply(request);
    return { status: 'unknown' };
  });
  const first = await engine(replay.world, desktop).recover();
  assert.equal(first.status, 'applied', JSON.stringify(first));
  assert.equal(first.code, 'local-resumed', JSON.stringify(first));
  assert.ok(seen && typeof seen.identity === 'string', 'the replay must carry this call identity');
  const after = await replay.world.stateOf(B);
  assert.equal(after.operation, null, 'the lost reply settles through the replay proof');
  assert.equal(after.baseRevisionId, replay.head.revision);
  assert.equal(await readFile(replay.profileFile, 'utf8'), 'approved pull\n');
  const committed = await replay.port.status();
  assert.equal(committed.lastCommitted?.proof?.verificationState, 'verified',
    'the upgraded writer must report a verified ordinary proof for the replay commit');
});

/**
 * Real applied-state drift for the ordinary proof.
 *
 * The Desktop decides its ordinary proof by re-reading the approved control
 * files and the applied portable files. A raw mode change that keeps the
 * file's normalised mode class is invisible to the coordinator's snapshot, so
 * only the Desktop's own re-check can catch it.
 *
 * By default the re-check is required: after the drift the proof must be
 * unverified and the coordinator must keep the record pending. The legacy
 * comparison against a Desktop that predates the re-check stays behind an
 * explicit switch:
 *
 * ```bash
 * MATRIX_EXPECT=legacy node --test test/sync/m28-raw-before-and-proof-types.harness.mjs
 * ```
 */
function writes(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK', 'MOVE']);
}

/**
 * Whether this run only compares against a Desktop that predates the
 * ordinary proof contract. The default requires the contract.
 */
function legacyExpectation() {
  return process.env.MATRIX_EXPECT === 'legacy';
}

async function committedLostReply(t) {
  const { port, profileFile, files } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let committedId = null;
  let hideCommitted = true;
  const lost = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      committedId = result?.transactionId ?? null;
      return { status: 'unknown' };
    },
    async status() {
      const observed = await port.status();
      if (hideCommitted && observed.lastCommitted) return { ...observed, lastCommitted: null };
      return observed;
    },
  };
  const first = await pull(engine(world, lost));
  assert.notEqual(first.status, 'applied', JSON.stringify(first));
  assert.equal(typeof committedId, 'string', 'the fixture commit must have happened');
  hideCommitted = false;
  const state = await world.stateOf(B);
  assert.ok(state.operation, `the fixture must leave a pending record: ${JSON.stringify(first)}`);
  // The lost reply leaves the record without a bound transaction id; the
  // ordinary proof is what has to correlate it with this call.
  assert.ok([undefined, null, committedId].includes(state.operation.desktopTransactionId),
    JSON.stringify(state.operation.desktopTransactionId));
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
  return { world, port, profileFile, files, head, committedId };
}

async function driftStaysPending(t, pickTarget) {
  const bound = await committedLostReply(t);
  const before = await bound.port.status();
  assert.equal(before.lastCommitted?.proof?.verificationState, 'verified',
    'the fixture commit must start with a verified ordinary proof');
  const target = pickTarget(bound);
  const mode = (await stat(target)).mode & 0o777;
  await chmod(target, mode === 0o644 ? 0o600 : 0o644);
  const drifted = await bound.port.status();
  if (legacyExpectation()) {
    // The legacy comparison: report what the pinned Desktop decided.
    t.skip(`legacy diagnostic: the pinned Desktop reports ${drifted.lastCommitted?.proof?.verificationState ?? 'no proof'} after the drift`);
    return;
  }
  assert.equal(drifted.lastCommitted.proof.verificationState, 'unverified',
    `a raw mode drift must make the proof unverified: ${JSON.stringify(drifted.lastCommitted.proof)}`);

  const davWrites = writes(bound.world);
  let replays = 0;
  let recoveries = 0;
  const desktop = {
    ...bound.port,
    async apply(request) {
      replays++;
      return bound.port.apply(request);
    },
    async recover(input) {
      recoveries++;
      return bound.port.recover(input);
    },
  };
  const recovered = await engine(bound.world, desktop).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-unproven', JSON.stringify(recovered));
  const state = await bound.world.stateOf(B);
  assert.ok(state.operation, 'a drifted applied state keeps the operation pending');
  if (state.operation.desktopTransactionId !== undefined) {
    assert.equal(state.operation.desktopTransactionId, bound.committedId, 'the pending record keeps its bound identity');
  }
  assert.equal(state.baseRevisionId, null, 'a drifted applied state must not advance the base');
  assert.equal(state.undo, null, 'a drifted applied state must not expose an undo');
  assert.equal(replays, 0, 'a drifted applied state must never replay the writer');
  assert.equal(recoveries, 0, 'a drifted applied state must never call the guarded recovery');
  assert.equal(writes(bound.world), davWrites, 'a drifted applied state must never republish');
  assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
}

test('an ordinary proof whose applied portable file mode drifted stays pending', async (t) => {
  await driftStaysPending(t, (bound) => bound.profileFile);
});

test('an ordinary proof whose control lockfile mode drifted stays pending', async (t) => {
  await driftStaysPending(t, (bound) => join(bound.files.profileDir, 'pnpm-lock.yaml'));
});

test('an ordinary proof with the applied state intact completes without a replay', async (t) => {
  const bound = await committedLostReply(t);
  const davWrites = writes(bound.world);
  let replays = 0;
  const desktop = {
    ...bound.port,
    async apply(request) {
      replays++;
      return bound.port.apply(request);
    },
  };
  const recovered = await engine(bound.world, desktop).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-proof-verified', JSON.stringify(recovered));
  assert.equal(replays, 0, 'a healthy applied state must not replay the writer');
  assert.equal(writes(bound.world), davWrites, 'a healthy applied state must not republish');
  const state = await bound.world.stateOf(B);
  assert.equal(state.operation, null);
  assert.equal(state.baseRevisionId, bound.head.revision);
});
