import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createSyncCoordinator } from '../../src/sync/index.mjs';
import { createInitialState, createMemoryStateStore, createFileStateStore } from '../../src/sync/state.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const worldHelpers = upstream?.world ?? {};
const itemHelpers = upstream?.items ?? {};
const { DEVICE_A, DEVICE_B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT, setupWorld } = worldHelpers;
const { fileItem, orderItem, pluginItem, settingItem } = itemHelpers;

const HEAD_PATH = (vaultId) => `/dshsync/v1/${vaultId}/snapshots/head.json`;

function alphaItems() {
  const plugin = pluginItem('alpha', '1.0.0');
  const order = orderItem('order:bundles', ['alpha']);
  const setting = settingItem('plugin-config:row-1#alpha#color', 'blue');
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'alpha instructions v1\n');
  return { items: [plugin, order, setting, file.item], file };
}

function seedAlpha(world, options = {}) {
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', options.agents ?? 'alpha instructions v1\n');
  const data = {
    items: [
      pluginItem('alpha', options.version ?? '1.0.0'),
      orderItem('order:bundles', ['alpha']),
      settingItem('plugin-config:row-1#alpha#color', options.color ?? 'blue'),
      file.item,
    ],
  };
  for (const item of data.items) {
    world.desktops[DEVICE_A].setItem(item, item.kind === 'file' ? file.blob : undefined);
  }
  return data;
}

async function bootstrap(world) {
  seedAlpha(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const init = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(init.status, 'applied', JSON.stringify(init));
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const joined = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(joined.status, 'applied', JSON.stringify(joined));
  return { init, preview, joined };
}

function initialState(world, deviceId, extra = {}) {
  const initial = createInitialState({ deviceId });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = world.paired;
  initial.settings = { mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin', 'instruction', 'skill'] };
  Object.assign(initial, extra);
  return initial;
}

function makeEngine(world, deviceId, options = {}) {
  const engine = createSyncEngine({
    plan: PLAN_PORT,
    store: options.store ?? world.stores[deviceId],
    peers: options.peers ?? world.peerRegistries[deviceId],
    snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT,
    desktop: options.desktop ?? world.desktops[deviceId],
    stateStore: options.stateStore ?? createMemoryStateStore(options.state ?? initialState(world, deviceId)),
    deviceId,
    vaultId: world.vaultId,
    dshVersion: options.dshVersion ?? world.versions[deviceId],
    passphraseProvider: async () => options.passphrase ?? world.passphrase,
    now: world.clock,
  });
  return engine;
}

function wrappedPublishStore(store, publish) {
  return {
    ...store,
    publish,
  };
}

test('uncertain publish that landed is reconciled without duplicate application', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  seedAlpha(world);
  const realPublish = world.stores[DEVICE_A].publish.bind(world.stores[DEVICE_A]);
  let publishCalls = 0;
  const wrapped = wrappedPublishStore(world.stores[DEVICE_A], async (options) => {
    publishCalls += 1;
    const result = await realPublish(options);
    return { status: 'unknown', revisionId: result.revisionId ?? createHash('sha256').update(options.sealedBytes).digest('hex') };
  });
  const engine = makeEngine(world, DEVICE_A, { store: wrapped });
  await engine.configure({ mode: 'bidirectional' });
  const applied = await engine.syncNow({ seed: true });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(publishCalls, 1);
  const head = await world.stores[DEVICE_A].readHead();
  assert.ok(head.head);
  assert.equal((await engine.recover()).status, 'noop');
  assert.equal(world.server.filePaths().filter((path) => path.endsWith('.seal')).length, 1);
});

test('uncertain publish that did not land stays pending, does not retry blindly, and resumes after preview', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  seedAlpha(world);
  let publishCalls = 0;
  const wrapped = wrappedPublishStore(world.stores[DEVICE_A], async (options) => {
    publishCalls += 1;
    if (publishCalls === 1) {
      return { status: 'unknown', revisionId: createHash('sha256').update(options.sealedBytes).digest('hex') };
    }
    return world.stores[DEVICE_A].publish(options);
  });
  const engine = makeEngine(world, DEVICE_A, { store: wrapped });
  await engine.configure({ mode: 'bidirectional' });
  const before = world.desktops[DEVICE_A].stateBytes();
  const applied = await engine.syncNow({ seed: true });
  assert.equal(applied.status, 'unknown', JSON.stringify(applied));
  assert.equal(applied.code, 'write-outcome-unknown');
  assert.equal(world.server.filePaths().includes(HEAD_PATH(world.vaultId)), false);
  assert.ok(world.desktops[DEVICE_A].stateBytes().equals(before));
  const recovered = await engine.recover();
  assert.equal(recovered.status, 'noop');
  assert.equal(recovered.code, 'write-not-applied');
  const state = world.stateOf(DEVICE_A);
  assert.equal((await state).pending, null);
  const preview = await engine.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const retried = await engine.apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(retried.status, 'applied', JSON.stringify(retried));
  const head = await world.stores[DEVICE_A].readHead();
  assert.ok(head.head);
});

