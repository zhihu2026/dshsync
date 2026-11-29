import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';
import { pluginItem } from './helpers/items.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';

const version = '0.2.2-rc.5';
const plugin = pluginItem('@fixture/replay-plugin', '1.0.0');

function engine(world, desktop) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT,
    snapshots: SYNC_MODULES.SNAPSHOT_PORT,
    documents: SYNC_MODULES.DOCUMENTS_PORT,
    store: world.stores[B],
    peers: world.peerRegistries[B],
    stateStore: world.states[B],
    desktop,
    deviceId: B,
    vaultId: world.vaultId,
    dshVersion: version,
    passphraseProvider: async () => world.passphrase,
    now: world.clock,
  });
}

function davWrites(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']);
}

/**
 * The first pull fails with a lost/legacy writer reply, leaving a durable
 * local-unknown record. `desktop` is built against the returned world, so the
 * caller supplies a factory that receives it.
 */
async function pendingFirstPull(t, makeDesktop) {
  const world = await setupWorld(t, { versionA: version, versionB: version });
  const published = await world.publishDirect({ items: [plugin] });
  assert.equal(published.status, 'applied', JSON.stringify(published));
  const approvedHead = await world.stores[B].readHead();
  const semanticBefore = world.desktops[B].listItems();
  const desktop = makeDesktop(world);
  const coordinator = engine(world, desktop);
  const preview = await coordinator.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.confirmation.required, true, JSON.stringify(preview.confirmation));
  const firstApply = await coordinator.apply({
    revision: preview.observation.planRevision,
    confirmFirstPull: true,
  });
  assert.equal(firstApply.status, 'unknown', JSON.stringify(firstApply));
  assert.equal(firstApply.code, 'local-apply-unknown', JSON.stringify(firstApply));
  const pending = await world.states[B].read();
  assert.equal(pending.operation.phase, 'local-unknown', JSON.stringify(pending.operation));
  assert.equal(pending.operation.reason, 'unexpected', JSON.stringify(pending.operation));
  return { world, desktop, coordinator, approvedHead, semanticBefore, pending };
}

test('a first-pull replay with a changed raw control image rejects locally without corrupting the WAL', async (t) => {
  let rawDigest = 'sha256:approved-before-image';
  let applyCount = 0;
  const fixture = await pendingFirstPull(t, (world) => ({
    ...world.desktops[B],
    async localDigest() {
      return rawDigest;
    },
    async status() {
      return { transaction: null, invalidJournal: false, lastCommitted: null };
    },
    async apply(request) {
      applyCount += 1;
      if (applyCount === 1) throw new Error('legacy Desktop apply failure');
      if (request.expectedLocalDigest !== rawDigest) {
        return { status: 'rejected', code: 'plan-mismatch', targetUntouched: true };
      }
      return world.desktops[B].apply(request);
    },
  }));
  const { world } = fixture;

  rawDigest = 'sha256:changed-after-hot-plugin-replacement';
  const requestsBeforeRecover = davWrites(world);
  const recovered = await fixture.coordinator.recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'plan-mismatch', JSON.stringify(recovered));
  assert.notEqual(recovered.code, 'unexpected', JSON.stringify(recovered));
  assert.equal(applyCount, 2, 'recovery should make one guarded replay attempt');

  const after = await world.states[B].read();
  assert.equal(after.operation, null, JSON.stringify(after));
  assert.equal(after.baseRevisionId, null, 'a rejected local pull must not advance the base');
  assert.deepEqual(world.desktops[B].listItems(), fixture.semanticBefore, 'the stale raw before-image must not mutate local semantic state');
  const currentHead = await world.stores[B].readHead();
  assert.deepEqual(currentHead.head, fixture.approvedHead.head, 'recovery must not change the server head');
  assert.equal(davWrites(world), requestsBeforeRecover, 'recovery must not republish');

  const fresh = await engine(world, fixture.desktop).preview({});
  assert.equal(fresh.status, 'ready', JSON.stringify(fresh));
});

test('an unreadable Desktop journal keeps the first-pull WAL and never replays', async (t) => {
  let applyCount = 0;
  const fixture = await pendingFirstPull(t, (world) => ({
    ...world.desktops[B],
    async localDigest() {
      return 'sha256:changed-after-hot-plugin-replacement';
    },
    // The pinned Desktop reports a corrupt journal without a transaction
    // object; the refusal only proves that no replay wrote.
    async status() {
      return { transaction: null, invalidJournal: true };
    },
    async apply(request) {
      applyCount += 1;
      if (applyCount === 1) throw new Error('legacy Desktop apply failure');
      return { status: 'rejected', code: 'transaction-pending' };
    },
  }));
  const { world } = fixture;
  const before = await world.stateOf(B);
  const writes = davWrites(world);

  const recovered = await fixture.coordinator.recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-journal-needs-attention', JSON.stringify(recovered));
  assert.equal(applyCount, 1, 'a corrupt journal must stop the recovery before the writer');
  assert.equal(davWrites(world), writes, 'the blocked recovery must not write to the server');

  const after = await world.stateOf(B);
  assert.deepEqual(after.operation, before.operation, 'an unverified first write must keep its durable record');
  assert.equal(after.operation.phase, 'local-unknown');
  assert.equal(after.baseRevisionId, null);
  assert.equal(after.undo, null);
  assert.deepEqual(world.desktops[B].listItems(), fixture.semanticBefore);
  assert.deepEqual((await world.stores[B].readHead()).head, fixture.approvedHead.head);
});

test('a pending journal reported by the writer keeps the WAL instead of clearing it', async (t) => {  let applyCount = 0;
  const fixture = await pendingFirstPull(t, (world) => ({
    ...world.desktops[B],
    async localDigest() {
      return 'sha256:changed-after-hot-plugin-replacement';
    },
    // The read-only check is clean, but the writer refuses because another
    // journal appeared between the check and the write.
    async status() {
      return { transaction: null, invalidJournal: false, lastCommitted: null };
    },
    async apply(request) {
      applyCount += 1;
      if (applyCount === 1) throw new Error('legacy Desktop apply failure');
      return {
        status: 'rejected',
        code: 'transaction-pending',
        refusals: [{ area: 'transaction', reason: 'transaction-pending' }],
      };
    },
  }));
  const { world } = fixture;
  const before = await world.stateOf(B);
  const writes = davWrites(world);

  const recovered = await fixture.coordinator.recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(applyCount, 2, 'the guarded replay attempt is allowed to reach the writer');
  assert.equal(davWrites(world), writes, 'the pending recovery must not write to the server');

  const after = await world.stateOf(B);
  assert.deepEqual(after.operation.localActions, before.operation.localActions, 'the pending record must keep its approved actions');
  assert.equal(after.operation.phase, 'local-unknown');
  assert.equal(after.operation.reason, 'unexpected');
  assert.equal(after.baseRevisionId, null);
  assert.equal(after.undo, null);
  assert.deepEqual(world.desktops[B].listItems(), fixture.semanticBefore);
  assert.deepEqual((await world.stores[B].readHead()).head, fixture.approvedHead.head);

  // A later recovery still finds the same record and stays fenced.
  const again = await fixture.coordinator.recover();
  assert.equal(again.status, 'unknown', JSON.stringify(again));
  assert.equal((await world.stateOf(B)).operation.phase, 'local-unknown');
});
