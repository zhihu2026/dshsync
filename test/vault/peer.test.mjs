import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import {
  createWebDavTransport,
  createVaultStore,
} from '../../src/vault/webdav.mjs';
import {
  createDeviceIdentity,
  createPeerRegistry,
  derivePeerAuthKey,
  PEER_FORMAT,
  PeerError,
} from '../../src/vault/peer.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'peer passphrase 7f2c';
const VAULT_A = 'vault-a';
const VAULT_B = 'vault-b';

function peerMac(record, passphrase, vaultId) {
  const salt = createHash('sha256').update(`dshsync.peer-auth.v1\u0000${vaultId}`).digest();
  const key = pbkdf2Sync(passphrase, salt, 600000, 32, 'sha256');
  return createHmac('sha256', key)
    .update(JSON.stringify([
      record.format,
      record.vaultId,
      record.deviceId,
      record.version,
      record.dshVersion,
      record.updatedAt,
      record.displayName,
    ]))
    .digest('hex');
}

function rawPeerRecord(record, passphrase, vaultId, macOverride = null) {
  return Buffer.from(JSON.stringify({
    ...record,
    auth: { algorithm: 'HMAC-SHA256', mac: macOverride ?? peerMac(record, passphrase, vaultId) },
  }), 'utf8');
}

function validRecord(deviceId, version = 1, vaultId = VAULT_A, displayName = null) {
  return {
    format: PEER_FORMAT,
    vaultId,
    deviceId,
    version,
    dshVersion: '1.2.3',
    updatedAt: '2026-02-03T04:05:06.000Z',
    displayName,
  };
}

async function setup(t, options = {}) {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const vaultId = options.vaultId ?? VAULT_A;
  const store = createVaultStore({ transport, vaultId, deviceId: options.deviceId ?? 'device-local-a' });
  return { server, transport, store, vaultId };
}

test('registers an authenticated peer record and keeps it out of snapshot metadata', async (t) => {
  const { server, store } = await setup(t);
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: ['device-local-a', 'device-local-b'],
  });
  const identity = createDeviceIdentity({ deviceId: 'device-local-a' });

  const result = await registry.register({ identity, displayName: 'Studio Mac', dshVersion: '1.2.3' });
  assert.equal(result.status, 'applied');
  assert.equal(result.record.format, PEER_FORMAT);
  assert.equal(result.record.vaultId, VAULT_A);
  assert.equal(result.record.deviceId, 'device-local-a');
  assert.equal(result.record.version, 1);
  assert.equal(result.record.displayName, 'Studio Mac');
  assert.deepEqual(Object.keys(result.record), [
    'format',
    'vaultId',
    'deviceId',
    'version',
    'dshVersion',
    'updatedAt',
    'displayName',
    'auth',
  ]);
  assert.deepEqual(Object.keys(result.record.auth), ['algorithm', 'mac']);
  assert.equal(result.record.auth.algorithm, 'HMAC-SHA256');
  assert.equal(result.record.auth.mac, peerMac(result.record, PASSPHRASE, VAULT_A));

  const peerPath = `/dshsync/v1/${VAULT_A}/peers/device-local-a.json`;
  assert.ok(server.read(peerPath));
  assert.equal(server.read(`/dshsync/v1/${VAULT_A}/snapshots/head.json`), null);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/snapshots/')), []);

  const listed = await registry.list();
  assert.equal(listed.rejected.length, 0);
  assert.equal(listed.records.length, 1);
  assert.deepEqual(listed.records[0].record, result.record);
  assert.equal(listed.records[0].trusted, true);
  assert.equal(listed.records[0].etag, result.etag);

  server.requests.length = 0;
  await registry.list();
  assert.equal(await registry.getVersionFloor(), 1);
  const mutations = server.requests.filter((entry) => ['PUT', 'DELETE', 'MKCOL', 'POST'].includes(entry.method));
  assert.deepEqual(mutations, [], 'peer reads must stay read-only');
});

