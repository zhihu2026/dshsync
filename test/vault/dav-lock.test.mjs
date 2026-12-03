import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DavLockError,
  acquireExclusiveLock,
  createIfAbsent,
  davConditionalHeader,
  ensureLockFresh,
  probeLockWrites,
  readUnderLock,
  refreshLock,
  releaseLock,
  sha256Hex,
  writeUnderLock,
} from '../../src/vault/dav-lock.mjs';
import { createDavClient, startLockDav } from './helpers/lock-dav.mjs';

const BASE = '/vault/';
const FILE = `${BASE}head.json`;

async function setup(t, options = {}) {
  const server = await startLockDav(options);
  t.after(() => server.close());
  const dav = createDavClient(server.url, options.auth ?? undefined);
  await dav.mkcol(BASE);
  server.seedFile(FILE, Buffer.from('head-one'));
  return { server, dav };
}

function quickly(server, method) {
  return server.requests.filter((request) => request.method === method);
}

test('qualifies a server with real exclusive locks and verified rejections', async (t) => {
  const { server, dav } = await setup(t, { weakEtags: true });
  const capability = await probeLockWrites(dav, { probePrefix: BASE });
  assert.equal(capability.supported, true, JSON.stringify(capability));
  assert.equal(capability.strategy, 'lock');
  assert.equal(capability.exclusiveLock, true);
  assert.equal(capability.rejectsUntokenedWrites, true);
  assert.equal(capability.rejectionPreservesBytes, true);
  assert.equal(capability.tokenWrite, true);
  assert.equal(capability.stalePreviewRejection, true);
  assert.equal(capability.releaseWorks, true);
  assert.equal(capability.immutableCreate, true);
  assert.equal(capability.lockNullCreated, false);
  assert.deepEqual(capability.reasons, []);
  assert.deepEqual(server.filePaths().sort(), [FILE]);
  assert.ok(server.requests.every((request) => request.path.startsWith(BASE) || request.path === '/'));
  const lockRequests = quickly(server, 'LOCK');
  assert.ok(lockRequests.every((request) => ['-lock.dav','-missing.dav','-guard.dav'].some((suffix) => request.path.includes(suffix))));
  assert.ok(server.requests.every((request) => request.headers['if-unmodified-since'] === undefined));
});

test('refuses a server whose lock does not block untokened writes', async (t) => {
  const { dav } = await setup(t, { ignoreLockEnforcement: true });
  const capability = await probeLockWrites(dav, { probePrefix: BASE });
  assert.equal(capability.supported, false);
  assert.ok(capability.reasons.some((reason) => reason.startsWith('untokened-write-')));
});

test('refuses a server that mutates bytes on a rejected locked write', async (t) => {
  const { dav } = await setup(t, { mutateOnLockedRejection: true });
  const capability = await probeLockWrites(dav, { probePrefix: BASE });
  assert.equal(capability.supported, false);
  assert.ok(capability.reasons.includes('rejected-write-mutated'), JSON.stringify(capability.reasons));
  assert.equal(capability.rejectionPreservesBytes, false);
});

test('refuses a server without LOCK support', async (t) => {
  const { dav } = await setup(t, { locksDisabled: true });
  const capability = await probeLockWrites(dav, { probePrefix: BASE });
  assert.equal(capability.supported, false);
  assert.ok(capability.reasons.includes('lock-unsupported'), JSON.stringify(capability.reasons));
});

test('treats an indeterminate LOCK as unknown and never adopts a discovered token', async (t) => {
  const { server, dav } = await setup(t, { faults: {} });
  server.faults.onRequest = ({ method }) => (method === 'LOCK' ? { status: 500, apply: true } : null);
  const result = await acquireExclusiveLock(dav, FILE);
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'lock-outcome-unknown');
  assert.equal(result.lock, undefined);
  assert.equal(server.locks.size, 1);
  const discovery = await dav.request('PROPFIND', FILE, {
    headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
    body: Buffer.from(
      '<?xml version="1.0" encoding="utf-8"?>'
      + '<D:propfind xmlns:D="DAV:"><D:prop><D:lockdiscovery/></D:prop></D:propfind>',
    ),
  });
  assert.equal(discovery.status, 207);
  assert.match(discovery.bytes.toString('utf8'), /opaquelocktoken:/);
});

