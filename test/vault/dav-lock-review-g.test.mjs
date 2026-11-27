import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createVaultStore,
  createWebDavTransport,
} from '../../src/vault/webdav.mjs';
import { seal } from '../../src/vault/seal.mjs';
import {
  acquireExclusiveLock,
  probeLockWrites,
  refreshLock,
  releaseLock,
  sha256Hex as digest,
  writeUnderLock,
} from '../../src/vault/dav-lock.mjs';
import { createDavClient, startLockDav } from './helpers/lock-dav.mjs';

const PASSPHRASE = 'review-g passphrase 6f21';
const VAULT_ID = 'vault-reviewg';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const PEER_PATH = `${BASE}/peers/device-peer.json`;

function sealText(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function peerBody(token, { root = PEER_PATH, extra = '' } = {}) {
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:prop xmlns:D="DAV:">'
    + extra
    + '<D:lockdiscovery><D:activelock>'
    + '<D:locktype><D:write/></D:locktype>'
    + '<D:lockscope><D:exclusive/></D:lockscope>'
    + `<D:locktoken><D:href>${token}</D:href></D:locktoken>`
    + `<D:lockroot><D:href>${root}</D:href></D:lockroot>`
    + '<D:timeout>Second-60</D:timeout>'
    + '</D:activelock></D:lockdiscovery></D:prop>';
}

test('qualification fails when the active new lock expires during the stale-token bracket', async (t) => {
  const server = await startLockDav({ acceptAnyProvidedTokenWhenLocked: true });
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  server.setAdvanceClockOnGet(121_000, '-guard.dav', 1);
  const capability = await probeLockWrites(dav, { probePrefix: '/vault/' });
  assert.equal(capability.supported, false, JSON.stringify(capability));
  assert.ok(
    capability.reasons.some((reason) => reason.startsWith('guard-lease')
      || reason.startsWith('guard-positive')
      || reason.startsWith('guard-old-token')),
    JSON.stringify(capability.reasons),
  );
});

test('invalid XML and a distinct lockroot path fail the managed peer proof', async (t) => {
  const cases = {
    'pi-inside-element': (token) => peerBody(token, { extra: '<?xml version="1.0"?>' }),
    'attr-literal-lt': (token) => peerBody(token).replace('xmlns:D="DAV:"', 'xmlns:D="DAV:" bad="a<b"'),
    'comment-with-dashes': (token) => peerBody(token, { extra: '<!-- comment -- inside -->' }),
    'lockroot-trailing-slash': (token) => peerBody(token, { root: `${PEER_PATH}/` }),
  };
  for (const [label, bodyFor] of Object.entries(cases)) {
    const server = await startLockDav({
      lockBodyOverride: ({ path, token }) => (path.endsWith('/peers/device-peer.json')
        ? Buffer.from(bodyFor(token), 'utf8')
        : null),
    });
    t.after(() => server.close());
    const transport = createWebDavTransport({ baseUrl: server.url });
    const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewg' });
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

test('an uncompleted refresh cleanup attempts one UNLOCK and reports its outcome', async (t) => {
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
      return lockCalls > 0 ? { status: 202 } : null;
    }
    if (method === 'UNLOCK') {
      unlockCalls += 1;
      return null;
    }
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

test('an UNLOCK accepted asynchronously is not reported as released', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const dav = createDavClient(server.url);
  await dav.mkcol('/vault/');
  server.seedFile('/vault/head.json', Buffer.from('head-one'));
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
  assert.equal(held.status, 'held');
  server.faults.onRequest = ({ method }) => (method === 'UNLOCK' ? { status: 202 } : null);
  const released = await releaseLock(held.lock);
  assert.equal(released.status, 'unknown');
  assert.equal(released.httpStatus, 202);
  assert.equal(server.locks.size, 1);
});

test('a managed peer write reports an asynchronous UNLOCK as lockRelease unknown', async (t) => {
  const server = await startLockDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewg' });
  server.seedFile(PEER_PATH, Buffer.from('{"v":"one"}'));
  await store.qualifyWriteStrategy();
  let lockCount = 0;
  server.faults.onRequest = ({ method }) => {
    if (method === 'LOCK') lockCount += 1;
    if (method === 'UNLOCK') return { status: 202 };
    return null;
  };
  const preview = await store.readPeer('device-peer');
  const result = await store.putPeer('device-peer', Buffer.from('{"v":"two"}'), {
    ifMatch: preview.revisionToken,
  });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.lockRelease, 'unknown');
  assert.equal(lockCount > 0, true);
});
