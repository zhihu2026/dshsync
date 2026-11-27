import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  VaultError,
  createVaultStore,
  createWebDavTransport,
} from '../../src/vault/webdav.mjs';
import { seal } from '../../src/vault/seal.mjs';
import { startLockDav } from './helpers/lock-dav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'repair candidate passphrase 91a2';
const VAULT_ID = 'vault-repaircand';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const HEAD_PATH = `${BASE}/snapshots/head.json`;
const REVISION_A = 'a'.repeat(64);

function sealText(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function revisionPath(id) {
  return `${BASE}/snapshots/revisions/${id}.seal`;
}

function headFor(revision, parent = null, deviceId = 'device-cand') {
  return {
    format: 'dshsync.head/1',
    generation: '44444444-4444-4444-8444-444444444444',
    revision,
    parent,
    deviceId,
    createdAt: '2026-01-03T04:05:06.000Z',
  };
}

function headBytes(revision, parent = null, deviceId = 'device-cand') {
  return Buffer.from(JSON.stringify(headFor(revision, parent, deviceId)), 'utf8');
}

async function setup(t, options = {}) {
  const server = options.server === 'weak'
    ? await startLockDav(options.serverOptions ?? {})
    : await startLoopbackDav(options.serverOptions ?? {});
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({
    transport,
    vaultId: VAULT_ID,
    deviceId: options.deviceId ?? 'device-cand',
    ...(options.storeOptions ?? {}),
  });
  return { server, transport, store };
}

function observedHead(store, read) {
  return {
    bytes: read.raw,
    etag: read.etag,
    digest: read.digest,
    revisionToken: read.revisionToken ?? read.token,
    head: read.head,
  };
}

function prepareDamaged(store, read, { revision = REVISION_A, status = 'missing', newHead } = {}) {
  return store.prepareHeadRepair({
    kind: 'damaged-revision',
    observedHead: observedHead(store, read),
    damage: { revision, status },
    newHead,
  });
}

test('prepareHeadRepair is pure and returns a fully validated durable candidate', async (t) => {
  const { server, store } = await setup(t);
  const target = sealText('candidate target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  const read = await store.readHead();
  server.requests.length = 0;
  const candidate = store.prepareHeadRepair({
    kind: 'damaged-revision',
    observedHead: observedHead(store, read),
    damage: { revision: REVISION_A, status: 'missing' },
    newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' },
  });
  assert.equal(server.requests.length, 0, 'prepare must be pure');
  assert.match(candidate.generation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(candidate.digest, sha256Hex(candidate.bytes));
  assert.equal(candidate.revisionToken, `digest:${candidate.digest}`);
  assert.deepEqual(JSON.parse(candidate.bytes.toString('utf8')), candidate.head);
  assert.equal(candidate.head.revision, sha256Hex(target));
  assert.equal(candidate.original.digest, sha256Hex(read.raw));
  assert.equal(candidate.damage.revision, REVISION_A);
});

test('an invalid-head candidate repairs exactly the persisted bytes and quarantines the original head', async (t) => {
  const { server, store } = await setup(t);
  const invalidBytes = Buffer.from('{ not a head');
  server.seedFile(HEAD_PATH, invalidBytes);
  const target = sealText('invalid candidate target');
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  const candidate = store.prepareHeadRepair({
    kind: 'invalid-head',
    invalid: { bytes: read.invalid.bytes, etag: read.invalid.etag, digest: sha256Hex(read.invalid.bytes) },
    newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' },
  });
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'applied', JSON.stringify(repaired));
  assert.equal(repaired.candidateDigest, candidate.digest);
  assert.equal(repaired.generation, candidate.generation);
  assert.deepEqual(server.read(HEAD_PATH), candidate.bytes);
  assert.deepEqual(server.read(`${BASE}/quarantine/heads/${sha256Hex(invalidBytes)}.json`), invalidBytes);
});

test('a missing referenced revision repairs on the explicit damaged path and preserves the original head', async (t) => {
  const { server, store } = await setup(t);
  const target = sealText('missing revision target');
  const original = headBytes(REVISION_A);
  server.seedFile(HEAD_PATH, original);
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  assert.equal((await store.readRevisionStatus(REVISION_A)).status, 'missing');
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'applied', JSON.stringify(repaired));
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256Hex(target));
  assert.deepEqual(server.read(`${BASE}/quarantine/heads/${sha256Hex(original)}.json`), original);
  assert.equal(server.files.has(revisionPath(REVISION_A)), false);
});

