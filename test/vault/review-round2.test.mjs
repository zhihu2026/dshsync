import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  createZip,
  readZip,
  seal,
  packSnapshot,
  publishSnapshot,
  createWebDavTransport,
  createVaultStore,
  davStatusError,
  createPeerRegistry,
  createDeviceIdentity,
  inspectSealHeader,
  ZipError,
  SealError,
  VaultError,
  PeerError,
} from '../../src/vault/index.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'round two passphrase 7a3c';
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

function revisionPath(bytes) {
  return `${BASE}/snapshots/revisions/${sha256(bytes)}.seal`;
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
    maxRevisionBytes: options.maxRevisionBytes,
    now: options.now,
  });
  return { server, transport, store };
}

function validHead(revision, options = {}) {
  return {
    format: options.format ?? 'dshsync.head/1',
    generation: options.generation ?? '00000000-0000-4000-8000-000000000001',
    revision,
    parent: options.parent ?? null,
    deviceId: options.deviceId ?? DEVICE,
    createdAt: options.createdAt ?? '2026-01-02T03:04:05.000Z',
  };
}

// P1.1 — explicit store limits must never exceed the transport read limit.
test('P1.1 explicit maxRevisionBytes above the transport cap is clamped', async (t) => {
  const { server, store } = await setup(t, { maxResponseBytes: 1024, maxRevisionBytes: 4096 });
  const entries = [{ path: 'dsh/large.bin', data: randomBytes(2048) }];

  await assert.rejects(
    publishSnapshot(store, { entries, passphrase: PASSPHRASE, deviceId: DEVICE }),
    (error) => error instanceof VaultError && error.code === 'REVISION_TOO_LARGE',
  );
  assert.deepEqual(server.filePaths(), []);
});

// P1.2 — pack and unpack must agree on paths, counts, allowlists and byte limits.
test('P1.2 writer rejects a file and its descendant like the reader does', async (t) => {
  assert.throws(
    () => createZip([
      { path: 'plugins', data: Buffer.from('file') },
      { path: 'plugins/main', data: Buffer.from('child') },
    ]),
    (error) => error instanceof ZipError && error.code === 'INVALID_ENTRY',
  );

  const { server, store } = await setup(t);
  await assert.rejects(
    publishSnapshot(store, {
      entries: [
        { path: 'plugins', data: Buffer.from('file') },
        { path: 'plugins/main', data: Buffer.from('child') },
      ],
      passphrase: PASSPHRASE,
      deviceId: DEVICE,
    }),
    (error) => error instanceof ZipError && error.code === 'INVALID_ENTRY',
  );
  assert.deepEqual(server.filePaths(), []);
});

test('P1.2 writer rejects the ZIP entry-count sentinel', () => {
  const entries = Array.from({ length: 65535 }, (_, index) => ({
    path: `files/${index}`,
    data: Buffer.alloc(0),
  }));
  assert.throws(
    () => createZip(entries, { maxEntries: 65535 }),
    (error) => error instanceof ZipError && error.code === 'ARCHIVE_TOO_LARGE',
  );
});

test('P1.2 writer applies the same entry allowlist as the reader', () => {
  assert.throws(
    () => packSnapshot(
      [{ path: 'settings/private.txt', data: Buffer.from('x') }],
      PASSPHRASE,
      { zipOptions: { allowPathPrefixes: ['plugins/'] } },
    ),
    (error) => error instanceof ZipError && error.code === 'ENTRY_NOT_ALLOWED',
  );
});

test('P1.2 seal honors maxEnvelopeBytes', () => {
  assert.throws(
    () => seal(Buffer.from('x'), PASSPHRASE, { maxEnvelopeBytes: 60 }),
    (error) => error instanceof SealError && error.code === 'PAYLOAD_TOO_LARGE',
  );
});

test('P1.2 reader preserves a leading U+FEFF in entry names', () => {
  const path = '\uFEFFdsh/file.txt';
  const zip = createZip([{ path, data: Buffer.from('bom') }]);
  const entries = readZip(zip);
  assert.equal(entries[0].path, path);
  assert.equal(entries[0].data.toString('utf8'), 'bom');
});

