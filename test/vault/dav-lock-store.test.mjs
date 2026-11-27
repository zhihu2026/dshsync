import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  VaultError,
  createVaultStore,
  createWebDavTransport,
} from '../../src/vault/webdav.mjs';
import { seal } from '../../src/vault/seal.mjs';
import { acquireExclusiveLock, releaseLock } from '../../src/vault/dav-lock.mjs';
import { startLockDav } from './helpers/lock-dav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const VAULT_ID = 'vault-lock';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const HEAD_PATH = `${BASE}/snapshots/head.json`;
const PASSPHRASE = 'lock store passphrase 7f3a';

function sealText(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function revisionPath(bytes) {
  return `${BASE}/snapshots/revisions/${sha256(bytes)}.seal`;
}

function headFor(revision, parent, deviceId = 'device-local-a') {
  return {
    format: 'dshsync.head/1',
    generation: '44444444-4444-4444-8444-444444444444',
    revision,
    parent,
    deviceId,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

async function setup(t, options = {}) {
  const server = await startLockDav(options.server ?? {});
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({
    transport,
    vaultId: VAULT_ID,
    deviceId: options.deviceId ?? 'device-local-a',
    ...(options.storeOptions ?? {}),
  });
  return { server, transport, store };
}

function methods(server) {
  return server.requests.map((request) => request.method);
}

test('qualifies a weak-ETag lock server and publishes through exclusive locks', async (t) => {
  const { server, store } = await setup(t);
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'lock');
  assert.equal(selection.capability.supported, true);
  assert.equal(store.writeStrategy, 'lock');

  const firstSealed = sealText('lock revision one');
  const first = await store.publish({ sealedBytes: firstSealed });
  assert.equal(first.status, 'applied');
  assert.match(first.revisionToken, /^digest:[a-f0-9]{64}$/);
  assert.equal(server.read(revisionPath(firstSealed)).toString('utf8'), firstSealed.toString('utf8'));

  const head = JSON.parse(server.read(HEAD_PATH).toString('utf8'));
  assert.equal(head.revision, first.revisionId);
  assert.equal(head.parent, null);

  const secondSealed = sealText('lock revision two');
  const second = await store.publish({ sealedBytes: secondSealed });
  assert.equal(second.status, 'applied');
  assert.equal(second.head.parent, first.revisionId);
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, second.revisionId);

  const headPuts = server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH);
  assert.ok(headPuts.some((request) => typeof request.headers.if === 'string'
    && /^(?:\(|<http:\/\/)/.test(request.headers.if)));
  assert.ok(headPuts.every((request) => typeof request.headers.if === 'string'
    || request.headers['if-none-match'] === '*'));
  assert.ok(server.requests.every((request) => request.headers['if-unmodified-since'] === undefined));
  assert.ok(server.requests.some((request) => request.method === 'UNLOCK'));
});

test('diagnostics stay read-only on an unqualified weak-ETag server', async (t) => {
  const { server, store } = await setup(t);
  server.requests.length = 0;
  const status = await store.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.connected, true);
  assert.equal(status.head, null);
  assert.equal(status.writeStrategy, null);
  assert.deepEqual(new Set(methods(server)), new Set(['GET', 'OPTIONS', 'PROPFIND']));
  assert.equal(server.locks.size, 0);
});

test('accepts a same-size same-second head change only when the digest matches the preview', async (t) => {
  const fixedNow = 1_700_000_000_000;
  const { server, transport } = await setup(t, { server: { clock: () => fixedNow } });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-local-a' });
  await store.qualifyWriteStrategy();
  const other = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-local-b' });
  await other.qualifyWriteStrategy();

  await store.publish({ sealedBytes: sealText('baseline head') });
  const previewSealed = sealText('previewed revision');
  const previewed = await store.publish({ sealedBytes: previewSealed });
  assert.equal(previewed.status, 'applied');
  const preview = await store.readHead();
  assert.match(preview.token, /^digest:/);
  const weakEtag = server.etagOf(HEAD_PATH);

  const competingSealed = sealText('competing revision');
  const competing = await other.publish({ sealedBytes: competingSealed });
  assert.equal(competing.status, 'applied');
  assert.equal(server.etagOf(HEAD_PATH), weakEtag, 'the weak ETag cannot distinguish the two heads');

  const stale = await store.publish({
    sealedBytes: sealText('stale revision'),
    expectedEtag: preview.token,
  });
  assert.equal(stale.status, 'conflict');
  assert.equal(stale.reason, 'expected-revision-token-mismatch');
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, competing.revisionId);

  const legacy = await store.publish({
    sealedBytes: sealText('legacy revision'),
    expectedEtag: weakEtag,
  });
  assert.equal(legacy.status, 'conflict');
  assert.equal(legacy.reason, 'legacy-validator-not-content-bound');
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, competing.revisionId);
});