test('local apply unknown with a real side effect is verified, not assumed lost', { skip: SKIP }, async (t) => {
  // The Desktop reports the lost write with a correlated ordinary proof, so
  // the coordinator can verify it instead of assuming it was lost.
  const world = await setupWorld(t, {
    desktopB: createFakeDesktop({ dshVersion: '0.2.2-rc.5', profile: 'beta', status: true, committedProof: true }),
  });
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const pushed = await world.engines[DEVICE_A].syncNow({});
  assert.equal(pushed.status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready');
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', code: 'apply-outcome-unknown', mutate: true });
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.changed.local, 1);
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'green');
});

test('a lost write without a correlated proof stays pending instead of completing', { skip: SKIP }, async (t) => {
  // The current Desktop contract reports no wire identity for an ordinary
  // commit, so the coordinator cannot verify the lost write and keeps it
  // pending instead of recording an unproven effect.
  const world = await setupWorld(t, {
    desktopB: createFakeDesktop({ dshVersion: '0.2.2-rc.5', profile: 'beta', status: true }),
  });
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow({})).status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready');
  const before = await world.stateOf(DEVICE_B);
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', code: 'apply-outcome-unknown', mutate: true });
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.ok(['pending', 'unknown'].includes(applied.status), JSON.stringify(applied));
  const state = await world.stateOf(DEVICE_B);
  assert.ok(state.operation, JSON.stringify(state.operation?.phase));
  assert.equal(state.baseRevisionId, before.baseRevisionId, 'an unproven write must not advance the base');
  assert.deepEqual(state.undo, before.undo, 'an unproven write must not expose a new undo');
});

test('known local rollback is explicit and leaves the profile usable', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const preview = await world.engines[DEVICE_B].preview({});
  const before = world.desktops[DEVICE_B].stateBytes();
  world.desktops[DEVICE_B].failNextApply({ status: 'rolled-back', code: 'install-failed' });
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'blocked', JSON.stringify(applied));
  assert.equal(applied.code, 'local-apply-rolled-back');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(before));
  assert.equal(world.server.filePaths().some((path) => path.includes('/revisions/') && path.endsWith('.seal')), true);
});

test('restart-pending stays pending until a later verified sync resolves it', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const baseBefore = (await world.stateOf(DEVICE_B)).baseRevisionId;
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const preview = await world.engines[DEVICE_B].preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'restart-pending', mutate: true });
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'pending', JSON.stringify(applied));
  assert.equal(applied.transaction.restartRequired, true);
  const state = await world.stateOf(DEVICE_B);
  assert.equal(state.baseRevisionId, baseBefore);
  assert.equal(state.localTransaction.state, 'pending');
  const status = await world.engines[DEVICE_B].status();
  assert.equal(status.transaction.state, 'pending');
  assert.equal(status.transaction.restartRequired, true);
  const recovered = await world.engines[DEVICE_B].recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'local-verified-applied');
  const nextPreview = await world.engines[DEVICE_B].preview({});
  assert.equal(nextPreview.status, 'noop', JSON.stringify(nextPreview));
  const completed = await world.engines[DEVICE_B].apply({ revision: nextPreview.observation.planRevision });
  assert.equal(completed.status, 'noop');
  assert.equal((await world.stateOf(DEVICE_B)).operation, null);
  assert.equal((await world.stateOf(DEVICE_B)).localTransaction, null);
});

test('a concurrent remote edit makes the old preview stale with no local write', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const preview = await world.engines[DEVICE_B].preview({});
  const localBefore = world.desktops[DEVICE_B].stateBytes();
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const pushed = await world.engines[DEVICE_A].syncNow({});
  assert.equal(pushed.status, 'applied');
  const headBefore = await world.stores[DEVICE_B].readHead();
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'stale-preview', JSON.stringify(applied));
  assert.equal(applied.code, 'head-changed');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore));
  const headAfter = await world.stores[DEVICE_B].readHead();
  assert.equal(headAfter.head.generation, headBefore.head.generation);
});

