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
