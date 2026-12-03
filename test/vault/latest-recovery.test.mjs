import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createVaultStore, createWebDavTransport, seal, unseal } from '../../src/vault/index.mjs';
import { startLockDav } from './helpers/lock-dav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const fixed = '/dshsync.seal';
const vaultId = 'fixture-latest-recovery';
const deviceId = 'device-seed';
const passphrase = 'fixture latest recovery passphrase';
const probePath = (path) => path.startsWith('/.dshsync-probe-');

function makeArchive(author = deviceId) {
  return seal(Buffer.from(JSON.stringify({ vaultId, deviceId: author, parentRevision: null })), passphrase);
}

function storeAt(server, { transport = createWebDavTransport({ baseUrl: server.url }), ...options } = {}) {
  return createVaultStore({ transport, vaultId, deviceId, formatVersion: 2, ...options,
    inspectPublication: bytes => JSON.parse(unseal(bytes, passphrase)),
  });
}

async function serverFor(t, create) {
  const server = await create();
  t.after(() => server.close());
  return server;
}

function runProbeInNextProcess(url, probeStateDir) {
  const module = new URL('../../src/vault/index.mjs', import.meta.url).href;
  const script = `
    import { createVaultStore, createWebDavTransport } from ${JSON.stringify(module)};
    const [baseUrl, probeStateDir, vaultId, deviceId] = process.argv.slice(1);
    const store = createVaultStore({ transport: createWebDavTransport({ baseUrl }), probeStateDir,
      formatVersion: 2, vaultId, deviceId, inspectPublication: () => { throw new Error('no archive read expected'); } });
    try { console.log((await store.qualifyWriteStrategy()).strategy); }
    catch (error) { console.log(error.code); }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, url, probeStateDir, vaultId, deviceId], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)));
  });
}

for (const definitive of [true, false]) {
  test(`lock seed with ${definitive ? 'a definite 412' : 'a lost PUT response'} preserves the right outcome after a dropped GET`, async (t) => {
    const server = await serverFor(t, startLockDav);
    const fixedRequests = [];
    let attempted = false;
    let putStatus = null;
    let failedRead = false;
    const transport = createWebDavTransport({
      baseUrl: server.url,
      async fetchImpl(url, init) {
        if (new URL(url).pathname !== fixed) return fetch(url, init);
        fixedRequests.push(init.method);
        if (init.method === 'GET' && attempted && !failedRead) {
          failedRead = true;
          throw new TypeError('fixture readback disconnected');
        }
        const response = await fetch(url, init);
        if (init.method === 'PUT') putStatus = response.status;
        return response;
      },
    });
    const store = storeAt(server, { writeStrategy: 'lock', transport });
    assert.equal((await store.qualifyWriteStrategy()).strategy, 'lock');
    const candidate = makeArchive();
    const competitor = makeArchive('device-winner');
    const winner = createHash('sha256').update(competitor).digest('hex');
    server.faults.onRequest = ({ method, path }) => {
      if (path !== fixed || method !== 'PUT') return null;
      attempted = true;
      server.seedFile(fixed, competitor);
      return definitive ? null : { dropBefore: true };
    };

    const result = await store.publish({ sealedBytes: candidate });
    assert.equal(failedRead, true);
    assert.equal(putStatus, definitive ? 412 : null);
    assert.equal(result.status, definitive ? 'conflict' : 'unknown', JSON.stringify(result));
    assert.equal(result.head?.revision, winner);
    assert.equal(result.head?.deviceId, 'device-winner');
    assert.equal(result.revisionToken, `digest:${winner}`);
    assert.equal(fixedRequests.filter(method => method === 'PUT').length, 1);
    assert.deepEqual(server.read(fixed), competitor);
  });
}

for (const strategy of ['etag', 'lock']) {
  test(`a restarted ${strategy} store retries the exact probes before creating another one`, async (t) => {
    const server = await serverFor(t, strategy === 'etag' ? startLoopbackDav : startLockDav);
    const probeStateDir = await mkdtemp(join(tmpdir(), 'dshsync-probe-retry-'));
    t.after(() => rm(probeStateDir, { recursive: true, force: true }));
    const oldPaths = new Set();
    const first = storeAt(server, { probeStateDir, writeStrategy: strategy });
    server.faults.onRequest = ({ method, path }) => {
      if (method === 'DELETE' && probePath(path)) {
        oldPaths.add(path);
        return { status: 503 };
      }
      return null;
    };
    await assert.rejects(first.publish({ sealedBytes: makeArchive() }), { code: 'PROBE_CLEANUP_FAILED' });
    assert.ok([...oldPaths].some(path => server.read(path) !== null));
    assert.equal(server.read(fixed), null);

    delete server.faults.onRequest;
    server.requests.length = 0;
    const thirdParty = `/.dshsync-probe-${randomUUID()}.probe`;
    const thirdPartyBytes = Buffer.from('unmanaged fixture');
    server.seedFile(thirdParty, thirdPartyBytes);
    assert.equal(await runProbeInNextProcess(server.url, probeStateDir), strategy);
    const cleanup = server.requests.filter(({ method, path }) => method === 'DELETE' && oldPaths.has(path));
    assert.ok(cleanup.length > 0, 'the next process must clean the recorded paths');
    const firstNewProbe = server.requests.findIndex(({ method, path }) => method === 'PUT' && probePath(path));
    const lastOldDelete = server.requests.findLastIndex(({ method, path }) => method === 'DELETE' && oldPaths.has(path));
    assert.ok(firstNewProbe > lastOldDelete, 'qualification starts after outstanding cleanup');
    for (const { headers } of cleanup) {
      if (strategy === 'etag') assert.match(headers['if-match'] ?? '', /^".+"$/);
      else assert.match(headers.if ?? '', /opaquelocktoken:/);
    }
    const restarted = storeAt(server, { probeStateDir, writeStrategy: strategy });
    assert.equal((await restarted.publish({ sealedBytes: makeArchive() })).status, 'applied');
    const listing = await createWebDavTransport({ baseUrl: server.url }).propfind('/', '1');
    const hrefs = [...listing.bytes.toString().matchAll(/<D:href>([^<]+)<\/D:href>/g)].map(([, path]) => path).sort();
    assert.deepEqual(hrefs, ['/', thirdParty, fixed].sort());
    assert.deepEqual(server.read(thirdParty), thirdPartyBytes);
    assert.ok(!server.requests.some(({ method, path }) => method === 'DELETE' && path === thirdParty));
  });
}

for (const [lockStatus, deleteStatus] of [[500, 500], [423, 503]]) {
  test(`probe cleanup recovers from LOCK ${lockStatus} followed by conditional DELETE ${deleteStatus}`, async (t) => {
    const server = await serverFor(t, startLockDav);
    const store = storeAt(server, { writeStrategy: 'lock' });
    const failed = [];
    let interruptedPath;
    server.faults.onRequest = ({ method, path, headers }) => {
      if (!probePath(path) || !path.endsWith('-create.dav')) return null;
      if (failed.length === 0 && method === 'LOCK' && headers['if-match'] === '*') {
        interruptedPath = path;
        failed.push('LOCK');
        return { status: lockStatus };
      }
      if (failed.length === 1 && method === 'DELETE' && path === interruptedPath && headers['if-match'] === undefined) {
        assert.ok(headers.if);
        failed.push('DELETE');
        return { status: deleteStatus };
      }
      return null;
    };
    const result = await store.publish({ sealedBytes: makeArchive() });
    assert.equal(result.status, 'applied');
    assert.deepEqual(failed, ['LOCK', 'DELETE']);
    const listing = await createWebDavTransport({ baseUrl: server.url }).propfind('/', '1');
    assert.equal(listing.status, 207);
    assert.deepEqual([...listing.bytes.toString().matchAll(/<D:href>([^<]+)<\/D:href>/g)].map(([, path]) => path), ['/', fixed]);
  });
}

test('cleanup finishes other owned probes and retains the one with sustained DELETE denial', async (t) => {
  const server = await serverFor(t, startLockDav);
  const probeStateDir = await mkdtemp(join(tmpdir(), 'dshsync-probe-denied-'));
  t.after(() => rm(probeStateDir, { recursive: true, force: true }));
  let denied;
  server.faults.onRequest = ({ method, path }) => {
    if (method !== 'DELETE' || !probePath(path) || !path.endsWith('-lock.dav')) return null;
    denied ??= path;
    return path === denied ? { status: 403 } : null;
  };
  await assert.rejects(storeAt(server, { probeStateDir, writeStrategy: 'lock' }).qualifyWriteStrategy(), { code: 'PROBE_CLEANUP_FAILED' });
  assert.ok(denied);
  assert.deepEqual([...server.files.keys()], [denied]);
  assert.equal(server.requests.filter(({ method, path }) => method === 'DELETE' && path === denied).length, 1);
  delete server.faults.onRequest;
  assert.equal(await runProbeInNextProcess(server.url, probeStateDir), 'lock');
  assert.deepEqual([...server.files.keys()], []);
});

test('cleanup never deletes a foreign representation that replaced a known probe', async (t) => {
  const server = await serverFor(t, startLoopbackDav);
  const probeStateDir = await mkdtemp(join(tmpdir(), 'dshsync-probe-ownership-'));
  t.after(() => rm(probeStateDir, { recursive: true, force: true }));
  let known;
  server.faults.onRequest = ({ method, path }) => {
    if (method === 'DELETE' && probePath(path)) {
      known = path;
      return { status: 503 };
    }
    return null;
  };
  await assert.rejects(storeAt(server, { probeStateDir }).qualifyWriteStrategy(), { code: 'PROBE_CLEANUP_FAILED' });
  assert.ok(server.read(known));
  const replacement = Buffer.from('third party placed a new file at the old path');
  server.seedFile(known, replacement);
  delete server.faults.onRequest;
  server.requests.length = 0;
  const result = await storeAt(server, { probeStateDir }).publish({ sealedBytes: makeArchive() });
  assert.equal(result.status, 'applied');
  assert.deepEqual(server.read(known), replacement);
  assert.ok(!server.requests.some(({ method, path }) => method === 'DELETE' && path === known));
});
