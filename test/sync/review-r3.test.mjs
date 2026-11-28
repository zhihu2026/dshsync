import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSyncCoordinator } from '../../src/sync/index.mjs';
import { createInitialState, createFileStateStore } from '../../src/sync/state.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const { pluginItem, orderItem, settingItem, fileItem } = upstream?.items ?? {};
const {
  DEVICE_A, DEVICE_B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT, setupWorld,
} = upstream?.world ?? {};

const COLOR = 'plugin-config:row-1#alpha#color';

function seed(world) {
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'v1\n');
  for (const item of [pluginItem('alpha', '1.0.0'), orderItem('order:bundles', ['alpha']), settingItem(COLOR, 'blue'), file.item]) {
    world.desktops[DEVICE_A].setItem(item, item.kind === 'file' ? file.blob : undefined);
  }
}

async function bootstrap(world) {
  seed(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  await world.engines[DEVICE_A].syncNow({ seed: true });
  const preview = await world.engines[DEVICE_B].preview({});
  await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

function initialState(world, deviceId, overrides = {}) {
  const initial = createInitialState({ deviceId });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = [DEVICE_A, DEVICE_B];
  initial.settings = { mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin', 'instruction', 'skill'] };
  return Object.assign(initial, overrides);
}

async function facadeWithFileStore(t, world, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dshsync-m6-r14-'));
  const stateFile = join(dir, 'coordinator.json');
  const stateStore = await createFileStateStore({ directory: dir });
  await stateStore.write(options.state ?? initialState(world, DEVICE_B));
  const secrets = options.secrets ?? {
    passphrase: async () => world.passphrase,
    webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }),
  };
  const coordinator = await createSyncCoordinator({
    profileDir: dir,
    stateDir: dir,
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets,
    ports: {
      plan: PLAN_PORT,
      store: world.stores[DEVICE_B],
      peers: world.peerRegistries[DEVICE_B],
      snapshots: SNAPSHOT_PORT,
      documents: DOCUMENTS_PORT,
      desktop: world.desktops[DEVICE_B],
      state: stateStore,
    },
  });
  return { coordinator, stateFile, stateStore };
}

test('automatic sync with a wrong passphrase keeps the real state file bytes', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const head = (await world.stores[DEVICE_B].readHead()).head.revision;
  const { coordinator, stateFile } = await facadeWithFileStore(t, world, {
    state: initialState(world, DEVICE_B, { baseRevisionId: head, categoryBases: { plugin: head, instruction: head, skill: head } }),
    secrets: {
      passphrase: async () => 'incorrect passphrase',
      webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }),
    },
  });
  const before = await readFile(stateFile);
  const tick = await coordinator.automaticTick({});
  assert.equal(tick.status, 'blocked', JSON.stringify(tick));
  assert.equal(tick.code, 'passphrase', JSON.stringify(tick));
  assert.equal((await readFile(stateFile)).equals(before), true, 'a passphrase refusal must not rewrite the state file');
});

test('automatic sync with a peer version mismatch keeps the real state file bytes', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.registerVersion(DEVICE_A, '0.2.3-rc.6');
  const { coordinator, stateFile } = await facadeWithFileStore(t, world, {
    state: initialState(world, DEVICE_B, { baseRevisionId: (await world.stores[DEVICE_B].readHead()).head.revision }),
  });
  const before = await readFile(stateFile);
  const tick = await coordinator.automaticTick({});
  assert.equal(tick.status, 'blocked', JSON.stringify(tick));
  assert.equal(tick.code, 'peer-version-mismatch', JSON.stringify(tick));
  assert.equal((await readFile(stateFile)).equals(before), true, 'a version refusal must not rewrite the state file');
});
