import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHash,
  createHmac,
  pbkdf2Sync,
  randomBytes,
} from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import {
  createZip,
  readZip,
  createWebDavTransport,
  createVaultStore,
  createPeerRegistry,
  createDeviceIdentity,
  packSnapshot,
  unpackSnapshot,
  publishSnapshot,
  inspectSealHeader,
  seal,
  unseal,
  PEER_FORMAT,
  ZipError,
  SealError,
  VaultError,
  PeerError,
} from '../../src/vault/index.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';
import { buildStoredZip } from './helpers/raw-zip.mjs';

const PASSPHRASE = 'review passphrase 4b71';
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
  const server = await startLoopbackDav({ auth: options.auth });
  t.after(() => server.close());
  const transport = createWebDavTransport({
    baseUrl: server.url,
    maxResponseBytes: options.maxResponseBytes,
    timeoutMs: options.timeoutMs,
  });
  const store = createVaultStore({
    transport,
    vaultId: VAULT_ID,
    deviceId: DEVICE,
    maxRevisionBytes: options.maxRevisionBytes,
    requireConditionalWrites: options.requireConditionalWrites,
  });
  return { server, transport, store };
}

function validHead(revision, parent = null, format = 'dshsync.head/1') {
  return {
    format,
    generation: '33333333-3333-4333-8333-333333333333',
    revision,
    parent,
    deviceId: DEVICE,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

function peerMac(record, passphrase, keyVaultId = record.vaultId) {
  const salt = createHash('sha256').update(`dshsync.peer-auth.v1\u0000${keyVaultId}`).digest();
  const key = pbkdf2Sync(passphrase, salt, 600000, 32, 'sha256');
  return createHmac('sha256', key)
    .update(JSON.stringify([
      record.format,
      record.vaultId,
      record.deviceId,
      record.version,
      record.dshVersion,
      record.updatedAt,
      record.displayName,
    ]))
    .digest('hex');
}

function peerRecordBytes(record, passphrase, keyVaultId = record.vaultId) {
  return Buffer.from(JSON.stringify({
    ...record,
    auth: { algorithm: 'HMAC-SHA256', mac: peerMac(record, passphrase, keyVaultId) },
  }), 'utf8');
}

function recordFor(deviceId, vaultId = VAULT_ID) {
  return {
    format: PEER_FORMAT,
    vaultId,
    deviceId,
    version: 1,
    dshVersion: '1.2.3',
    updatedAt: '2026-02-03T04:05:06.000Z',
    displayName: null,
  };
}

// P1.1 — writer must produce archives the reader accepts.
test('P1.1 writer stores highly compressible entries so the default reader accepts them', () => {
  const data = Buffer.alloc(1024 * 1024, 0x41);
  const zip = createZip([{ path: 'dsh/repeated.txt', data }]);
  const entries = readZip(zip);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].data.length, data.length);
  assert.ok(entries[0].data.equals(data));
});

test('P1.1 writer honors maxArchiveBytes', () => {
  assert.throws(
    () => createZip([{ path: 'dsh/a.txt', data: Buffer.alloc(4096, 0x41) }], { maxArchiveBytes: 64 }),
    (error) => error instanceof ZipError && error.code === 'ARCHIVE_TOO_LARGE',
  );
});

test('P1.1 writer and reader honor the same custom compression-ratio limits', () => {
  const limits = { maxCompressionRatio: 5, ratioMinBytes: 1024 };
  const data = Buffer.alloc(64 * 1024, 0x41);
  const zip = createZip([{ path: 'dsh/repeated.txt', data }], limits);
  const entries = readZip(zip, limits);
  assert.ok(entries[0].data.equals(data));
});

test('P1.1 publish refuses an envelope larger than the transport can read back', async (t) => {
  const { server, store } = await setup(t, { maxResponseBytes: 1024 });
  const entries = [{ path: 'dsh/large.bin', data: randomBytes(2048) }];

  await assert.rejects(
    publishSnapshot(store, { entries, passphrase: PASSPHRASE, deviceId: DEVICE }),
    (error) => error instanceof VaultError && error.code === 'REVISION_TOO_LARGE',
  );
  assert.deepEqual(server.filePaths(), []);
});

