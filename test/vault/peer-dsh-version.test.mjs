import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import {
  createWebDavTransport,
  createVaultStore,
  createPeerRegistry,
  createDeviceIdentity,
  PEER_FORMAT,
  PeerError,
} from '../../src/vault/index.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

const PASSPHRASE = 'dsh version passphrase 2d8f';
const VAULT_ID = 'vault-a';
const DEVICE = 'device-local-a';

function canonicalMac(record, passphrase, vaultId) {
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

function rawRecord(record, mac = null) {
  return Buffer.from(JSON.stringify({
    ...record,
    auth: { algorithm: 'HMAC-SHA256', mac: mac ?? canonicalMac(record, PASSPHRASE, VAULT_ID) },
  }), 'utf8');
}

async function setup(t) {
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: DEVICE });
  const registry = createPeerRegistry({ store, passphrase: PASSPHRASE, pairedDeviceIds: [DEVICE] });
  return { server, store, registry };
}

test('peer registration requires and preserves an exact DSH SemVer', async (t) => {
  const { registry } = await setup(t);
  const result = await registry.register({
    identity: createDeviceIdentity({ deviceId: DEVICE }),
    dshVersion: '1.2.3-rc.1+build.5',
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.record.dshVersion, '1.2.3-rc.1+build.5');
  assert.equal(result.record.version, 1);

  const listed = await registry.list();
  assert.equal(listed.records[0].record.dshVersion, '1.2.3-rc.1+build.5');
});

test('peer registration rejects non-SemVer DSH versions', async (t) => {
  const { registry, server } = await setup(t);
  for (const dshVersion of ['1.2', 'v1.2.3', '01.2.3', '1.2.3-', '1.2.3-01', '1.2.3+', 'not-a-version']) {
    await assert.rejects(
      registry.register({
        identity: createDeviceIdentity({ deviceId: DEVICE }),
        dshVersion,
      }),
      (error) => error instanceof PeerError && error.code === 'INVALID_DSH_VERSION',
    );
  }
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/peers/')), []);
});

test('the peer MAC authenticates the exact dshVersion string', async (t) => {
  const { registry, server } = await setup(t);
  const registered = await registry.register({
    identity: createDeviceIdentity({ deviceId: DEVICE }),
    dshVersion: '1.2.3',
  });
  const peerPath = `/dshsync/v1/${VAULT_ID}/peers/${DEVICE}.json`;
  const tampered = JSON.parse(server.read(peerPath).toString('utf8'));
  tampered.dshVersion = '1.2.4';
  server.seedFile(peerPath, Buffer.from(JSON.stringify(tampered), 'utf8'));

  const listed = await registry.list();
  assert.deepEqual(listed.records, []);
  assert.deepEqual(listed.rejected, [{ deviceId: DEVICE, reason: 'invalid-mac' }]);
  assert.equal(registered.record.dshVersion, '1.2.3');
});

test('records missing dshVersion are rejected and never listed as DSH versions', async (t) => {
  const { registry, server } = await setup(t);
  const incomplete = {
    format: PEER_FORMAT,
    vaultId: VAULT_ID,
    deviceId: DEVICE,
    version: 7,
    updatedAt: '2026-01-02T03:04:05.000Z',
    displayName: null,
  };
  server.seedFile(
    `/dshsync/v1/${VAULT_ID}/peers/${DEVICE}.json`,
    rawRecord(incomplete),
  );

  const listed = await registry.list();
  assert.deepEqual(listed.records, []);
  assert.deepEqual(listed.rejected, [{ deviceId: DEVICE, reason: 'invalid-record' }]);
  assert.deepEqual(await registry.getDshVersions(), []);
});

test('getDshVersions returns exact versions for trusted paired records only', async (t) => {
  const { registry, server } = await setup(t);
  await registry.register({
    identity: createDeviceIdentity({ deviceId: DEVICE }),
    dshVersion: '2.0.0-beta.2+sha.abc',
  });
  server.seedFile(
    `/dshsync/v1/vault-a/peers/device-unpaired.json`,
    rawRecord({
      ...JSON.parse(server.read(`/dshsync/v1/${VAULT_ID}/peers/${DEVICE}.json`).toString('utf8')),
      deviceId: 'device-unpaired',
      dshVersion: '9.9.9',
      auth: undefined,
    }),
  );

  const versions = await registry.getDshVersions();
  assert.deepEqual(versions, [{ deviceId: DEVICE, dshVersion: '2.0.0-beta.2+sha.abc' }]);
});
