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
import { createPeerRegistry, createDeviceIdentity } from '../../src/vault/peer.mjs';
import { createDavClient, startLockDav } from './helpers/lock-dav.mjs';

const PASSPHRASE = 'review-i passphrase 3b8e';
const VAULT_ID = 'vault-reviewi';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const PEER_PATH = `${BASE}/peers/device-peer.json`;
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
      calls.push({ method: method.toUpperCase(), path });
      return onRequest(method.toUpperCase(), path, options, now);
    },
  };
}

function body(token, { declaration = '<?xml version="1.0"?>', href = null, owner = '', root = '/dav/vault/head.json' } = {}) {
  const tokenHref = href ?? token;
  return `${declaration}<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>`
    + '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>'
    + `<D:locktoken><D:href>${tokenHref}</D:href></D:locktoken>`
    + `<D:lockroot><D:href>${root}</D:href></D:lockroot>`
    + '<D:timeout>Second-60</D:timeout>'
    + (owner === '' ? '' : `<D:owner>${owner}</D:owner>`)
    + '</D:activelock></D:lockdiscovery></D:prop>';
}

test('permissive declarations, invalid numeric refs and deep owner trees never yield locks', async () => {
  const token = 'opaquelocktoken:proof';
  const deepOwner = `${'<D:x>'.repeat(6000)}${'</D:x>'.repeat(6000)}`;
  const cases = {
    'declaration-extra-attribute': body(token, { declaration: '<?xml version="1.0" foo="bar"?>' }),
    'numeric-ref-out-of-range': body(token, { href: `${token}&#x110000;` }),
    'deep-owner': body(token, { owner: deepOwner }),
  };
  for (const [label, xml] of Object.entries(cases)) {
    const dav = makeDav({
      basePath: '/dav',
      onRequest: () => ({
        status: 200,
        headers: headersOf({ 'Lock-Token': `<${token}>` }),
        bytes: Buffer.from(xml, 'utf8'),
      }),
    });
    let held;
    try {
      held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
    } catch (error) {
      assert.fail(`${label}: threw ${error.name}: ${error.message}`);
    }
    assert.notEqual(held.status, 'held', label);
  }
});

test('malformed acquisition proof blocks store peer PUTs with the real token', async (t) => {
  const malformed = {
    'declaration-extra-attribute': (token) => body(token, { declaration: '<?xml version="1.0" foo="bar"?>', root: PEER_PATH }),
    'numeric-ref-out-of-range': (token) => body(token, { href: `${token}&#x110000;`, root: PEER_PATH }),
  };
  for (const [label, builder] of Object.entries(malformed)) {
    const server = await startLockDav({
      lockBodyOverride: ({ path, token }) => (path.endsWith('/peers/device-peer.json')
        ? Buffer.from(builder(token), 'utf8')
        : null),
    });
    t.after(() => server.close());
    const transport = createWebDavTransport({ baseUrl: server.url });
    const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewi' });
    server.seedFile(PEER_PATH, Buffer.from('{"v":"one"}'));
    const selection = await store.qualifyWriteStrategy();
    assert.equal(selection.strategy, 'lock', `${label}: ${JSON.stringify(selection)}`);
    const preview = await store.readPeer('device-peer');
    server.requests.length = 0;
    const result = await store.putPeer('device-peer', Buffer.from('{"v":"two"}'), {
      ifMatch: preview.revisionToken,
    });
    assert.notEqual(result.status, 'applied', label);
    assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === PEER_PATH).length, 0, label);
    assert.deepEqual(server.read(PEER_PATH), Buffer.from('{"v":"one"}'), label);
  }
});

test('invalid refresh proof releases the proven token and sends no PUT', async () => {
  let lockCalls = 0;
  const dav = makeDav({
    basePath: '/dav',
    onRequest: (method) => {
      if (method === 'LOCK') {
        lockCalls += 1;
        if (lockCalls === 1) {
          return {
            status: 200,
            headers: headersOf({ 'Lock-Token': '<opaquelocktoken:refresh>' }),
            bytes: Buffer.from(body('opaquelocktoken:refresh'), 'utf8'),
          };
        }
        return {
          status: 200,
          headers: headersOf({}),
          bytes: Buffer.from(body('opaquelocktoken:refresh', {
            declaration: '<?xml version="1.0" foo="bar"?>',
          }), 'utf8'),
        };
      }
      if (method === 'UNLOCK') return { status: 204, bytes: Buffer.alloc(0) };
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
  assert.equal(held.status, 'held');
  const refreshed = await refreshLock(held.lock, { timeoutSeconds: 60 });
  assert.notEqual(refreshed.status, 'refreshed');
  assert.equal(refreshed.cleanup, 'released');
  assert.equal(dav.calls.filter((entry) => entry.method === 'UNLOCK').length, 1);
  const write = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: digest(Buffer.from('head-one')),
  });
  assert.notEqual(write.status, 'applied');
  assert.equal(dav.calls.filter((entry) => entry.method === 'PUT').length, 0);
});

test('direct writeUnderLock retains refresh cleanup when UNLOCK is asynchronous', async () => {
  let clock = 1_000_000;
  const calls = [];
  const dav = makeDav({
    now: () => clock,
    basePath: '/dav',
    onRequest: (method) => {
      calls.push({ method });
      if (method === 'LOCK') {
        if (calls.filter((entry) => entry.method === 'LOCK').length === 1) {
          return {
            status: 200,
            headers: headersOf({ 'Lock-Token': '<opaquelocktoken:cleanup>' }),
            bytes: Buffer.from(body('opaquelocktoken:cleanup'), 'utf8'),
          };
        }
        throw new Error('refresh transport down');
      }
      if (method === 'UNLOCK') return { status: 202, bytes: Buffer.alloc(0) };
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60, now: () => clock });
  assert.equal(held.status, 'held');
  clock += 31_000;
  const write = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: digest(Buffer.from('head-one')),
  });
  assert.notEqual(write.status, 'applied');
  assert.equal(write.cleanup, 'unknown');
  assert.equal(calls.filter((entry) => entry.method === 'PUT').length, 0);
});

