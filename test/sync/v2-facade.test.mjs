import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSyncCoordinator, createSyncEngine } from '../../src/sync/index.mjs';
import { createInitialState, createMemoryStateStore } from '../../src/sync/state.mjs';
import { createVaultStore, createWebDavTransport } from '../../src/vault/index.mjs';
import { DOCUMENTS_PORT, PLAN_PORT, SNAPSHOT_PORT, setupWorld, DEVICE_A } from './helpers/world.mjs';
import { fileItem } from './helpers/items.mjs';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { startLoopbackDav } from '../vault/helpers/loopback-dav.mjs';

const dshVersion = '0.2.2-rc.5';
const passphrase = 'isolated facade fixture passphrase';
const vaultId = 'facade-fixture';

function legacyBinding(baseUrl, username, id) {
  const endpoint = baseUrl.replace(/\/+$/, '');
  return createHash('sha256').update(`${endpoint}\u0000${username}\u0000${id}`).digest('hex');
}

async function makeCoordinator(t, { server, id = vaultId, state, desktop, settings, ports = {}, baseUrl, username, password, secret = passphrase }) {
  const dir = await mkdtemp(join(tmpdir(), 'dshsync-v2-facade-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const facade = await createSyncCoordinator({
    profileDir: dir,
    stateDir: dir,
    desktop: { version: dshVersion },
    secrets: { passphrase: async () => secret, webdav: async () => ({ baseUrl: baseUrl ?? server.url, vaultId: id, username, password }) },
    settings,
    ports: { desktop: desktop ?? createFakeDesktop(), ...(state ? { state } : {}), ...ports },
  });
  t.after(() => facade.dispose());
  return facade;
}

async function startServer(t, options) {
  const server = await startLoopbackDav(options);
  t.after(() => server.close());
  return server;
}

async function publishLegacy(server, { id = vaultId, username, password, marker = 'remote/SKILL.md' } = {}) {
  const transport = createWebDavTransport({ baseUrl: server.url, ...(username ? { username, password } : {}) });
  const legacy = createVaultStore({ transport, vaultId: id, deviceId: 'device-legacy' });
  const { item, blob } = fileItem('skill', 'agents-home', marker, 'legacy contents');
  const entries = await DOCUMENTS_PORT.encode({
    items: [item], source: { kind: 'dsh-desktop', dshVersion, os: 'test', profile: 'legacy' }, readBlob: () => blob,
  });
  const old = await legacy.publish({ sealedBytes: SNAPSHOT_PORT.pack(entries, passphrase) });
  assert.equal(old.status, 'applied');
  return { legacy, transport, old, item };
}

function writes(requests) {
  return requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method));
}

test('the production facade connects a single device to v2 with the new sync defaults', async (t) => {
  const server = await startServer(t);
  const facade = await makeCoordinator(t, { server });
  const before = await facade.status();
  assert.equal(before.mode, 'bidirectional');
  assert.equal(before.follow.intervalMinutes, 3);
  const connection = await facade.connect();
  assert.equal(connection.formatVersion, 2);
  assert.equal(connection.namespace, 'dshsync.seal');
  assert.match(connection.deviceId, /^dev-/);
  assert.equal(typeof facade.observeLocal, 'function');
  assert.ok(server.requests.some(({ method, path }) => method === 'GET' && path === '/dshsync.seal'));
  assert.deepEqual(writes(server.requests), []);
});

