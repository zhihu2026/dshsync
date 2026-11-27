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
  probeLockWrites,
  refreshLock,
  sha256Hex as digest,
  writeUnderLock,
} from '../../src/vault/dav-lock.mjs';
import { startLockDav } from './helpers/lock-dav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'review-e passphrase 61d0';
const VAULT_ID = 'vault revieweb';
const VAULT_ID_SAFE = 'vault-revieweb';
const BASE = `/dshsync/v1/${VAULT_ID_SAFE}`;
const HEAD_PATH = `${BASE}/snapshots/head.json`;

function sealText(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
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

function activeInner(extra = '') {
  return '<D:locktype><D:write/></D:locktype>'
    + '<D:lockscope><D:exclusive/></D:lockscope>'
    + '<D:locktoken><D:href>opaquelocktoken:proof</D:href></D:locktoken>'
    + '<D:lockroot><D:href>http://127.0.0.1:9/dav/vault/head.json</D:href></D:lockroot>'
    + '<D:timeout>Second-60</D:timeout>'
    + extra;
}

function response(body, status = 200) {
  return {
    status,
    headers: headersOf({ 'Lock-Token': '<opaquelocktoken:proof>' }),
    bytes: Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'),
  };
}

function normalBody() {
  return '<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
    + activeInner()
    + '</D:activelock></D:lockdiscovery></D:prop>';
}

test('strict XML lexing rejects adjacent attributes, comments in names, illegal declarations and undeclared attribute prefixes', async () => {
  const cases = {
    'adjacent-attributes': '<?xml version="1.0"?><D:prop xmlns:D="DAV:"foo="bar"><D:lockdiscovery><D:activelock>' + activeInner() + '</D:activelock></D:lockdiscovery></D:prop>',
    'comment-in-name': '<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lo<!--x-->ckdiscovery><D:activelock>' + activeInner() + '</D:activelock></D:lockdiscovery></D:prop>',
    'declaration-in-element': '<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><!DOCTYPE x><D:activelock>' + activeInner() + '</D:activelock></D:lockdiscovery></D:prop>',
    'undeclared-attribute-prefix': '<?xml version="1.0"?><D:prop xmlns:D="DAV:" X:foo="1"><D:lockdiscovery><D:activelock>' + activeInner() + '</D:activelock></D:lockdiscovery></D:prop>',
  };
  for (const [label, body] of Object.entries(cases)) {
    const dav = makeDav({ basePath: '/dav', onRequest: () => response(body) });
    const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
    assert.notEqual(held.status, 'held', label);
  }
});

test('lockroot must match the exact request URL including query and fragment', async () => {
  const body = '<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
    + '<D:locktype><D:write/></D:locktype>'
    + '<D:lockscope><D:exclusive/></D:lockscope>'
    + '<D:locktoken><D:href>opaquelocktoken:proof</D:href></D:locktoken>'
    + '<D:lockroot><D:href>http://127.0.0.1:9/dav/vault/head.json?x=1</D:href></D:lockroot>'
    + '<D:timeout>Second-60</D:timeout>'
    + '</D:activelock></D:lockdiscovery></D:prop>';
  const dav = makeDav({ basePath: '/dav', onRequest: () => response(body) });
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
  assert.notEqual(held.status, 'held');
});

test('refresh requires a completed 200 response', async () => {
  let lockCalls = 0;
  const dav = makeDav({
    basePath: '/dav',
    onRequest: (method) => {
      if (method === 'LOCK') {
        lockCalls += 1;
        return lockCalls === 1 ? response(normalBody()) : response(normalBody(), 202);
      }
      if (method === 'UNLOCK') return { status: 204, bytes: Buffer.alloc(0) };
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
  assert.equal(held.status, 'held');
  const refreshed = await refreshLock(held.lock, { timeoutSeconds: 60 });
  assert.equal(refreshed.status, 'unknown');
  const write = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: digest(Buffer.from('head-one')),
  });
  assert.notEqual(write.status, 'applied');
  assert.equal(dav.calls.filter((entry) => entry.method === 'PUT').length, 0);
});

test('qualification rejects a server that accepts a stale token while a new lock is active', async (t) => {
  const server = await startLockDav({ acceptAnyProvidedTokenWhenLocked: true });
  t.after(() => server.close());
  const { createDavClient } = await import('./helpers/lock-dav.mjs');
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  const capability = await probeLockWrites(dav, { probePrefix: '/vault/' });
  assert.equal(capability.supported, false);
  assert.ok(capability.reasons.includes('stale-token-accepted'), JSON.stringify(capability.reasons));
});

test('a lock-null created during a delete race is not compensated by DELETE', async (t) => {
  const server = await startLockDav({ lockOnMissing: 'rfc' });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID_SAFE, deviceId: 'device-revieweb' });
  const peerPath = `${BASE}/peers/device-peer.json`;
  server.seedFile(peerPath, Buffer.from('{"v":"A"}'));
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'lock', JSON.stringify(selection));
  const preview = await store.readPeer('device-peer');
  server.setIgnoreLockIfMatch(true);
  server.deleteFileAfterGet(peerPath);
  server.requests.length = 0;
  const result = await store.putPeer('device-peer', Buffer.from('{"v":"B"}'), {
    ifMatch: preview.revisionToken,
  });
  assert.equal(result.status, 'unknown', JSON.stringify(result));
  assert.equal(result.reason, 'lock-null-created');
  assert.equal(server.requests.filter((request) => request.method === 'DELETE' && request.path === peerPath).length, 0);
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === peerPath).length, 0);
});

test('strong peer combinations preserve a weak If-None-Match', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID_SAFE, deviceId: 'device-revieweb' });
  const created = await store.putPeer('device-peer', Buffer.from('{"v":1}'), { ifNoneMatch: '*' });
  assert.equal(created.status, 'applied');
  const existing = await store.readPeer('device-peer');
  server.requests.length = 0;
  const both = await store.putPeer('device-peer', Buffer.from('{"v":2}'), {
    ifMatch: existing.etag,
    ifNoneMatch: `W/${existing.etag}`,
  });
  assert.equal(both.status, 'conflict');
  const put = server.requests.find((request) => request.method === 'PUT');
  assert.equal(put.headers['if-match'], existing.etag);
  assert.equal(put.headers['if-none-match'], `W/${existing.etag}`);
});

test('an exhausted acquisition keeps its failed cleanup outcome on the module result', async () => {
  let clock = 1_000;
  const calls = [];
  const dav = makeDav({
    now: () => clock,
    basePath: '/dav',
    onRequest: (method) => {
      calls.push({ method });
      if (method === 'LOCK') {
        clock += 1_100;
        return response(normalBody());
      }
      if (method === 'UNLOCK') return { status: 520, bytes: Buffer.alloc(0) };
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const acquired = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 1, now: () => clock });
  assert.equal(acquired.status, 'unknown');
  assert.equal(acquired.reason, 'lease-exhausted-before-use');
  assert.equal(acquired.cleanup, 'unknown');
  assert.equal(calls.filter((entry) => entry.method === 'UNLOCK').length, 1);
});
