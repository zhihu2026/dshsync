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
  createIfAbsent,
  refreshLock,
  writeUnderLock,
} from '../../src/vault/dav-lock.mjs';
import { createDavClient, startLockDav } from './helpers/lock-dav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'review-b passphrase 7a12';
const VAULT_ID = 'vault-reviewb';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const HEAD_PATH = `${BASE}/snapshots/head.json`;
const FIXED_CLOCK = 1_700_000_000_000;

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

function activelockXml({ token, root = null, timeout = 'Second-60', scope = 'exclusive' } = {}) {
  return '<D:activelock><D:locktype><D:write/></D:locktype>'
    + (scope === null ? '' : `<D:lockscope><D:${scope}/></D:lockscope>`)
    + (root === null ? '' : `<D:lockroot><D:href>${root}</D:href></D:lockroot>`)
    + (token === null ? '' : `<D:locktoken><D:href>${token}</D:href></D:locktoken>`)
    + (timeout === null ? '' : `<D:timeout>${timeout}</D:timeout>`)
    + '</D:activelock>';
}

function lockBody(entries) {
  return Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery>'
    + entries.join('')
    + '</D:lockdiscovery></D:prop>',
    'utf8',
  );
}

function makeDav({ now = Date.now, onRequest, basePath = '' } = {}) {
  return {
    origin: 'http://127.0.0.1:9',
    basePath: `${basePath}/`,
    urlFor(path) {
      return `http://127.0.0.1:9${basePath}${path}`;
    },
    async request(method, path, options = {}) {
      return onRequest(method.toUpperCase(), path, options, now);
    },
  };
}

function validHead(revision) {
  return {
    format: 'dshsync.head/1',
    generation: '44444444-4444-4444-8444-444444444444',
    revision,
    parent: null,
    deviceId: 'device-reviewb',
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

test('strong putPeer preserves both caller conditions', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewb' });
  const first = await store.putPeer('device-peer', Buffer.from('{"v":1}'), { ifNoneMatch: '*' });
  assert.equal(first.status, 'applied');
  const existing = await store.readPeer('device-peer');
  server.requests.length = 0;
  const both = await store.putPeer('device-peer', Buffer.from('{"v":2}'), {
    ifMatch: existing.etag,
    ifNoneMatch: existing.etag,
  });
  assert.equal(both.status, 'conflict');
  assert.deepEqual(server.read(`${BASE}/peers/device-peer.json`), Buffer.from('{"v":1}'));
  const put = server.requests.find((request) => request.method === 'PUT');
  assert.equal(put.headers['if-match'], existing.etag);
  assert.equal(put.headers['if-none-match'], existing.etag);
});

test('lock mode refuses an unsupported combined peer condition', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewb' });
  await store.qualifyWriteStrategy();
  server.seedFile(`${BASE}/peers/device-peer.json`, Buffer.from('{"v":1}'));
  const existing = await store.readPeer('device-peer');
  await assert.rejects(
    store.putPeer('device-peer', Buffer.from('{"v":2}'), {
      ifMatch: existing.etag,
      ifNoneMatch: '*',
    }),
    (error) => error instanceof VaultError && error.code === 'INVALID_OPTION',
  );
  assert.equal(server.read(`${BASE}/peers/device-peer.json`).toString('utf8'), '{"v":1}');
});

test('a prequalification head token remains usable after selecting lock mode', async (t) => {
  const server = await startLockDav({ weakEtags: false, clock: () => FIXED_CLOCK });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewb' });
  const baseline = sealText('baseline for portable token');
  server.seedFile(HEAD_PATH, Buffer.from(JSON.stringify(validHead(sha256Hex(baseline)))));
  const preview = await store.readHead();
  assert.match(preview.revisionToken, /^digest:/);
  const result = await store.publish({
    sealedBytes: sealText('prequalified revision'),
    expectedEtag: preview.revisionToken,
  });
  assert.equal(result.status, 'applied', JSON.stringify(result));
});

test('a prequalification peer validator remains usable after selecting lock mode', async (t) => {
  const server = await startLockDav({ weakEtags: false, clock: () => FIXED_CLOCK });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewb' });
  server.seedFile(`${BASE}/peers/device-peer.json`, Buffer.from('{"v":1}'));
  const existing = await store.readPeer('device-peer');
  assert.match(existing.revisionToken, /^digest:/);
  const updated = await store.putPeer('device-peer', Buffer.from('{"v":2}'), {
    ifMatch: existing.revisionToken,
  });
  assert.equal(updated.status, 'applied', JSON.stringify(updated));
  assert.equal(server.read(`${BASE}/peers/device-peer.json`).toString('utf8'), '{"v":2}');
});