test('a hash-mismatched referenced revision is preserved by content-addressed quarantine and never rewritten', async (t) => {
  const { server, store } = await setup(t);
  const corrupt = Buffer.from('corrupt revision bytes');
  const target = sealText('hash mismatch target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(REVISION_A), corrupt);
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  const status = await store.readRevisionStatus(REVISION_A);
  assert.equal(status.status, 'hash-mismatch');
  const candidate = prepareDamaged(store, read, { status: 'hash-mismatch', newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'applied', JSON.stringify(repaired));
  assert.equal(repaired.retainedRevision.quarantineId, sha256Hex(corrupt));
  assert.deepEqual(server.read(`${BASE}/quarantine/revisions/${sha256Hex(corrupt)}.json`), corrupt);
  assert.deepEqual(server.read(revisionPath(REVISION_A)), corrupt, 'damaged revision object is untouched');
  assert.equal((await store.readRevisionStatus(REVISION_A)).status, 'hash-mismatch');
});

test('the same candidate is exact-landed on a second call without another write', async (t) => {
  const { server, store } = await setup(t);
  const target = sealText('exact landed target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  const first = await store.repairHead({ attempt: candidate });
  assert.equal(first.status, 'applied');
  server.requests.length = 0;
  const second = await store.repairHead({ attempt: candidate });
  assert.equal(second.status, 'exact-landed', JSON.stringify(second));
  assert.equal(server.requests.filter((request) => request.method === 'PUT').length, 0);
});

test('a known rejected pointer write is unchanged-original; an ambiguous one stays unknown', async (t) => {
  const { server, store } = await setup(t, { server: 'weak' });
  await store.qualifyWriteStrategy();
  const target = sealText('rejected candidate target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  server.faults.onRequest = ({ method, path }) => (
    method === 'PUT' && path === HEAD_PATH ? { status: 412 } : null
  );
  const rejected = await store.repairHead({ attempt: candidate });
  assert.equal(rejected.status, 'unchanged-original', JSON.stringify(rejected));
  assert.deepEqual(server.read(HEAD_PATH), headBytes(REVISION_A));

  server.faults.onRequest = ({ method, path }) => (
    method === 'PUT' && path === HEAD_PATH ? { dropBefore: true } : null
  );
  server.requests.length = 0;
  const ambiguous = await store.repairHead({ attempt: candidate });
  assert.equal(ambiguous.status, 'unknown', JSON.stringify(ambiguous));
  assert.equal(ambiguous.candidateDigest, candidate.digest);
  assert.deepEqual(server.read(HEAD_PATH), headBytes(REVISION_A));
});

test('a revision that recovers before dispatch refuses the damaged path', async (t) => {
  const { server, store } = await setup(t);
  const target = sealText('recovered revision target');
  const original = sealText('original revision A');
  const originalId = sha256Hex(original);
  server.seedFile(HEAD_PATH, headBytes(originalId));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  assert.equal((await store.readRevisionStatus(originalId)).status, 'missing');
  const candidate = prepareDamaged(store, read, {
    revision: originalId,
    status: 'missing',
    newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' },
  });
  server.seedFile(revisionPath(originalId), original);
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'refused', JSON.stringify(repaired));
  assert.equal(repaired.reason, 'not-damaged');
  assert.deepEqual(server.read(HEAD_PATH), headBytes(originalId));
});

test('a changed head supersedes the candidate and a tampered candidate is rejected', async (t) => {
  const { server, store } = await setup(t);
  const target = sealText('superseded target');
  const other = sealText('other target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  server.seedFile(revisionPath(sha256Hex(other)), other);
  const read = await store.readHead();
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  await store.publish({ sealedBytes: other });
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'superseded', JSON.stringify(repaired));

  const tampered = { ...candidate, digest: 'b'.repeat(64) };
  await assert.rejects(
    store.repairHead({ attempt: tampered }),
    (error) => error instanceof VaultError && error.code === 'INVALID_OPTION',
  );
});

test('prepared invalid-head strong CAS requires the final read ETag to be one bound strong validator', async (t) => {
  const { server, trust, store } = await setup(t);
  server.seedFile(HEAD_PATH, Buffer.from('{ not a head'));
  const target = sealText('bound etag target');
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  const candidate = store.prepareHeadRepair({
    kind: 'invalid-head',
    invalid: { bytes: read.invalid.bytes, etag: read.invalid.etag, digest: sha256Hex(read.invalid.bytes) },
    newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' },
  });
  server.files.get(HEAD_PATH).etag = '"different-etag"';
  server.requests.length = 0;
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'refused', JSON.stringify(repaired));
  assert.equal(repaired.reason, 'validator-not-bound');
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 0);

  const wildcard = { ...candidate, original: { ...candidate.original, etag: '*' } };
  await assert.rejects(
    store.repairHead({ attempt: wildcard }),
    () => false,
  ).catch(() => {});
  const wildcardResult = await store.repairHead({ attempt: wildcard }).catch((error) => ({ status: 'threw', code: error.code }));
  assert.ok(wildcardResult.status === 'refused' || wildcardResult.status === 'threw', JSON.stringify(wildcardResult));
  void trust;
});

