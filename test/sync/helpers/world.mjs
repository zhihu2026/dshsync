import { createHash } from 'node:crypto';
import { startLoopbackDav } from './loopback-dav.mjs';
import { startLockDav } from '../../vault/helpers/lock-dav.mjs';
import { createWebDavTransport, createVaultStore, createPeerRegistry, packSnapshot, unpackSnapshot } from '../../../src/vault/index.mjs';
import {
  buildPlan,
  stateDigest,
  createUndoRecord,
  undoPlan,
  versionIdentity,
  compareDshVersions,
  sameItem,
  itemCategory,
  digestOf,
} from '../../../src/plan/index.mjs';
import { snapshotEntries, snapshotFromEntries, SNAPSHOT_SCHEMA } from '../../../src/snapshot/index.mjs';
import { createSnapshotDocumentCodec } from '../../../src/sync/documents.mjs';
import { createSyncEngine } from '../../../src/sync/engine.mjs';
import { createInitialState, createMemoryStateStore } from '../../../src/sync/state.mjs';
import { createFakeDesktop } from './fake-desktop.mjs';

export const PLAN_PORT = {
  buildPlan,
  stateDigest,
  createUndoRecord,
  undoPlan,
  versionIdentity,
  compareDshVersions,
  sameItem,
  itemCategory,
  digestOf,
};

export const SNAPSHOT_PORT = { pack: packSnapshot, unpack: unpackSnapshot };

export const DOCUMENTS_PORT = createSnapshotDocumentCodec({
  snapshotEntries,
  snapshotFromEntries,
  schema: SNAPSHOT_SCHEMA,
});

export const SYNC_MODULES = { PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT };

export const DEVICE_A = 'device-alpha';
export const DEVICE_B = 'device-beta';

export function fixedClock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
}

