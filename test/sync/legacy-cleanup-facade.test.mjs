import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCoordinator } from '../../src/plugin/coordinator.mjs';
import { projectStatus } from '../../src/plugin/redact.mjs';
import { createPeerRegistry, createVaultStore, createWebDavTransport } from '../../src/vault/index.mjs';
import { DOCUMENTS_PORT, SNAPSHOT_PORT } from './helpers/world.mjs';
import { fileItem } from './helpers/items.mjs';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { startLoopbackDav } from '../vault/helpers/loopback-dav.mjs';
import { startLockDav } from '../vault/helpers/lock-dav.mjs';

const vaultId = 'migration-fixture';
const dshVersion = '0.2.2-rc.5';
const passphrase = 'isolated legacy cleanup fixture passphrase';
const fixedPath = '/dshsync.seal';
const writes = (server) => server.requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method));
const deletions = (server, prefix) => server.requests.filter(({ method, path }) => method === 'DELETE' && path.startsWith(prefix));

async function fixture(t, createServer = startLoopbackDav) {
  const [directory, server] = await Promise.all([
    mkdtemp(join(tmpdir(), 'dshsync-legacy-cleanup-')), createServer(),
  ]);
  t.after(() => rm(directory, { force: true, recursive: true }));
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const legacy = createVaultStore({ transport, vaultId, deviceId: 'device-legacy' });
  const desktop = createFakeDesktop();
  const input = {
    profileDir: directory, stateDir: directory,
    desktop: { version: dshVersion }, ports: { desktop },
    secrets: { passphrase: async () => passphrase, webdav: async () => ({ baseUrl: server.url, vaultId }) },
  };

  async function start(secret = passphrase) {
    const loaded = await loadCoordinator({ ...input, secrets: { ...input.secrets, passphrase: async () => secret } });
    assert.equal(loaded.available, true, loaded.error?.stack);
    t.after(() => loaded.coordinator.dispose());
    return loaded.coordinator;
  }

  async function publishLegacy(name) {
    const { item, blob } = fileItem('skill', 'agents-home', `${name}/SKILL.md`, `legacy ${name}`);
    const entries = await DOCUMENTS_PORT.encode({ items: [item], readBlob: () => blob,
      source: { kind: 'dsh-desktop', dshVersion, os: 'test', profile: 'legacy' } });
    const previous = await legacy.readHead();
    const result = await legacy.publish({ sealedBytes: SNAPSHOT_PORT.pack(entries, passphrase), expectedEtag: previous.revisionToken });
    assert.equal(result.status, 'applied', JSON.stringify(result));
    return { item, revision: result.revisionId };
  }

  const source = await publishLegacy('source');
  server.requests.length = 0;
  const facade = await start();
  return { directory, server, legacy, source, desktop, facade, start, publishLegacy };
}

async function applyPreview(facade, confirmation = {}) {
  const preview = await facade.preview();
  return facade.apply({ revision: preview.observation.planRevision, ...confirmation });
}

async function adopt({ facade, server, desktop, source }) {
  await facade.connect();
  const result = await applyPreview(facade, { confirmFirstPull: true });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(desktop.listItems(), [source.item]);
  assert.deepEqual(writes(server), []);
}

function cleanupHint(status) {
  return projectStatus({ sync: status }).sync.code;
}

