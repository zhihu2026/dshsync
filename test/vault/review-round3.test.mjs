import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createZip,
  readZip,
  seal,
  publishSnapshot,
  createWebDavTransport,
  createVaultStore,
  createPeerRegistry,
  createDeviceIdentity,
  ZipError,
  VaultError,
  PeerError,
} from '../../src/vault/index.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'round three passphrase 9f2a';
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

function validHead(revision) {
  return {
    format: 'dshsync.head/1',
    generation: '55555555-5555-4555-8555-555555555555',
    revision,
    parent: null,
    deviceId: DEVICE,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

async function setup(t, options = {}) {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const basePath = options.basePath ?? '';
  if (basePath !== '') {
    server.seedCollection(`/${decodeURIComponent(basePath)}`);
  }
  const transport = createWebDavTransport({
    baseUrl: `${server.url}${basePath}`,
    maxResponseBytes: options.maxResponseBytes,
  });
  const store = createVaultStore({
    transport,
    vaultId: VAULT_ID,
    deviceId: options.deviceId ?? DEVICE,
    maxRevisionBytes: options.maxRevisionBytes,
  });
  return { server, transport, store };
}

// P1.1 — every mutation representation must be readable within the same limits.
test('P1.1 publish rejects a head the bounded read path cannot read', async (t) => {
  const { server, store } = await setup(t, { maxResponseBytes: 185 });
  await assert.rejects(
    publishSnapshot(store, {
      entries: [{ path: 'a', data: Buffer.alloc(0) }],
      passphrase: PASSPHRASE,
      deviceId: DEVICE,
    }),
    (error) => error instanceof VaultError && error.code === 'METADATA_TOO_LARGE',
  );
  assert.deepEqual(server.filePaths(), []);
});

test('P1.1 repair rejects a replacement head the bounded read path cannot read', async (t) => {
  const { server, store } = await setup(t, { maxResponseBytes: 185 });
  const invalidBytes = Buffer.from('{ invalid head');
  server.seedFile(HEAD_PATH, invalidBytes);
  const revision = sealed('repair target');
  server.seedFile(`${BASE}/snapshots/revisions/${sha256(revision)}.seal`, revision);
  const read = await store.readHead();

  await assert.rejects(
    store.repairHead({ invalid: read.invalid, newHead: validHead(sha256(revision)) }),
    (error) => error instanceof VaultError && error.code === 'METADATA_TOO_LARGE',
  );
  assert.deepEqual(server.read(HEAD_PATH), invalidBytes);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/quarantine/')), []);
});

test('P1.1 peer registration rejects a record the bounded read path cannot read', async (t) => {
  const { server, store } = await setup(t, { maxResponseBytes: 185 });
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE],
  });

  await assert.rejects(
    registry.register({
      identity: createDeviceIdentity({ deviceId: DEVICE }),
      displayName: 'x'.repeat(200),
      dshVersion: '1.2.3',
    }),
    (error) => error instanceof VaultError && error.code === 'METADATA_TOO_LARGE',
  );
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/peers/')), []);
});

// P1.2 — every terminal retry failure is reconciled with the original attempt.
for (const status of [412, 507, 401]) {
  test(`P1.2 a retry ${status} after an ambiguous first PUT is reconciled by exact readback`, async (t) => {
    const { server, store } = await setup(t);
    let firstHeadBody = null;
    let headPuts = 0;

    server.faults.onRequestBody = ({ method, path, body }) => {
      if (method === 'PUT' && path === HEAD_PATH && firstHeadBody === null) {
        firstHeadBody = Buffer.from(body);
      }
    };
    server.faults.onRequest = ({ method, path }) => {
      if (method !== 'PUT' || path !== HEAD_PATH) return null;
      headPuts += 1;
      if (headPuts === 1) return { dropBefore: true };
      if (headPuts === 2 && firstHeadBody !== null) {
        server.seedFile(HEAD_PATH, firstHeadBody);
      }
      return null;
    };
    server.faults.putStatusEarly = ({ method, path }) => (
      method === 'PUT' && path === HEAD_PATH ? { status } : null
    );

    const result = await store.publish({ sealedBytes: sealed(`terminal retry ${status}`) });
    assert.equal(result.status, 'applied');
    assert.equal(result.recovery, 'verified-applied-after-retry');
    assert.equal(result.retryStatus, status);
    assert.equal(result.head.revision, result.revisionId);
    assert.deepEqual(server.read(HEAD_PATH), Buffer.from(JSON.stringify(result.head)));
    assert.equal((await store.listHistory()).length, 1);
  });
}

