import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncCoordinator } from '../../src/sync/index.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createInitialState, createMemoryStateStore } from '../../src/sync/state.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const { pluginItem, orderItem, settingItem, fileItem } = upstream?.items ?? {};
const {
  DEVICE_A, DEVICE_B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT, setupWorld,
} = upstream?.world ?? {};

const COLOR = 'plugin-config:row-1#alpha#color';
const SIZE = 'plugin-config:row-1#alpha#size';

function seed(world) {
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'v1\n');
  for (const item of [pluginItem('alpha', '1.0.0'), orderItem('order:bundles', ['alpha']), settingItem(COLOR, 'blue'), file.item]) {
    world.desktops[DEVICE_A].setItem(item, item.kind === 'file' ? file.blob : undefined);
  }
}

async function bootstrap(world) {
  seed(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const init = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(init.status, 'applied', JSON.stringify(init));
  const preview = await world.engines[DEVICE_B].preview({});
  const joined = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(joined.status, 'applied', JSON.stringify(joined));
}

function engineFor(world, deviceId, options = {}) {
  const initial = createInitialState({ deviceId });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = world.paired;
  initial.settings = { mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin', 'instruction', 'skill'] };
  return createSyncEngine({
    plan: PLAN_PORT,
    store: options.store ?? world.stores[deviceId],
    peers: options.peers ?? world.peerRegistries[deviceId],
    snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT,
    desktop: options.desktop ?? world.desktops[deviceId],
    stateStore: options.stateStore ?? createMemoryStateStore(options.state ?? initial),
    deviceId,
    vaultId: world.vaultId,
    dshVersion: options.dshVersion ?? world.versions[deviceId],
    passphraseProvider: async () => options.passphrase ?? world.passphrase,
    now: world.clock,
  });
}

function recordingDesktop(desktop, sink, extra = {}) {
  return {
    ...desktop,
    async apply(request) {
      sink.push(request);
      return desktop.apply(request);
    },
    ...extra,
  };
}

test('a recovered scoped follow records the adopted category as common history', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem(COLOR, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const head = (await world.stores[DEVICE_A].readHead()).head.revision;
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  const pulled = await world.engines[DEVICE_B].followOnce({ categories: ['plugin'] });
  assert.equal(pulled.status, 'unknown', JSON.stringify(pulled));
  const recovered = await world.engines[DEVICE_B].recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const state = await world.stateOf(DEVICE_B);
  assert.equal(state.categoryBases?.plugin, head, 'the recovered scoped pull must record the adopted category');
  assert.notEqual(state.categoryBases?.instruction, head, 'an untouched category must not join the common history');
});

test('a scoped restore that recovers an unknown write records the adopted category', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem(COLOR, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const head = (await world.stores[DEVICE_A].readHead()).head.revision;
  const preview = await world.engines[DEVICE_B].preview({ categories: ['plugin'] });
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  const restored = await world.engines[DEVICE_B].restore({
    expectedHeadGeneration: preview.observation.headGeneration,
    confirmationTag: preview.observation.confirmationTag,
  });
  assert.equal(restored.status, 'unknown', JSON.stringify(restored));
  const recovered = await world.engines[DEVICE_B].recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const state = await world.stateOf(DEVICE_B);
  assert.equal(state.categoryBases?.plugin, head, 'a recovered scoped restore must record the category it replaced');
});

test('undo never moves the common base', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem(COLOR, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const pulled = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(pulled.status, 'applied', JSON.stringify(pulled));
  const after = (await world.stateOf(DEVICE_B)).baseRevisionId;
  assert.ok(after);
  const undone = await world.engines[DEVICE_B].undo();
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  assert.equal((await world.stateOf(DEVICE_B)).baseRevisionId, after, 'undo must not move the remote base');
});

test('a recovery replay carries the approved after-image proof to the desktop', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem(COLOR, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const requests = [];
  const desktop = recordingDesktop(world.desktops[DEVICE_B], requests);
  const engine = engineFor(world, DEVICE_B, { desktop, stateStore: world.states[DEVICE_B] });
  const preview = await engine.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  assert.equal((await engine.apply({ revision: preview.observation.planRevision })).status, 'unknown');
  requests.length = 0;
  const recovered = await engine.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(requests.length, 1, JSON.stringify(requests));
  assert.equal(typeof requests[0].expectedAfterSnapshotDigest, 'string', 'the replay must carry the after-image proof');
});

test('a pending restore undo binds the desktop journal identity', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem(COLOR, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  const restored = await world.engines[DEVICE_B].restore({
    expectedHeadGeneration: preview.observation.headGeneration,
    confirmationTag: preview.observation.confirmationTag,
  });
  assert.equal(restored.status, 'restored', JSON.stringify(restored));
  const restoreRecord = (await world.stateOf(DEVICE_B)).restoreUndo;
  // The journal carries this call's identity: the approved plan revision plus
  // the attempt id the coordinator persisted before the write.
  const journal = async () => {
    const op = (await world.states[DEVICE_B].read()).operation ?? null;
    const attempt = typeof op?.desktopAttemptId === 'string' && op.desktopAttemptId.length > 0 ? op.desktopAttemptId : null;
    return {
      id: 'journal-restore-undo',
      direction: 'apply',
      planRevision: attempt === null ? restoreRecord.planRevision : `${restoreRecord.planRevision}#${attempt}`,
      state: 'restart-pending',
      mode: 'live',
      reason: 'row-not-yet-addressable',
      startedAt: '2026-01-01T00:00:00.000Z',
      envelopeDigest: 'sha256:envelope',
      rawBeforeDigest: 'sha256:before',
      rawAfterDigest: null,
    };
  };
  const desktop = recordingDesktop(world.desktops[DEVICE_B], [], { status: async () => ({ transaction: await journal() }) });
  const engine = engineFor(world, DEVICE_B, { desktop, stateStore: world.states[DEVICE_B] });
  world.desktops[DEVICE_B].failNextApply({ status: 'restart-pending' });
  const undone = await engine.restoreUndo({});
  assert.equal(undone.status, 'pending', JSON.stringify(undone));
  const op = (await world.stateOf(DEVICE_B)).operation;
  assert.equal(op?.desktopTransactionId, (await journal()).id, 'a pending restore undo must bind the journal identity');
});

test('a published legacy operation with no retirement proof keeps its WAL', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  const desktop = recordingDesktop(world.desktops[DEVICE_B], [], { status: async () => ({ transaction: null }) });
  const engine = engineFor(world, DEVICE_B, { desktop, stateStore: world.states[DEVICE_B] });
  world.desktops[DEVICE_B].setItem(settingItem(SIZE, 'large'));
  world.desktops[DEVICE_A].setItem(settingItem(COLOR, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const preview = await engine.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  const applied = await engine.apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'unknown', JSON.stringify(applied));
  world.desktops[DEVICE_A].setItem(settingItem(COLOR, 'amber'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const before = await world.stateOf(DEVICE_B);
  const recovered = await engine.recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'recovery-head-changed');
  assert.equal((await world.stateOf(DEVICE_B)).operation.id, before.operation.id);
});

test('a wrong passphrase on a fresh device keeps the state file byte-identical', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const stateStore = createMemoryStateStore(createInitialState({ deviceId: DEVICE_B }));
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets: { passphrase: async () => 'incorrect passphrase', webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }) },
    ports: { state: stateStore },
  });
  const before = JSON.stringify(stateStore.snapshot());
  const result = await coordinator.syncNow({});
  assert.equal(result.code, 'passphrase', JSON.stringify(result));
  assert.equal(JSON.stringify(stateStore.snapshot()), before, 'a refused passphrase must not rewrite the state file');
});