// P1.2 — every conditional content mutation must pass the capability gate.
test('P1.2 repairHead requires a verified conditional-write server on a fresh vault', async (t) => {
  const { server, store } = await setup(t);
  const invalidBytes = Buffer.from('{ invalid head');
  server.seedFile(HEAD_PATH, invalidBytes);
  const invalidEtag = server.files.get(HEAD_PATH).etag;
  const target = sealed('repair target');
  server.seedFile(revisionPath(target), target);
  server.faults.ignoreConditions = true;

  await assert.rejects(
    store.repairHead({ invalid: { bytes: invalidBytes, etag: invalidEtag }, newHead: validHead(sha256(target)) }),
    (error) => error instanceof VaultError && error.code === 'UNSUPPORTED_CONDITIONAL_WRITES',
  );
  assert.deepEqual(server.read(HEAD_PATH), invalidBytes);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/quarantine/')), []);
});

test('P1.2 peer registration requires a verified conditional-write server on a fresh vault', async (t) => {
  const { server, store } = await setup(t);
  server.faults.ignoreConditions = true;
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE],
  });

  await assert.rejects(
    registry.register({ identity: createDeviceIdentity({ deviceId: DEVICE }), dshVersion: '1.2.3' }),
    (error) => error instanceof VaultError && error.code === 'UNSUPPORTED_CONDITIONAL_WRITES',
  );
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/peers/')), []);
});

test('P1.2 capability probing rejects weak ETags', async (t) => {
  const { server, store } = await setup(t);
  server.faults.weakEtags = true;

  const capability = await store.probeConditionalWrites();
  assert.equal(capability.conditionalWrites, false);
  assert.ok(capability.reasons.includes('weak-etags'));
  assert.equal(capability.strongEtags, false);
  await assert.rejects(
    store.publish({ sealedBytes: sealed('weak etag') }),
    (error) => error.code === 'UNSUPPORTED_CONDITIONAL_WRITES',
  );
});

test('P1.2 requireConditionalWrites false cannot bypass the mandatory gate', async (t) => {
  const { server, store } = await setup(t, { requireConditionalWrites: false });
  server.faults.ignoreConditions = true;

  await assert.rejects(
    store.publish({ sealedBytes: sealed('bypass attempt') }),
    (error) => error.code === 'UNSUPPORTED_CONDITIONAL_WRITES',
  );
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/revisions/')), []);
});

test('P1.2 capability probing verifies content and ETag through the production GET path', async (t) => {
  const { server, store } = await setup(t);
  server.faults.omitGetEtag = true;

  const capability = await store.probeConditionalWrites();
  assert.equal(capability.conditionalWrites, false);
  assert.ok(capability.reasons.includes('etag-unavailable'));
});

// P1.3 — validators must come from the same representation as the bytes.
test('P1.3 readHead does not combine GET bytes with a later HEAD ETag', async (t) => {
  const { server, store } = await setup(t);
  const revision = 'a'.repeat(64);
  server.seedFile(HEAD_PATH, Buffer.from(JSON.stringify(validHead(revision))));
  server.faults.omitGetEtag = true;
  server.requests.length = 0;

  await assert.rejects(
    store.readHead(),
    (error) => error instanceof VaultError || (error?.code === 'MISSING_ETAG' || error?.code === 'CAPABILITY'),
  );
  assert.equal(
    server.requests.filter((entry) => entry.method === 'HEAD' && entry.path === HEAD_PATH).length,
    0,
  );
});

