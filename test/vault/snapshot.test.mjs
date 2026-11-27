import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createWebDavTransport,
  createVaultStore,
  createZip,
  inspectSealHeader,
  publishSnapshot,
  readSnapshot,
  unseal,
  ZipError,
  SealError,
  VaultError,
} from '../../src/vault/index.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'snapshot passphrase 5d90';
const VAULT_ID = 'vault-a';
const BASE = `/dshsync/v1/${VAULT_ID}`;

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function setup(t) {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-local-a' });
  return { server, store };
}

function expectedEntries() {
  return [
    { path: 'plugins/alpha/plugin.json', data: Buffer.from('{"name":"alpha"}'), mode: 0o644 },
    { path: 'plugins/alpha/run.sh', data: Buffer.from('#!/bin/sh\necho alpha\n'), mode: 0o755 },
    { path: 'plugins/alpha/说明.txt', data: Buffer.from('中文内容\n'), mode: 0o600 },
    { path: 'plugins/alpha/empty', data: Buffer.alloc(0), mode: 0o644 },
  ];
}

function assertEntries(entries) {
  const wanted = expectedEntries();
  assert.deepEqual(entries.map((entry) => entry.path), wanted.map((entry) => entry.path));
  for (let index = 0; index < wanted.length; index += 1) {
    assert.deepEqual(entries[index].data, wanted[index].data);
    assert.equal(entries[index].mode & 0o777, wanted[index].mode);
  }
  assert.equal(entries[1].executable, true);
  assert.equal(entries[0].executable, false);
}

test('publishes a sealed ZIP snapshot and opens it from the remote revision', async (t) => {
  const { server, store } = await setup(t);
  const result = await publishSnapshot(store, {
    entries: expectedEntries(),
    passphrase: PASSPHRASE,
    deviceId: 'device-local-a',
  });
  assert.equal(result.status, 'applied');

  const remote = server.read(`${BASE}/snapshots/revisions/${result.revisionId}.seal`);
  assert.equal(remote.subarray(0, 8).toString('ascii'), 'DSHSEAL1');
  const header = inspectSealHeader(remote);
  assert.equal(header.kdf, 'PBKDF2-SHA256');
  assert.equal(header.iterations, 600000);
  assert.equal(header.cipher, 'AES-256-GCM');

  const opened = await readSnapshot(store, {
    revisionId: result.revisionId,
    passphrase: PASSPHRASE,
  });
  assertEntries(opened.entries);
  assert.equal(opened.revisionId, result.revisionId);
  assert.equal(opened.envelopeBytes, remote.length);
});

test('opens older remote revisions after newer snapshots are published', async (t) => {
  const { server, store } = await setup(t);
  const first = await publishSnapshot(store, {
    entries: [{ path: 'plugins/one.txt', data: Buffer.from('one') }],
    passphrase: PASSPHRASE,
    deviceId: 'device-local-a',
  });
  const second = await publishSnapshot(store, {
    entries: [{ path: 'plugins/two.txt', data: Buffer.from('two') }],
    passphrase: PASSPHRASE,
    deviceId: 'device-local-a',
  });
  assert.equal(second.head.parent, first.revisionId);
  assert.notEqual(first.revisionId, second.revisionId);
  assert.equal(server.filePaths().filter((path) => path.includes('/revisions/')).length, 2);

  const old = await readSnapshot(store, { revisionId: first.revisionId, passphrase: PASSPHRASE });
  assert.deepEqual(old.entries.map((entry) => entry.path), ['plugins/one.txt']);
  assert.equal(old.entries[0].data.toString('utf8'), 'one');

  const latest = await readSnapshot(store, { revisionId: second.revisionId, passphrase: PASSPHRASE });
  assert.deepEqual(latest.entries.map((entry) => entry.path), ['plugins/two.txt']);
});

test('rejects a wrong passphrase without changing the head', async (t) => {
  const { server, store } = await setup(t);
  const result = await publishSnapshot(store, {
    entries: expectedEntries(),
    passphrase: PASSPHRASE,
    deviceId: 'device-local-a',
  });
  const headBefore = server.read(`${BASE}/snapshots/head.json`);

  await assert.rejects(
    readSnapshot(store, { revisionId: result.revisionId, passphrase: 'wrong snapshot passphrase' }),
    (error) => error instanceof SealError && error.code === 'AUTH_FAILED',
  );
  assert.deepEqual(server.read(`${BASE}/snapshots/head.json`), headBefore);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/quarantine/')), []);
});