test('missing or unauthenticated peer records fail closed before any write', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const localBefore = world.desktops[DEVICE_A].stateBytes();
  const snapshotsBefore = world.server.filePaths().filter((path) => path.includes('/snapshots/')).slice();
  await world.removePeerRecord(DEVICE_B);
  const missing = await world.engines[DEVICE_A].preview({});
  assert.equal(missing.status, 'blocked', JSON.stringify(missing));
  assert.equal(missing.code, 'peer-version-missing');
  assert.ok(world.desktops[DEVICE_A].stateBytes().equals(localBefore));
  assert.deepEqual(world.server.filePaths().filter((path) => path.includes('/snapshots/')), snapshotsBefore);

  await world.registerVersion(DEVICE_B, world.versions[DEVICE_B], 2);
  await world.tamperPeerRecord(DEVICE_B);
  const tampered = await world.engines[DEVICE_A].preview({});
  assert.equal(tampered.status, 'blocked', JSON.stringify(tampered));
  assert.equal(tampered.code, 'passphrase');
  assert.ok(world.desktops[DEVICE_A].stateBytes().equals(localBefore));
});

test('invalid remote head can only be repaired with an explicit tag, auth and a saved valid revision', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const original = Buffer.from('{not-json-at-all', 'utf8');
  world.server.seedFile(HEAD_PATH(world.vaultId), original);
  const status = await world.engines[DEVICE_A].status();
  assert.equal(status.remote.valid, false);
  assert.equal(status.remote.invalid.reason, 'invalid-json');
  assert.match(status.remote.headGeneration, /^invalid:/);
  assert.match(status.remote.invalid.confirmationTag, /^dshsync-tag:/);

  const preview = await world.engines[DEVICE_A].preview({});
  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'head-invalid');
  const localBefore = world.desktops[DEVICE_A].stateBytes();
  const missingGeneration = await world.engines[DEVICE_A].repairRemote({
    confirmationTag: status.remote.invalid.confirmationTag,
  });
  assert.deepEqual({ status: missingGeneration.status, code: missingGeneration.code }, { status: 'blocked', code: 'invalid-request' });
  const badTag = await world.engines[DEVICE_A].repairRemote({
    expectedHeadGeneration: status.remote.headGeneration,
    confirmationTag: 'dshsync-tag:' + '0'.repeat(64),
  });
  assert.equal(badTag.status, 'stale-preview');
  assert.equal(badTag.code, 'confirmation-tag-mismatch');
  assert.ok(world.desktops[DEVICE_A].stateBytes().equals(localBefore));
  assert.deepEqual(world.server.read(HEAD_PATH(world.vaultId)), original);

  await world.tamperPeerRecord(DEVICE_B);
  const untrusted = await world.engines[DEVICE_A].repairRemote({
    expectedHeadGeneration: status.remote.headGeneration,
    confirmationTag: status.remote.invalid.confirmationTag,
  });
  assert.equal(untrusted.status, 'blocked');
  assert.equal(untrusted.code, 'passphrase');
  assert.deepEqual(world.server.read(HEAD_PATH(world.vaultId)), original);

  await world.removePeerRecord(DEVICE_B);
  await world.registerVersion(DEVICE_B, world.versions[DEVICE_B], 3);
  const repaired = await world.engines[DEVICE_A].repairRemote({
    expectedHeadGeneration: status.remote.headGeneration,
    confirmationTag: status.remote.invalid.confirmationTag,
  });
  assert.equal(repaired.status, 'repaired', JSON.stringify(repaired));
  assert.equal(repaired.revision, (await world.stateOf(DEVICE_A)).baseRevisionId);
  const head = await world.stores[DEVICE_A].readHead();
  assert.ok(head.head);
  assert.equal(head.head.revision, repaired.revision);
  const quarantine = world.server.filePaths().filter((path) => path.includes('/quarantine/heads/'));
  assert.equal(quarantine.length, 1);
  assert.deepEqual(world.server.read(quarantine[0]), original);
  const again = await world.engines[DEVICE_A].repairRemote({
    expectedHeadGeneration: status.remote.headGeneration,
    confirmationTag: status.remote.invalid.confirmationTag,
  });
  assert.equal(again.status, 'blocked');
  assert.equal(again.code, 'head-valid');
});

test('automatic tick obeys the configured mode and never promotes first join', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  seedAlpha(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  await world.engines[DEVICE_A].syncNow({ seed: true });

  const fresh = await world.engines[DEVICE_B].automaticTick();
  assert.equal(fresh.status, 'blocked', JSON.stringify(fresh));
  assert.equal(fresh.code, 'confirmation-required');
  assert.equal(world.desktops[DEVICE_B].captureCount(), 1);
  const before = world.desktops[DEVICE_B].stateBytes();
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(before));
  assert.equal((await world.stores[DEVICE_B].readHead()).head.deviceId, DEVICE_A);

  await world.engines[DEVICE_B].apply({
    revision: (await world.engines[DEVICE_B].preview({})).observation.planRevision,
    confirmFirstPull: true,
  });
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  world.server.requests.length = 0;
  const followed = await world.engines[DEVICE_B].automaticTick();
  assert.equal(followed.status, 'applied', JSON.stringify(followed));
  assert.equal(followed.changed.remote, 0);
  assert.deepEqual(
    world.server.requests.filter((entry) => ['PUT', 'DELETE', 'MKCOL'].includes(entry.method)),
    [],
  );

  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_B].setItem(pluginItem('alpha', '1.1.0'));
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'violet'));
  await world.engines[DEVICE_A].syncNow({});
  const merged = await world.engines[DEVICE_B].automaticTick();
  assert.equal(merged.status, 'applied', JSON.stringify(merged));
  assert.ok(merged.changed.remote >= 1);
  assert.equal((await world.stores[DEVICE_B].readHead()).head.deviceId, DEVICE_B);
});