test('accepts a lock token only from the LOCK response itself', async (t) => {
  const headerOnly = await startLockDav({ lockTokenHeader: 'omit' });
  t.after(() => headerOnly.close());
  const headerDav = createDavClient(headerOnly.url);
  await headerDav.mkcol(BASE);
  headerOnly.seedFile(FILE, Buffer.from('head-one'));
  const fromBody = await acquireExclusiveLock(headerDav, FILE);
  assert.equal(fromBody.status, 'held');
  assert.equal(fromBody.lock.path, FILE);
  await releaseLock(fromBody.lock);

  const missing = await startLockDav({ lockTokenHeader: 'none' });
  t.after(() => missing.close());
  const missingDav = createDavClient(missing.url);
  await missingDav.mkcol(BASE);
  missing.seedFile(FILE, Buffer.from('head-one'));
  const absent = await acquireExclusiveLock(missingDav, FILE);
  assert.equal(absent.status, 'unknown');
  assert.equal(absent.reason, 'missing-lock-token');
  assert.equal(absent.lock, undefined);
});

test('refuses a LOCK response whose header and body tokens disagree', async (t) => {
  const { dav } = await setup(t, { lockTokenHeader: 'mismatch' });
  const result = await acquireExclusiveLock(dav, FILE);
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.reason, 'lock-token-disagreement');
  assert.equal(result.lock, undefined);
});

test('rejects a second exclusive lock and leaves the resource untouched', async (t) => {
  const { server, dav } = await setup(t);
  const held = await acquireExclusiveLock(dav, FILE);
  assert.equal(held.status, 'held');
  const competing = await acquireExclusiveLock(dav, FILE);
  assert.equal(competing.status, 'locked');
  const before = server.read(FILE);
  const result = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(before),
  });
  assert.equal(result.status, 'applied');
  assert.equal(server.read(FILE).toString('utf8'), 'head-two');
  assert.equal((await releaseLock(held.lock)).status, 'released');
});

test('rejects a stale preview even when size and second are unchanged', async (t) => {
  const { server, dav } = await setup(t, { clock: () => 1_800_000_000_000 });
  const baseline = Buffer.from('head-one');
  const sameLength = Buffer.from('head-two');
  assert.equal(baseline.length, sameLength.length);
  const etagBefore = server.etagOf(FILE);

  const held = await acquireExclusiveLock(dav, FILE);
  const applied = await writeUnderLock(dav, FILE, sameLength, {
    lock: held.lock,
    expectedDigest: sha256Hex(baseline),
  });
  assert.equal(applied.status, 'applied');
  assert.equal(server.etagOf(FILE), etagBefore, 'the weak validator cannot distinguish the update');

  server.requests.length = 0;
  const stale = await writeUnderLock(dav, FILE, Buffer.from('head-thr'), {
    lock: held.lock,
    expectedDigest: sha256Hex(baseline),
  });
  assert.equal(stale.status, 'stale');
  assert.equal(stale.digest, sha256Hex(sameLength));
  assert.equal(quickly(server, 'PUT').length, 0, 'a stale preview must be rejected before PUT');
  assert.deepEqual(server.read(FILE), sameLength);
  await releaseLock(held.lock);
});

test('reads previews without locking or mutating anything', async (t) => {
  const { server, dav } = await setup(t);
  server.requests.length = 0;
  const read = await readUnderLock(dav, FILE);
  assert.equal(read.status, 'read');
  assert.equal(read.digest, sha256Hex(Buffer.from('head-one')));
  assert.deepEqual(server.requests.map((request) => request.method), ['GET']);
  assert.equal(server.locks.size, 0);
});

test('a lock never certifies a resource that a LOCK created itself', async (t) => {
  const { server, dav } = await setup(t, { lockOnMissing: 'rfc' });
  const result = await acquireExclusiveLock(dav, `${BASE}missing.json`);
  assert.equal(result.status, 'held');
  assert.equal(result.lock.lockNullCreated, true);
  assert.equal(server.files.has(`${BASE}missing.json`), true);
  await releaseLock(result.lock);
  await dav.delete(`${BASE}missing.json`);
});