test('registration requires a paired local device ID', async (t) => {
  const { server, store } = await setup(t);
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: ['device-local-b'],
  });

  await assert.rejects(
    registry.register({ identity: createDeviceIdentity({ deviceId: 'device-local-a' }), dshVersion: '1.2.3' }),
    (error) => error instanceof PeerError && error.code === 'PEER_NOT_PAIRED',
  );
  assert.deepEqual(server.filePaths(), []);
});

test('peer records are bound to the vault ID and passphrase', async (t) => {
  const { server, store } = await setup(t);
  const registryA = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: ['device-local-a'],
  });
  await registryA.register({ identity: createDeviceIdentity({ deviceId: 'device-local-a' }), dshVersion: '1.2.3' });
  const peerBytes = server.read(`/dshsync/v1/${VAULT_A}/peers/device-local-a.json`);

  server.seedFile(`/dshsync/v1/${VAULT_B}/peers/device-local-a.json`, peerBytes);
  const transport = createWebDavTransport({ baseUrl: server.url });
  const storeB = createVaultStore({ transport, vaultId: VAULT_B, deviceId: 'device-local-a' });
  const registryB = createPeerRegistry({
    store: storeB,
    passphrase: PASSPHRASE,
    pairedDeviceIds: ['device-local-a'],
  });
  const listedB = await registryB.list();
  assert.deepEqual(listedB.records, []);
  assert.deepEqual(listedB.rejected, [{ deviceId: 'device-local-a', reason: 'vault-id-mismatch' }]);
  assert.equal(await registryB.getVersionFloor(), 0);

  const wrongPassphrase = createPeerRegistry({
    store,
    passphrase: 'wrong peer passphrase',
    pairedDeviceIds: ['device-local-a'],
  });
  const listedWrong = await wrongPassphrase.list();
  assert.deepEqual(listedWrong.records, []);
  assert.equal(listedWrong.rejected[0].reason, 'invalid-mac');
  assert.equal(await wrongPassphrase.getVersionFloor(), 0);
  assert.deepEqual(server.read(`/dshsync/v1/${VAULT_B}/peers/device-local-a.json`), peerBytes);
});

test('a structurally valid self-signed-looking record without the vault MAC is rejected', async (t) => {
  const { server, store } = await setup(t);
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: ['device-local-a', 'device-local-c'],
  });

  const badMac = rawPeerRecord(validRecord('device-local-c', 99), PASSPHRASE, VAULT_A, '00'.repeat(32));
  server.seedFile(`/dshsync/v1/${VAULT_A}/peers/device-local-c.json`, badMac);
  const listed = await registry.list();
  assert.deepEqual(listed.records, []);
  assert.deepEqual(listed.rejected, [{ deviceId: 'device-local-c', reason: 'invalid-mac' }]);
  assert.equal(await registry.getVersionFloor(), 0);

  const selfSigned = Buffer.from(JSON.stringify({
    ...validRecord('device-local-c', 99),
    publicKey: 'ed25519-public-key-lookalike',
    signature: 'self-signature-lookalike',
    auth: { algorithm: 'Ed25519', mac: 'ff'.repeat(64) },
  }), 'utf8');
  server.seedFile(`/dshsync/v1/${VAULT_A}/peers/device-local-c.json`, selfSigned);
  const rejected = await registry.list();
  assert.deepEqual(rejected.records, []);
  assert.equal(rejected.rejected[0].reason, 'invalid-record');
  assert.equal(await registry.getVersionFloor(), 0);
});