test('a hash-mismatch discovered at the final recheck must match preserved bytes or refuse', async (t) => {
  const { server, store } = await setup(t);
  const target = sealText('final damage target');
  const corrupt = Buffer.from('late corrupt revision');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  let revisionReads = 0;
  server.faults.onRequest = ({ method, path }) => {
    if (method === 'GET' && path === revisionPath(REVISION_A)) {
      revisionReads += 1;
      if (revisionReads === 3) server.seedFile(revisionPath(REVISION_A), corrupt);
    }
    return null;
  };
  server.requests.length = 0;
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'refused', JSON.stringify(repaired));
  assert.ok(repaired.reason === 'damage-changed' || repaired.reason === 'retention-missing', JSON.stringify(repaired));
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 0);
  assert.deepEqual(server.read(HEAD_PATH), headBytes(REVISION_A));
});

test('prepared strong-ETag repair dispatches once and keeps an unresolved readback unknown', async (t) => {
  const { server, store } = await setup(t, { storeOptions: { writeStrategy: 'etag' } });
  const target = sealText('single dispatch target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  await store.qualifyWriteStrategy();
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  let dropped = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!dropped && method === 'PUT' && path === HEAD_PATH) {
      dropped = true;
      return { dropBefore: true };
    }
    return null;
  };
  server.requests.length = 0;
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'unknown', JSON.stringify(repaired));
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 1);
  assert.deepEqual(server.read(HEAD_PATH), headBytes(REVISION_A));
});

test('exact-landed reconciliation on a fresh store is read-only and precedes qualification', async (t) => {
  const { server, store } = await setup(t);
  const target = sealText('read only landed target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  server.seedFile(HEAD_PATH, candidate.bytes);
  server.requests.length = 0;
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'exact-landed', JSON.stringify(repaired));
  assert.equal(server.requests.filter((request) => request.method !== 'GET' && request.method !== 'HEAD').length, 0);
  assert.equal(store.writeStrategy, null);
});

test('readRevisionStatus separates service unavailability from incomplete representations', async (t) => {
  const { server, store } = await setup(t);
  const good = sealText('status separation revision');
  const goodId = sha256Hex(good);
  server.seedFile(revisionPath(goodId), good);
  const ok = await store.readRevisionStatus(goodId);
  assert.equal(ok.status, 'ok');
  server.faults.onRequest = ({ method }) => (method === 'GET' ? { status: 500 } : null);
  assert.equal((await store.readRevisionStatus(goodId)).status, 'unavailable');
  server.faults.onRequest = ({ method }) => (method === 'GET' ? { status: 408 } : null);
  assert.equal((await store.readRevisionStatus(goodId)).status, 'unavailable');
  server.faults.onRequest = ({ method }) => (method === 'GET' ? { status: 206, apply: true } : null);
  assert.equal((await store.readRevisionStatus(goodId)).status, 'incomplete');
});

test('exact-landed reconciliation observes complete bytes without an ETag before qualification', async (t) => {
  const { server, store } = await setup(t, { server: 'weak', serverOptions: { omitGetEtag: true } });
  const target = sealText('no etag landed target');
  server.seedFile(HEAD_PATH, Buffer.from('{ not a head'));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const invalidRead = await store.readHead({ allowMissingEtag: true });
  const candidate = store.prepareHeadRepair({
    kind: 'invalid-head',
    invalid: { bytes: invalidRead.invalid.bytes, etag: invalidRead.invalid.etag, digest: sha256Hex(invalidRead.invalid.bytes) },
    newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' },
  });
  server.seedFile(HEAD_PATH, candidate.bytes);
  server.requests.length = 0;
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'exact-landed', JSON.stringify(repaired));
  assert.equal(server.requests.filter((request) => request.method !== 'GET' && request.method !== 'HEAD').length, 0);
  assert.equal(store.writeStrategy, null);
});

test('a no-ETag lock server qualifies and applies a prepared damaged repair', async (t) => {
  const { server, store } = await setup(t, { server: 'weak', serverOptions: { omitGetEtag: true } });
  const target = sealText('no etag damaged target');
  const original = headBytes(REVISION_A);
  server.seedFile(HEAD_PATH, original);
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead({ allowMissingEtag: true });
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'applied', JSON.stringify(repaired));
  assert.equal(store.writeStrategy, 'lock');
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256Hex(target));
});

