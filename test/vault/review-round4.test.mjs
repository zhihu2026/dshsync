import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHash,
  randomUUID,
} from 'node:crypto';
import {
  createZip,
  readZip,
  seal,
  publishSnapshot,
  createWebDavTransport,
  createVaultStore,
  createPeerRegistry,
  createDeviceIdentity,
  PEER_FORMAT,
  ZipError,
  VaultError,
  PeerError,
} from '../../src/vault/index.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'round four passphrase 6c1d';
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

function validHead(revision, generation = randomUUID()) {
  return {
    format: 'dshsync.head/1',
    generation,
    revision,
    parent: null,
    deviceId: DEVICE,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

async function setup(t, options = {}) {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({
    baseUrl: server.url,
    maxResponseBytes: options.maxResponseBytes,
  });
  const store = createVaultStore({
    transport,
    vaultId: VAULT_ID,
    deviceId: options.deviceId ?? DEVICE,
    maxDiscoveryBytes: options.maxDiscoveryBytes,
  });
  return { server, transport, store };
}

// P1.1 — repair owns and validates one immutable candidate.
test('P1.1 repair uses the validated candidate bytes even when the caller mutates the object', async (t) => {
  const { server, store } = await setup(t);
  const invalidBytes = Buffer.from('{ invalid repair head');
  server.seedFile(HEAD_PATH, invalidBytes);
  const invalidEtag = server.files.get(HEAD_PATH).etag;
  const missingRevision = 'a'.repeat(64);
  const existing = sealed('existing repair target');
  server.seedFile(`${BASE}/snapshots/revisions/${sha256(existing)}.seal`, existing);
  const newHead = validHead(missingRevision);

  const pending = store.repairHead({
    invalid: { bytes: invalidBytes, etag: invalidEtag },
    newHead,
  });
  newHead.revision = sha256(existing);

  await assert.rejects(
    pending,
    (error) => error instanceof VaultError && error.code === 'REVISION_NOT_FOUND',
  );
  assert.deepEqual(server.read(HEAD_PATH), invalidBytes);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/quarantine/')), []);
});

// P1.2 — partial GET is not a complete representation for CAS/repair.
for (const status of [206, 200]) {
  test(`P1.2 repair does not trust a ${status} GET with Content-Range`, async (t) => {
    const { server, store } = await setup(t);
    const validBytes = Buffer.from(JSON.stringify(validHead('b'.repeat(64))));
    server.seedFile(HEAD_PATH, validBytes);
    const target = sealed('partial get target');
    server.seedFile(`${BASE}/snapshots/revisions/${sha256(target)}.seal`, target);
    server.faults.getResponse = ({ method, path }) => (
      method === 'GET' && path === HEAD_PATH
        ? {
          status,
          bytes: validBytes.subarray(0, 10),
          contentRange: `bytes 0-9/${validBytes.length}`,
        }
        : null
    );

    await assert.rejects(
      store.readHead(),
      (error) => error instanceof VaultError || error?.code === 'INCOMPLETE_READ',
    );
    await assert.rejects(
      store.repairHead({
        invalid: { bytes: validBytes.subarray(0, 10), etag: server.files.get(HEAD_PATH).etag },
        newHead: validHead(sha256(target)),
      }),
      (error) => error?.code === 'INCOMPLETE_READ' || error?.code === 'HEAD_NOT_INVALID',
    );
    assert.deepEqual(server.read(HEAD_PATH), validBytes);
    assert.deepEqual(server.filePaths().filter((path) => path.includes('/quarantine/')), []);
  });
}

// P2.1 — repair assigns a fresh generation and history identity.
test('P2.1 repair with a previous valid head assigns a fresh generation', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('repair generation');
  const first = await store.publish({ sealedBytes: envelope });
  const firstHead = first.head;
  server.seedFile(HEAD_PATH, Buffer.from('{ corrupted head'));
  const read = await store.readHead();

  const repaired = await store.repairHead({
    invalid: read.invalid,
    newHead: { ...firstHead },
  });
  assert.equal(repaired.status, 'applied');
  assert.notEqual(repaired.head.generation, firstHead.generation);
  assert.deepEqual(server.read(HEAD_PATH), Buffer.from(JSON.stringify(repaired.head)));
  assert.equal((await store.listHistory()).length, 2);
  assert.notEqual(repaired.etag, first.etag);
});

// P2.2 — retry status survives into public outcomes and wrappers.
for (const status of [401, 507]) {
  test(`P2.2 unresolved retry ${status} keeps retryStatus in the public result`, async (t) => {
    const { server, store } = await setup(t);
    let headPuts = 0;
    server.faults.onRequest = ({ method, path }) => {
      if (method !== 'PUT' || path !== HEAD_PATH) return null;
      headPuts += 1;
      return headPuts === 1 ? { dropBefore: true } : null;
    };
    server.faults.putStatusEarly = ({ method, path }) => (
      method === 'PUT' && path === HEAD_PATH ? { status } : null
    );

    const result = await store.publish({ sealedBytes: sealed(`unresolved retry ${status}`) });
    assert.equal(result.status, 'unknown');
    assert.equal(result.reason, 'retry-terminal');
    assert.equal(result.retryStatus, status);
  });
}

test('P2.2 peer registration preserves retryStatus on an unresolved write', async (t) => {
  const { server, store } = await setup(t);
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE],
  });
  let peerPuts = 0;
  server.faults.onRequest = ({ method, path }) => {
    if (method !== 'PUT' || !path.includes('/peers/')) return null;
    peerPuts += 1;
    return peerPuts === 1 ? { dropBefore: true } : null;
  };
  server.faults.putStatusEarly = ({ method, path }) => (
    method === 'PUT' && path.includes('/peers/') ? { status: 507 } : null
  );

  const result = await registry.register({
    identity: createDeviceIdentity({ deviceId: DEVICE }),
    dshVersion: '1.2.3',
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.retryStatus, 507);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/peers/')), []);
});

