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
  probeLockWrites,
  readUnderLock,
  refreshLock,
  sha256Hex,
  writeUnderLock,
} from '../../src/vault/dav-lock.mjs';
import { createDavClient, startLockDav } from './helpers/lock-dav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'regression passphrase 4d19';
const VAULT_ID = 'vault-regress';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const HEAD_PATH = `${BASE}/snapshots/head.json`;

function sealText(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

function headersOf(values) {
  return {
    get(name) {
      const key = Object.keys(values).find((entry) => entry.toLowerCase() === name.toLowerCase());
      return key === undefined ? null : values[key];
    },
  };
}

function lockXml({ token, timeout, root = null, scope = 'exclusive' } = {}) {
  const timeoutPart = timeout === null
    ? ''
    : `<D:timeout>${timeout === 'Infinite' ? 'Infinite' : `Second-${timeout}`}</D:timeout>`;
  const rootPart = root === null ? '' : `<D:lockroot><D:href>${root}</D:href></D:lockroot>`;
  return Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
    + '<D:locktype><D:write/></D:locktype>'
    + `<D:lockscope><D:${scope}/></D:lockscope>`
    + rootPart
    + (token === null ? '' : `<D:locktoken><D:href>${token}</D:href></D:locktoken>`)
    + timeoutPart
    + '</D:activelock></D:lockdiscovery></D:prop>',
    'utf8',
  );
}

function makeDav({ now = Date.now, onRequest, basePath = '' } = {}) {
  const calls = [];
  const dav = {
    origin: 'http://127.0.0.1:9',
    basePath: `${basePath}/`,
    urlFor(path) {
      return `http://127.0.0.1:9${basePath}${path}`;
    },
    calls,
    async request(method, path, options = {}) {
      calls.push({ method: method.toUpperCase(), path, headers: options.headers ?? {} });
      return onRequest(method.toUpperCase(), path, options, now);
    },
  };
  return dav;
}

async function setupLock(t, options = {}) {
  const server = await startLockDav(options.server ?? {});
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  server.seedFile('/vault/head.json', Buffer.from('head-one'));
  return { server, dav };
}

async function setupStore(t, options = {}) {
  const server = await startLockDav(options.server ?? {});
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({
    transport,
    vaultId: VAULT_ID,
    deviceId: 'device-regress',
    ...(options.storeOptions ?? {}),
  });
  return { server, transport, store };
}

test('requires a finite bounded server lease and counts request time conservatively', async (t) => {
  let clock = 1_000;
  const now = () => clock;
  const infinite = makeDav({
    now,
    basePath: '/dav',
    basePath: '/dav',
    onRequest: (method) => (method === 'LOCK'
      ? { status: 200, headers: headersOf({ 'Lock-Token': '<opaquelocktoken:t1>' }), bytes: lockXml({ token: 'opaquelocktoken:t1', timeout: 'Infinite' }) }
      : { status: 200, bytes: Buffer.alloc(0) }),
  });
  const infiniteResult = await acquireExclusiveLock(infinite, '/vault/head.json', { timeoutSeconds: 60, now });
  assert.notEqual(infiniteResult.status, 'held');
  assert.equal(infiniteResult.lock, undefined);

  const missing = makeDav({
    now,
    basePath: '/dav',
    onRequest: () => ({ status: 200, headers: headersOf({ 'Lock-Token': '<opaquelocktoken:t2>' }), bytes: lockXml({ token: 'opaquelocktoken:t2', timeout: null }) }),
  });
  const missingResult = await acquireExclusiveLock(missing, '/vault/head.json', { timeoutSeconds: 60, now });
  assert.notEqual(missingResult.status, 'held');

  const longGrant = makeDav({
    now,
    basePath: '/dav',
    onRequest: () => ({ status: 200, headers: headersOf({ 'Lock-Token': '<opaquelocktoken:t3>' }), bytes: lockXml({ token: 'opaquelocktoken:t3', timeout: 600, root: 'http://127.0.0.1:9/dav/vault/head.json' }) }),
  });
  const held = await acquireExclusiveLock(longGrant, '/vault/head.json', { timeoutSeconds: 60, now });
  assert.equal(held.status, 'held');
  assert.ok(held.lock.timeoutSeconds <= 60);

  clock = 1_000;
  const elapsed = makeDav({
    now,
    basePath: '/dav',
    onRequest: (method) => {
      if (method === 'LOCK') {
        clock += 1_500;
        return {
          status: 200,
          headers: headersOf({ 'Lock-Token': '<opaquelocktoken:t4>' }),
          bytes: lockXml({ token: 'opaquelocktoken:t4', timeout: 60, root: 'http://127.0.0.1:9/dav/vault/head.json' }),
        };
      }
      return { status: 200, bytes: Buffer.alloc(0) };
    },
  });
  const conservative = await acquireExclusiveLock(elapsed, '/vault/head.json', { timeoutSeconds: 60, now });
  assert.equal(conservative.status, 'held');
  assert.ok(conservative.lock.expiresAt <= 61_000, `lease ${conservative.lock.expiresAt}`);
  assert.ok(conservative.lock.remainingMs <= 58_500);
});