test('adopting a new folder uses the mode and categories saved while the old folder was bound', async (t) => {
  const oldFolder = await startServer(t);
  const newFolder = await startServer(t);
  const state = createMemoryStateStore(createInitialState({ deviceId: 'device-switch' }));
  const initial = { mode: 'follow-server', categories: ['plugin', 'skill', 'instruction'], follow: false, intervalMinutes: 0 };
  const selected = { ...initial, mode: 'bidirectional', categories: ['instruction', 'skill'] };
  const former = await makeCoordinator(t, { server: oldFolder, state, settings: { get: () => initial } });
  await former.connect();
  former.dispose();

  const source = createFakeDesktop();
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'new folder instructions');
  source.setItem(file.item, file.blob);
  const publisher = await makeCoordinator(t, { server: newFolder, desktop: source, settings: { get: () => selected } });
  const published = await publisher.syncNow({ seed: true });
  assert.equal(published.status, 'applied');
  const adopter = await makeCoordinator(t, { server: newFolder, state, settings: { get: () => selected } });
  newFolder.requests.length = 0;
  await adopter.connect();
  const preview = await adopter.preview({ mode: selected.mode, categories: selected.categories });
  const adopted = await adopter.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(adopted.status, 'applied', JSON.stringify(adopted));
  const status = await adopter.status();
  assert.equal(status.syncProgress.appliedRevision, published.headRevision);
  assert.equal(status.mode, selected.mode);
  assert.deepEqual(state.snapshot().settings.categories, selected.categories);
  assert.equal(status.syncProgress.phase, 'synced');
  assert.deepEqual(writes(newFolder.requests), []);
});

test('a failed seed can settle its own probe during an explicitly confirmed first import', async (t) => {
  const server = await startServer(t);
  const winner = createFakeDesktop();
  const loser = createFakeDesktop();
  const remoteFile = fileItem('skill', 'agents-home', 'winner/SKILL.md', 'initial server content');
  const localFile = fileItem('skill', 'agents-home', 'loser/SKILL.md', 'local content');
  winner.setItem(remoteFile.item, remoteFile.blob);
  loser.setItem(localFile.item, localFile.blob);
  const first = await makeCoordinator(t, { server, desktop: winner });
  const second = await makeCoordinator(t, { server, desktop: loser });
  let denied;
  server.faults.onRequest = ({ method, path }) => {
    if (method !== 'DELETE' || !path.startsWith('/.dshsync-probe-')) return null;
    denied ??= path;
    return path === denied ? { status: 403 } : null;
  };
  const lost = await second.syncNow({ seed: true });
  assert.equal(lost.status, 'blocked', JSON.stringify(lost));
  assert.ok(server.read(denied));
  const published = await first.syncNow({ seed: true });
  assert.equal(published.status, 'applied', JSON.stringify(published));
  const fixed = server.read('/dshsync.seal');

  server.requests.length = 0;
  const before = await second.preview({ mode: 'follow-server' });
  assert.equal(before.confirmation.requiredInput, 'confirmFirstPull');
  assert.deepEqual(writes(server.requests), []);
  const deniedImport = await second.apply({ revision: before.observation.planRevision, confirmFirstPull: true });
  assert.equal(deniedImport.code, 'probe-cleanup-failed', JSON.stringify(deniedImport));
  assert.equal(deniedImport.status, 'blocked');
  assert.deepEqual(loser.listItems(), [localFile.item]);
  assert.ok(server.read(denied));

  delete server.faults.onRequest;
  server.requests.length = 0;
  const ready = await second.preview({ mode: 'follow-server' });
  const imported = await second.apply({ revision: ready.observation.planRevision, confirmFirstPull: true });
  assert.equal(imported.status, 'applied', JSON.stringify(imported));
  assert.deepEqual(loser.listItems(), [remoteFile.item]);
  assert.deepEqual(server.read('/dshsync.seal'), fixed);
  assert.deepEqual([...server.files.keys()], ['/dshsync.seal']);
  const mutations = writes(server.requests);
  assert.ok(mutations.length > 0);
  assert.ok(mutations.every(({ method, path, headers }) => method === 'DELETE' && path === denied && headers['if-match']));
});

