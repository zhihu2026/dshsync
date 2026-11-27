import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  VaultError,
  createVaultStore,
  createWebDavTransport,
} from '../../src/vault/webdav.mjs';
import { seal } from '../../src/vault/seal.mjs';
import {
  acquireExclusiveLock,
  sha256Hex as digest,
  writeUnderLock,
} from '../../src/vault/dav-lock.mjs';
import { createDavClient, startLockDav } from './helpers/lock-dav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'review-d passphrase 88af';
const VAULT_ID = 'vault-reviewd';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const HEAD_PATH = `${BASE}/snapshots/head.json`;

function sealText(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validHead(revision) {
  return {
    format: 'dshsync.head/1',
    generation: '44444444-4444-4444-8444-444444444444',
    revision,
    parent: null,
    deviceId: 'device-reviewd',
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

function headersOf(values) {
  return {
    get(name) {
      const key = Object.keys(values).find((entry) => entry.toLowerCase() === name.toLowerCase());
      return key === undefined ? null : values[key];
    },
  };
}

function makeDav({ now = Date.now, onRequest, basePath = '' } = {}) {
  const calls = [];
  return {
    origin: 'http://127.0.0.1:9',
    basePath: `${basePath}/`,
    calls,
    urlFor(path) {
      return `http://127.0.0.1:9${basePath}${path}`;
    },
    async request(method, path, options = {}) {
      calls.push({ method: method.toUpperCase(), path, headers: options.headers ?? {} });
      return onRequest(method.toUpperCase(), path, options, now);
    },
  };
}

function activeBody(inner) {
  return Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
    + inner
    + '</D:activelock></D:lockdiscovery></D:prop>',
    'utf8',
  );
}

function validInner(extra = '') {
  return '<D:locktype><D:write/></D:locktype>'
    + '<D:lockscope><D:exclusive/></D:lockscope>'
    + '<D:locktoken><D:href>opaquelocktoken:proof</D:href></D:locktoken>'
    + '<D:lockroot><D:href>http://127.0.0.1:9/dav/vault/head.json</D:href></D:lockroot>'
    + '<D:timeout>Second-60</D:timeout>'
    + extra;
}

function lockResponse(body) {
  return {
    status: 200,
    headers: headersOf({ 'Lock-Token': '<opaquelocktoken:proof>' }),
    bytes: Buffer.isBuffer(body) ? body : activeBody(body),
  };
}

test('malformed or structurally ambiguous LOCK XML never yields a lock', async (t) => {
  const now = Date.now;
  const cases = {
    'duplicate-xmlns': Buffer.from('<?xml version="1.0"?><D:prop xmlns:D="DAV:" xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' + validInner() + '</D:activelock></D:lockdiscovery></D:prop>'),
    'multiple-roots': Buffer.from('<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' + validInner() + '</D:activelock></D:lockdiscovery></D:prop><D:prop xmlns:D="DAV:"/>'),
    'valueless-attribute': Buffer.from('<?xml version="1.0"?><D:prop xmlns:D="DAV:" empty><D:lockdiscovery><D:activelock>' + validInner() + '</D:activelock></D:lockdiscovery></D:prop>'),
    'undeclared-prefix': Buffer.from('<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><X:exclusive/></D:lockscope><D:locktoken><D:href>opaquelocktoken:proof</D:href></D:locktoken><D:lockroot><D:href>http://127.0.0.1:9/dav/vault/head.json</D:href></D:lockroot><D:timeout>Second-60</D:timeout></D:activelock></D:lockdiscovery></D:prop>'),
    'owner-proof': Buffer.from('<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' + validInner('<D:owner><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:locktoken><D:href>opaquelocktoken:proof</D:href></D:locktoken><D:timeout>Second-60</D:timeout></D:activelock></D:owner>') + '</D:activelock></D:lockdiscovery></D:prop>'),
    'write-with-child': Buffer.from('<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write><D:x/></D:write></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:locktoken><D:href>opaquelocktoken:proof</D:href></D:locktoken><D:lockroot><D:href>http://127.0.0.1:9/dav/vault/head.json</D:href></D:lockroot><D:timeout>Second-60</D:timeout></D:activelock></D:lockdiscovery></D:prop>'),
  };
  for (const [label, body] of Object.entries(cases)) {
    const dav = makeDav({ now, basePath: '/dav', onRequest: () => lockResponse(body) });
    const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
    assert.notEqual(held.status, 'held', label);
  }
});

test('a missing peer update never creates a lock-null file on a guarded RFC server', async (t) => {
  const server = await startLockDav({ lockOnMissing: 'rfc' });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewd' });
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'lock', JSON.stringify(selection));
  const missingPath = `${BASE}/peers/device-peer.json`;
  const missing = await store.putPeer('device-peer', Buffer.from('{"v":1}'), { ifMatch: '*' });
  assert.equal(missing.status, 'conflict');
  assert.equal(server.files.has(missingPath), false);
  const created = await store.putPeer('device-peer', Buffer.from('{"v":1}'), { ifNoneMatch: '*' });
  assert.equal(created.status, 'applied');
  assert.deepEqual(server.read(missingPath), Buffer.from('{"v":1}'));
});

test('a delete race between preview and update cannot create an empty peer file', async (t) => {
  const server = await startLockDav({ lockOnMissing: 'rfc' });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewd' });
  const peerPath = `${BASE}/peers/device-peer.json`;
  server.seedFile(peerPath, Buffer.from('{"v":"A"}'));
  await store.qualifyWriteStrategy();
  const preview = await store.readPeer('device-peer');
  server.files.delete(peerPath);
  const raced = await store.putPeer('device-peer', Buffer.from('{"v":"B"}'), {
    ifMatch: preview.revisionToken,
  });
  assert.equal(raced.status, 'conflict');
  assert.equal(server.files.has(peerPath), false);
  const created = await store.putPeer('device-peer', Buffer.from('{"v":"B"}'), { ifNoneMatch: '*' });
  assert.equal(created.status, 'applied');
});

test('qualification rejects a server whose guarded LOCK creates an empty missing resource', async (t) => {
  const server = await startLockDav({ lockOnMissing: 'rfc', ignoreLockIfMatch: true });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewd' });
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'unsupported');
  assert.ok(selection.reasons.includes('lock-creates-missing-resource'), JSON.stringify(selection.reasons));
});

