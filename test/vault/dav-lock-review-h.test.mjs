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
import { createDavClient, startLockDav } from './helpers/lock-dav.mjs';

const PASSPHRASE = 'review-h passphrase 45c7';
const VAULT_ID = 'vault-reviewh';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const PEER_PATH = `${BASE}/peers/device-peer.json`;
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
    deviceId: 'device-reviewh',
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

function peerBody(token, { declaration = '<?xml version="1.0"?>', root = PEER_PATH, attrs = '' } = {}) {
  return `${declaration}<D:prop xmlns:D="DAV:"${attrs}><D:lockdiscovery><D:activelock>`
    + '<D:locktype><D:write/></D:locktype>'
    + '<D:lockscope><D:exclusive/></D:lockscope>'
    + `<D:locktoken><D:href>${token}</D:href></D:locktoken>`
    + `<D:lockroot><D:href>${root}</D:href></D:lockroot>`
    + '<D:timeout>Second-60</D:timeout>'
    + '</D:activelock></D:lockdiscovery></D:prop>';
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

function validInner() {
  return '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>'
    + '<D:locktoken><D:href>opaquelocktoken:proof</D:href></D:locktoken>'
    + '<D:lockroot><D:href>http://127.0.0.1:9/dav/vault/head.json</D:href></D:lockroot>'
    + '<D:timeout>Second-60</D:timeout>';
}

test('malformed XML declarations, leading whitespace and undeclared entities block peer PUTs', async (t) => {
  const malformed = {
    'declaration-without-version': (token) => peerBody(token, { declaration: '<?xml?>' }),
    'whitespace-before-element': (token) => peerBody(token).replace('<D:prop', '< D:prop'),
    'undeclared-entity': (token) => peerBody(token, { attrs: ' note="&unknown;"' }),
  };
  for (const [label, builder] of Object.entries(malformed)) {
    const server = await startLockDav({
      lockBodyOverride: ({ path, token }) => (path.endsWith('/peers/device-peer.json')
        ? Buffer.from(builder(token), 'utf8')
        : null),
    });
    t.after(() => server.close());
    const transport = createWebDavTransport({ baseUrl: server.url });
    const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewh' });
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

test('invalid or repeated Lock-Token headers never fall back to the body token', async (t) => {
  const server = await startLockDav({
    lockTokenHeaderOverride: ({ path, token }) => (path.endsWith('/peers/device-peer.json')
      ? [`<${token}>`, '<opaquelocktoken:other>']
      : undefined),
    lockBodyOverride: ({ path, token }) => (path.endsWith('/peers/device-peer.json')
      ? Buffer.from(peerBody(token), 'utf8')
      : null),
  });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewh' });
  server.seedFile(PEER_PATH, Buffer.from('{"v":"one"}'));
  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'lock', JSON.stringify(selection));
  const preview = await store.readPeer('device-peer');
  server.requests.length = 0;
  const result = await store.putPeer('device-peer', Buffer.from('{"v":"two"}'), {
    ifMatch: preview.revisionToken,
  });
  assert.notEqual(result.status, 'applied');
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === PEER_PATH).length, 0);
  assert.deepEqual(server.read(PEER_PATH), Buffer.from('{"v":"one"}'));
});

test('qualification never refreshes the original lease to pass the stale bracket', async (t) => {
  let clientClock = 1_000_000;
  let guardGets = 0;
  const server = await startLockDav();
  t.after(() => server.close());
  server.faults.onRequest = ({ method, path }) => {
    if (method === 'GET' && path.includes('-guard.dav')) {
      guardGets += 1;
      if (guardGets === 2) clientClock += 121_000;
    }
    return null;
  };
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  const capability = await probeLockWrites(dav, {
    probePrefix: '/vault/',
    now: () => clientClock,
  });
  assert.equal(capability.supported, false, JSON.stringify(capability));
  assert.ok(
    capability.reasons.some((reason) => reason.startsWith('guard-lea')
      || reason.startsWith('guard-positive')
      || reason.startsWith('guard-positive-after')),
    JSON.stringify(capability.reasons),
  );
});

test('refresh transport loss retires the token with one UNLOCK and blocks the PUT', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  server.seedFile('/vault/head.json', Buffer.from('head-one'));
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
  assert.equal(held.status, 'held');
  let lockCalls = 0;
  let unlockCalls = 0;
  server.faults.onRequest = ({ method }) => {
    if (method === 'LOCK') {
      lockCalls += 1;
      return lockCalls > 0 ? { dropBefore: true } : null;
    }
    if (method === 'UNLOCK') unlockCalls += 1;
    return null;
  };
  const refreshed = await refreshLock(held.lock, { timeoutSeconds: 60 });
  assert.equal(refreshed.status, 'unknown');
  assert.equal(refreshed.cleanup, 'released');
  assert.equal(unlockCalls, 1);
  server.faults.onRequest = null;
  const write = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: digest(Buffer.from('head-one')),
  });
  assert.notEqual(write.status, 'applied');
  assert.equal(server.requests.filter((request) => request.method === 'PUT').length, 0);
});