test('upgrading the same binding keeps its settings and both undo receipts', async (t) => {
  const username = 'fixture-user';
  const password = 'fixture-dav-password';
  const server = await startServer(t, { auth: { username, password } });
  const { old } = await publishLegacy(server, { username, password });
  const initial = {
    ...createInitialState({ deviceId: 'device-upgrade' }),
    vaultId,
    connectionId: legacyBinding(server.url, username, vaultId),
    baseRevisionId: old.revisionId,
    categoryBases: { skill: old.revisionId },
    undo: { revision: 'sync-undo' },
    restoreUndo: { revision: 'restore-undo' },
    settings: { mode: 'follow-server', follow: false, intervalMinutes: 15, categories: ['skill'] },
  };
  const state = createMemoryStateStore(initial);
  const facade = await makeCoordinator(t, { server, state, username, password });
  server.requests.length = 0;
  const connected = await facade.connect();
  const upgraded = state.snapshot();
  assert.equal(connected.formatVersion, 2);
  assert.notEqual(upgraded.connectionId, initial.connectionId);
  assert.equal(upgraded.protocol, 2);
  assert.equal(upgraded.baseRevisionId, null);
  assert.equal(upgraded.categoryBases, null);
  assert.deepEqual(upgraded.settings, initial.settings);
  assert.deepEqual(upgraded.undo, initial.undo);
  assert.deepEqual(upgraded.restoreUndo, initial.restoreUndo);
  assert.ok(server.requests.some(({ method, path }) => method === 'GET' && path === `/dshsync/v1/${vaultId}/snapshots/head.json`));
  assert.deepEqual(writes(server.requests), []);
});

test('the production facade does not bind or write when an existing archive cannot be opened', async (t) => {
  const server = await startServer(t);
  await publishLegacy(server);
  const state = createMemoryStateStore(createInitialState({ deviceId: 'device-facade' }));
  const facade = await makeCoordinator(t, { server, state, secret: 'wrong fixture passphrase' });
  const before = state.snapshot();
  server.requests.length = 0;
  await assert.rejects(facade.connect(), { code: 'passphrase' });
  assert.deepEqual(state.snapshot(), before);
  assert.deepEqual(writes(server.requests), []);
});

test('the production facade rejects a fixed backup for another vault or passphrase without binding', async (t) => {
  const server = await startServer(t);
  const desktop = createFakeDesktop();
  const file = fileItem('skill', 'agents-home', 'shared/SKILL.md', 'known backup contents');
  desktop.setItem(file.item, file.blob);
  const origin = await makeCoordinator(t, { server, desktop });
  const seeded = await origin.syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const before = server.read('/dshsync.seal');

  for (const { code, ...options } of [
    { id: 'other-vault', code: 'snapshot-vault-mismatch' },
    { secret: 'wrong fixed file fixture passphrase', code: 'passphrase' },
  ]) {
    const state = createMemoryStateStore(createInitialState({ deviceId: 'device-unbound' }));
    const initial = state.snapshot();
    const facade = await makeCoordinator(t, { server, state, ...options });
    server.requests.length = 0;
    await assert.rejects(facade.connect(), { code });
    assert.deepEqual(state.snapshot(), initial);
    assert.deepEqual(writes(server.requests), []);
    assert.deepEqual(server.read('/dshsync.seal'), before);
  }
});

test('recover routes an unfinished v1 WAL to the original connection', async (t) => {
  const world = await setupWorld(t);
  const state = world.states[DEVICE_A];
  const real = world.stores[DEVICE_A];
  const initial = state.snapshot();
  initial.connectionId = legacyBinding(world.server.url, '', world.vaultId);
  await state.write(initial);
  const desktop = world.desktops[DEVICE_A];
  const { item, blob } = fileItem('skill', 'agents-home', 'legacy/SKILL.md', 'legacy WAL candidate');
  desktop.setItem(item, blob);
  const legacy = createSyncEngine({
    plan: PLAN_PORT,
    store: { ...real, async publish(options) {
      const result = await real.publish(options);
      assert.equal(result.status, 'applied');
      throw Object.assign(new Error('reply lost'), { code: 'WRITE_OUTCOME_UNKNOWN' });
    } },
    peers: world.peerRegistries[DEVICE_A],
    snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT,
    desktop,
    stateStore: state,
    deviceId: DEVICE_A,
    vaultId: world.vaultId,
    dshVersion,
    connectionId: initial.connectionId,
    passphraseProvider: async () => world.passphrase,
  });
  await legacy.configure({ mode: 'bidirectional' });
  assert.equal((await legacy.syncNow({ seed: true })).status, 'unknown');
  const recorded = state.snapshot().operation;
  assert.equal(recorded.phase, 'remote-pending');
  const facade = await makeCoordinator(t, { server: world.server, id: world.vaultId, state, desktop, secret: world.passphrase });
  world.server.requests.length = 0;
  await assert.rejects(facade.connect(), { code: 'legacy-recovery-required' });
  assert.equal((await facade.automaticTick()).code, 'legacy-recovery-required');
  assert.equal(state.snapshot().operation.id, recorded.id);
  assert.deepEqual(world.server.requests, []);

  const recovered = await facade.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(state.snapshot().operation, null);
  assert.equal(state.snapshot().baseRevisionId, (await real.readHead()).head.revision);
  assert.ok(world.server.requests.every(({ path }) => !path.includes('/v2/')));
  assert.deepEqual(writes(world.server.requests), []);
  assert.equal((await facade.connect()).formatVersion, 2);
});