// P1.3 — capability rejection must leave the probed representation unchanged.
test('P1.3 capability rejects a server that mutates on a rejected stale write', async (t) => {
  const { server, store } = await setup(t);
  server.faults.applyRejectedWrite = ({ method, path, body }) => (
    method === 'PUT'
      && path.includes('/_probe/')
      && body.toString('utf8') === 'probe-5'
  );

  const capability = await store.probeConditionalWrites();
  assert.equal(capability.conditionalWrites, false);
  assert.ok(capability.reasons.includes('stale-if-match-mutated'));
  await assert.rejects(
    store.publish({ sealedBytes: sealed('probe mutation') }),
    (error) => error instanceof VaultError && error.code === 'UNSUPPORTED_CONDITIONAL_WRITES',
  );
});

// P2.1 — escaped base paths must compare in one canonical URI representation.
for (const basePath of ['my%20files/', '%E5%90%8C%E6%AD%A5/']) {
  test(`P2.1 escaped base path ${basePath} supports publish and discovery`, async (t) => {
    const { store } = await setup(t, { basePath });
    const envelope = sealed(`escaped base ${basePath}`);
    const published = await publishSnapshot(store, {
      entries: [{ path: 'dsh/escaped.txt', data: Buffer.from('escaped') }],
      passphrase: PASSPHRASE,
      deviceId: DEVICE,
    });
    assert.equal(published.status, 'applied');
    assert.equal((await store.readHead()).head.revision, published.revisionId);
    assert.equal((await store.listRevisions()).length, 1);
    assert.equal((await store.listHistory()).length, 1);

    const registry = createPeerRegistry({
      store,
      passphrase: PASSPHRASE,
      pairedDeviceIds: [DEVICE],
    });
    await registry.register({ identity: createDeviceIdentity({ deviceId: DEVICE }), dshVersion: '1.2.3' });
    assert.equal((await registry.list()).records.length, 1);
  });
}

// P2.2 — ill-formed Unicode names must be rejected before duplication/allowlist.
test('P2.2 writer rejects an unpaired surrogate in a ZIP entry name', () => {
  assert.throws(
    () => createZip([{ path: '\uD800.txt', data: Buffer.from('x') }]),
    (error) => error instanceof ZipError && error.code === 'INVALID_PATH',
  );
});

test('P2.2 writer roundtrips a well-formed astral Unicode name', () => {
  const path = 'dsh/\u{1F600}.txt';
  const zip = createZip([{ path, data: Buffer.from('emoji') }]);
  const entries = readZip(zip);
  assert.equal(entries[0].path, path);
  assert.equal(entries[0].data.toString('utf8'), 'emoji');
});

// P2.3 — EOCD total and per-disk counts must agree.
test('P2.3 reader rejects an archive whose EOCD per-disk count disagrees', () => {
  const zip = createZip([{ path: 'a.txt', data: Buffer.from('a') }]);
  const corrupt = Buffer.from(zip);
  const eocdOffset = corrupt.length - 22;
  corrupt.writeUInt16LE(0, eocdOffset + 8);
  assert.throws(
    () => readZip(corrupt),
    (error) => error instanceof ZipError && error.code === 'BAD_ARCHIVE',
  );
});