test('P1.3 a PUT without ETag is not attributed to a superseded representation', async (t) => {
  const { server, store } = await setup(t);
  server.faults.omitPutEtag = true;
  server.faults.afterWrite = ({ path, seedFile }) => {
    if (path === HEAD_PATH) seedFile(path, Buffer.from('superseded head bytes'));
  };

  const result = await store.publish({ sealedBytes: sealed('superseded put') });
  assert.notEqual(result.status, 'applied');
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'superseded');
  const headPuts = server.requests.filter((entry) => entry.method === 'PUT' && entry.path === HEAD_PATH);
  assert.equal(headPuts.length, 1, 'a superseded response must not be retried');
});

test('P1.3 an ambiguous write superseded before verification stays unknown', async (t) => {
  const { server, store } = await setup(t);
  await store.publish({ sealedBytes: sealed('superseded baseline') });
  server.requests.length = 0;

  let dropped = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!dropped && method === 'PUT' && path === HEAD_PATH) {
      dropped = true;
      return { dropAfter: true };
    }
    return null;
  };
  server.faults.afterWrite = ({ path, seedFile }) => {
    if (path === HEAD_PATH) seedFile(path, Buffer.from('another writer head'));
  };

  const result = await store.publish({ sealedBytes: sealed('superseded ambiguous') });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'superseded');
  assert.equal(
    server.requests.filter((entry) => entry.method === 'PUT' && entry.path === HEAD_PATH).length,
    1,
  );
});

// P1.4 — response bodies keep the timeout and limit; failures are normalized.
test('P1.4 a stalled response body still times out', async (t) => {
  const { server, transport } = await setup(t, { timeoutMs: 50 });
  const path = '/dshsync/v1/vault-a/slow.bin';
  server.seedFile(path, Buffer.alloc(100, 0x42));
  server.faults.bodyFault = ({ method, path: requestPath }) => (
    method === 'GET' && requestPath === path ? 'stall' : null
  );

  await assert.rejects(
    transport.get(path),
    (error) => error?.name === 'DavError' && error.code === 'TIMEOUT',
  );
});

test('P1.4 a cut-off response body is a normalized transport error', async (t) => {
  const { server, transport } = await setup(t);
  const path = '/dshsync/v1/vault-a/cut.bin';
  server.seedFile(path, Buffer.alloc(100, 0x42));
  server.faults.bodyFault = ({ method, path: requestPath }) => (
    method === 'GET' && requestPath === path ? 'cut' : null
  );

  await assert.rejects(
    transport.get(path),
    (error) => error?.name === 'DavError' && ['NETWORK', 'BODY_READ_FAILED'].includes(error.code),
  );
});

test('P1.4 chunked response bodies are bounded while reading', async (t) => {
  const { server, transport } = await setup(t, { timeoutMs: 800, maxResponseBytes: 1024 });
  const path = '/dshsync/v1/vault-a/endless.bin';
  server.seedFile(path, Buffer.alloc(10));
  server.faults.bodyFault = ({ method, path: requestPath }) => (
    method === 'GET' && requestPath === path ? 'endless' : null
  );

  const started = Date.now();
  await assert.rejects(
    transport.get(path),
    (error) => error?.name === 'DavError' && error.code === 'RESPONSE_TOO_LARGE',
  );
  assert.ok(Date.now() - started < 500);
});

test('P1.4 a cut-off PUT response body still recovers the applied write', async (t) => {
  const { server, store } = await setup(t);
  server.faults.bodyFault = ({ method, path }) => (
    method === 'PUT' && path === HEAD_PATH ? 'cut' : null
  );

  const result = await store.publish({ sealedBytes: sealed('cut put body') });
  assert.equal(result.status, 'applied');
  const head = JSON.parse(server.read(HEAD_PATH).toString('utf8'));
  assert.equal(head.revision, result.revisionId);
});

// P2.1 — logical executable contract.
test('P2.1 executable marker survives pack/unpack', () => {
  const envelope = packSnapshot([
    { path: 'dsh/bin/tool', data: Buffer.from('#!/bin/sh\n'), executable: true },
    { path: 'dsh/readme.txt', data: Buffer.from('text\n'), executable: false },
  ], PASSPHRASE);
  const entries = unpackSnapshot(envelope, PASSPHRASE);
  assert.equal(entries[0].executable, true);
  assert.equal(entries[1].executable, false);
});