test('two initial publishers cannot overwrite each other through lock-null', async (t) => {
  const { server, transport } = await setup(t);
  const storeA = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-local-a' });
  const storeB = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-local-b' });
  await storeA.qualifyWriteStrategy();
  await storeB.qualifyWriteStrategy();
  const sealedA = sealText('initial A');
  const sealedB = sealText('initial B');
  const [a, b] = await Promise.all([
    storeA.publish({ sealedBytes: sealedA }),
    storeB.publish({ sealedBytes: sealedB }),
  ]);
  const results = [a, b];
  assert.equal(results.filter((result) => result.status === 'applied').length, 1, JSON.stringify(results.map((r) => r.status)));
  assert.equal(results.filter((result) => result.status === 'conflict').length, 1);
  assert.deepEqual(server.read(revisionPath(sealedA)), sealedA);
  assert.deepEqual(server.read(revisionPath(sealedB)), sealedB);
  const head = JSON.parse(server.read(HEAD_PATH).toString('utf8'));
  assert.equal(head.revision, results.find((result) => result.status === 'applied').revisionId);
  assert.equal(server.read(`${BASE}/snapshots/history/` + sha256(server.read(HEAD_PATH)) + '.json').toString('utf8'), server.read(HEAD_PATH).toString('utf8'));
});

test('contention on the head is reported as a conflict without a blind write', async (t) => {
  const { server, store } = await setup(t);
  await store.qualifyWriteStrategy();
  const baseline = await store.publish({ sealedBytes: sealText('contended baseline') });
  const headBytes = server.read(HEAD_PATH);
  const held = await acquireExclusiveLock(
    createWebDavTransport({ baseUrl: server.url }),
    HEAD_PATH,
  );
  assert.equal(held.status, 'held');
  const contended = await store.publish({ sealedBytes: sealText('contended update') });
  assert.equal(contended.status, 'conflict');
  assert.equal(contended.reason, 'locked-by-other');
  assert.deepEqual(server.read(HEAD_PATH), headBytes);
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, baseline.revisionId);
  await releaseLock(held.lock);
});

test('repairs an invalid head under an exclusive lock and quarantines the owned bytes', async (t) => {
  const { server, store } = await setup(t);
  const invalidBytes = Buffer.from('{ this is not a valid head');
  server.seedFile(HEAD_PATH, invalidBytes);
  const targetSealed = sealText('repair target under lock');
  server.seedFile(revisionPath(targetSealed), targetSealed);
  await store.qualifyWriteStrategy();

  const read = await store.readHead();
  assert.equal(read.invalid.reason, 'invalid-json');
  assert.deepEqual(read.invalid.bytes, invalidBytes);
  assert.match(read.invalid.etag, /^W\//);
  assert.match(read.invalid.revisionToken, /^digest:[a-f0-9]{64}$/);

  await assert.rejects(
    store.repairHead({
      invalid: { ...read.invalid, bytes: Buffer.from('changed invalid bytes') },
      newHead: headFor(sha256(targetSealed), null),
    }),
    (error) => error instanceof VaultError && error.code === 'INVALID_HEAD_CHANGED',
  );

  const repaired = await store.repairHead({
    invalid: read.invalid,
    newHead: headFor(sha256(targetSealed), null),
  });
  assert.equal(repaired.status, 'applied');
  assert.match(repaired.revisionToken, /^digest:/);
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256(targetSealed));
  assert.deepEqual(
    server.read(`${BASE}/quarantine/heads/${sha256(invalidBytes)}.json`),
    invalidBytes,
  );

});