// P2.3 — discovery has an independent, explicit budget.
test('P2.3 discovery works with a small transport cap', async (t) => {
  const { store } = await setup(t, { maxResponseBytes: 500 });
  await publishSnapshot(store, {
    entries: [{ path: 'dsh/a.txt', data: Buffer.from('a') }],
    passphrase: PASSPHRASE,
    deviceId: DEVICE,
  });
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE],
  });
  await registry.register({
    identity: createDeviceIdentity({ deviceId: DEVICE }),
    dshVersion: '1.2.3',
  });

  assert.ok((await store.listRevisions()).length >= 1);
  assert.ok((await store.listHistory()).length >= 1);
  assert.ok((await store.listPeerIds()).length >= 1);
  assert.deepEqual(await registry.getDshVersions(), [{ deviceId: DEVICE, dshVersion: '1.2.3' }]);
});

test('P2.3 discovery aggregate overflow is explicit', async (t) => {
  const { store } = await setup(t, { maxDiscoveryBytes: 200 });
  await store.publish({ sealedBytes: sealed('aggregate overflow') });

  await assert.rejects(
    store.listRevisions(),
    (error) => error instanceof VaultError && error.code === 'DAV_DISCOVERY_TOO_LARGE',
  );
});

// P2.4 — strict peer ID types do not abort enumeration.
test('P2.4 an object-valued peer ID is rejected without hiding valid peers', async (t) => {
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
  const malformed = Buffer.from(JSON.stringify({
    format: PEER_FORMAT,
    vaultId: VAULT_ID,
    deviceId: { toString: null },
    version: 1,
    dshVersion: '1.2.3',
    updatedAt: '2026-01-02T03:04:05.000Z',
    displayName: null,
    auth: { algorithm: 'HMAC-SHA256', mac: '00'.repeat(32) },
  }), 'utf8');
  server.seedFile(`${BASE}/peers/device-bad.json`, malformed);

  const listed = await registry.list();
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].record.deviceId, DEVICE);
  assert.deepEqual(listed.rejected, [{ deviceId: 'device-bad', reason: 'invalid-record' }]);
  assert.deepEqual(await registry.getDshVersions(), [{ deviceId: DEVICE, dshVersion: '1.2.3' }]);
});

// P2.5 — noncanonical DAV aliases are rejected, not collapsed to duplicate IDs.
test('P2.5 a DAV alias with an extra slash is rejected', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('alias href');
  const published = await store.publish({ sealedBytes: envelope });
  server.faults.extraHref = `${BASE}/snapshots/revisions//${published.revisionId}.seal`;

  await assert.rejects(
    store.listRevisions(),
    (error) => error instanceof VaultError && error.code === 'DAV_DISCOVERY_INVALID',
  );
});

// P2.6 — central entries declaring another disk are rejected.
test('P2.6 reader rejects a central entry with a nonzero disk start', () => {
  const zip = createZip([{ path: 'a.txt', data: Buffer.from('a') }]);
  const corrupt = Buffer.from(zip);
  const eocdOffset = corrupt.length - 22;
  const centralOffset = corrupt.readUInt32LE(eocdOffset + 16);
  corrupt.writeUInt16LE(1, centralOffset + 34);
  assert.throws(
    () => readZip(corrupt),
    (error) => error instanceof ZipError && error.code === 'BAD_ARCHIVE',
  );
});