test('invalid 200 refresh proof retires the token and propagates cleanup', async () => {
  let lockCalls = 0;
  const dav = makeDav({
    basePath: '/dav',
    onRequest: (method) => {
      if (method === 'LOCK') {
        lockCalls += 1;
        if (lockCalls === 1) {
          return {
            status: 200,
            headers: headersOf({ 'Lock-Token': '<opaquelocktoken:h>' }),
            bytes: Buffer.from(
              '<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
              + validInner().replace('opaquelocktoken:proof', 'opaquelocktoken:h')
              + '</D:activelock></D:lockdiscovery></D:prop>',
            ),
          };
        }
        return {
          status: 200,
          headers: headersOf({}),
          bytes: Buffer.from('<?xml version="1.0"?><broken>'),
        };
      }
      if (method === 'UNLOCK') return { status: 204, bytes: Buffer.alloc(0) };
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
  assert.equal(held.status, 'held');
  const refreshed = await refreshLock(held.lock, { timeoutSeconds: 60 });
  assert.equal(refreshed.status, 'unknown');
  assert.equal(refreshed.cleanup, 'released');
  assert.equal(dav.calls.filter((entry) => entry.method === 'UNLOCK').length, 1);
});

test('public peer conflict and repair unknown carry the lockRelease outcome', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewh' });
  server.seedFile(PEER_PATH, Buffer.from('{"v":"A"}'));
  await store.qualifyWriteStrategy();
  const preview = await store.readPeer('device-peer');
  const writer = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-writer' });
  const wrote = await writer.putPeer('device-peer', Buffer.from('{"v":"B"}'), { ifMatch: preview.revisionToken });
  assert.equal(wrote.status, 'applied');
  server.faults.onRequest = ({ method }) => (method === 'UNLOCK' ? { status: 202 } : null);
  server.requests.length = 0;
  const stale = await store.putPeer('device-peer', Buffer.from('{"v":"C"}'), { ifMatch: preview.revisionToken });
  assert.equal(stale.status, 'conflict', JSON.stringify(stale));
  assert.equal(stale.lockRelease, 'unknown', JSON.stringify(stale));
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === PEER_PATH).length, 0);
  assert.deepEqual(server.read(PEER_PATH), Buffer.from('{"v":"B"}'));
  assert.equal(server.locks.size, 1);

  server.locks.clear();
  server.faults.onRequest = null;
  const invalidBytes = Buffer.from('{ invalid head');
  server.seedFile(HEAD_PATH, invalidBytes);
  const targetSealed = sealText('repair target');
  server.seedFile(`${BASE}/snapshots/revisions/${sha256Hex(targetSealed)}.seal`, targetSealed);
  const read = await store.readHead();
  assert.equal(read.invalid.reason, 'invalid-json');
  server.faults.onRequest = ({ method, path }) => {
    if (method === 'PUT' && path === HEAD_PATH) return { status: 500 };
    if (method === 'UNLOCK') return { status: 202 };
    return null;
  };
  server.requests.length = 0;
  let failure;
  await assert.rejects(
    store.repairHead({ invalid: read.invalid, newHead: validHead(sha256Hex(targetSealed)) }),
    (error) => {
      failure = error;
      assert.ok(error instanceof VaultError);
      assert.equal(error.code, 'WRITE_OUTCOME_UNKNOWN');
      assert.equal(error.lockRelease, 'unknown', JSON.stringify(error));
      return true;
    },
  );
  assert.equal(server.requests.filter((request) => request.method === 'PUT' && request.path === HEAD_PATH).length, 1);
  assert.equal(server.locks.size, 1);
});
