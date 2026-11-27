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
  writeUnderLock,
  sha256Hex as digest,
} from '../../src/vault/dav-lock.mjs';
import { createDavClient, startLockDav } from './helpers/lock-dav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'review-c passphrase 3c91';
const VAULT_ID = 'vault-reviewc';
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
    deviceId: 'device-reviewc',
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

function lockResponse(inner, { header = true } = {}) {
  return {
    status: 200,
    headers: headersOf(header ? { 'Lock-Token': '<opaquelocktoken:proof>' } : {}),
    bytes: Buffer.from(
      '<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:">'
      + inner
      + '</D:prop>',
      'utf8',
    ),
  };
}

function activelock(inner) {
  return `<D:lockdiscovery><D:activelock>${inner}</D:activelock></D:lockdiscovery>`;
}

test('raw opaque ETag shaped like a digest is never reinterpreted for head writes', async (t) => {
  const fixed = 1_700_000_000_000;
  const server = await startLockDav({ weakEtags: false, clock: () => fixed });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const a = sealText('representation A');
  const b = sealText('representation B');
  const aHead = Buffer.from(JSON.stringify(validHead(sha256Hex(a))));
  server.seedFile(HEAD_PATH, aHead);

  const writer = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-writer' });
  const wrote = await writer.publish({ sealedBytes: b });
  assert.equal(wrote.status, 'applied');
  const bHead = server.read(HEAD_PATH);
  const bEtag = server.etagOf(HEAD_PATH);
  assert.equal(JSON.parse(bHead.toString('utf8')).revision, sha256Hex(b));

  const staleStore = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewc' });
  server.files.set(HEAD_PATH, { bytes: aHead, mtimeSecond: Math.floor(fixed / 1000) });
  server.setEtag(HEAD_PATH, `"sha256-${sha256Hex(bHead)}"`);
  const preview = await staleStore.readHead();
  assert.equal(preview.etag, `"sha256-${sha256Hex(bHead)}"`);
  assert.equal(preview.revisionToken, `digest:${sha256Hex(aHead)}`);

  server.files.set(HEAD_PATH, { bytes: bHead, mtimeSecond: Math.floor(fixed / 1000) });
  server.setEtag(HEAD_PATH, bEtag);
  const stale = await staleStore.publish({
    sealedBytes: sealText('representation C'),
    expectedEtag: preview.etag,
  });
  assert.equal(stale.status, 'conflict');
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256Hex(b));
});

test('raw opaque ETag shaped like a digest can still be used as its own If-Match', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const peerA = Buffer.from('{"v":"A"}');
  const peerB = Buffer.from('{"v":"B"}');
  server.seedFile(`${BASE}/peers/device-peer.json`, peerA);
  const disguised = `"sha256-${sha256Hex(peerB)}"`;
  server.files.get(`${BASE}/peers/device-peer.json`).etag = disguised;
  const store = createVaultStore({
    transport,
    vaultId: VAULT_ID,
    deviceId: 'device-reviewc',
    writeStrategy: 'etag',
  });
  const updated = await store.putPeer('device-peer', peerB, { ifMatch: disguised });
  assert.equal(updated.status, 'applied', JSON.stringify(updated));
  assert.deepEqual(server.read(`${BASE}/peers/device-peer.json`), peerB);
});

test('opaque peer ETag cannot be reinterpreted to overwrite a later record', async (t) => {
  const fixed = 1_700_000_000_000;
  const server = await startLockDav({ weakEtags: false, clock: () => fixed });
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const peerPath = `${BASE}/peers/device-peer.json`;
  const peerA = Buffer.from('{"v":"A"}');
  const peerB = Buffer.from('{"v":"B"}');
  server.seedFile(peerPath, peerA);

  const writer = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-writer' });
  const current = await writer.readPeer('device-peer');
  const wrote = await writer.putPeer('device-peer', peerB, { ifMatch: current.revisionToken });
  assert.equal(wrote.status, 'applied');
  const bEtag = server.etagOf(peerPath);

  const staleStore = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-stale' });
  server.files.set(peerPath, { bytes: peerA, mtimeSecond: Math.floor(fixed / 1000) });
  server.setEtag(peerPath, `"sha256-${sha256Hex(peerB)}"`);
  const preview = await staleStore.readPeer('device-peer');
  assert.equal(preview.etag, `"sha256-${sha256Hex(peerB)}"`);
  assert.equal(preview.revisionToken, `digest:${sha256Hex(peerA)}`);

  server.files.set(peerPath, { bytes: peerB, mtimeSecond: Math.floor(fixed / 1000) });
  server.setEtag(peerPath, bEtag);
  let legacyOutcome = null;
  try {
    legacyOutcome = await staleStore.putPeer('device-peer', Buffer.from('{"v":"C"}'), { ifMatch: preview.etag });
  } catch (error) {
    assert.equal(error.code, 'INVALID_OPTION');
  }
  assert.notEqual(legacyOutcome?.status, 'applied');
  assert.deepEqual(server.read(peerPath), peerB);
  const staleToken = await staleStore.putPeer('device-peer', Buffer.from('{"v":"D"}'), {
    ifMatch: preview.revisionToken,
  });
  assert.equal(staleToken.status, 'conflict');
  assert.deepEqual(server.read(peerPath), peerB);
});

