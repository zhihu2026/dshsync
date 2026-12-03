import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createVaultStore, createWebDavTransport, seal, unseal } from '../../src/vault/index.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';
import { startLockDav } from './helpers/lock-dav.mjs';

const vaultId = 'vault-v2-fixture';
const passphrase = 'isolated v2 vault fixture passphrase';
const fixedPath = '/dshsync.seal';
const alpha = 'device-aab';
const beta = 'device-bba';

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function archive(payload, { deviceId = alpha, parentRevision = null, space = vaultId } = {}) {
  return seal(Buffer.from(JSON.stringify({
    publication: { vaultId: space, deviceId, parentRevision }, payload,
  })), passphrase);
}

function inspectPublication(bytes) {
  return JSON.parse(unseal(bytes, passphrase)).publication;
}

function latest(transport, deviceId = alpha, options = {}) {
  return createVaultStore({ transport, deviceId, vaultId, formatVersion: 2, inspectPublication, ...options });
}

async function setup(t, strategy = 'etag') {
  const server = await (strategy === 'lock' ? startLockDav() : startLoopbackDav());
  t.after(() => server.close());
  return { server, transport: createWebDavTransport({ baseUrl: server.url }) };
}

async function listed(transport) {
  const response = await transport.propfind('/', '1');
  assert.equal(response.status, 207);
  return [...response.bytes.toString('utf8').matchAll(/<D:href>([^<]+)<\/D:href>/g)]
    .map(([, href]) => href).sort();
}

function writes(server, method = 'PUT') {
  return server.requests.filter((request) => request.method === method && request.path === fixedPath);
}

function raceTransport(transport) {
  const compete = Promise.withResolvers();
  let count = 0;
  async function pause(path) {
    if (path !== fixedPath || count >= 2) return;
    count += 1;
    if (count === 2) compete.resolve();
    await compete.promise;
  }
  return {
    ...transport,
    async put(path, ...args) {
      await pause(path);
      return transport.put(path, ...args);
    },
    async request(method, path, ...args) {
      if (method === 'PUT') await pause(path);
      return transport.request(method, path, ...args);
    },
  };
}

test('v2 connects read-only to the selected collection and exposes a fixed file name', async (t) => {
  const { server } = await setup(t);
  server.seedCollection('/My Backups/');
  const transport = createWebDavTransport({ baseUrl: new URL('/My%20Backups/', server.url).href });
  const store = latest(transport);
  assert.equal(store.singleFile, true);
  assert.equal(store.backupPath, 'dshsync.seal');
  assert.equal(store.namespace, 'dshsync.seal');
  await store.ensureNamespace();
  assert.equal((await store.readHead()).spaceState, 'empty');
  assert.equal((await store.verifyConnection()).namespaceReady, true);
  assert.ok(server.requests.every(({ method }) => ['GET', 'PROPFIND', 'OPTIONS'].includes(method)));
  assert.ok(server.requests.some(({ method, path }) => method === 'PROPFIND' && path === '/My Backups/'));
});

test('v2 derives a synthetic head from sealed bytes and authenticated publication metadata', async (t) => {
  const { server, transport } = await setup(t);
  const bytes = archive('other device', { deviceId: beta, parentRevision: 'a'.repeat(64) });
  server.seedFile(fixedPath, bytes);
  const store = latest(transport);
  const read = await store.readHead();
  assert.equal(read.spaceState, 'ready');
  assert.equal(read.head.revision, digest(bytes));
  assert.equal(read.head.generation, digest(bytes));
  assert.equal(read.head.parent, 'a'.repeat(64));
  assert.equal(read.head.deviceId, beta);
  assert.equal(read.head.formatVersion, 2);
  const gets = server.requests.filter(({ method, path }) => method === 'GET' && path === fixedPath).length;
  assert.deepEqual((await store.readRevision(read.head.revision)).bytes, bytes);
  assert.equal(server.requests.filter(({ method, path }) => method === 'GET' && path === fixedPath).length, gets);
  const newer = archive('newer', { parentRevision: read.head.revision });
  server.seedFile(fixedPath, newer);
  assert.equal((await store.readHead()).head.revision, digest(newer));
  await assert.rejects(store.readRevision(read.head.revision), { code: 'REVISION_NOT_FOUND' });
  assert.equal(typeof store.listHistory, 'undefined');
  assert.ok(server.requests.every(({ method }) => method === 'GET'));
});