test('refresh must re-prove the same token and a finite grant', async (t) => {
  let lockCalls = 0;
  const dav = makeDav({
    basePath: '/dav',
    onRequest: (method) => {
      if (method !== 'LOCK') return { status: 200, bytes: Buffer.alloc(0) };
      lockCalls += 1;
      if (lockCalls === 1) {
        return { status: 200, headers: headersOf({ 'Lock-Token': '<opaquelocktoken:own>' }), bytes: lockXml({ token: 'opaquelocktoken:own', timeout: 60, root: 'http://127.0.0.1:9/dav/vault/head.json' }) };
      }
      return { status: 200, bytes: lockXml({ token: 'opaquelocktoken:other', timeout: 60 }) };
    },
  });
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
  assert.equal(held.status, 'held');
  const refreshed = await refreshLock(held.lock);
  assert.notEqual(refreshed.status, 'refreshed');
  const stillHeld = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.notEqual(stillHeld.status, 'applied');
});

test('qualification rejects a server that accepts an inactive token', async (t) => {
  const server = await startLockDav({ acceptInactiveTokens: true });
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  const capability = await probeLockWrites(dav, { probePrefix: '/vault/' });
  assert.equal(capability.supported, false);
  assert.ok(capability.reasons.some((reason) => reason.startsWith('inactive-token-')), JSON.stringify(capability.reasons));
});

test('under-lock reads require a complete HTTP 200 representation', async (t) => {
  const { server, dav } = await setupLock(t);
  const held = await acquireExclusiveLock(dav, '/vault/head.json');
  assert.equal(held.status, 'held');

  let reads = 0;
  server.faults.onRequest = ({ method, path }) => {
    if (method !== 'GET' || path !== '/vault/head.json') return null;
    reads += 1;
    if (reads === 1) return { status: 206, apply: true };
    return null;
  };
  const before = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.notEqual(before.status, 'applied');
  assert.equal(server.requests.filter((request) => request.method === 'PUT').length, 0);
  assert.deepEqual(server.read('/vault/head.json'), Buffer.from('head-one'));
});

test('a 200 read with Content-Range is not a complete representation', async (t) => {
  const { server, dav } = await setupLock(t);
  server.faults.onRequest = ({ method, path }) => (
    method === 'GET' && path === '/vault/head.json'
      ? { status: 200, apply: true, headers: { 'Content-Range': 'bytes 0-3/8' } }
      : null
  );
  const read = await readUnderLock(dav, '/vault/head.json');
  assert.equal(read.status, 'incomplete');
  assert.equal(read.contentRange, 'bytes 0-3/8');
});

test('post-write verification refuses a partial 206 readback', async (t) => {
  const { server, dav } = await setupLock(t);
  const held = await acquireExclusiveLock(dav, '/vault/head.json');
  let reads = 0;
  server.faults.onRequest = ({ method, path }) => {
    if (method !== 'GET' || path !== '/vault/head.json') return null;
    reads += 1;
    if (reads === 2) return { status: 206, apply: true };
    return null;
  };
  const result = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.notEqual(result.status, 'applied');
});

test('an ambiguous PUT is never retried and never becomes a false failure', async (t) => {
  const { server, dav } = await setupLock(t);
  const held = await acquireExclusiveLock(dav, '/vault/head.json');
  let puts = 0;
  server.faults.onRequest = ({ method }) => {
    if (method !== 'PUT') return null;
    puts += 1;
    return puts === 1 ? { dropBefore: true } : { status: 507 };
  };
  const result = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'unknown');
  assert.equal(server.requests.filter((request) => request.method === 'PUT').length, 1);
  assert.deepEqual(server.read('/vault/head.json'), Buffer.from('head-one'));
});

test('an ambiguous create never becomes a definitive collision', async () => {
  const dav = makeDav({
    basePath: '/dav',
    onRequest: (method, path) => {
      if (method === 'PUT') throw new Error('network');
      if (method === 'GET' && path === '/vault/revision.seal') {
        return { status: 200, headers: headersOf({ ETag: 'W/"1-1"' }), bytes: Buffer.from('other') };
      }
      return { status: 404, bytes: Buffer.alloc(0) };
    },
  });
  const result = await createIfAbsent(dav, '/vault/revision.seal', Buffer.from('revision-a'));
  assert.equal(result.status, 'unknown');
});