test('strong peer conditions keep wildcard and If-Match lists', async (t) => {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-reviewc' });
  const created = await store.putPeer('device-peer', Buffer.from('{"v":1}'), { ifNoneMatch: '*' });
  assert.equal(created.status, 'applied');
  const wildcard = await store.putPeer('device-peer', Buffer.from('{"v":2}'), { ifMatch: '*' });
  assert.equal(wildcard.status, 'applied');
  const existing = await store.readPeer('device-peer');
  const list = await store.putPeer('device-peer', Buffer.from('{"v":3}'), {
    ifMatch: `"unrelated", ${existing.etag}`,
  });
  assert.equal(list.status, 'applied');
  await assert.rejects(
    store.putPeer('device-peer', Buffer.from('{"v":4}'), { ifMatch: `W/${existing.etag}` }),
    (error) => error.code === 'INVALID_VALIDATOR',
  );
});

test('DAV lock proof is namespace-aware and rejects structural ambiguity', async (t) => {
  const now = Date.now;
  const token = 'opaquelocktoken:proof';
  const root = 'http://127.0.0.1:9/dav/vault/head.json';
  const cases = {
    'missing-locktype': activelock(`<D:lockscope><D:exclusive/></D:lockscope><D:locktoken><D:href>${token}</D:href></D:locktoken><D:lockroot><D:href>${root}</D:href></D:lockroot><D:timeout>Second-60</D:timeout>`),
    'non-write-locktype': activelock(`<D:locktype><D:read/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:locktoken><D:href>${token}</D:href></D:locktoken><D:lockroot><D:href>${root}</D:href></D:lockroot><D:timeout>Second-60</D:timeout>`),
    'both-scopes': activelock(`<D:locktype><D:write/></D:locktype><D:lockscope><D:shared/><D:exclusive/></D:lockscope><D:locktoken><D:href>${token}</D:href></D:locktoken><D:lockroot><D:href>${root}</D:href></D:lockroot><D:timeout>Second-60</D:timeout>`),
    'commented-proof': '<D:lockdiscovery><!--<D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope></D:activelock>--></D:lockdiscovery>',
    'non-dav-scope': activelock(`<D:locktype><D:write/></D:locktype><D:lockscope><X:exclusive xmlns:X="urn:not-dav"/></D:lockscope><D:locktoken><D:href>${token}</D:href></D:locktoken><D:lockroot><D:href>${root}</D:href></D:lockroot><D:timeout>Second-60</D:timeout>`),
    'two-discoveries': activelock(`<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:locktoken><D:href>${token}</D:href></D:locktoken><D:lockroot><D:href>${root}</D:href></D:lockroot><D:timeout>Second-60</D:timeout>`)
      + activelock(`<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:locktoken><D:href>${token}</D:href></D:locktoken><D:lockroot><D:href>${root}</D:href></D:lockroot><D:timeout>Second-60</D:timeout>`),
    'non-dav-discovery': '<X:lockdiscovery xmlns:X="urn:not-dav"><X:activelock><X:locktype><X:write/></X:locktype><X:lockscope><X:exclusive/></X:lockscope><X:locktoken><X:href>' + token + '</X:href></X:locktoken></X:activelock></X:lockdiscovery>',
  };
  for (const [label, inner] of Object.entries(cases)) {
    const dav = makeDav({ now, basePath: '/dav', onRequest: () => lockResponse(inner) });
    const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 60 });
    assert.notEqual(held.status, 'held', label);
  }
});

test('refresh with an exhausted client lease still releases a proven server token', async () => {
  let clock = 1_000;
  let advance = 0;
  const calls = [];
  const dav = makeDav({
    now: () => clock,
    basePath: '/dav',
    onRequest: (method, path) => {
      calls.push({ method, path });
      if (method === 'LOCK') {
        clock += advance;
        return {
          status: 200,
          headers: headersOf({ 'Lock-Token': '<opaquelocktoken:cleanup>' }),
          bytes: lockResponse(activelock(`<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:locktoken><D:href>opaquelocktoken:cleanup</D:href></D:locktoken><D:lockroot><D:href>http://127.0.0.1:9/dav/vault/head.json</D:href></D:lockroot><D:timeout>Second-60</D:timeout>`)).bytes,
        };
      }
      if (method === 'UNLOCK') return { status: 204, bytes: Buffer.alloc(0) };
      return { status: 200, bytes: Buffer.from('head-one') };
    },
  });
  const held = await acquireExclusiveLock(dav, '/vault/head.json', { timeoutSeconds: 1, now: () => clock });
  assert.equal(held.status, 'held');
  advance = 1_100;
  const refreshed = await held.lock.refresh({ timeoutSeconds: 1 });
  assert.equal(refreshed.status, 'lost');
  assert.equal(refreshed.cleanup, 'released');
  assert.equal(calls.filter((entry) => entry.method === 'UNLOCK').length, 1);
});

test('a 520 upstream response is ambiguous rather than a definitive failure', async (t) => {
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
    return puts === 1 ? { status: 520 } : null;
  };
  const result = await writeUnderLock(dav, '/vault/head.json', Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: digest(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.httpStatus, 520);
});