// P1.3 — late commit after an ambiguous write and retry.
test('P1.3 a late original PUT is not reported as a conflict after retry 412', async (t) => {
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

  const result = await store.publish({ sealedBytes: sealed('late original write') });
  assert.equal(result.status, 'applied');
  assert.equal(result.head.revision, result.revisionId);
  assert.deepEqual(server.read(HEAD_PATH), Buffer.from(JSON.stringify(result.head)));
  assert.equal((await store.listHistory()).length, 1);
});

// P1.4 — method-specific completion and status-first error handling.
for (const status of [202, 207]) {
  test(`P1.4 a ${status} PUT with an ETag is not treated as a completed head write`, async (t) => {
    const { server, store } = await setup(t);
    server.faults.putStatus = ({ method, path }) => (
      method === 'PUT' && path === HEAD_PATH ? { status, etag: true } : null
    );

    const result = await store.publish({ sealedBytes: sealed(`status ${status}`) });
    assert.equal(result.status, 'unknown');
    assert.equal(server.read(HEAD_PATH), null);
    assert.equal((await store.listHistory()).length, 0);
  });
}

test('P1.4 an oversized error body does not mask a 401', async (t) => {
  const { server, transport } = await setup(t, { maxResponseBytes: 64 });
  const path = `${BASE}/protected.bin`;
  server.faults.errorResponse = ({ method, path: requestPath }) => (
    method === 'GET' && requestPath === path ? { status: 401, bytes: 4096 } : null
  );

  const response = await transport.get(path);
  assert.equal(response.status, 401);
  assert.equal(response.bytes.length, 0);
  assert.equal(davStatusError(response, 'GET', path).code, 'AUTH');
});

// P2.1 — history existence, identity and digest validation.
test('P2.1 unchanged reports historyRecorded from an actual verified history row', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('history 507 replay');
  let failed = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!failed && method === 'PUT' && path.includes('/snapshots/history/')) {
      failed = true;
      return { status: 507 };
    }
    return null;
  };

  const first = await store.publish({ sealedBytes: envelope });
  assert.equal(first.status, 'applied');
  assert.equal(first.historyRecorded, false);
  server.faults.onRequest = null;

  const second = await store.publish({ sealedBytes: envelope });
  assert.equal(second.status, 'unchanged');
  assert.equal(second.historyRecorded, false);
  assert.equal((await store.listHistory()).length, 0);
});

test('P2.1 listHistory rejects content whose digest does not match its filename', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('history digest');
  const published = await store.publish({ sealedBytes: envelope });
  const headBytes = server.read(HEAD_PATH);
  const historyPath = `${BASE}/snapshots/history/${sha256(headBytes)}.json`;
  server.seedFile(historyPath, Buffer.from(JSON.stringify(validHead(published.revisionId, {
    generation: '11111111-1111-4111-8111-111111111111',
  }))));

  const history = await store.listHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].head, null);
  assert.equal(history[0].invalidReason, 'digest-mismatch');
});

test('P2.1 identical clock values still produce distinct head generations', async (t) => {
  const { store } = await setup(t, { now: () => new Date('2026-03-04T05:06:07.000Z') });
  const envelopeA = sealed('generation A');
  const envelopeB = sealed('generation B');
  await store.publish({ sealedBytes: envelopeA });
  await store.publish({ sealedBytes: envelopeB });
  await store.publish({ sealedBytes: envelopeA });
  await store.publish({ sealedBytes: envelopeB });

  const history = await store.listHistory();
  assert.equal(history.length, 4);
  assert.equal(new Set(history.map((entry) => entry.id)).size, 4);
  assert.equal(new Set(history.map((entry) => entry.etag)).size, 4);
  const head = (await store.readHead()).head;
  assert.match(head.generation, /^[0-9a-f-]{36}$/);
});