test('the production facade retires verified v1 files after an explicit migration', async (t) => {
  const world = await fixture(t);
  const { facade, server, legacy, source, publishLegacy } = world;
  await facade.status();
  await adopt(world);
  assert.equal(server.read(fixedPath), null);
  assert.equal((await legacy.readHead()).head.revision, source.revision);
  const oldBytes = (await legacy.readRevision(source.revision)).bytes;

  const migration = await applyPreview(facade);
  assert.equal(migration.status, 'applied', JSON.stringify(migration));
  assert.equal(migration.migration, true);
  const bytes = server.read(fixedPath);
  const { snapshot } = await DOCUMENTS_PORT.decode(SNAPSHOT_PORT.unpack(bytes, passphrase));
  assert.deepEqual(snapshot.items, [source.item]);
  assert.equal(migration.headRevision, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(await readFile(join(world.directory, 'legacy-archives', `${source.revision}.seal`)), oldBytes);
  assert.deepEqual(server.filePaths(), [fixedPath]);
  assert.ok(deletions(server, legacy.paths.root).length > 0);
  assert.ok(deletions(server, legacy.paths.root).every(({ headers }) => typeof headers['if-match'] === 'string'));
  assert.equal(cleanupHint(await facade.status()), null);

  await publishLegacy('late-legacy-writer');
  const lateFiles = server.filePaths().sort();
  server.requests.length = 0;
  const reopened = await world.start();
  assert.equal((await reopened.recover()).status, 'noop');
  assert.equal((await reopened.automaticTick()).status, 'noop');
  assert.deepEqual(deletions(server, legacy.paths.root), []);
  assert.deepEqual(server.filePaths().sort(), lateFiles);
  assert.deepEqual(server.read(fixedPath), bytes);
});

test('a DAV server that limits simultaneous directory listings can retire its old backups', async (t) => {
  const world = await fixture(t);
  await adopt(world);
  const { facade, server, legacy } = world;
  server.faults.onRequest = ({ method, path }) => {
    if (method !== 'PROPFIND' || !path.startsWith(legacy.paths.root)) return null;
    const outstanding = server.requests.filter(request => request.method === method && request.path.startsWith(legacy.paths.root) && request.status === null);
    return outstanding.length > 1 ? { status: 503 } : { delayMs: 1 };
  };
  assert.equal((await applyPreview(facade)).status, 'applied');
  assert.deepEqual(server.filePaths(), [fixedPath]);
  assert.equal(cleanupHint(await facade.status()), null);
});

test('production startup keeps failed cleanup recoverable under the same authenticated binding', async (t) => {
  const world = await fixture(t);
  const { facade, server } = world;
  await adopt(world);
  await facade.follow({ enabled: false, intervalMinutes: 0 });
  const legacyPaths = new Set(server.filePaths());
  let interrupted = false;
  server.faults.onRequest = ({ method, path }) => {
    if (method !== 'DELETE' || !legacyPaths.has(path)) return null;
    if (interrupted) return { status: 503 };
    interrupted = true;
    return null;
  };
  const migration = await applyPreview(facade);
  assert.equal(migration.status, 'applied', JSON.stringify(migration));
  const fixed = server.read(fixedPath);
  assert.ok(fixed);
  assert.ok(server.filePaths().some((path) => legacyPaths.has(path)));
  assert.ok([...legacyPaths].some((path) => server.read(path) === null));
  assert.equal(cleanupHint(await facade.status()), 'legacy-cleanup-pending');
  facade.dispose();
  delete server.faults.onRequest;
  server.requests.length = 0;

  const wrongPassphrase = await world.start('incorrect fixture passphrase');
  await wrongPassphrase.recover();
  assert.deepEqual(writes(server), []);
  wrongPassphrase.dispose();

  const reopened = await world.start();
  assert.equal(cleanupHint(await reopened.status()), 'legacy-cleanup-pending');
  await reopened.preview();
  assert.equal((await reopened.automaticTick()).code, 'schedule-disabled');
  await reopened.updateSettings({ mode: 'follow-server' });
  assert.equal((await reopened.recover()).status, 'noop');
  assert.deepEqual(writes(server), []);
  await reopened.updateSettings({ mode: 'bidirectional' });
  await reopened.follow({ enabled: true, intervalMinutes: 3 });
  assert.equal((await reopened.automaticTick()).status, 'noop');
  assert.deepEqual(server.filePaths(), [fixedPath]);
  assert.deepEqual(server.read(fixedPath), fixed);
  assert.equal(cleanupHint(await reopened.status()), null);
});

test('production migration preserves unrelated files and reports an unproven legacy object', async (t) => {
  const world = await fixture(t);
  const { facade, server, legacy } = world;
  const external = `${legacy.paths.revisions}meeting-notes.txt`;
  const otherVault = '/dshsync/v1/other-vault/readme.txt';
  server.seedFile(external, 'keep this file');
  server.seedFile(otherVault, 'keep the other vault');
  await adopt(world);
  const migration = await applyPreview(facade);
  assert.equal(migration.status, 'applied', JSON.stringify(migration));
  assert.equal(server.read(external)?.toString(), 'keep this file');
  assert.equal(server.read(otherVault)?.toString(), 'keep the other vault');
  assert.equal(cleanupHint(await facade.status()), 'legacy-cleanup-unproven-files');
  assert.ok(writes(server).every(({ path }) => path !== external && path !== otherVault));
});

test('production migration retains the v1 head if an old writer advances it during publication', async (t) => {
  const world = await fixture(t);
  const { facade, server, legacy, publishLegacy } = world;
  await adopt(world);
  let late;
  server.faults.afterWrite = async ({ path }) => {
    if (path === fixedPath) late = await publishLegacy('competing-writer');
  };
  const migration = await applyPreview(facade);
  assert.equal(migration.status, 'applied', JSON.stringify(migration));
  assert.equal((await legacy.readHead()).head.revision, late.revision);
  assert.deepEqual(deletions(server, legacy.paths.root), []);
  assert.equal(cleanupHint(await facade.status()), 'legacy-cleanup-source-changed');
});


test('unknown publication never cleans up before recovery confirms the fixed backup', async (t) => {
  const world = await fixture(t);
  const { facade, server, legacy } = world;
  await adopt(world);
  let wrote = false;
  server.faults.afterWrite = ({ path }) => { if (path === fixedPath) wrote = true; };
  server.faults.onRequest = ({ method, path }) => wrote && method === 'GET' && path === fixedPath ? { status: 503 } : null;
  const result = await applyPreview(facade);
  assert.equal(result.status, 'unknown', JSON.stringify(result));
  const fixed = server.read(fixedPath);
  assert.ok(fixed);
  assert.deepEqual(deletions(server, legacy.paths.root), []);
  facade.dispose();
  delete server.faults.onRequest;
  delete server.faults.afterWrite;

  const reopened = await world.start();
  assert.equal((await reopened.recover()).status, 'applied');
  assert.deepEqual(server.filePaths(), [fixedPath]);
  assert.deepEqual(server.read(fixedPath), fixed);
});


test('the production facade retains legacy files if the server ignores delete preconditions', async (t) => {
  const world = await fixture(t);
  const { facade, server, legacy } = world;
  await adopt(world);
  const before = server.filePaths().sort();
  server.faults.afterWrite = ({ path }) => { if (path === fixedPath) server.faults.ignoreConditions = true; };
  const result = await applyPreview(facade);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(server.filePaths().sort(), [...before, fixedPath].sort());
  assert.deepEqual(deletions(server, legacy.paths.root), []);
  assert.equal(cleanupHint(await facade.status()), 'legacy-cleanup-conditional-delete-unsupported');
});


test('a paired v1 library retires its committed parent chain and leaves unrelated files', async (t) => {
  const world = await fixture(t);
  const { facade, server, legacy, source, publishLegacy } = world;
  const previous = server.read(`${legacy.paths.revisions}${source.revision}.seal`);
  const latest = await publishLegacy('second-revision');
  const peers = ['device-legacy', 'device-legacy-other'];
  for (const deviceId of peers) {
    const store = createVaultStore({ transport: createWebDavTransport({ baseUrl: server.url }), vaultId, deviceId });
    const registry = createPeerRegistry({ store, passphrase, pairedDeviceIds: peers });
    assert.equal((await registry.register({ identity: { deviceId }, dshVersion })).status, 'applied');
  }
  const own = server.filePaths();
  assert.equal(own.length, 7);
  const unrelated = [`${legacy.paths.revisions}notes.txt`, '/dshsync/v1/other-vault/notes.txt', '/readme.txt'];
  for (const path of unrelated) server.seedFile(path, `keep ${path}`);
  const orphan = fileItem('skill', 'agents-home', 'uncommitted/SKILL.md', 'uncommitted');
  const orphanSeal = SNAPSHOT_PORT.pack(await DOCUMENTS_PORT.encode({ items: [orphan.item], readBlob: () => orphan.blob,
    source: { kind: 'dsh-desktop', dshVersion, os: 'test', profile: 'legacy' } }), passphrase);
  const orphanId = createHash('sha256').update(orphanSeal).digest('hex');
  const orphanArchivePath = `${legacy.paths.revisions}${orphanId}.seal`;
  server.seedFile(orphanArchivePath, orphanSeal);
  const orphanHead = Buffer.from(JSON.stringify({ ...(await legacy.readHead()).head, revision: orphanId, parent: latest.revision }));
  const orphanHistoryPath = `${legacy.paths.history}${createHash('sha256').update(orphanHead).digest('hex')}.json`;
  server.seedFile(orphanHistoryPath, orphanHead);
  const peer = JSON.parse(server.read(`${legacy.paths.peers}${peers[0]}.json`));
  peer.deviceId = 'device-legacy-forged';
  const badPeerPath = `${legacy.paths.peers}${peer.deviceId}.json`;
  const badPeer = Buffer.from(JSON.stringify(peer));
  server.seedFile(badPeerPath, badPeer);
  server.requests.length = 0;
  await adopt({ ...world, source: latest });
  const result = await applyPreview(facade);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(server.filePaths().sort(), [fixedPath, ...unrelated, orphanArchivePath, orphanHistoryPath, badPeerPath].sort());
  assert.deepEqual(server.read(orphanArchivePath), orphanSeal);
  assert.deepEqual(server.read(orphanHistoryPath), orphanHead);
  assert.deepEqual(server.read(badPeerPath), badPeer);
  assert.deepEqual(await readFile(join(world.directory, 'legacy-archives', `${source.revision}.seal`)), previous);
  for (const path of unrelated) assert.equal(server.read(path).toString(), `keep ${path}`);
  const first = deletions(server, legacy.paths.root)[0];
  assert.equal(first.path, legacy.paths.head);
  assert.equal(cleanupHint(await facade.status()), 'legacy-cleanup-unproven-files');
});


test('the production facade retires weak-ETag legacy files using lock-bound deletion', async (t) => {
  const world = await fixture(t, startLockDav);
  const { facade, server, legacy } = world;
  assert.match((await legacy.readHead({ allowMissingEtag: true })).etag ?? server.etagOf(legacy.paths.head), /^W\//);
  await adopt(world);
  const result = await applyPreview(facade);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(server.filePaths(), [fixedPath]);
  const requests = deletions(server, legacy.paths.root);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].path, legacy.paths.head);
  assert.ok(requests.every(({ headers }) => /opaquelocktoken:/u.test(headers.if)));
});


