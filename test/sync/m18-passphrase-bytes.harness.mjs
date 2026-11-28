import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createMemoryStateStore, createInitialState } from '../../src/sync/state.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const worldHelpers = upstream?.world ?? {};
const itemHelpers = upstream?.items ?? {};
const { DEVICE_A, DEVICE_B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT, setupWorld } = worldHelpers;
const { settingItem } = itemHelpers;
const createPeerRegistry = upstream?.vault?.createPeerRegistry;

const CORRECT = 'correct horse battery staple 9f3a';
const WRONG = 'wrong passphrase for the byte protection test';

function engineWithPassphrase(world, deviceId, passphrase) {
  const peers = createPeerRegistry({
    store: world.stores[deviceId],
    passphrase,
    pairedDeviceIds: world.paired,
  });
  const initial = createInitialState({ deviceId });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = world.paired;
  initial.settings = { mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin', 'instruction', 'skill'] };
  const stateStore = createMemoryStateStore(initial);
  return {
    engine: createSyncEngine({
      plan: PLAN_PORT,
      store: world.stores[deviceId],
      peers,
      snapshots: SNAPSHOT_PORT,
      documents: DOCUMENTS_PORT,
      desktop: world.desktops[deviceId],
      stateStore,
      deviceId,
      vaultId: world.vaultId,
      dshVersion: world.versions[deviceId],
      passphraseProvider: async () => passphrase,
      now: world.clock,
    }),
    stateStore,
  };
}

/**
 * A wrong passphrase must stop the operation before any byte is written, on
 * this device and on the server. This is the original task-one requirement
 * that had no independent RED evidence: the assertion below fails when the
 * passphrase gate is weakened, so it observes a real behaviour rather than
 * a request that was merely sent.
 */
test('a wrong passphrase stops before any local or remote byte is written', { skip: SKIP }, async (t) => {
  const desktopA = createFakeDesktop({ dshVersion: '0.2.2-rc.5', profile: 'alpha' });
  const world = await setupWorld(t, { desktopA });
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'blue'));
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));

  const { engine: wrong } = engineWithPassphrase(world, DEVICE_B, WRONG);
  const localBefore = world.desktops[DEVICE_B].stateBytes();
  const remoteBefore = world.server.filePaths().slice();

  const preview = await wrong.preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'passphrase', 'a wrong passphrase must be refused as such');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore), 'the local bytes must be untouched');
  assert.deepEqual(world.server.filePaths(), remoteBefore, 'the server bytes must be untouched');

  const applied = await wrong.syncNow({ seed: true });
  assert.equal(applied.status, 'blocked', JSON.stringify(applied));
  assert.equal(applied.code, 'passphrase', 'a wrong passphrase must be refused as such');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore), 'the local bytes must be untouched');
  assert.deepEqual(world.server.filePaths(), remoteBefore, 'the server bytes must be untouched');

  // The correct passphrase still works, so the refusal above came from the
  // passphrase and not from a broken environment.
  const { engine: right } = engineWithPassphrase(world, DEVICE_B, CORRECT);
  const previewRight = await right.preview({});
  assert.equal(previewRight.status, 'ready', JSON.stringify(previewRight));
});
