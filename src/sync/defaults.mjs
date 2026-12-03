import { sha256Hex } from './observation.mjs';

export const SYNC_FORMAT_VERSION = 2;
export { BACKUP_PATH as SYNC_BACKUP_PATH } from '../vault/latest-store.mjs';

export function publicationInspector({ documents, snapshots, passphraseProvider }) {
  // The store relays a handle that only this inspector's consumer can resolve.
  const inspectedDocuments = new WeakMap();

  async function inspectPublication(bytes, documentRead) {
    const passphrase = await passphraseProvider();
    const retainDocument = documentRead !== null && typeof documentRead === 'object' && typeof passphrase === 'string';
    const digest = retainDocument ? sha256Hex(bytes) : null;
    const entries = await snapshots.unpack(bytes, passphrase);
    const decoded = await documents.decode(entries);
    if (retainDocument) {
      inspectedDocuments.set(documentRead, { digest, passphraseDigest: sha256Hex(passphrase), entries, decoded });
    }
    return decoded.snapshot?.publication;
  }

  function takeDocument(documentRead, passphrase) {
    const inspected = inspectedDocuments.get(documentRead);
    if (inspected === undefined) return null;
    inspectedDocuments.delete(documentRead);
    if (typeof passphrase !== 'string' || inspected.passphraseDigest !== sha256Hex(passphrase)) return null;
    return { digest: inspected.digest, entries: inspected.entries, decoded: inspected.decoded };
  }

  return Object.assign(inspectPublication, { takeDocument });
}

export function migrationStore(store) {
  if (store == null) return null;
  return {
    formatVersion: 1,
    readHead: (options) => store.readHead({ ...options, allowMissingEtag: true, inspectMissing: true }),
    readRevision: (revisionId) => store.readRevision(revisionId),
    ...(typeof store.listRevisions === 'function' ? { listRevisions: () => store.listRevisions() } : {}),
    ...(typeof store.listHistory === 'function' ? { listHistory: () => store.listHistory() } : {}),
  };
}

export async function loadDefaultPorts() {
  const [plan, vault, snapshot] = await Promise.all([
    import('../plan/index.mjs'),
    import('../vault/index.mjs'),
    import('../snapshot/index.mjs'),
  ]);
  return {
    buildPlan: plan.buildPlan,
    stateDigest: plan.stateDigest,
    createUndoRecord: plan.createUndoRecord,
    undoPlan: plan.undoPlan,
    versionIdentity: plan.versionIdentity,
    compareDshVersions: plan.compareDshVersions,
    sameItem: plan.sameItem,
    itemCategory: plan.itemCategory,
    digestOf: plan.digestOf,
    createWebDavTransport: vault.createWebDavTransport,
    createVaultStore: vault.createVaultStore,
    createPeerRegistry: vault.createPeerRegistry,
    packSnapshot: vault.packSnapshot,
    unpackSnapshot: vault.unpackSnapshot,
    snapshotModule: {
      snapshotEntries: snapshot.snapshotEntries,
      snapshotFromEntries: snapshot.snapshotFromEntries,
      SNAPSHOT_SCHEMA: snapshot.SNAPSHOT_SCHEMA,
    },
  };
}