// P2.2 — conservative repair.
test('P2.2 repair refuses an over-limit unknown-version head', async (t) => {
  const { server, store } = await setup(t);
  const target = sealed('repair large unknown target');
  server.seedFile(revisionPath(target), target);
  const hugeHead = JSON.stringify({
    ...validHead(sha256(target), { format: 'dshsync.head/2' }),
    padding: 'x'.repeat(66 * 1024),
  });
  server.seedFile(HEAD_PATH, hugeHead);

  const read = await store.readHead();
  assert.equal(read.invalid.reason, 'head-too-large');
  await assert.rejects(
    store.repairHead({ invalid: read.invalid, newHead: validHead(sha256(target)) }),
    (error) => error instanceof VaultError && error.code === 'HEAD_NOT_REPAIRABLE',
  );
  assert.deepEqual(server.read(HEAD_PATH), Buffer.from(hugeHead));
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/quarantine/')), []);
});

test('P2.2 repair refuses a digest-valid but unsealed revision target', async (t) => {
  const { server, store } = await setup(t);
  const plaintext = Buffer.from('plaintext revision content');
  const revisionId = sha256(plaintext);
  server.seedFile(`${BASE}/snapshots/revisions/${revisionId}.seal`, plaintext);
  const invalidBytes = Buffer.from('{ invalid head');
  server.seedFile(HEAD_PATH, invalidBytes);

  const read = await store.readHead();
  await assert.rejects(
    store.repairHead({
      invalid: read.invalid,
      newHead: validHead(revisionId, { generation: '22222222-2222-4222-8222-222222222222' }),
    }),
    (error) => error instanceof VaultError && error.code === 'INVALID_SEALED_BYTES',
  );
  assert.deepEqual(server.read(HEAD_PATH), invalidBytes);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/quarantine/')), []);
});

// P2.3 — DAV href references and scoping.
test('P2.3 DAV hrefs with numeric character references are decoded', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('numeric href');
  await store.publish({ sealedBytes: envelope });
  server.faults.characterReferences = true;

  const revisions = await store.listRevisions();
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].id, sha256(envelope));
});

test('P2.3 DAV hrefs with the correct absolute authority are accepted', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('absolute href');
  await store.publish({ sealedBytes: envelope });
  server.faults.hrefAuthority = 'absolute';

  const revisions = await store.listRevisions();
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].id, sha256(envelope));
});

test('P2.3 DAV hrefs from another authority are rejected', async (t) => {
  const { server, store } = await setup(t);
  await store.publish({ sealedBytes: sealed('wrong authority') });
  server.faults.hrefAuthority = 'wrong';

  await assert.rejects(
    store.listRevisions(),
    (error) => error instanceof VaultError && error.code === 'DAV_DISCOVERY_INVALID',
  );
});

test('P2.3 DAV hrefs outside the requested collection are rejected', async (t) => {
  const { server, store } = await setup(t);
  await store.publish({ sealedBytes: sealed('outside href') });
  server.faults.extraHref = `${BASE}/outside.seal`;

  await assert.rejects(
    store.listRevisions(),
    (error) => error instanceof VaultError && error.code === 'DAV_DISCOVERY_INVALID',
  );
});

test('P2.3 DAV hrefs deeper than depth 1 are rejected', async (t) => {
  const { server, store } = await setup(t);
  await store.publish({ sealedBytes: sealed('deep href') });
  server.faults.deepHref = `${BASE}/snapshots/revisions/nested/child.seal`;

  await assert.rejects(
    store.listRevisions(),
    (error) => error instanceof VaultError && error.code === 'DAV_DISCOVERY_INVALID',
  );
});

test('P2.3 duplicate canonical DAV hrefs are deduplicated', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('duplicate href');
  await store.publish({ sealedBytes: envelope });
  server.faults.duplicateHref = true;

  const revisions = await store.listRevisions();
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].id, sha256(envelope));
});

// P2.4 — peer registration is bound to the configured local device.
test('P2.4 peer registration rejects an identity different from the local store', async (t) => {
  const { server, store } = await setup(t);
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE, 'device-local-b'],
  });

  await assert.rejects(
    registry.register({ identity: createDeviceIdentity({ deviceId: 'device-local-b' }), dshVersion: '1.2.3' }),
    (error) => error instanceof PeerError && error.code === 'PEER_DEVICE_MISMATCH',
  );
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/peers/')), []);
});