test('P2.1 executable and mode must not disagree', () => {
  assert.throws(
    () => createZip([{ path: 'dsh/bin/tool', data: Buffer.from('x'), mode: 0o644, executable: true }]),
    (error) => error instanceof ZipError && error.code === 'INVALID_ENTRY',
  );
  assert.throws(
    () => createZip([{ path: 'dsh/', type: 'directory', executable: true }]),
    (error) => error instanceof ZipError && error.code === 'INVALID_ENTRY',
  );
});

// P2.2 — strict archive validation.
test('P2.2 reader rejects central directories that do not consume their declared range', () => {
  const zip = buildStoredZip([{ name: 'a.txt', data: Buffer.from('hello') }], { eocdCentralSizeDelta: -1 });
  assert.throws(
    () => readZip(zip),
    (error) => error instanceof ZipError && error.code === 'BAD_ARCHIVE',
  );
});

test('P2.2 reader rejects local headers whose CRC disagrees with the central record', () => {
  const zip = buildStoredZip([{ name: 'a.txt', data: Buffer.from('hello'), localCrc: 0 }]);
  assert.throws(
    () => readZip(zip),
    (error) => error instanceof ZipError && error.code === 'BAD_ARCHIVE',
  );
});

test('P2.2 reader rejects local header sizes that disagree with the central record', () => {
  const zip = buildStoredZip([{ name: 'a.txt', data: Buffer.from('hello'), localCompressedSize: 1 }]);
  assert.throws(
    () => readZip(zip),
    (error) => error instanceof ZipError && error.code === 'BAD_ARCHIVE',
  );
});

test('P2.2 reader rejects invalid UTF-8 entry names', () => {
  const zip = buildStoredZip([{
    name: 'a.txt',
    nameBytes: Buffer.from([0x61, 0x2e, 0x80, 0x81]),
    data: Buffer.from('x'),
  }]);
  assert.throws(
    () => readZip(zip),
    (error) => error instanceof ZipError && error.code === 'BAD_ARCHIVE',
  );
});

test('P2.2 reader rejects unsupported Unix file kinds such as symlinks', () => {
  const zip = buildStoredZip([{
    name: 'link',
    data: Buffer.from('/etc/passwd'),
    externalAttributes: (0o120755 << 16) >>> 0,
  }]);
  assert.throws(
    () => readZip(zip),
    (error) => error instanceof ZipError && error.code === 'UNSUPPORTED_FEATURE',
  );
});

test('P2.2 reader rejects file/directory path tree conflicts', () => {
  const zip = buildStoredZip([
    { name: 'a', data: Buffer.from('file') },
    { name: 'a/b.txt', data: Buffer.from('nested') },
  ]);
  assert.throws(
    () => readZip(zip),
    (error) => error instanceof ZipError && error.code === 'BAD_ARCHIVE',
  );
});

test('P2.2 reader caps inflation at the declared uncompressed size', () => {
  const inflated = deflateRawSync(Buffer.alloc(64, 0x41));
  const zip = buildStoredZip([{
    name: 'a.txt',
    data: inflated,
    method: 8,
    uncompressedSize: 1,
    crcOverride: 0,
  }]);
  assert.throws(
    () => readZip(zip),
    (error) => error instanceof ZipError && error.code === 'BAD_ARCHIVE',
  );
});

// P2.3 — seal framing validation before crypto.
test('P2.3 unseal rejects ciphertext length inconsistent with the declared plaintext length', () => {
  const envelope = seal(Buffer.from('framing'), PASSPHRASE);
  const badLength = Buffer.from(envelope);
  badLength.writeBigUInt64BE(999n, 45);
  assert.throws(() => unseal(badLength, PASSPHRASE), (error) => error.code === 'BAD_ENVELOPE');
  assert.throws(() => unseal(envelope.subarray(0, envelope.length - 1), PASSPHRASE), (error) => error.code === 'BAD_ENVELOPE');
  assert.throws(() => unseal(Buffer.concat([envelope, Buffer.from([0x00])]), PASSPHRASE), (error) => error.code === 'BAD_ENVELOPE');
});