test('keeps package paths and source content out of remote metadata', async (t) => {
  const { server, store } = await setup(t);
  const marker = 'SOURCE_MARKER_9c1e42';
  const secretPath = 'plugins/private-source/alpha.json';
  const entries = [
    { path: secretPath, data: Buffer.from(`{"secret":"${marker}"}`), mode: 0o644 },
  ];
  const result = await publishSnapshot(store, {
    entries,
    passphrase: PASSPHRASE,
    deviceId: 'device-local-a',
  });

  const headBytes = server.read(`${BASE}/snapshots/head.json`);
  const historyBytes = server.read(`${BASE}/snapshots/history/${sha256(headBytes)}.json`);
  const revisionBytes = server.read(`${BASE}/snapshots/revisions/${result.revisionId}.seal`);
  for (const [label, bytes] of [['head', headBytes], ['history', historyBytes], ['revision', revisionBytes]]) {
    assert.ok(!bytes.toString('utf8').includes(marker), `${label} leaked source content`);
    assert.ok(!bytes.toString('utf8').includes(secretPath), `${label} leaked a package path`);
    assert.ok(!bytes.toString('utf8').includes(PASSPHRASE), `${label} leaked the passphrase`);
  }

  const plainZip = createZip(entries);
  assert.ok(plainZip.toString('utf8').includes(marker));
  assert.equal(plainZip.toString('utf8').includes(secretPath), true);

  const unsealedZip = unseal(revisionBytes, PASSPHRASE);
  assert.equal(unsealedZip.subarray(0, 4).toString('binary'), 'PK\u0003\u0004');
  assert.ok(unsealedZip.toString('utf8').includes(marker));
  assert.notEqual(sha256(revisionBytes), sha256(plainZip));
  assert.deepEqual(Object.keys(JSON.parse(headBytes.toString('utf8'))), [
    'format',
    'generation',
    'revision',
    'parent',
    'deviceId',
    'createdAt',
  ]);
});

test('applies the ZIP entry allowlist when opening a snapshot', async (t) => {
  const { store } = await setup(t);
  const result = await publishSnapshot(store, {
    entries: [
      { path: 'plugins/allowed.txt', data: Buffer.from('allowed') },
      { path: 'settings/private.txt', data: Buffer.from('private') },
    ],
    passphrase: PASSPHRASE,
    deviceId: 'device-local-a',
  });

  await assert.rejects(
    readSnapshot(store, {
      revisionId: result.revisionId,
      passphrase: PASSPHRASE,
      zipOptions: { allowPathPrefixes: ['plugins/'] },
    }),
    (error) => error instanceof ZipError && error.code === 'ENTRY_NOT_ALLOWED',
  );

  const opened = await readSnapshot(store, { revisionId: result.revisionId, passphrase: PASSPHRASE });
  assert.deepEqual(opened.entries.map((entry) => entry.path), ['plugins/allowed.txt', 'settings/private.txt']);
});

test('detects tampered remote sealed bytes before opening', async (t) => {
  const { server, store } = await setup(t);
  const result = await publishSnapshot(store, {
    entries: expectedEntries(),
    passphrase: PASSPHRASE,
    deviceId: 'device-local-a',
  });
  const path = `${BASE}/snapshots/revisions/${result.revisionId}.seal`;
  const original = server.read(path);
  server.seedFile(path, Buffer.from('tampered but same path'));
  const headBefore = server.read(`${BASE}/snapshots/head.json`);

  await assert.rejects(
    readSnapshot(store, { revisionId: result.revisionId, passphrase: PASSPHRASE }),
    (error) => error instanceof VaultError && error.code === 'REVISION_INTEGRITY',
  );
  assert.deepEqual(server.read(`${BASE}/snapshots/head.json`), headBefore);
  assert.notDeepEqual(server.read(path), original);
});

test('publishes and opens an empty snapshot', async (t) => {
  const { store } = await setup(t);
  const result = await publishSnapshot(store, {
    entries: [],
    passphrase: PASSPHRASE,
    deviceId: 'device-local-a',
  });
  const opened = await readSnapshot(store, { revisionId: result.revisionId, passphrase: PASSPHRASE });
  assert.deepEqual(opened.entries, []);
});

test('rejects invalid snapshot inputs without remote writes', async (t) => {
  const { server, store } = await setup(t);
  await assert.rejects(
    publishSnapshot(store, {
      entries: [{ path: '../escape.txt', data: Buffer.from('x') }],
      passphrase: PASSPHRASE,
      deviceId: 'device-local-a',
    }),
    (error) => error instanceof ZipError && error.code === 'INVALID_PATH',
  );
  await assert.rejects(
    publishSnapshot(store, {
      entries: [{ path: 'plugins/a.txt', data: Buffer.from('x') }],
      passphrase: '',
      deviceId: 'device-local-a',
    }),
    (error) => error instanceof SealError && error.code === 'BAD_PASSPHRASE',
  );
  assert.deepEqual(server.filePaths(), []);
});