test('works on a server that answers LOCK for unmapped URLs without creating them', async (t) => {
  const { server, dav } = await setup(t, { lockOnMissing: 'apache' });
  const result = await acquireExclusiveLock(dav, `${BASE}missing.json`);
  assert.equal(result.status, 'held');
  assert.equal(result.lock.lockNullCreated, false);
  assert.equal(server.files.has(`${BASE}missing.json`), false);
  await releaseLock(result.lock);
});

test('verifies an ambiguous token write that landed on the server', async (t) => {
  const { server, dav } = await setup(t);
  const held = await acquireExclusiveLock(dav, FILE);
  let dropped = false;
  server.faults.onRequest = ({ method }) => {
    if (!dropped && method === 'PUT') {
      dropped = true;
      return { dropAfter: true };
    }
    return null;
  };
  const result = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.recovery, 'verified-after-ambiguous-put');
  assert.equal(server.read(FILE).toString('utf8'), 'head-two');
  await releaseLock(held.lock);
});

test('never retries an ambiguous token write and keeps its outcome unknown', async (t) => {
  const { server, dav } = await setup(t);
  const held = await acquireExclusiveLock(dav, FILE);
  let dropped = false;
  server.faults.onRequest = ({ method }) => {
    if (!dropped && method === 'PUT') {
      dropped = true;
      return { dropBefore: true };
    }
    return null;
  };
  const result = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'ambiguous-write-unresolved');
  assert.equal(quickly(server, 'PUT').length, 1);
  assert.equal(server.read(FILE).toString('utf8'), 'head-one');
  await releaseLock(held.lock);
});

test('returns unknown when an ambiguous write cannot be verified', async (t) => {
  const { server, dav } = await setup(t);
  const held = await acquireExclusiveLock(dav, FILE);
  let dropped = false;
  let reads = 0;
  server.faults.onRequest = ({ method }) => {
    if (!dropped && method === 'PUT') {
      dropped = true;
      return { dropBefore: true };
    }
    if (dropped && method === 'GET') {
      reads += 1;
      if (reads === 1) return { status: 500 };
    }
    return null;
  };
  const result = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'unknown');
  assert.equal(quickly(server, 'PUT').length, 1);
  assert.equal(server.read(FILE).toString('utf8'), 'head-one');
  await releaseLock(held.lock);
});

test('classifies a token rejected by the server as a lost lock without writing', async (t) => {
  let clockValue = 1_000_000;
  const clock = () => clockValue;
  const { server, dav } = await setup(t, { clock });
  const held = await acquireExclusiveLock(dav, FILE, { timeoutSeconds: 60, now: clock });
  clockValue += 61_000;
  server.requests.length = 0;
  const result = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'lock-lost');
  assert.equal(server.read(FILE).toString('utf8'), 'head-one');
  assert.equal(quickly(server, 'PUT').length, 0);
});

test('refreshes a lock before writing and extends its finite lease', async (t) => {
  let clockValue = 1_000_000;
  const clock = () => clockValue;
  const { server, dav } = await setup(t, { clock });
  const held = await acquireExclusiveLock(dav, FILE, { timeoutSeconds: 60, now: clock });
  clockValue += 40_000;
  const fresh = await ensureLockFresh(held.lock, { refreshLeadMs: 30_000, timeoutSeconds: 60 });
  assert.equal(fresh.status, 'refreshed');
  assert.equal(held.lock.timeoutSeconds, 60);
  assert.ok(held.lock.remainingMs > 55_000);
  const result = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'applied');
  assert.equal(quickly(server, 'LOCK').length, 2);
  assert.equal(quickly(server, 'PUT').length, 1);
  await releaseLock(held.lock);
});

test('classifies a failed refresh as a lost lock and refuses to write', async (t) => {
  let clockValue = 1_000_000;
  const clock = () => clockValue;
  const { server, dav } = await setup(t, { clock });
  const held = await acquireExclusiveLock(dav, FILE, { timeoutSeconds: 60, now: clock });
  clockValue += 61_000;
  server.requests.length = 0;
  const result = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(result.status, 'lock-lost');
  assert.equal(result.reason, 'refresh-rejected');
  assert.equal(quickly(server, 'PUT').length, 0);
});

test('releases cleanly and refuses to reuse a released handle', async (t) => {
  const { server, dav } = await setup(t);
  const held = await acquireExclusiveLock(dav, FILE);
  assert.equal((await releaseLock(held.lock)).status, 'released');
  assert.equal(server.locks.size, 0);
  const reused = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
  });
  assert.equal(reused.status, 'lock-lost');
  assert.equal(quickly(server, 'PUT').length, 0);
  const again = await acquireExclusiveLock(dav, FILE);
  assert.equal(again.status, 'held');
  await releaseLock(again.lock);
});

