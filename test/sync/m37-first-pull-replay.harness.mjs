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

test('a first-pull replay with a changed raw control image rejects locally without corrupting the WAL', async (t) => {
  const world = await setupWorld(t, { versionA: version, versionB: version });
  const published = await world.publishDirect({ items: [plugin] });
  assert.equal(published.status, 'applied', JSON.stringify(published));
  const approvedHead = await world.stores[B].readHead();
  const semanticBefore = world.desktops[B].listItems();
  let rawDigest = 'sha256:approved-before-image';
  let applyCount = 0;
  const desktop = {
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
  };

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

  rawDigest = 'sha256:changed-after-hot-plugin-replacement';
  const requestsBeforeRecover = world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']);
  const recovered = await coordinator.recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'plan-mismatch', JSON.stringify(recovered));
  assert.notEqual(recovered.code, 'unexpected', JSON.stringify(recovered));
  assert.equal(applyCount, 2, 'recovery should make one guarded replay attempt');

  const after = await world.states[B].read();
  assert.equal(after.operation, null, JSON.stringify(after));
  assert.equal(after.baseRevisionId, null, 'a rejected local pull must not advance the base');
  assert.deepEqual(world.desktops[B].listItems(), semanticBefore, 'the stale raw before-image must not mutate local semantic state');
  const currentHead = await world.stores[B].readHead();
  assert.deepEqual(currentHead.head, approvedHead.head, 'recovery must not change the server head');
  assert.equal(world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']), requestsBeforeRecover, 'recovery must not republish');

  const fresh = await engine(world, desktop).preview({});
  assert.equal(fresh.status, 'ready', JSON.stringify(fresh));
});