test('P2.3 unseal bounds the actual envelope before copying it', () => {
  const envelope = seal(Buffer.from('size bound'), PASSPHRASE);
  assert.throws(
    () => unseal(envelope, PASSPHRASE, { maxEnvelopeBytes: 20 }),
    (error) => error instanceof SealError && error.code === 'PAYLOAD_TOO_LARGE',
  );
});

// P2.4 — namespace-aware DAV multistatus parsing.
test('P2.4 lists revisions from a default-namespace DAV multistatus', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('default namespace');
  await store.publish({ sealedBytes: envelope });
  server.faults.xmlStyle = 'default';

  const revisions = await store.listRevisions();
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].id, sha256(envelope));
});

test('P2.4 lists revisions from an arbitrary DAV namespace prefix', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('arbitrary namespace');
  await store.publish({ sealedBytes: envelope });
  server.faults.xmlStyle = 'arbitrary';

  const revisions = await store.listRevisions();
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].id, sha256(envelope));
});

test('P2.4 uses properties from successful propstat blocks only', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('mixed propstat');
  await store.publish({ sealedBytes: envelope });
  server.faults.xmlStyle = 'default';
  server.faults.mixedPropstat = true;

  const revisions = await store.listRevisions();
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].size, envelope.length);
  assert.notEqual(revisions[0].etag, '"bogus-propstat-etag"');
});

test('P2.4 rejects unusable discovery XML instead of silently returning no entries', async (t) => {
  const { server, store } = await setup(t);
  await store.publish({ sealedBytes: sealed('broken xml') });
  server.faults.brokenXml = true;

  await assert.rejects(
    store.listRevisions(),
    (error) => error instanceof VaultError && error.code === 'DAV_DISCOVERY_INVALID',
  );
});

// P2.5 — unsupported head versions are not repairable by v1.
test('P2.5 repairHead refuses a newer-format head with extra fields', async (t) => {
  const { server, store } = await setup(t);
  const target = sealed('newer head target');
  server.seedFile(revisionPath(target), target);
  const newer = {
    ...validHead(sha256(target)),
    format: 'dshsync.head/2',
    newerField: 'preserve me',
  };
  server.seedFile(HEAD_PATH, Buffer.from(JSON.stringify(newer)));
  const read = await store.readHead();
  assert.equal(read.invalid.reason, 'unsupported-format');

  await assert.rejects(
    store.repairHead({ invalid: read.invalid, newHead: validHead(sha256(target)) }),
    (error) => error instanceof VaultError && error.code === 'HEAD_VERSION_UNSUPPORTED',
  );
  assert.deepEqual(server.read(HEAD_PATH), Buffer.from(JSON.stringify(newer)));
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/quarantine/')), []);
});

// P2.6 — idempotent publication and distinct history generations.
test('P1.1 republishing the current revision verifies the remote revision is still readable', async (t) => {
  const { server, store } = await setup(t);
  const envelope = sealed('readable noop');
  await store.publish({ sealedBytes: envelope });
  const headBefore = server.read(HEAD_PATH);
  server.seedFile(revisionPath(envelope), Buffer.from('tampered revision bytes'));

  await assert.rejects(
    store.publish({ sealedBytes: envelope }),
    (error) => error instanceof VaultError && error.code === 'REVISION_INTEGRITY',
  );
  assert.deepEqual(server.read(HEAD_PATH), headBefore);
});

test('P2.6 republishing the current revision is unchanged and never self-parents', async (t) => {  const { server, store } = await setup(t);
  const envelope = sealed('same publication');
  const first = await store.publish({ sealedBytes: envelope });
  server.requests.length = 0;

  const second = await store.publish({ sealedBytes: envelope });
  assert.equal(second.status, 'unchanged');
  const head = JSON.parse(server.read(HEAD_PATH).toString('utf8'));
  assert.equal(head.revision, first.revisionId);
  assert.equal(head.parent, null);
  assert.equal(server.requests.filter((entry) => entry.method === 'PUT' && entry.path === HEAD_PATH).length, 0);
  assert.equal((await store.listHistory()).length, 1);
});