test('automatic tick pauses on same-item conflict and duplicate ticks serialize', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'red'));
  const headBefore = await world.stores[DEVICE_B].readHead();
  const tick = await world.engines[DEVICE_B].automaticTick();
  assert.equal(tick.status, 'conflict', JSON.stringify(tick));
  assert.equal((await world.stores[DEVICE_B].readHead()).head.generation, headBefore.head.generation);
  const lastResult = (await world.stateOf(DEVICE_B)).lastResult;
  assert.equal(lastResult.status, 'conflict');
  assert.equal(lastResult.operation, 'auto');

  const disabled = await world.engines[DEVICE_B].follow({ enabled: false, intervalMinutes: 0 });
  assert.equal(disabled.enabled, false);
  const idle = await world.engines[DEVICE_B].automaticTick();
  assert.equal(idle.status, 'noop');
  assert.equal(idle.code, 'schedule-disabled');

  await world.engines[DEVICE_B].follow({ enabled: true, intervalMinutes: 3 });
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'blue'));
  const [first, second] = await Promise.all([
    world.engines[DEVICE_B].automaticTick(),
    world.engines[DEVICE_B].automaticTick(),
  ]);
  assert.equal([first.status, second.status].includes('applied'), true);
  assert.equal(world.server.filePaths().filter((path) => path.includes('/revisions/')).length >= 1, true);
});

test('M7 facade exposes the agreed surface, persists the opaque undo record, and reuses it after restart', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const dir = await mkdtemp(join(tmpdir(), 'dshsync-m6-'));
  const stateFile = join(dir, 'coordinator.json');
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const pushed = await world.engines[DEVICE_A].syncNow({});
  assert.equal(pushed.status, 'applied');
  const stateStore = await createFileStateStore({ directory: dir });
  await stateStore.write(initialState(world, DEVICE_B, {
    baseRevisionId: (await world.stores[DEVICE_A].readHead()).head.parent,
  }));

  const secrets = {
    passphrase: async () => world.passphrase,
    webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }),
  };
  const ports = {
    plan: PLAN_PORT,
    store: world.stores[DEVICE_B],
    peers: world.peerRegistries[DEVICE_B],
    snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT,
    desktop: world.desktops[DEVICE_B],
    state: stateStore,
  };
  const coordinator = await createSyncCoordinator({
    profileDir: dir,
    stateDir: dir,
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets,
    ports,
  });
  const status = await coordinator.status();
  assert.equal(status.mode, 'follow-server');
  assert.equal(status.paired, true);
  const preview = await coordinator.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.mode, 'follow-server');
  assert.deepEqual(
    Object.keys(preview.confirmation).sort(),
    ['firstJoin', 'firstPullConfirmationRequired', 'kind', 'needsInitialPublication', 'reasons', 'required', 'requiredInput', 'seedRequired'],
  );
  assert.equal(preview.confirmation.kind, null);
  assert.equal(preview.confirmation.firstJoin, false);
  assert.equal(preview.confirmation.needsInitialPublication, false);
  assert.equal(preview.confirmation.seedRequired, false);
  assert.equal(preview.schemaVersion, 1);
  assert.equal(status.schemaVersion, 1);
  const applied = await coordinator.apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.schemaVersion, 1);
  assert.equal(typeof applied.undoRevision, 'string');
  assert.equal(coordinator.automaticTick !== undefined, true);
  for (const method of ['status', 'connect', 'preview', 'apply', 'follow', 'followOnce', 'automaticTick', 'undo', 'restore', 'restoreUndo', 'repairRemote', 'resumeFollow', 'devices', 'syncNow', 'recover', 'clearLastResult', 'updateSettings', 'dispose']) {
    assert.equal(typeof coordinator[method], 'function', `missing ${method}`);
  }
  coordinator.dispose();
  const reopened = await createSyncCoordinator({
    profileDir: dir,
    stateDir: dir,
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets,
    ports,
  });
  const undone = await reopened.undo({ revision: applied.undoRevision });
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'blue');
});