test('v2 refuses to interpret or replace a file from another vault in the same folder', async (t) => {
  const { server, transport } = await setup(t);
  const other = archive('foreign vault', { space: 'other-vault' });
  server.seedFile(fixedPath, other);
  const store = latest(transport);
  await assert.rejects(store.readHead(), { code: 'VAULT_MISMATCH' });
  await assert.rejects(store.publish({ sealedBytes: archive('replacement'), expectedEtag: null }), { code: 'VAULT_MISMATCH' });
  assert.deepEqual(server.read(fixedPath), other);
  assert.deepEqual(writes(server), []);
});

test('v2 refuses a candidate with an unexpected device or parent', async (t) => {
  const { server, transport } = await setup(t);
  const store = latest(transport);
  const bytes = archive('first');
  assert.equal((await store.publish({ sealedBytes: bytes })).status, 'applied');
  const before = await store.readHead();
  server.requests.length = 0;
  await assert.rejects(store.publish({ sealedBytes: archive('other author', { deviceId: beta, parentRevision: digest(bytes) }), expectedEtag: before.token }), {
    code: 'INVALID_PUBLICATION',
  });
  await assert.rejects(store.publish({ sealedBytes: archive('wrong ancestry'), expectedEtag: before.token }), {
    code: 'INVALID_PUBLICATION',
  });
  assert.deepEqual(writes(server), []);
  assert.deepEqual(server.read(fixedPath), bytes);
});

test('an authentication failure never yields a replaceable corruption observation', async (t) => {
  const { server, transport } = await setup(t);
  const bytes = archive('sealed with the correct passphrase');
  server.seedFile(fixedPath, bytes);
  const wrong = 'another isolated vault sealing passphrase';
  const store = latest(transport, alpha, { inspectPublication: (value) => JSON.parse(unseal(value, wrong)).publication });
  await assert.rejects(store.readHead(), { code: 'AUTH_FAILED' });
  const repair = seal(Buffer.from(JSON.stringify({ publication: { vaultId, deviceId: alpha, parentRevision: digest(bytes) } })), wrong);
  await assert.rejects(store.repairHead({ sealedBytes: repair, expectedRevisionToken: `digest:${digest(bytes)}` }), { code: 'AUTH_FAILED' });
  assert.deepEqual(writes(server), []);
  assert.deepEqual(server.read(fixedPath), bytes);
});

test('v2 refuses first writes when an ETag server ignores the create condition during concurrency', async (t) => {
  const { server } = await setup(t);
  const inFlight = new Set();
  const transport = createWebDavTransport({ baseUrl: server.url, async fetchImpl(url, options) {
    const path = new URL(url).pathname;
    const headers = new Headers(options.headers);
    if (options.method !== 'PUT' || !path.startsWith('/.dshsync-probe-') || headers.get('if-none-match') !== '*') {
      return fetch(url, options);
    }
    if (inFlight.has(path)) headers.delete('if-none-match');
    inFlight.add(path);
    try {
      return await fetch(url, { ...options, headers });
    } finally {
      inFlight.delete(path);
    }
  } });
  const store = latest(transport, alpha, { writeStrategy: 'etag' });
  await assert.rejects(store.publish({ sealedBytes: archive('protected seed') }), { code: 'UNSUPPORTED_CONDITIONAL_WRITES' });
  assert.deepEqual(await listed(transport), ['/']);
  assert.deepEqual(writes(server), []);
});

test('v2 retries a lock qualification interrupted by a transient server error and clears its files', async (t) => {
  const { server, transport } = await setup(t, 'lock');
  let interrupted = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!interrupted && method === 'LOCK' && path.startsWith('/.dshsync-probe-')) {
      interrupted = true;
      return { status: 500 };
    }
    return null;
  };
  assert.equal((await latest(transport).qualifyWriteStrategy()).strategy, 'lock');
  assert.equal(interrupted, true);
  assert.deepEqual(await listed(transport), ['/']);
});

test('v2 cleans a temporary probe when the first UNLOCK fails after acquiring its lease', async (t) => {
  const { server, transport } = await setup(t, 'lock');
  let interrupted = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!interrupted && method === 'UNLOCK' && path.startsWith('/.dshsync-probe-')) {
      interrupted = true;
      return { status: 500 };
    }
    return null;
  };
  assert.equal((await latest(transport).qualifyWriteStrategy()).strategy, 'lock');
  assert.equal(interrupted, true);
  assert.deepEqual(await listed(transport), ['/']);
  assert.equal(server.locks.size, 0);
});

test('v2 reports a lock conflict if an update never acquired a lease or sent a PUT', async (t) => {
  const { server, transport } = await setup(t, 'lock');
  const store = latest(transport);
  const before = archive('previous archive');
  server.seedFile(fixedPath, before);
  assert.equal((await store.qualifyWriteStrategy()).strategy, 'lock');
  server.faults.onRequest = ({ method, path }) => method === 'LOCK' && path === fixedPath ? { status: 500 } : null;
  const result = await store.publish({ sealedBytes: archive('competing update', { parentRevision: digest(before) }), expectedEtag: `digest:${digest(before)}` });
  assert.equal(result.status, 'conflict');
  assert.equal(result.head.revision, digest(before));
  assert.deepEqual(writes(server), []);
  assert.deepEqual(server.read(fixedPath), before);
});

