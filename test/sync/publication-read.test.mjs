import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureReplica, emptyReplica } from '../../src/plan/replica.mjs';
import { publicationInspector } from '../../src/sync/defaults.mjs';
import { createSyncCoordinator } from '../../src/sync/index.mjs';
import { sha256Hex } from '../../src/sync/observation.mjs';
import { createInitialState, createMemoryStateStore } from '../../src/sync/state.mjs';
import { createVaultStore, createWebDavTransport } from '../../src/vault/index.mjs';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { fileItem } from './helpers/items.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';
import { DOCUMENTS_PORT, SNAPSHOT_PORT } from './helpers/world.mjs';

const backupPath = '/dshsync.seal';
const vaultId = 'verified-publication-read';
const dshVersion = '0.2.2-rc.5';
const passphrase = 'isolated existing backup passphrase';
const wrongPassphrase = 'different fixture passphrase';
const publication = { vaultId, deviceId: 'device-sender', parentRevision: null };

async function fixture(t, { resolvePassphrase, configureStore } = {}) {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const directory = await mkdtemp(join(tmpdir(), 'dshsync-verified-read-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { item, blob } = fileItem('skill', 'agents-home', 'shared/SKILL.md', '# Existing backup\n');
  const items = [item];
  const categories = ['skill'];
  const replica = captureReplica({
    base: emptyReplica(), previous: null, items, deviceId: publication.deviceId, categories,
    blobs: new Map([[item.value.contentDigest, blob]]),
  });
  const entries = await DOCUMENTS_PORT.encode({
    items, replica, categories, publication,
    source: { kind: 'dsh-desktop', dshVersion, os: 'darwin', profile: 'fixture' },
  });
  const bytes = SNAPSHOT_PORT.pack(entries, passphrase);
  server.seedFile(backupPath, bytes);
  const state = createMemoryStateStore(createInitialState({ deviceId: 'device-reader' }));
  let currentPassphrase = passphrase;
  let unpacks = 0;
  let decodes = 0;
  const facade = await createSyncCoordinator({
    profileDir: directory,
    stateDir: directory,
    desktop: { version: dshVersion },
    secrets: { passphrase: async () => currentPassphrase, webdav: async () => ({ baseUrl: server.url, vaultId }) },
    ports: {
      desktop: createFakeDesktop(), state,
      snapshots: { ...SNAPSHOT_PORT, unpack(...args) { unpacks += 1; return SNAPSHOT_PORT.unpack(...args); } },
      documents: { ...DOCUMENTS_PORT, decode(...args) { decodes += 1; return DOCUMENTS_PORT.decode(...args); } },
      ...(resolvePassphrase ? { passphrase: resolvePassphrase } : {}),
      ...(configureStore ? { store: await configureStore({ bytes, entries }) } : {}),
    },
  });
  t.after(() => facade.dispose());
  return {
    facade, state, server, item,
    setPassphrase(value) { currentPassphrase = value; },
    replaceSeal(value) {
      const replacement = SNAPSHOT_PORT.pack(entries, value);
      server.seedFile(backupPath, replacement);
      return sha256Hex(replacement);
    },
    counts() {
      const result = { unpacks, decodes, gets: server.requests.filter(({ method, path }) => method === 'GET' && path === backupPath).length };
      unpacks = 0;
      decodes = 0;
      server.requests.length = 0;
      return result;
    },
  };
}

async function previewBackup(facade) {
  return facade.preview({ mode: 'follow-server', categories: ['skill'] });
}

test('production connect and each preview authenticate and decode the current file once', async (t) => {
  const { facade, item, counts } = await fixture(t);
  assert.equal((await facade.connect()).connected, true);
  const connect = counts();
  const previews = [];
  for (let read = 0; read < 2; read += 1) {
    const result = await previewBackup(facade);
    assert.equal(result.confirmation.requiredInput, 'confirmFirstPull');
    assert.deepEqual(result.plan.items.map(({ key, action }) => [key, action]), [[item.key, 'pull']]);
    previews.push(counts());
  }
  const expected = { unpacks: 1, decodes: 1, gets: 1 };
  assert.deepEqual({ connect, previews }, { connect: expected, previews: [expected, expected] });
});

test('an observed document is consumed once and metadata-only reads do not retain it', async (t) => {
  const { server, item } = await fixture(t);
  const inspectPublication = publicationInspector({ documents: DOCUMENTS_PORT, snapshots: SNAPSHOT_PORT, passphraseProvider: () => passphrase });
  const store = createVaultStore({
    transport: createWebDavTransport({ baseUrl: server.url }), formatVersion: 2, vaultId, inspectPublication,
  });
  const metadata = await store.readHead();
  assert.equal(metadata.documentRead, undefined);
  const observation = await store.readHead({ retainDocument: true });
  const revision = await store.readRevision(observation.head.revision);
  assert.equal(revision.documentRead, observation.documentRead);
  const document = inspectPublication.takeDocument(revision.documentRead, passphrase);
  assert.equal(document.digest, sha256Hex(revision.bytes));
  assert.deepEqual(document.decoded.items, [item]);
  assert.equal(inspectPublication.takeDocument(observation.documentRead, passphrase), null);
});

test('production rejects a replacement passphrase until the server file is resealed', async (t) => {
  const { facade, state, server, counts, setPassphrase, replaceSeal } = await fixture(t);
  assert.equal((await facade.connect()).connected, true);
  assert.equal((await previewBackup(facade)).status, 'ready');
  counts();
  const before = state.snapshot();
  setPassphrase(wrongPassphrase);
  await assert.rejects(facade.connect(), { code: 'passphrase' });
  assert.equal((await previewBackup(facade)).code, 'passphrase');
  assert.deepEqual(server.requests.map(({ method, path }) => [method, path]), [['GET', backupPath], ['GET', backupPath]]);
  assert.deepEqual(counts(), { unpacks: 2, decodes: 0, gets: 2 });
  assert.deepEqual(state.snapshot(), before);

  const replacementDigest = replaceSeal(wrongPassphrase);
  assert.equal((await facade.connect()).connected, true);
  assert.deepEqual(counts(), { unpacks: 1, decodes: 1, gets: 1 });
  assert.equal((await previewBackup(facade)).observation.headGeneration, replacementDigest);
  assert.deepEqual(counts(), { unpacks: 1, decodes: 1, gets: 1 });
});

test('a connect rejects a passphrase changed between inspection and consumption', async (t) => {
  let reads = 0;
  const { facade, state, counts } = await fixture(t, {
    resolvePassphrase: async () => (++reads === 1 ? passphrase : wrongPassphrase),
  });
  const before = state.snapshot();
  await assert.rejects(facade.connect(), { code: 'passphrase' });
  assert.deepEqual(counts(), { unpacks: 2, decodes: 1, gets: 1 });
  assert.deepEqual(state.snapshot(), before);
});

test('a preview cannot reuse inspection under a different active passphrase', async (t) => {
  let reads = 0;
  let switchPassphrase = false;
  const { facade, state, counts } = await fixture(t, {
    resolvePassphrase: async () => (switchPassphrase && ++reads === 1 ? wrongPassphrase : passphrase),
  });
  assert.equal((await facade.connect()).connected, true);
  counts();
  const before = state.snapshot();
  switchPassphrase = true;
  const preview = await previewBackup(facade);
  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'passphrase');
  assert.deepEqual(counts(), { unpacks: 2, decodes: 1, gets: 1 });
  assert.deepEqual(state.snapshot(), before);
});

test('externally supplied decoded fields do not authenticate a revision', async (t) => {
  const { facade, counts, setPassphrase } = await fixture(t, {
    async configureStore({ bytes, entries }) {
      const revision = sha256Hex(bytes);
      const head = { formatVersion: 2, revision, generation: revision, parent: null, deviceId: publication.deviceId };
      const decoded = await DOCUMENTS_PORT.decode(entries);
      const untrustedInspector = publicationInspector({
        documents: DOCUMENTS_PORT, snapshots: { unpack: () => entries }, passphraseProvider: () => wrongPassphrase,
      });
      const documentRead = {};
      await untrustedInspector(bytes, documentRead);
      return {
        vaultId, formatVersion: 2, singleFile: true,
        async readHead() { return { head, raw: bytes, entries, decoded, documentRead }; },
        async readRevision() { return { id: revision, bytes, entries, decoded, documentRead }; },
        async verifyConnection() { return { ok: true, namespaceReady: true }; },
        async publish() { assert.fail('authentication must precede publication'); },
        async repairHead() { assert.fail('authentication must precede repair'); },
      };
    },
  });
  setPassphrase(wrongPassphrase);
  await assert.rejects(facade.connect(), { code: 'passphrase' });
  assert.equal((await previewBackup(facade)).code, 'passphrase');
  assert.deepEqual(counts(), { unpacks: 2, decodes: 0, gets: 0 });
});