test('a malformed peer LOCK proof blocks the peer PUT at the store level', async (t) => {
  const malformed = Buffer.from(
    '<?xml version="1.0"?><D:prop xmlns:D="DAV:" xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
    + '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>'
    + '<D:locktoken><D:href>opaquelocktoken:proof</D:href></D:locktoken>'
    + '<D:lockroot><D:href>http://127.0.0.1:9/dav/vault/peer.json</D:href></D:lockroot>'
    + '<D:timeout>Second-60</D:timeout></D:activelock></D:lockdiscovery></D:prop>',
  );
  const server = await startLockDav({
    lockBodyOverride: ({ path }) => (path.endsWith('/peers/device-peer.json') ? malformed : null),
  });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewd' });
  const peerPath = `${BASE}/peers/device-peer.json`;
  server.seedFile(peerPath, Buffer.from('{"v":"A"}'));
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'lock', JSON.stringify(selection));
  const preview = await store.readPeer('device-peer');
  server.requests.length = 0;
  const result = await store.putPeer('device-peer', Buffer.from('{"v":"B"}'), {
    ifMatch: preview.revisionToken,
  });
  assert.notEqual(result.status, 'applied');
  assert.equal(result.status, 'unknown');
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === peerPath).length, 0);
  assert.deepEqual(server.read(peerPath), Buffer.from('{"v":"A"}'));
});