test('a prequalification token also works on the strong ETag path', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewb' });
  const baseline = sealText('strong baseline');
  server.seedFile(HEAD_PATH, Buffer.from(JSON.stringify(validHead(sha256Hex(baseline)))));
  const preview = await store.readHead();
  const result = await store.publish({
    sealedBytes: sealText('strong prequalified revision'),
    expectedEtag: preview.revisionToken,
  });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(store.writeStrategy, 'etag');
});

test('lock proof requires one exclusive lock with an explicit scope', async (t) => {
  const now = Date.now;
  const missingScope = makeDav({
    now,
    basePath: '/dav',
    onRequest: () => ({
      status: 200,
      headers: headersOf({ 'Lock-Token': '<opaquelocktoken:single>' }),
      bytes: lockBody([activelockXml({ token: 'opaquelocktoken:single', scope: null, root: 'http://127.0.0.1:9/dav/vault/head.json' })]),
    }),
  });
  const noScope = await acquireExclusiveLock(missingScope, '/vault/head.json', { timeoutSeconds: 60 });
  assert.notEqual(noScope.status, 'held');

  const duplicate = makeDav({
    now,
    basePath: '/dav',
    onRequest: () => ({
      status: 200,
      headers: headersOf({ 'Lock-Token': '<opaquelocktoken:single>' }),
      bytes: lockBody([
        activelockXml({ token: 'opaquelocktoken:single', root: 'http://127.0.0.1:9/dav/vault/head.json' }),
        activelockXml({ token: 'opaquelocktoken:single', root: 'http://127.0.0.1:9/dav/vault/other.json' }),
      ]),
    }),
  });
  const duplicated = await acquireExclusiveLock(duplicate, '/vault/head.json', { timeoutSeconds: 60 });
  assert.notEqual(duplicated.status, 'held');
});

test('an already exhausted acquisition or refresh lease never permits a PUT', async (t) => {
  let clock = 1_000;
  let advanceOnLock = 1_100;
  const now = () => clock;
  const dav = makeDav({
    now,
    basePath: '/dav',
    onRequest: (method) => {
      if (method === 'LOCK') {
        clock += advanceOnLock;
        return {
          status: 200,
          headers: headersOf({ 'Lock-Token': '<opaquelocktoken:short>' }),
          bytes: lockBody([activelockXml({ token: 'opaquelocktoken:short', root: 'http://127.0.0.1:9/dav/vault/head.json', timeout: 'Second-1' })]),
        };
      }
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const acquired = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 1, now });
  assert.notEqual(acquired.status, 'held');

  clock = 1_000;
  advanceOnLock = 0;
  const refreshDav = makeDav({
    now,
    basePath: '/dav',
    onRequest: (method) => {
      if (method === 'LOCK') {
        clock += advanceOnLock;
        return {
          status: 200,
          headers: headersOf({ 'Lock-Token': '<opaquelocktoken:short>' }),
          bytes: lockBody([activelockXml({ token: 'opaquelocktoken:short', root: 'http://127.0.0.1:9/dav/vault/head.json', timeout: 'Second-1' })]),
        };
      }
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const held = await acquireExclusiveLock(refreshDav, '/vault/head.json', { timeoutSeconds: 1, now });
  assert.equal(held.status, 'held');
  advanceOnLock = 1_100;
  const refreshed = await refreshLock(held.lock, { timeoutSeconds: 1 });
  assert.notEqual(refreshed.status, 'refreshed');
});

test('an ambiguous LOCK during publish stays unknown, not a precondition conflict', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewb' });
  await store.qualifyWriteStrategy();
  await store.publish({ sealedBytes: sealText('ambiguous lock baseline') });
  server.setLockTimeoutValue('Infinite');
  server.requests.length = 0;
  const result = await store.publish({ sealedBytes: sealText('ambiguous lock update') });
  assert.equal(result.status, 'unknown');
  assert.ok(result.reason === 'lock-proof-ambiguous' || result.reason === 'non-finite-lock-lease', result.reason);
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 0);
});

test('a 522 gateway response is ambiguous, not a definitive failure', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  server.seedFile('/vault/head.json', Buffer.from('head-one'));
  const held = await acquireExclusiveLock(dav, '/vault/head.json');
  let puts = 0;
  server.faults.onRequest = ({ method }) => {
    if (method !== 'PUT') return null;
    puts += 1;
    return puts === 1 ? { status: 522 } : null;
  };
  const result = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.httpStatus, 522);
});

test('an accepted 202 create with different readback is not a collision', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  server.seedFile('/vault/revision.seal', Buffer.from('other'));
  server.faults.onRequest = ({ method, path }) => (
    method === 'PUT' && path === '/vault/revision.seal' ? { status: 202 } : null
  );
  const result = await createIfAbsent(dav, '/vault/revision.seal', Buffer.from('revision-a'));
  assert.equal(result.status, 'unknown');
});