test('an old writer recreating the v1 pointer after retirement stops archive cleanup', async (t) => {
  const world = await fixture(t);
  const { facade, server, legacy } = world;
  await adopt(world);
  const oldHead = server.read(legacy.paths.head);
  let republished = false;
  server.faults.onRequest = ({ method, path }) => {
    if (method === 'GET' && path === legacy.paths.head && server.read(path) === null && !republished) {
      republished = true;
      server.seedFile(path, oldHead);
    }
    return null;
  };
  assert.equal((await applyPreview(facade)).status, 'applied');
  assert.equal(republished, true);
  assert.deepEqual(deletions(server, legacy.paths.root).map(({ path }) => path), [legacy.paths.head]);
  assert.equal(cleanupHint(await facade.status()), 'legacy-cleanup-source-changed');
});


test('stock Apache style weak-to-strong ETag aging does not look like a concurrent legacy write', async (t) => {
  const world = await fixture(t, startLockDav);
  const { facade, server, legacy, source } = world;
  await adopt(world);
  let warmed = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!warmed && method === 'GET' && path === `${legacy.paths.revisions}${source.revision}.seal`
      && server.requests.some(entry => entry.method === 'PROPFIND' && entry.path === legacy.paths.history)) {
      warmed = true;
      for (const name of server.filePaths()) server.setEtag(name, server.etagOf(name).replace(/^W\//u, ''));
    }
    return null;
  };
  server.requests.length = 0;
  assert.equal((await applyPreview(facade)).status, 'applied');
  assert.equal(warmed, true);
  assert.deepEqual(server.filePaths(), [fixedPath]);
});


test('a different verified fixed backup after retirement preserves the legacy archives', async (t) => {
  const world = await fixture(t);
  const { facade, server, legacy } = world;
  await adopt(world);
  let replacement;
  server.faults.onRequest = ({ method, path }) => {
    if (method === 'GET' && path === fixedPath && server.read(legacy.paths.head) === null && !replacement) {
      replacement = SNAPSHOT_PORT.pack(SNAPSHOT_PORT.unpack(server.read(fixedPath), passphrase), passphrase);
      server.seedFile(fixedPath, replacement);
    }
    return null;
  };
  assert.equal((await applyPreview(facade)).status, 'applied');
  assert.ok(replacement);
  assert.deepEqual(server.read(fixedPath), replacement);
  assert.deepEqual(deletions(server, legacy.paths.root).map(({ path }) => path), [legacy.paths.head]);
  assert.equal(cleanupHint(await facade.status()), 'legacy-cleanup-fixed-backup-changed');
});