test('a known v1 space with no remaining remote files cannot be seeded from local data', async (t) => {
  const server = await startServer(t);
  const { legacy, old } = await publishLegacy(server);
  const state = createMemoryStateStore({
    ...createInitialState({ deviceId: 'device-upgrade' }),
    vaultId,
    connectionId: legacyBinding(server.url, '', vaultId),
    baseRevisionId: old.revisionId,
    settings: { mode: 'bidirectional' },
  });
  for (const path of server.filePaths()) if (path.startsWith(legacy.paths.root)) server.files.delete(path);
  const desktop = createFakeDesktop();
  const { item, blob } = fileItem('skill', 'agents-home', 'local/SKILL.md', 'keep locally');
  desktop.setItem(item, blob);
  const facade = await makeCoordinator(t, { server, state, desktop });
  server.requests.length = 0;
  const result = await facade.syncNow({ seed: true });
  assert.equal(result.code, 'remote-snapshot-missing', JSON.stringify(result));
  assert.deepEqual(desktop.listItems(), [item]);
  assert.deepEqual(writes(server.requests), []);
  assert.equal(state.snapshot().baseRevisionId, old.revisionId);
});

test('the production entry points adopt a v1 archive before migrating the remote ledger', async (t) => {
  const server = await startServer(t);
  const { legacy, transport, old, item } = await publishLegacy(server);
  const desktop = createFakeDesktop();
  const local = fileItem('skill', 'agents-home', 'local/SKILL.md', 'local only');
  desktop.setItem(local.item, local.blob);
  const facade = await makeCoordinator(t, { server, desktop });
  const store = createVaultStore({ transport, vaultId, formatVersion: 2,
    inspectPublication: async (bytes) => (await DOCUMENTS_PORT.decode(SNAPSHOT_PORT.unpack(bytes, passphrase))).snapshot.publication,
  });
  server.requests.length = 0;
  await facade.connect();
  const automatic = await facade.automaticTick();
  assert.equal(automatic.confirmation?.requiredInput, 'confirmFirstPull', JSON.stringify(automatic));
  assert.deepEqual(desktop.listItems(), [local.item]);
  await facade.follow({ enabled: false, intervalMinutes: 0 });
  const preview = await facade.preview();
  assert.equal(preview.confirmation?.requiredInput, 'confirmFirstPull');
  const imported = await facade.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(imported.status, 'applied', JSON.stringify(imported));
  assert.deepEqual(desktop.listItems(), [item]);
  assert.deepEqual(writes(server.requests), []);
  assert.equal((await store.readHead()).spaceState, 'empty');
  assert.equal((await legacy.readHead()).head.revision, old.revisionId);

  const migrated = await facade.syncNow();
  assert.equal(migrated.status, 'applied', JSON.stringify(migrated));
  const { head } = await store.readHead();
  const bytes = (await store.readRevision(head.revision)).bytes;
  const { snapshot } = await DOCUMENTS_PORT.decode(SNAPSHOT_PORT.unpack(bytes, passphrase));
  assert.ok(snapshot.replica);
  assert.deepEqual(snapshot.items, [item]);
  assert.equal(snapshot.publication.vaultId, vaultId);
  assert.equal(snapshot.publication.parentRevision, null);
  assert.deepEqual(server.filePaths().filter((path) => !path.startsWith(legacy.paths.root)), ['/dshsync.seal']);
  assert.deepEqual(writes(server.requests).filter(({ method, path }) => method === 'PUT' && !path.startsWith('/.dshsync-probe-')).map(({ path }) => path), ['/dshsync.seal']);
});