test('only authenticated, vault-bound, paired device records raise the version floor', async (t) => {
  const { server, store, transport } = await setup(t);
  const paired = ['device-local-a', 'device-local-b'];
  const registryA = createPeerRegistry({ store, passphrase: PASSPHRASE, pairedDeviceIds: paired });
  const storeB = createVaultStore({ transport, vaultId: VAULT_A, deviceId: 'device-local-b' });
  const registryB = createPeerRegistry({ store: storeB, passphrase: PASSPHRASE, pairedDeviceIds: paired });

  await registryA.register({ identity: createDeviceIdentity({ deviceId: 'device-local-a' }), version: 2, dshVersion: '1.2.3' });
  await registryB.register({ identity: createDeviceIdentity({ deviceId: 'device-local-b' }), version: 5, dshVersion: '1.2.3' });
  assert.equal(await registryA.getVersionFloor(), 5);

  server.seedFile(
    `/dshsync/v1/${VAULT_A}/peers/device-local-c.json`,
    rawPeerRecord(validRecord('device-local-c', 99), PASSPHRASE, VAULT_A),
  );
  const withUnpaired = await registryA.list();
  const unpaired = withUnpaired.records.find((entry) => entry.record.deviceId === 'device-local-c');
  assert.equal(unpaired.trusted, false);
  assert.equal(await registryA.getVersionFloor(), 5);

  server.seedFile(
    `/dshsync/v1/${VAULT_A}/peers/device-local-d.json`,
    rawPeerRecord(validRecord('device-local-d', 1000), PASSPHRASE, VAULT_A, '00'.repeat(32)),
  );
  const withForged = await registryA.list();
  assert.deepEqual(withForged.rejected, [{ deviceId: 'device-local-d', reason: 'invalid-mac' }]);
  assert.equal(await registryA.getVersionFloor(), 5);

  await registryA.register({ identity: createDeviceIdentity({ deviceId: 'device-local-a' }), version: 3, dshVersion: '1.2.3' });
  assert.equal(await registryA.getVersionFloor(), 5);
});

test('peer updates are conditional and stale writes conflict', async (t) => {
  const { server, store } = await setup(t);
  const registry = createPeerRegistry({
    store,
    passphrase: PASSPHRASE,
    pairedDeviceIds: ['device-local-a'],
  });
  const identity = createDeviceIdentity({ deviceId: 'device-local-a' });

  await registry.register({ identity, displayName: 'First name', version: 1, dshVersion: '1.2.3' });
  const updated = await registry.register({ identity, displayName: 'Second name', version: 2, dshVersion: '1.2.3' });
  assert.equal(updated.status, 'applied');
  assert.equal(updated.record.version, 2);
  assert.equal(updated.record.displayName, 'Second name');

  const peerPath = `/dshsync/v1/${VAULT_A}/peers/device-local-a.json`;
  const currentBytes = server.read(peerPath);
  const stale = await store.putPeer('device-local-a', currentBytes, { ifMatch: '"stale"' });
  assert.equal(stale.status, 'conflict');
  assert.deepEqual(server.read(peerPath), currentBytes);

  const tampered = Buffer.from('{not a peer record', 'utf8');
  server.seedFile(peerPath, tampered);
  await assert.rejects(
    registry.register({ identity, displayName: 'Blocked', version: 3, dshVersion: '1.2.3' }),
    (error) => error instanceof PeerError && error.code === 'PEER_RECORD_UNTRUSTED',
  );
  assert.deepEqual(server.read(peerPath), tampered);
});

test('device identities are stable and validated without generating key material', async () => {
  const generated = createDeviceIdentity();
  assert.match(generated.deviceId, /^dev-[0-9a-f]{32}$/);
  assert.notEqual(createDeviceIdentity().deviceId, generated.deviceId);

  const stable = createDeviceIdentity({ deviceId: 'dev-stable-001' });
  assert.deepEqual(stable, { deviceId: 'dev-stable-001' });
  assert.throws(
    () => createDeviceIdentity({ deviceId: '../device' }),
    (error) => error instanceof PeerError && error.code === 'INVALID_DEVICE_ID',
  );
});

test('derived peer auth keys are domain-separated by vault ID', () => {
  const keyA = derivePeerAuthKey(PASSPHRASE, VAULT_A);
  const keyB = derivePeerAuthKey(PASSPHRASE, VAULT_B);
  assert.equal(keyA.length, 32);
  assert.ok(!keyA.equals(keyB));
});