test('conditional peer records use the content-bound validator in lock mode', async (t) => {
  const { server, store } = await setup(t);
  await store.qualifyWriteStrategy();
  const peerPath = `${BASE}/peers/device-local-b.json`;
  const first = await store.putPeer('device-local-b', Buffer.from('{"v":1}'), { ifNoneMatch: '*' });
  assert.equal(first.status, 'applied');
  assert.match(first.revisionToken, /^digest:/);
  const existing = await store.readPeer('device-local-b');
  assert.match(existing.etag, /^W\//);
  assert.match(existing.revisionToken, /^digest:[a-f0-9]{64}$/);
  const updated = await store.putPeer('device-local-b', Buffer.from('{"v":2}'), { ifMatch: existing.revisionToken });
  assert.equal(updated.status, 'applied');
  assert.equal(server.read(peerPath).toString('utf8'), '{"v":2}');
  const stale = await store.putPeer('device-local-b', Buffer.from('{"v":3}'), { ifMatch: existing.revisionToken });
  assert.equal(stale.status, 'conflict');
  assert.equal(stale.reason, 'stale-preview');
  assert.equal(server.read(peerPath).toString('utf8'), '{"v":2}');
});

test('an indeterminate LOCK leaves the head untouched and the outcome unknown', async (t) => {
  const { server, store } = await setup(t);
  await store.qualifyWriteStrategy();
  const baseline = await store.publish({ sealedBytes: sealText('ambiguous lock baseline') });
  const headBytes = server.read(HEAD_PATH);
  server.faults.onRequest = ({ method, path }) => (
    method === 'LOCK' && path === HEAD_PATH ? { status: 500 } : null
  );
  const result = await store.publish({ sealedBytes: sealText('ambiguous lock update') });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'lock-outcome-unknown');
  assert.deepEqual(server.read(HEAD_PATH), headBytes);
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, baseline.revisionId);
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 1);
});

test('refuses a partial GET instead of quarantining it', async (t) => {
  const { server, store } = await setup(t);
  await store.qualifyWriteStrategy();
  server.faults.onRequest = ({ method, path }) => (
    method === 'GET' && path === HEAD_PATH ? { status: 206 } : null
  );
  server.requests.length = 0;
  await assert.rejects(
    store.publish({ sealedBytes: sealText('partial head') }),
    (error) => error.code === 'INCOMPLETE_READ',
  );
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 0);
});

test('explains an unsupported server instead of writing without protection', async (t) => {
  const { server, store } = await setup(t, { server: { ignoreLockEnforcement: true } });
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'unsupported');
  assert.ok(selection.reasons.length > 0);
  await assert.rejects(
    store.publish({ sealedBytes: sealText('unsupported revision') }),
    (error) => {
      assert.ok(error instanceof VaultError);
      assert.equal(error.code, 'UNSUPPORTED_CONDITIONAL_WRITES');
      assert.match(error.message, /neither strong-ETag conditional writes nor exclusive write locks/);
      assert.ok(error.capability.lock.reasons.includes('untokened-write-204')
        || error.capability.lock.reasons.some((reason) => reason.startsWith('untokened-write-')));
      return true;
    },
  );
  assert.deepEqual(server.filePaths(), []);
});

test('rejects a server that answers LOCK with a created lock-null resource', async (t) => {
  const { server, store } = await setup(t, { server: { lockReturnsCreated: true } });
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'unsupported');
  assert.ok(selection.reasons.includes('lock-null-response'));
  assert.ok(!selection.reasons.includes('token-write-applied'));
});

test('keeps strong-ETag servers on the conditional-ETag path', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-local-a' });
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'etag');
  assert.equal(store.writeStrategy, 'etag');
  const result = await store.publish({ sealedBytes: sealText('strong etag revision') });
  assert.equal(result.status, 'applied');
  assert.match(result.revisionToken, /^digest:/);
  assert.equal(server.requests.filter((request) => request.method === 'LOCK').length, 0);
});