test('v2 guards a first conditional PUT when the DAV server can lock an absent path without creating it', { timeout: 10_000 }, async (t) => {
  const { server, transport } = await setup(t, 'lock');
  const competingLock = Promise.withResolvers();
  server.faults.onRequest = ({ method, path, headers }) => {
    if (method === 'LOCK' && headers.if === undefined && [...server.locks.values()].some((lock) => lock.path === path)) {
      if (path === fixedPath) competingLock.resolve();
      return { status: 423 };
    }
    return null;
  };
  const gated = {
    ...transport,
    async request(method, path, options) {
      const response = await transport.request(method, path, options);
      if (method === 'LOCK' && path === fixedPath && response.status === 200) await competingLock.promise;
      return response;
    },
  };
  const stores = [latest(gated), latest(gated, beta)];
  for (const store of stores) assert.equal((await store.qualifyWriteStrategy()).strategy, 'lock');
  const candidates = [archive('alpha'), archive('beta', { deviceId: beta })];
  const outcomes = await Promise.all(stores.map((store, index) => store.publish({ sealedBytes: candidates[index], expectedEtag: null })));
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), ['applied', 'conflict']);
  const events = server.requests.filter(({ method, path }) => path === fixedPath && ['LOCK', 'PUT', 'UNLOCK'].includes(method));
  assert.deepEqual(events.map(({ method }) => method), ['LOCK', 'LOCK', 'PUT', 'UNLOCK']);
  assert.equal(events[0].headers['if-match'], undefined);
  assert.equal(events[2].headers['if-none-match'], '*');
  assert.match(events[2].headers.if, /opaquelocktoken:/);
  assert.deepEqual(server.read(fixedPath), candidates[outcomes.findIndex(({ status }) => status === 'applied')]);
  assert.deepEqual(await listed(transport), ['/', '/dshsync.seal']);
});