export async function setupWorld(t, options = {}) {
  // The transport contract under test: the loopback server speaks the strong
  // ETag contract, the Vault's own lock server the DAV lock contract.
  const serverOptions = options.serverOptions ?? {};
  const server = serverOptions.lockDav === true
    ? await startLockDav(serverOptions)
    : await startLoopbackDav(serverOptions);
  t.after(() => server.close());
  const passphrase = options.passphrase ?? 'correct horse battery staple 9f3a';
  const vaultId = options.vaultId ?? 'vault-sync-a';
  const versionA = options.versionA ?? '0.2.2-rc.5';
  const versionB = options.versionB ?? versionA;
  const paired = [DEVICE_A, DEVICE_B];
  const transport = createWebDavTransport({ baseUrl: server.url });

  const stores = {
    [DEVICE_A]: createVaultStore({ transport, vaultId, deviceId: DEVICE_A }),
    [DEVICE_B]: createVaultStore({ transport, vaultId, deviceId: DEVICE_B }),
  };
  const peerRegistries = {};
  for (const deviceId of paired) {
    peerRegistries[deviceId] = createPeerRegistry({ store: stores[deviceId], passphrase, pairedDeviceIds: paired });
  }
  const versions = { [DEVICE_A]: versionA, [DEVICE_B]: versionB };
  for (const deviceId of paired) {
    await peerRegistries[deviceId].register({
      identity: { deviceId },
      version: 1,
      dshVersion: versions[deviceId],
      displayName: deviceId === DEVICE_A ? 'Alpha' : 'Beta',
    });
  }

  const desktops = {
    [DEVICE_A]: options.desktopA ?? createFakeDesktop({ dshVersion: versionA, profile: 'alpha' }),
    [DEVICE_B]: options.desktopB ?? createFakeDesktop({ dshVersion: versionB, profile: 'beta' }),
  };
  const clock = fixedClock();
  const states = {};
  const engines = {};

  function makeState(deviceId) {
    const initial = createInitialState({ deviceId });
    initial.vaultId = vaultId;
    initial.pairedDeviceIds = paired;
    initial.settings = {
      mode: options.mode ?? 'follow-server',
      follow: true,
      intervalMinutes: 3,
      categories: ['plugin', 'instruction', 'skill'],
    };
    return createMemoryStateStore(initial);
  }

  function makeEngine(deviceId, dshVersion) {
    return createSyncEngine({
      plan: PLAN_PORT,
      store: stores[deviceId],
      peers: peerRegistries[deviceId],
      snapshots: SNAPSHOT_PORT,
      documents: DOCUMENTS_PORT,
      desktop: desktops[deviceId],
      stateStore: states[deviceId],
      deviceId,
      vaultId,
      dshVersion,
      passphraseProvider: options.passphraseProvider
        ? () => options.passphraseProvider(deviceId)
        : async () => passphrase,
      peerRecordVersion: 1,
      now: clock,
    });
  }

  for (const deviceId of paired) {
    states[deviceId] = makeState(deviceId);
    engines[deviceId] = makeEngine(deviceId, versions[deviceId]);
  }

  function rebuildEngine(deviceId, dshVersion) {
    if (typeof desktops[deviceId].setDshVersion === 'function') desktops[deviceId].setDshVersion(dshVersion);
    engines[deviceId] = makeEngine(deviceId, dshVersion);
    return engines[deviceId];
  }

  async function registerVersion(deviceId, dshVersion, recordVersion = 2) {
    versions[deviceId] = dshVersion;
    await peerRegistries[deviceId].register({
      identity: { deviceId },
      version: recordVersion,
      dshVersion,
      displayName: deviceId === DEVICE_A ? 'Alpha' : 'Beta',
    });
  }

  function requestCounts(methods) {
    return server.requests.filter((entry) => methods.includes(entry.method)).length;
  }

  async function publishDirect({ deviceId = DEVICE_A, items, blobs = new Map(), source = null }) {
    const entries = await DOCUMENTS_PORT.encode({
      items,
      previous: null,
      source: source ?? { kind: 'dsh-desktop', dshVersion: versions[deviceId], os: 'test', profile: 'seed' },
      readBlob: async (ref) => {
        const digest = typeof ref === 'string' && ref.startsWith('blob:') ? ref.slice('blob:'.length) : ref;
        const bytes = blobs.get(digest);
        if (!bytes) throw new Error(`missing seed blob ${digest}`);
        return bytes;
      },
    });
    const sealed = packSnapshot(entries, passphrase);
    return stores[deviceId].publish({ sealedBytes: sealed, deviceId });
  }

  async function readRemoteItems(deviceId = DEVICE_A) {
    const head = await stores[deviceId].readHead();
    if (!head.head) return null;
    const revision = await stores[deviceId].readRevision(head.head.revision);
    const document = await DOCUMENTS_PORT.decode(unpackSnapshot(revision.bytes, passphrase));
    return { head: head.head, etag: head.etag, items: document.items, snapshot: document.snapshot };
  }

  function peerPath(deviceId) {
    return `/dshsync/v1/${vaultId}/peers/${deviceId}.json`;
  }

  async function removePeerRecord(deviceId) {
    server.files.delete(peerPath(deviceId));
  }

  async function tamperPeerRecord(deviceId) {
    const raw = server.read(peerPath(deviceId));
    if (!raw) throw new Error(`no peer record for ${deviceId}`);
    const record = JSON.parse(raw.toString('utf8'));
    record.auth = { ...record.auth, mac: '0'.repeat(64) };
    server.seedFile(peerPath(deviceId), Buffer.from(JSON.stringify(record)));
  }

  return {
    server,
    transport,
    vaultId,
    passphrase,
    paired,
    stores,
    peerRegistries,
    desktops,
    states,
    engines,
    versions,
    registerVersion,
    rebuildEngine,
    requestCounts,
    publishDirect,
    readRemoteItems,
    peerPath,
    removePeerRecord,
    tamperPeerRecord,
    clock,
    stateOf: async (deviceId) => states[deviceId].snapshot(),
  };
}

export function digestOfBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