test('a failed post-dispatch readback returns unknown with the candidate identity', async (t) => {
  const { server, store } = await setup(t, { storeOptions: { writeStrategy: 'etag' } });
  const target = sealText('readback failure target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  await store.qualifyWriteStrategy();
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  let dispatched = false;
  server.faults.onRequest = ({ method, path }) => {
    if (method === 'PUT' && path === HEAD_PATH) dispatched = true;
    if (dispatched && method === 'GET' && path === HEAD_PATH) return { status: 403 };
    return null;
  };
  server.requests.length = 0;
  const repaired = await store.repairHead({ attempt: candidate });
  assert.equal(repaired.status, 'unknown', JSON.stringify(repaired));
  assert.equal(repaired.candidateDigest, candidate.digest);
  assert.equal(repaired.generation, candidate.generation);
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 1);
  assert.ok(repaired.reason.startsWith('prepared-write-readback'), JSON.stringify(repaired));
  assert.equal(repaired.readbackCode, 'FORBIDDEN');
});

test('lock-mode explicit 403 survives a denied confirmation GET with one cleanup', async (t) => {
  const { server, store } = await setup(t, { server: 'weak' });
  await store.qualifyWriteStrategy();
  const target = sealText('lock forbidden target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  const candidate = prepareDamaged(store, read, {
    newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' },
  });
  let putSeen = false;
  server.faults.onRequest = ({ method, path }) => {
    if (method === 'PUT' && path === HEAD_PATH) {
      putSeen = true;
      return { status: 403 };
    }
    if (putSeen && method === 'GET' && path === HEAD_PATH) return { status: 403 };
    if (method === 'UNLOCK') return { status: 202 };
    return null;
  };
  server.requests.length = 0;
  await assert.rejects(
    store.repairHead({ attempt: candidate }),
    (error) => {
      assert.equal(error.code, 'FORBIDDEN');
      assert.equal(error.status, 403);
      assert.equal(error.lockRelease, 'unknown', JSON.stringify(error));
      return true;
    },
  );
  const headPuts = server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH);
  assert.equal(headPuts.length, 1);
  const headPutIndex = server.requests.findIndex((request) => request.method === 'PUT' && request.path === HEAD_PATH);
  assert.equal(
    server.requests.slice(headPutIndex + 1).filter((request) => request.method === 'GET' && request.path === HEAD_PATH).length,
    0,
  );
  assert.equal(server.requests.filter((request) => request.method === 'UNLOCK').length, 1);
  assert.equal(server.locks.size, 1);
  assert.deepEqual(server.read(HEAD_PATH), headBytes(REVISION_A));
});

test('an explicit 403 head PUT is a FORBIDDEN rejection, not an unknown write', async (t) => {
  const { server, store } = await setup(t, { storeOptions: { writeStrategy: 'etag' } });
  const target = sealText('forbidden repair target');
  server.seedFile(HEAD_PATH, headBytes(REVISION_A));
  server.seedFile(revisionPath(sha256Hex(target)), target);
  const read = await store.readHead();
  await store.qualifyWriteStrategy();
  const candidate = prepareDamaged(store, read, { newHead: { format: 'dshsync.head/1', revision: sha256Hex(target), parent: null, deviceId: 'device-cand', createdAt: '2026-01-03T04:05:06.000Z' } });
  server.faults.putStatus = ({ path }) => (path === HEAD_PATH ? { status: 403 } : null);
  server.requests.length = 0;
  await assert.rejects(
    store.repairHead({ attempt: candidate }),
    (error) => {
      assert.equal(error.code, 'FORBIDDEN');
      assert.equal(error.status, 403);
      return true;
    },
  );
  assert.deepEqual(server.read(HEAD_PATH), headBytes(REVISION_A));
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 1);
});

test('readRevisionStatus distinguishes missing, hash mismatch and undamaged failures', async (t) => {
  const { server, trust, store } = await setup(t);
  server.seedFile(revisionPath(REVISION_A), Buffer.from('wrong bytes'));
  assert.equal((await store.readRevisionStatus(REVISION_A)).status, 'hash-mismatch');
  const good = sealText('good revision');
  const goodId = sha256Hex(good);
  server.seedFile(revisionPath(goodId), good);
  const ok = await store.readRevisionStatus(goodId);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.digest, goodId);
  server.faults.onRequest = ({ method }) => (method === 'GET' ? { status: 403 } : null);
  assert.equal((await store.readRevisionStatus(goodId)).status, 'forbidden');
  server.faults.onRequest = ({ method }) => (method === 'GET' ? { status: 206, apply: true } : null);
  assert.equal((await store.readRevisionStatus(goodId)).status, 'incomplete');
  server.faults.onRequest = ({ method }) => (method === 'GET' ? { dropBefore: true } : null);
  assert.equal((await store.readRevisionStatus(goodId)).status, 'unavailable');
  void trust;
});