test('builds untagged and tagged conditional headers without exposing the token in results', async (t) => {
  const { server, dav } = await setup(t);
  const held = await acquireExclusiveLock(dav, FILE);
  const token = [...server.locks.keys()][0];
  const tagged = davConditionalHeader(held.lock, dav.urlFor(FILE));
  assert.match(tagged, /^<http:\/\/127\.0\.0\.1:\d+\/vault\/head\.json> \((<[^>]+>)\)$/);
  assert.equal(tagged.includes(token), true);
  assert.ok(!JSON.stringify(held.lock).includes(token));
  assert.ok(!JSON.stringify(held.result ?? {}).includes(token));
  const result = await writeUnderLock(dav, FILE, Buffer.from('head-two'), {
    lock: held.lock,
    expectedDigest: sha256Hex(Buffer.from('head-one')),
    resourceUrl: dav.urlFor(FILE),
  });
  assert.equal(result.status, 'applied');
  assert.ok(JSON.stringify(result).includes(sha256Hex(Buffer.from('head-two'))));
  assert.ok(!JSON.stringify(result).includes(token));
  const put = quickly(server, 'PUT').at(-1);
  assert.equal(put.headers.if, tagged);
  assert.equal(JSON.stringify(result).includes(token), false);
  await releaseLock(held.lock);
});

test('creates only through If-None-Match and verifies rejected creates', async (t) => {
  const { server, dav } = await setup(t);
  const first = await createIfAbsent(dav, `${BASE}revision.seal`, Buffer.from('revision-a'));
  assert.equal(first.status, 'created');
  const duplicate = await createIfAbsent(dav, `${BASE}revision.seal`, Buffer.from('revision-b'));
  assert.equal(duplicate.status, 'collision');
  assert.deepEqual(server.read(`${BASE}revision.seal`), Buffer.from('revision-a'));
  const same = await createIfAbsent(dav, `${BASE}revision.seal`, Buffer.from('revision-a'));
  assert.equal(same.status, 'exists');
});

test('verifies an ambiguous create by reading the representation back', async (t) => {
  const { server, dav } = await setup(t);
  let dropped = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!dropped && method === 'PUT' && path.endsWith('ambiguous.seal')) {
      dropped = true;
      return { dropAfter: true };
    }
    return null;
  };
  const result = await createIfAbsent(dav, `${BASE}ambiguous.seal`, Buffer.from('revision-a'));
  assert.equal(result.status, 'created');
  assert.equal(result.recovery, 'verified-after-ambiguous-create');
  assert.deepEqual(server.read(`${BASE}ambiguous.seal`), Buffer.from('revision-a'));
});

test('never uses If-Unmodified-Since and never locks creation paths', async (t) => {
  const { server, dav } = await setup(t);
  const capability = await probeLockWrites(dav, { probePrefix: BASE });
  assert.equal(capability.supported, true);
  assert.ok(server.requests.every((request) => request.headers['if-unmodified-since'] === undefined));
  const lockPaths = quickly(server, 'LOCK').map((request) => request.path);
  assert.ok(lockPaths.every((path) => ['-lock.dav','-missing.dav','-guard.dav'].some((suffix) => path.endsWith(suffix))));
  assert.equal(lockPaths.some((path) => path.endsWith('-create.dav')), false);
  assert.deepEqual(server.filePaths().sort(), [FILE]);
});

test('validates lock inputs without leaking sensitive values', async () => {
  assert.throws(() => davConditionalHeader({}), (error) => error instanceof DavLockError && error.code === 'LOCK_NOT_HELD');
  const dav = { request: async () => ({ status: 200 }) };
  await assert.rejects(
    readUnderLock(dav, '/x', { expectedDigest: 'short' }),
    (error) => error instanceof DavLockError && error.code === 'INVALID_DIGEST',
  );
  await assert.rejects(
    writeUnderLock(dav, '/x', Buffer.from('x'), { lock: {}, expectedDigest: 'short' }),
    (error) => error instanceof DavLockError && error.code === 'INVALID_DIGEST',
  );
});