for (const strategy of ['etag', 'lock']) {
  test(`v2 ${strategy} publishes repeatedly to one file and cleans qualification probes`, async (t) => {
    const { server, transport } = await setup(t, strategy);
    const elsewhere = Buffer.from('unmanaged bytes');
    server.seedFile('/unmanaged.txt', elsewhere);
    server.seedFile('/unmanaged-folder/nested.txt', elsewhere);
    await transport.mkcol('/unmanaged-folder/');
    const first = latest(transport);
    const second = latest(transport, beta);
    assert.equal((await first.qualifyWriteStrategy()).strategy, strategy);
    const existingPaths = await listed(transport);
    assert.ok(existingPaths.includes('/unmanaged.txt'));
    assert.ok(existingPaths.every((path) => ['/', '/unmanaged-folder/', '/unmanaged.txt'].includes(path)));
    const firstBytes = archive('first');
    const created = await first.publish({ sealedBytes: firstBytes, expectedEtag: null });
    assert.equal(created.status, 'applied');
    const seen = await second.readHead();
    const nextBytes = archive('second', { deviceId: beta, parentRevision: seen.head.revision });
    assert.equal((await second.publish({ sealedBytes: nextBytes, expectedEtag: seen.token })).status, 'applied');
    assert.deepEqual(server.read(fixedPath), nextBytes);
    const obsolete = archive('stale candidate', { parentRevision: created.revisionId });
    assert.equal((await first.publish({ sealedBytes: obsolete, expectedEtag: created.revisionToken })).status, 'conflict');
    assert.deepEqual(server.read(fixedPath), nextBytes);
    assert.deepEqual(server.read('/unmanaged.txt'), elsewhere);
    assert.deepEqual(server.read('/unmanaged-folder/nested.txt'), elsewhere);
    assert.deepEqual(await listed(transport), [...existingPaths, '/dshsync.seal'].sort());
    assert.deepEqual([...(server.collections ?? server.dirs)].sort(), ['/', '/unmanaged-folder/']);
    const [create, update] = writes(server);
    assert.equal(create.headers['if-none-match'], '*');
    assert.ok(strategy === 'etag' ? update.headers['if-match'] === seen.etag : typeof update.headers.if === 'string');
    assert.equal(writes(server).length, 2);
  });

  test(`v2 ${strategy} competing first publications use conditional PUT on the same path`, { timeout: 10_000 }, async (t) => {
    const { server, transport } = await setup(t, strategy);
    const gated = raceTransport(transport);
    const first = latest(gated);
    const second = latest(gated, beta);
    await first.qualifyWriteStrategy();
    await second.qualifyWriteStrategy();
    const candidates = [archive('alpha'), archive('beta', { deviceId: beta })];
    const outcomes = await Promise.all([first, second].map((store, index) => store.publish({ sealedBytes: candidates[index], expectedEtag: null })));
    assert.deepEqual(outcomes.map(({ status }) => status).sort(), ['applied', 'conflict']);
    const winner = outcomes.findIndex(({ status }) => status === 'applied');
    assert.deepEqual(server.read(fixedPath), candidates[winner]);
    assert.equal((await second.readHead()).head.revision, digest(candidates[winner]));
    assert.deepEqual(writes(server).map(({ headers }) => headers['if-none-match']), ['*', '*']);
    assert.deepEqual(await listed(transport), ['/', '/dshsync.seal']);
  });

  test(`v2 ${strategy} updates keep the winner when the file changes after the initial read`, async (t) => {
    const { server, transport } = await setup(t, strategy);
    const store = latest(transport);
    assert.equal((await store.qualifyWriteStrategy()).strategy, strategy);
    const before = archive('before');
    server.seedFile(fixedPath, before);
    const observed = await store.readHead();
    const winner = archive('other client updated first', { deviceId: beta, parentRevision: observed.head.revision });
    const candidate = archive('stale update', { parentRevision: observed.head.revision });
    const guardedMethod = strategy === 'etag' ? 'PUT' : 'LOCK';
    server.faults.onRequest = ({ method, path }) => {
      if (method === guardedMethod && path === fixedPath) {
        delete server.faults.onRequest;
        server.seedFile(fixedPath, winner);
      }
      return null;
    };

    const result = await store.publish({ sealedBytes: candidate, expectedEtag: observed.token });
    const current = await store.readHead();
    assert.equal(result.status, 'conflict');
    assert.equal(result.head?.revision, digest(winner));
    assert.equal(result.revisionToken, current.token);
    assert.equal(result.etag, current.etag);
    assert.deepEqual(server.read(fixedPath), winner);
    assert.equal(writes(server).length, strategy === 'etag' ? 1 : 0);
    assert.equal(writes(server, guardedMethod).length, 1);
  });

  test(`v2 ${strategy} reconciles a lost successful PUT receipt without preserving an extra remote revision`, async (t) => {
    const { server, transport } = await setup(t, strategy);
    const store = latest(transport);
    const first = await store.publish({ sealedBytes: archive('before') });
    const after = archive('after', { parentRevision: first.revisionId });
    server.faults.onRequest = ({ method, path }) => method === 'PUT' && path === fixedPath ? { dropAfter: true } : null;
    const written = await store.publish({ sealedBytes: after, expectedEtag: first.revisionToken });
    delete server.faults.onRequest;
    assert.equal(written.status, 'applied', JSON.stringify(written));
    assert.equal((await latest(transport).readHead()).head.revision, digest(after));
    assert.equal(writes(server).length, 2);
    assert.deepEqual(await listed(transport), ['/', '/dshsync.seal']);
  });

  test(`v2 ${strategy} requires the exact corrupted file digest for an explicit replacement`, async (t) => {
    const { server, transport } = await setup(t, strategy);
    const broken = Buffer.from('broken archive framing');
    server.seedFile(fixedPath, broken);
    const store = latest(transport);
    const observed = await store.readHead();
    assert.equal(observed.spaceState, 'invalid');
    assert.equal(observed.invalid.reason, 'invalid-envelope');
    assert.equal(observed.invalid.revisionToken, `digest:${digest(broken)}`);
    const repairedBytes = archive('verified replacement', { parentRevision: digest(broken) });
    await assert.rejects(store.publish({ sealedBytes: repairedBytes, expectedEtag: observed.token }), { code: 'INVALID_HEAD' });
    const changed = Buffer.from('different damaged bytes');
    server.seedFile(fixedPath, changed);
    assert.equal((await store.repairHead({ sealedBytes: repairedBytes, expectedRevisionToken: observed.token })).status, 'conflict');
    assert.deepEqual(server.read(fixedPath), changed);
    assert.deepEqual(writes(server), []);
    const newest = await store.readHead();
    const replacement = archive('confirmed rewrite', { parentRevision: digest(changed) });
    const repaired = await store.repairHead({ sealedBytes: replacement, expectedRevisionToken: newest.invalid.revisionToken });
    assert.equal(repaired.status, 'applied', JSON.stringify(repaired));
    assert.deepEqual(server.read(fixedPath), replacement);
    assert.deepEqual(await listed(transport), ['/', '/dshsync.seal']);
  });
}