test('a peer version mismatch keeps the state file byte-identical', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.registerVersion(DEVICE_B, '0.2.3-rc.6');
  const initial = createInitialState({ deviceId: DEVICE_B });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = world.paired;
  initial.baseRevisionId = (await world.stores[DEVICE_B].readHead()).head.revision;
  initial.connectionId = null;
  const stateStore = createMemoryStateStore(initial);
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }) },
    ports: { state: stateStore },
  });
  const before = JSON.stringify(stateStore.snapshot());
  const result = await coordinator.syncNow({});
  assert.equal(result.code, 'peer-version-mismatch', JSON.stringify(result));
  assert.equal(JSON.stringify(stateStore.snapshot()), before, 'a refused version gate must not rewrite the state file');
});

test('rebinding to another vault clears the category history', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const stateStore = createMemoryStateStore(createInitialState({ deviceId: DEVICE_B }));
  const ports = {
    plan: PLAN_PORT,
    store: world.stores[DEVICE_B],
    peers: world.peerRegistries[DEVICE_B],
    snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT,
    desktop: world.desktops[DEVICE_B],
    state: stateStore,
  };
  const first = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin'] }), update: async () => {} },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }) },
    ports,
  });
  const connected = await first.connect({ pairWith: [DEVICE_A, DEVICE_B] });
  assert.equal(connected.vaultId, world.vaultId, JSON.stringify(connected));
  world.desktops[DEVICE_B].setItem(settingItem(COLOR, 'red'));
  const preview = await first.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const adopted = await first.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(adopted.status, 'applied', JSON.stringify(adopted));
  assert.ok((await stateStore.read()).categoryBases, 'the first adoption records a category history');

  const second = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin'] }), update: async () => {} },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: world.server.url, vaultId: 'vault-sync-b' }) },
    ports,
  });
  const rebound = await second.connect({ pairWith: [DEVICE_A, DEVICE_B] });
  assert.equal(rebound.vaultId, 'vault-sync-b', JSON.stringify(rebound));
  const state = await stateStore.read();
  assert.equal(state.categoryBases, null, 'a new vault must not keep the old category history');
  const next = await second.preview({});
  assert.notEqual(next.code, 'base-revision-missing', JSON.stringify(next));
});

test('an empty category scope records no common history and no rejoin', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ categories: [] });
  const preview = await world.engines[DEVICE_B].preview({});
  assert.notEqual(preview.confirmation?.reasons?.includes('category-rejoin'), true, JSON.stringify(preview.confirmation));
  const state = await world.stateOf(DEVICE_B);
  const bases = state.categoryBases;
  if (bases !== null && bases !== undefined) {
    assert.equal(Object.values(bases).some((value) => value === null), false, JSON.stringify(bases));
  }
});