test('P2.6 republishing an older revision creates a distinct history generation', async (t) => {
  const { server, store } = await setup(t);
  const envelopeA = sealed('revision A');
  const envelopeB = sealed('revision B');
  const first = await store.publish({ sealedBytes: envelopeA });
  const second = await store.publish({ sealedBytes: envelopeB });

  const reverted = await store.publish({ sealedBytes: envelopeA });
  assert.equal(reverted.status, 'applied');
  assert.equal(reverted.head.revision, first.revisionId);
  assert.equal(reverted.head.parent, second.revisionId);
  const history = await store.listHistory();
  assert.equal(history.length, 3);
  assert.equal(new Set(history.map((entry) => entry.id)).size, 3);
  assert.deepEqual(server.read(HEAD_PATH), Buffer.from(JSON.stringify(reverted.head)));
});

// P2.7 — one strict peer verifier.
test('P2.7 register and list reject a valid record stored under another device filename', async (t) => {
  const { server, store, transport } = await setup(t);
  const peerPath = `${BASE}/peers/device-local-b.json`;
  server.seedFile(peerPath, peerRecordBytes(recordFor(DEVICE), PASSPHRASE));
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE, 'device-local-b'],
  });
  const storeB = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-local-b' });
  const registryB = createPeerRegistry({
    store: storeB,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE, 'device-local-b'],
  });

  const listed = await registry.list();
  assert.deepEqual(listed.records, []);
  assert.deepEqual(listed.rejected, [{ deviceId: 'device-local-b', reason: 'device-id-mismatch' }]);

  await assert.rejects(
    registryB.register({ identity: createDeviceIdentity({ deviceId: 'device-local-b' }), dshVersion: '1.2.3' }),
    (error) => error instanceof PeerError && error.code === 'PEER_RECORD_UNTRUSTED',
  );
  assert.equal(JSON.parse(server.read(peerPath).toString('utf8')).deviceId, DEVICE);
});

test('P2.7 register and list reject a MAC-valid record whose vault ID is wrong', async (t) => {
  const { server, store } = await setup(t);
  const peerPath = `${BASE}/peers/${DEVICE}.json`;
  const wrongVaultRecord = recordFor(DEVICE, 'vault-b');
  server.seedFile(peerPath, peerRecordBytes(wrongVaultRecord, PASSPHRASE, VAULT_ID));
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: [DEVICE],
  });

  const listed = await registry.list();
  assert.deepEqual(listed.records, []);
  assert.deepEqual(listed.rejected, [{ deviceId: DEVICE, reason: 'vault-id-mismatch' }]);
  await assert.rejects(
    registry.register({ identity: createDeviceIdentity({ deviceId: DEVICE }), dshVersion: '1.2.3' }),
    (error) => error instanceof PeerError && error.code === 'PEER_RECORD_UNTRUSTED',
  );
});

// P2.8 — exported raw storage mutation refuses unsealed bytes.
test('P2.8 store publish refuses unsealed bytes', async (t) => {
  const { server, store } = await setup(t);
  await assert.rejects(
    store.publish({ sealedBytes: Buffer.from('plaintext package content') }),
    (error) => error instanceof VaultError && error.code === 'INVALID_SEALED_BYTES',
  );
  assert.deepEqual(server.filePaths(), []);
});

test('P2.8 store publish accepts a valid sealed envelope and its framing is inspectable', async (t) => {
  const { store } = await setup(t);
  const envelope = sealed('valid envelope');
  const result = await store.publish({ sealedBytes: envelope });
  assert.equal(result.status, 'applied');
  const header = inspectSealHeader(envelope);
  assert.equal(header.iterations, 600000);
});
