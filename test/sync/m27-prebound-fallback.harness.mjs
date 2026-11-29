import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { fileItem } from './helpers/items.mjs';
import { DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const STALE = `sha256:${'0'.repeat(64)}`;

async function fixture(t) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const profileFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(profileFile, 'original\n');
  let transactionCount = 0;
  const transaction = await createTransaction(files, {
    host: makeLiveHost(files),
    newId: () => `tx-m27-${++transactionCount}`,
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
 * `proof` is a function of the real last committed record so a scenario can
 * keep the verified proof, mark it unverified, or withhold it entirely — the
 * three shapes the modern ordinary contract can report.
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
async function bindRecord(t, shape) {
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
  await world.states[B].write(state);
  hideCommitted = false;
  return { world, port, profileFile, head, committedId, operation: (await world.stateOf(B)).operation, localDigest };
}

const MODERN = { legacy: false, after: null };
const LEGACY_BEFORE_IMAGE = { legacy: true, after: null, before: 'approved' };
const LIVE_IMAGE = { legacy: true, after: 'live' };
const MODERN_LIVE_IMAGE = { legacy: false, after: 'live' };

test('a modern bound record without an ordinary proof stays pending', async (t) => {
  const bound = await bindRecord(t, MODERN);
  const recovered = await engine(bound.world, observing(bound.port, undefined)).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-unproven', JSON.stringify(recovered));
  const after = await bound.world.stateOf(B);
  assert.ok(after.operation, 'a modern record without a proof keeps the operation pending');
  assert.equal(after.baseRevisionId, null, 'an unproven commit must not advance the base');
  assert.equal(after.undo, null, 'an unproven commit must not expose an undo');
  // The write itself landed; only the evidence that would let the coordinator
  // claim it is missing.
  assert.equal(await readFile(bound.profileFile, 'utf8'), 'approved pull\n');
});

test('a modern bound record with an unverified ordinary proof stays pending', async (t) => {
  const bound = await bindRecord(t, MODERN);
  const desktop = observing(bound.port, (proof) => ({ ...proof, verificationState: 'unverified' }));
  const recovered = await engine(bound.world, desktop).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-unproven', JSON.stringify(recovered));
  const after = await bound.world.stateOf(B);
  assert.ok(after.operation);
  assert.equal(after.baseRevisionId, null);
});

test('a modern bound record with a stale ordinary proof stays pending', async (t) => {
  const bound = await bindRecord(t, MODERN);
  const desktop = observing(bound.port, (proof) => ({ ...proof, rawAfterDigest: STALE }));
  const recovered = await engine(bound.world, desktop).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-after-image-unverified', JSON.stringify(recovered));
  const after = await bound.world.stateOf(B);
  assert.ok(after.operation);
  assert.equal(after.baseRevisionId, null);
});

test('an unreadable Desktop status keeps the bound record pending', async (t) => {
  const bound = await bindRecord(t, MODERN);
  const desktop = {
    ...bound.port,
    async status() { throw new Error('temporary status failure'); },
  };
  const recovered = await engine(bound.world, desktop).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-status-failed', JSON.stringify(recovered));
  const after = await bound.world.stateOf(B);
  assert.ok(after.operation, 'an unreadable status must not clear the record');
  assert.equal(after.baseRevisionId, null);
});

test('a legacy record with an unreadable live image never falls back to its before-image', async (t) => {
  const bound = await bindRecord(t, { legacy: true, after: 'live' });
  // A Desktop that predates the ordinary proof contract: the legacy record
  // keeps its own image gate.
  const old = observing(bound.port, undefined);
  const desktop = {
    ...old,
    async localDigest() { throw new Error('temporary digest failure'); },
  };
  const recovered = await engine(bound.world, desktop).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-local-digest-unavailable', JSON.stringify(recovered));
  const after = await bound.world.stateOf(B);
  assert.ok(after.operation);
  assert.equal(after.baseRevisionId, null);
});

test('a legacy record with a mismatched live image never falls back to its before-image', async (t) => {
  const bound = await bindRecord(t, { legacy: true, after: 'live' });
  const old = observing(bound.port, undefined);
  const desktop = {
    ...old,
    async localDigest() { return STALE; },
  };
  const recovered = await engine(bound.world, desktop).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-after-image-unverified', JSON.stringify(recovered));
  const after = await bound.world.stateOf(B);
  assert.ok(after.operation);
  assert.equal(after.baseRevisionId, null);
});

test('a legacy bound record keeps completing through its historical before-image', async (t) => {
  const bound = await bindRecord(t, LEGACY_BEFORE_IMAGE);
  assert.equal(bound.operation.desktopAttemptId, undefined);
  assert.equal(bound.operation.desktopRawAfterDigest, null);
  assert.equal(bound.operation.desktopRawBeforeDigest, bound.operation.approvedTransactionDigest);
  const recovered = await engine(bound.world, observing(bound.port, undefined)).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-verified');
  const after = await bound.world.stateOf(B);
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, bound.head.revision);
  assert.equal(after.undo !== null, true);
});

test('a legacy bound record keeps completing through its live current image', async (t) => {
  const bound = await bindRecord(t, LIVE_IMAGE);
  assert.equal(bound.operation.desktopAttemptId, undefined);
  assert.equal(bound.operation.desktopRawAfterDigest, bound.localDigest);
  const recovered = await engine(bound.world, observing(bound.port, undefined)).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-verified');
  const after = await bound.world.stateOf(B);
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, bound.head.revision);
});

test('a legacy bound record with an unrelated before-image stays pending', async (t) => {
  const bound = await bindRecord(t, { legacy: true, after: null, before: STALE });
  const recovered = await engine(bound.world, observing(bound.port, undefined)).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  const after = await bound.world.stateOf(B);
  assert.ok(after.operation);
  assert.equal(after.baseRevisionId, null);
});

test('a modern bound record with a verified proof and live image completes', async (t) => {
  const bound = await bindRecord(t, MODERN_LIVE_IMAGE);
  const recovered = await engine(bound.world, observing(bound.port, (proof) => proof)).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.ok(['desktop-commit-proof-verified', 'desktop-commit-verified'].includes(recovered.code), JSON.stringify(recovered));
  const after = await bound.world.stateOf(B);
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, bound.head.revision);
});