test('explicit lock strategy initializes the namespace before qualifying', async (t) => {
  const { store } = await setupStore(t, { storeOptions: { writeStrategy: 'lock' } });
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'lock', JSON.stringify(selection));
  assert.equal(selection.capability.supported, true);
});

test('populated weak-ETag heads and peers preview without a write qualification', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-regress' });
  const revision = sha256Hex(Buffer.from('head-one'));
  const head = {
    format: 'dshsync.head/1',
    generation: '44444444-4444-4444-8444-444444444444',
    revision,
    parent: null,
    deviceId: 'device-regress',
    createdAt: '2026-01-02T03:04:05.000Z',
  };
  server.seedFile(HEAD_PATH, Buffer.from(JSON.stringify(head)));
  server.seedFile(`${BASE}/peers/device-peer.json`, Buffer.from('{"v":1}'));
  server.requests.length = 0;

  const read = await store.readHead();
  assert.equal(read.head.revision, revision);
  assert.match(read.revisionToken, /^digest:/);
  const peer = await store.readPeer('device-peer');
  assert.match(peer.revisionToken, /^digest:/);
  assert.deepEqual(server.requests.map((request) => request.method), ['GET', 'GET']);
  assert.equal(server.locks.size, 0);
});

test('a no-ETag head preview is available read-only on request', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-regress' });
  const revision = sha256Hex(Buffer.from('head-one'));
  server.seedFile(HEAD_PATH, Buffer.from(JSON.stringify({
    format: 'dshsync.head/1',
    generation: '44444444-4444-4444-8444-444444444444',
    revision,
    parent: null,
    deviceId: 'device-regress',
    createdAt: '2026-01-02T03:04:05.000Z',
  })));
  server.faults.omitGetEtag = true;
  server.requests.length = 0;
  const read = await store.readHead({ allowMissingEtag: true });
  assert.equal(read.head.revision, revision);
  assert.match(read.revisionToken, /^digest:/);
  assert.deepEqual(server.requests.map((request) => request.method), ['GET']);
});

test('lock-mode publish results expose a content-bound validator and accept it back', async (t) => {
  const { store } = await setupStore(t);
  await store.qualifyWriteStrategy();
  const firstSealed = sealText('validator revision one');
  const first = await store.publish({ sealedBytes: firstSealed });
  assert.equal(first.status, 'applied');
  assert.match(first.etag, /^"sha256-[a-f0-9]{64}"$/);
  assert.equal(first.etag, `"sha256-${first.revisionToken.slice('digest:'.length)}"`);
  const second = await store.publish({
    sealedBytes: sealText('validator revision two'),
    expectedEtag: first.etag,
  });
  assert.equal(second.status, 'applied');
  assert.notEqual(second.reason, 'legacy-validator-not-content-bound');
});

test('strong-ETag peer writes reject an explicit weak If-Match before sending it', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-regress' });
  const first = await store.putPeer('device-peer', Buffer.from('{"v":1}'), { ifNoneMatch: '*' });
  assert.equal(first.status, 'applied');
  const existing = await store.readPeer('device-peer');
  server.requests.length = 0;
  await assert.rejects(
    store.putPeer('device-peer', Buffer.from('{"v":2}'), { ifMatch: `W/${existing.etag}` }),
    (error) => error instanceof VaultError && error.code === 'INVALID_VALIDATOR',
  );
  assert.equal(server.requests.filter((request) => request.method === 'PUT').length, 0);
  assert.deepEqual(server.read(`${BASE}/peers/device-peer.json`), Buffer.from('{"v":1}'));
});

test('lockroot proof uses the request URL including base and authority', async (t) => {
  const server = await startLockDav({ basePath: '/dav-test' });
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  server.seedFile('/vault/head.json', Buffer.from('head-one'));
  const held = await acquireExclusiveLock(dav, '/vault/head.json');
  assert.equal(held.status, 'held', JSON.stringify(held));
  await held.lock.release();
});

test('a body-only token without lockroot metadata is not adopted', async () => {
  const serverUrl = 'http://127.0.0.1:9';
  const dav = makeDav({
    basePath: '/dav',
    onRequest: () => ({
      status: 200,
      headers: headersOf({}),
      bytes: lockXml({ token: 'opaquelocktoken:bodyonly', timeout: 60, root: null }),
    }),
  });
  const result = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
  assert.notEqual(result.status, 'held');
  assert.equal(result.lock, undefined);
  assert.ok(serverUrl.endsWith('9'));
});

test('probe cleanup failures are observable', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  server.faults.onRequest = ({ method, path }) => (
    method === 'DELETE' && (path.includes('-lock.dav') || path.includes('-create.dav'))
      ? { status: 500 }
      : null
  );
  const capability = await probeLockWrites(dav, { probePrefix: '/vault/' });
  assert.ok(capability.reasons.some((reason) => reason.startsWith('probe-cleanup-')), JSON.stringify(capability.reasons));
});
