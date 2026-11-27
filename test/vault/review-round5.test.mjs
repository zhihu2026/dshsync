import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  seal,
  packSnapshot,
  unpackSnapshot,
  createWebDavTransport,
  createVaultStore,
  createPeerRegistry,
  createDeviceIdentity,
  ZipError,
  VaultError,
} from '../../src/vault/index.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'round five passphrase 1a7e';
const VAULT_ID = 'vault-a';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const HEAD_PATH = `${BASE}/snapshots/head.json`;
const DEVICE = 'device-local-a';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sealed(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

async function setup(t) {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: DEVICE });
  return { server, store };
}

// P1 — public write inputs are owned before the first await.
test('P1 publish keeps the caller expected ETag from invocation through CAS', async (t) => {
  const { server, store } = await setup(t);
  const first = await store.publish({ sealedBytes: sealed('expected etag A') });
  const second = await store.publish({ sealedBytes: sealed('expected etag B') });

  const options = {
    sealedBytes: sealed('expected etag C'),
    deviceId: DEVICE,
    expectedEtag: first.etag,
  };
  const pending = store.publish(options);
  options.expectedEtag = second.etag;
  const result = await pending;

  assert.equal(result.status, 'conflict');
  assert.equal(result.etag, second.etag);
  const head = JSON.parse(server.read(HEAD_PATH).toString('utf8'));
  assert.equal(head.revision, second.revisionId);
});

test('P1 putPeer keeps the caller conditions from invocation through retries', async (t) => {
  const { server, store } = await setup(t);
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE],
  });
  await registry.register({
    identity: createDeviceIdentity({ deviceId: DEVICE }),
    dshVersion: '1.2.3',
  });
  const peerPath = `${BASE}/peers/${DEVICE}.json`;
  const original = server.read(peerPath);
  const currentEtag = server.files.get(peerPath).etag;
  const nextBytes = Buffer.from(JSON.stringify({
    ...JSON.parse(original.toString('utf8')),
    version: 2,
  }), 'utf8');
  const conditions = { ifMatch: '"stale"' };
  const pending = store.putPeer(DEVICE, nextBytes, conditions);
  conditions.ifMatch = currentEtag;
  const result = await pending;

  assert.equal(result.status, 'conflict');
  assert.deepEqual(server.read(peerPath), original);
});

// P2.1 — absolute DAV hrefs must not lose raw dot segments before validation.
test('P2.1 absolute dot-segment alias is rejected, not used as the row', async (t) => {
  const { server, store } = await setup(t);
  const published = await store.publish({ sealedBytes: sealed('absolute alias') });
  server.faults.hrefAuthority = 'absolute';
  server.faults.preHref = `${BASE}/snapshots/revisions/./${published.revisionId}.seal`;

  await assert.rejects(
    store.listRevisions(),
    (error) => error instanceof VaultError && error.code === 'DAV_DISCOVERY_INVALID',
  );
});

// P2.2 — unpacked directory entries must be accepted by the writer.
test('P2.2 unpacked directory entries repack successfully', () => {
  const original = packSnapshot([
    { path: 'dsh/', type: 'directory' },
    { path: 'dsh/tool', data: Buffer.from('#!/bin/sh\n'), executable: true },
  ], PASSPHRASE);
  const entries = unpackSnapshot(original, PASSPHRASE);
  assert.equal(entries[0].type, 'directory');
  assert.equal(entries[0].executable, undefined);

  const repacked = packSnapshot(entries, PASSPHRASE);
  const reopened = unpackSnapshot(repacked, PASSPHRASE);
  assert.deepEqual(reopened.map((entry) => entry.path), ['dsh', 'dsh/tool']);
  assert.equal(reopened[0].type, 'directory');
  assert.equal(reopened[1].executable, true);
});