test('terminal PUT errors retain HTTP failure and cleanup on the store peer path', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewi' });
  server.seedFile(PEER_PATH, Buffer.from('{"v":"one"}'));
  await store.qualifyWriteStrategy();
  const preview = await store.readPeer('device-peer');
  server.faults.onRequest = ({ method }) => {
    if (method === 'PUT') return { status: 403 };
    if (method === 'UNLOCK') return { status: 202 };
    return null;
  };
  await assert.rejects(
    store.putPeer('device-peer', Buffer.from('{"v":"two"}'), { ifMatch: preview.revisionToken }),
    (error) => {
      assert.equal(error.code, 'FORBIDDEN');
      assert.equal(error.lockRelease, 'unknown', JSON.stringify(error));
      return true;
    },
  );
  assert.deepEqual(server.read(PEER_PATH), Buffer.from('{"v":"one"}'));
  assert.equal(server.locks.size, 1);
});

test('signed peer registry preserves lockRelease on an asynchronous UNLOCK', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-peer' });
  await store.qualifyWriteStrategy();
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: ['device-peer'],
  });
  const identity = createDeviceIdentity({ deviceId: 'device-peer' });
  const first = await registry.register({ identity, dshVersion: '1.2.3' });
  assert.equal(first.status, 'applied');
  server.faults.onRequest = ({ method }) => (method === 'UNLOCK' ? { status: 202 } : null);
  const second = await registry.register({ identity, dshVersion: '1.2.4' });
  assert.equal(second.status, 'applied', JSON.stringify(second));
  assert.equal(second.lockRelease, 'unknown', JSON.stringify(second));
});

test('signed peer registry forwards cleanup on conflict and unknown store results', async () => {
  const makeRegistry = (putPeer) => createPeerRegistry({
    store: {
      vaultId: VAULT_ID,
      deviceId: 'device-peer',
      ensureNamespace: async () => {},
      qualifyWriteStrategy: async () => ({ strategy: 'lock', capability: {}, reasons: [] }),
      readPeer: async () => null,
      putPeer,
      listPeerIds: async () => [],
    },
    passphrase: PASSPHRASE,
    pairedDeviceIds: ['device-peer'],
  });
  const identity = createDeviceIdentity({ deviceId: 'device-peer' });
  const conflict = await makeRegistry(async () => ({
    status: 'conflict',
    etag: null,
    revisionToken: `digest:${'a'.repeat(64)}`,
    lockRelease: 'unknown',
    lockCleanup: 'unknown',
  })).register({ identity, dshVersion: '1.2.3' });
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.lockRelease, 'unknown');
  assert.equal(conflict.lockCleanup, 'unknown');

  const unknown = await makeRegistry(async () => ({
    status: 'unknown',
    reason: 'write-outcome-unknown',
    lockRelease: 'unknown',
    lockCleanup: 'unknown',
  })).register({ identity, dshVersion: '1.2.3' });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.lockRelease, 'unknown');
  assert.equal(unknown.lockCleanup, 'unknown');
});

test('an unexpected success-class LOCK response without proof is unknown, not a thrown failure', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewi' });
  await store.qualifyWriteStrategy();
  await store.publish({ sealedBytes: sealText('baseline') });
  server.faults.onRequest = ({ method, path }) => (
    method === 'LOCK' && path === HEAD_PATH ? { status: 204 } : null
  );
  server.requests.length = 0;
  const result = await store.publish({ sealedBytes: sealText('unexpected 204 lock') });
  assert.equal(result.status, 'unknown', JSON.stringify(result));
  assert.equal(result.reason, 'lock-not-completed');
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 0);
});