test('a losing facade imports the fixed winning archive without writing a second remote file', { timeout: 15_000 }, async (t) => {
  const server = await startServer(t);
  const desktops = [createFakeDesktop(), createFakeDesktop()];
  const files = ['alpha', 'beta'].map((name) => fileItem('skill', 'agents-home', `${name}/SKILL.md`, `${name} only`));
  const devices = [];
  for (const [index, desktop] of desktops.entries()) {
    desktop.setItem(files[index].item, files[index].blob);
    devices.push(await makeCoordinator(t, { server, desktop }));
  }
  await Promise.all(devices.map((device) => device.connect()));
  const previews = await Promise.all(devices.map((device) => device.preview()));
  for (const preview of previews) assert.equal(preview.confirmation.requiredInput, 'seed');
  const results = await Promise.all(devices.map((device, index) => device.apply({ revision: previews[index].observation.planRevision, seed: true })));
  const winner = results.findIndex(({ status }) => status === 'applied');
  assert.equal(results.filter(({ status }) => status === 'applied').length, 1, JSON.stringify(results));
  const loser = 1 - winner;
  assert.deepEqual(desktops[loser].listItems(), [files[loser].item]);
  const prior = server.read('/dshsync.seal');
  assert.ok(prior);
  server.requests.length = 0;
  const preview = await devices[loser].preview();
  assert.equal(preview.confirmation.requiredInput, 'confirmFirstPull');
  const adopted = await devices[loser].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(adopted.status, 'applied', JSON.stringify(adopted));
  assert.deepEqual(desktops[loser].listItems(), [files[winner].item]);
  assert.deepEqual(writes(server.requests), []);
  assert.deepEqual(server.read('/dshsync.seal'), prior);
  assert.deepEqual(server.filePaths(), ['/dshsync.seal']);
});

test('a previously adopted facade refuses to initialize after the fixed backup is lost', async (t) => {
  const server = await startServer(t);
  const desktop = createFakeDesktop();
  const local = fileItem('skill', 'agents-home', 'seed/SKILL.md', 'known remote content');
  desktop.setItem(local.item, local.blob);
  const facade = await makeCoordinator(t, { server, desktop });
  await facade.connect();
  const initialized = await facade.syncNow({ seed: true });
  assert.equal(initialized.status, 'applied', JSON.stringify(initialized));
  server.files.delete('/dshsync.seal');
  server.requests.length = 0;
  await assert.rejects(facade.connect(), { code: 'remote-snapshot-missing' });
  assert.equal((await facade.syncNow({ seed: true })).code, 'remote-snapshot-missing');
  assert.deepEqual(writes(server.requests), []);
  assert.deepEqual(desktop.listItems(), [local.item]);
});

test('an injected v2 store can use the ledger engine without a peer port', async (t) => {
  const server = await startServer(t);
  const transport = createWebDavTransport({ baseUrl: server.url });
  const backend = createVaultStore({ transport, vaultId, deviceId: 'device-injected', formatVersion: 2,
    inspectPublication: async (bytes) => (await DOCUMENTS_PORT.decode(SNAPSHOT_PORT.unpack(bytes, passphrase))).snapshot.publication,
  });
  const store = {
    ...backend,
    verifyConnection() {
      assert.equal(this, store);
      return backend.verifyConnection();
    },
  };
  const state = createMemoryStateStore(createInitialState({ deviceId: 'device-injected' }));
  const facade = await makeCoordinator(t, {
    server, state,
    ports: { formatVersion: 2, store, plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT },
  });
  assert.equal((await facade.connect()).formatVersion, 2);
  assert.equal((await facade.preview()).plan?.firstJoin, true);
  const result = await facade.observeLocal();
  assert.ok(result && typeof result === 'object', JSON.stringify(result));
  assert.equal(server.requests.some(({ path }) => path.includes('/peers/')), false);
});