test('a legal ETag containing a comma is preserved as one validator', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const peerPath = `${BASE}/peers/device-peer.json`;
  server.seedFile(peerPath, Buffer.from('{"v":"A"}'));
  server.files.get(peerPath).etag = '"with,comma"';
  const store = createVaultStore({
    transport,
    vaultId: VAULT_ID,
    deviceId: 'device-reviewd',
    writeStrategy: 'etag',
  });
  await store.qualifyWriteStrategy();
  server.faults.ignoreConditions = true;
  const updated = await store.putPeer('device-peer', Buffer.from('{"v":"B"}'), { ifMatch: '"with,comma"' });
  assert.equal(updated.status, 'applied', JSON.stringify(updated));
  const put = server.requests
    .filter((request) => request.method === 'PUT' && request.path === peerPath)
    .at(-1);
  assert.equal(put.headers['if-match'], '"with,comma"');
});

test('lock-mode repair accepts a no-ETag invalid head preview', async (t) => {
  const server = await startLockDav({ omitGetEtag: true });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewd' });
  const invalidBytes = Buffer.from('{ invalid no-etag head');
  server.seedFile(HEAD_PATH, invalidBytes);
  const targetSealed = sealText('no etag repair target');
  server.seedFile(`${BASE}/snapshots/revisions/${sha256Hex(targetSealed)}.seal`, targetSealed);
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'lock', JSON.stringify(selection));
  const read = await store.readHead({ allowMissingEtag: true });
  assert.equal(read.invalid.etag, null);
  assert.match(read.invalid.revisionToken, /^digest:/);
  const repaired = await store.repairHead({
    invalid: read.invalid,
    newHead: validHead(sha256Hex(targetSealed)),
  });
  assert.equal(repaired.status, 'applied', JSON.stringify(repaired));
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256Hex(targetSealed));
});

test('successful writes expose the same digest token as reads in both strategies', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewd' });
  const published = await store.publish({ sealedBytes: sealText('digest result head') });
  assert.equal(published.status, 'applied');
  assert.match(published.revisionToken, /^digest:/);
  const read = await store.readHead();
  assert.equal(read.revisionToken, published.revisionToken);
  const peerWrite = await store.putPeer('device-peer', Buffer.from('{"v":1}'), { ifNoneMatch: '*' });
  assert.equal(peerWrite.status, 'applied');
  assert.match(peerWrite.revisionToken, /^digest:/);
  const peerRead = await store.readPeer('device-peer');
  assert.equal(peerRead.revisionToken, peerWrite.revisionToken);
});

test('a 202 LOCK is unknown and sends no PUT', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewd' });
  await store.qualifyWriteStrategy();
  const baseline = await store.publish({ sealedBytes: sealText('202 lock baseline') });
  assert.equal(baseline.status, 'applied');
  server.faults.onRequest = ({ method, path }) => (
    method === 'LOCK' && path === HEAD_PATH ? { status: 202 } : null
  );
  server.requests.length = 0;
  const result = await store.publish({ sealedBytes: sealText('202 lock update') });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'lock-not-completed');
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 0);
});

test('a lost refresh preserves its unknown cleanup result and sends no PUT', async () => {
  let clock = 1_000;
  let lockCalls = 0;
  const calls = [];
  const dav = makeDav({
    now: () => clock,
    basePath: '/dav',
    onRequest: (method, path) => {
      calls.push({ method, path });
      if (method === 'LOCK') {
        lockCalls += 1;
        if (lockCalls > 1) clock += 1_100;
        return {
          status: 200,
          headers: headersOf({ 'Lock-Token': '<opaquelocktoken:cleanup>' }),
          bytes: activeBody('<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:locktoken><D:href>opaquelocktoken:cleanup</D:href></D:locktoken><D:lockroot><D:href>http://127.0.0.1:9/dav/vault/head.json</D:href></D:lockroot><D:timeout>Second-60</D:timeout>'),
        };
      }
      if (method === 'UNLOCK') return { status: 520, bytes: Buffer.alloc(0) };
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 1, now: () => clock });
  assert.equal(held.status, 'held');
  const result = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: digest(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'lock-lost');
  assert.equal(result.cleanup, 'unknown');
  assert.equal(calls.filter((entry) => entry.method === 'PUT').length, 0);
});
