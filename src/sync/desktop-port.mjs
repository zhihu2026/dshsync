import { SyncError } from './errors.mjs';

function clone(value) {
  return structuredClone(value);
}

function digestOf(ref) {
  if (typeof ref !== 'string') return null;
  return ref.startsWith('blob:') ? ref.slice('blob:'.length) : ref;
}

function projectionRefusal(projected) {
  const refusals = [];
  for (const plugin of projected.plugins?.actions ?? []) {
    if (plugin.action === 'blocked') refusals.push({ area: 'plugin', name: plugin.name, reason: plugin.reason });
  }
  for (const refused of projected.configs?.refused ?? []) {
    refusals.push({ area: 'config', key: refused.key, reason: refused.reason });
  }
  return refusals;
}

function orderFromItems(items) {
  const bundles = items.find((item) => item.key === 'order:bundles');
  const rows = items.find((item) => item.key === 'order:rows');
  if (!bundles && !rows) return null;
  return {
    ...(bundles ? { bundles: clone(bundles.value) } : {}),
    ...(rows ? { rows: clone(rows.value) } : {}),
  };
}

function applyActionsToItems(items, actions, blobs) {
  const map = new Map(items.map((item) => [item.key, clone(item)]));
  for (const action of actions) {
    if (action.action === 'delete') {
      map.delete(action.key);
      continue;
    }
    if (!action.item) throw new SyncError('invalid-plan', `action ${action.key} has no item`);
    map.set(action.item.key, clone(action.item));
    if (action.item.kind === 'file') {
      const digest = action.item.value?.contentDigest;
      if (typeof digest === 'string' && !blobs.has(digest)) {
        throw new SyncError('missing-local-blob', `no local bytes for ${action.item.key}`, { key: action.item.key });
      }
    }
  }
  return [...map.values()].sort((left, right) => left.key.localeCompare(right.key));
}

/**
 * Adapt M4 capture/projection and the M5 Desktop transaction into the narrow
 * Desktop port the sync engine consumes. M7 injects live Host services; this
 * module owns the argument mapping so M7 does not duplicate capture/projection.
 */
export function buildDesktopPort(options = {}) {
  const {
    captureSnapshot,
    projectSnapshot,
    transaction,
    profileDir,
    dshVersion,
    capture = {},
    target = {},
    policy,
    approvals = null,
    omissions = null,
  } = options;

  if (typeof captureSnapshot !== 'function') throw new SyncError('invalid-config', 'captureSnapshot is required');
  if (typeof projectSnapshot !== 'function') throw new SyncError('invalid-config', 'projectSnapshot is required');
  if (!transaction || typeof transaction.apply !== 'function') throw new SyncError('invalid-config', 'transaction.apply is required');
  if (typeof profileDir !== 'string' || profileDir.length === 0) throw new SyncError('invalid-config', 'profileDir is required');
  if (typeof dshVersion !== 'string' || dshVersion.length === 0) throw new SyncError('invalid-config', 'dshVersion is required');

  let lastSnapshot = null;
  const knownBlobs = new Map();

  async function captureLocal() {
    const extraCapture = typeof capture === 'function' ? await capture() : capture;
    const snapshot = await captureSnapshot({
      profileDir,
      dshVersion,
      ...extraCapture,
      ...(policy === undefined ? {} : { policy }),
    });
    if (!snapshot || !Array.isArray(snapshot.items)) {
      throw new SyncError('desktop-invalid', 'snapshot capture returned no items');
    }
    lastSnapshot = snapshot;
    if (snapshot.blobs instanceof Map) {
      for (const [digest, bytes] of snapshot.blobs) knownBlobs.set(digest, Buffer.from(bytes));
    }
    const extraOmissions = typeof omissions === 'function' ? await omissions() : omissions;
    return {
      items: snapshot.items,
      dshVersion: snapshot.source?.dshVersion ?? dshVersion,
      omissions: [
        ...(Array.isArray(snapshot.omissions) ? snapshot.omissions : []),
        ...(Array.isArray(extraOmissions) ? extraOmissions : []),
      ],
      absentKeys: null,
      source: snapshot.source,
      snapshot,
      blobs: snapshot.blobs instanceof Map ? snapshot.blobs : new Map(),
    };
  }

  function readBlob(ref) {
    const digest = digestOf(ref);
    const bytes = digest === null ? null : knownBlobs.get(digest) ?? lastSnapshot?.blobs?.get(digest);
    if (!bytes) throw new SyncError('missing-local-blob', `local blob ${String(ref)} is unavailable`, { ref });
    return Buffer.from(bytes);
  }

  async function apply(request = {}) {
    const current = await captureLocal();
    const blobs = new Map(current.blobs);
    if (request.blobs instanceof Map) {
      for (const [digest, bytes] of request.blobs) {
        blobs.set(digest, Buffer.from(bytes));
        knownBlobs.set(digest, Buffer.from(bytes));
      }
    }
    let resultItems;
    try {
      resultItems = applyActionsToItems(current.items, request.actions ?? [], blobs);
    } catch (error) {
      if (error instanceof SyncError) return { status: 'rejected', code: error.code, reason: error.message };
      throw error;
    }
    const snapshot = {
      schema: current.snapshot.schema,
      source: current.snapshot.source,
      items: resultItems,
      omissions: current.snapshot.omissions ?? [],
      blobs,
      stats: {
        itemCount: resultItems.length,
        fileCount: resultItems.filter((item) => item.kind === 'file').length,
        totalFileBytes: 0,
        omissionCount: (current.snapshot.omissions ?? []).length,
      },
    };
    const effectiveTarget = request.target ?? (typeof target === 'function' ? await target(snapshot) : target);
    let projected;
    try {
      projected = projectSnapshot({ snapshot, target: effectiveTarget, policy });
    } catch (error) {
      return { status: 'rejected', code: 'projection-invalid', reason: error.message, details: { source: error.code ?? null } };
    }
    if (projected.blocked) {
      return {
        status: 'rejected',
        code: 'projection-blocked',
        refusals: projectionRefusal(projected),
      };
    }
    const order = orderFromItems(resultItems);
    const files = projected.files ?? { writes: [] };
    const m5Request = {
      planRevision: request.planRevision,
      expectedLocalDigest: request.expectedLocalDigest,
      dshVersion: request.dshVersion ?? dshVersion,
      packages: projected.plugins,
      rows: {
        rows: projected.configs?.rows ?? [],
        changes: projected.configs?.changes ?? [],
        blocked: projected.configs?.blocked === true,
      },
      order,
      files: { writes: files.writes ?? [] },
      approvals: request.approvals ?? approvals ?? { builds: [] },
      target: effectiveTarget,
    };
    const result = await transaction.apply(m5Request);
    return result;
  }

  return {
    capture: captureLocal,
    readBlob,
    apply,
    ...(typeof transaction.localDigest === 'function' ? { localDigest: () => transaction.localDigest() } : {}),
    ...(typeof transaction.status === 'function' ? { status: () => transaction.status() } : {}),
    ...(typeof transaction.recover === 'function' ? { recover: () => transaction.recover() } : {}),
  };
}

/**
 * Minimal glue M7 calls with its live Host facts: M5 Host adapter + M4 options.
 * M7 owns retrieving ctx services; M6 owns this argument mapping.
 */
export function createDesktopPort(options = {}) {
  const {
    hostAdapter,
    captureSnapshot,
    projectSnapshot,
    createDesktopTransaction,
    roots,
    stageRoot,
    runner,
    transaction,
    capture,
    target,
    policy,
    release,
    transactionOptions = {},
    approvals,
  } = options;
  if (!hostAdapter || typeof hostAdapter.transactionOptions !== 'function') {
    throw new SyncError('invalid-config', 'a M5 hostAdapter with transactionOptions() is required');
  }
  if (typeof captureSnapshot !== 'function' || typeof projectSnapshot !== 'function') {
    throw new SyncError('invalid-config', 'M4 captureSnapshot and projectSnapshot are required');
  }
  if (!roots || typeof roots['dsh-home'] !== 'string' || typeof roots['agents-home'] !== 'string') {
    throw new SyncError('invalid-config', 'roots must supply dsh-home and agents-home');
  }
  const resolvedTransaction = transaction ?? createDesktopTransaction(
    hostAdapter.transactionOptions({ stageRoot, runner, release, ...transactionOptions }),
  );
  const facts = hostAdapter.facts ?? {};
  const resolvedProfileDir = options.profileDir ?? facts.profileDir ?? hostAdapter.transactionOptions({ stageRoot }).profileDir;
  const baseTarget = async () => {
    const inventory = await hostAdapter.readInventory();
    return {
      roots,
      installed: inventory.plugins ?? [],
      rows: inventory.rows ?? [],
      ...(Array.isArray(inventory.bundleOrder) ? { bundleOrder: inventory.bundleOrder } : {}),
      ...(Array.isArray(inventory.rowOrder) ? { rowOrder: inventory.rowOrder } : {}),
      ...(typeof target === 'function' ? await target(inventory) : target ?? {}),
    };
  };
  const baseCapture = async () => {
    const inventory = await hostAdapter.readInventory();
    return {
      roots,
      dshHome: roots['dsh-home'],
      agentsHome: roots['agents-home'],
      inventory,
      pluginConfigs: await hostAdapter.pluginConfigs(),
      ...(typeof capture === 'function' ? await capture() : capture ?? {}),
    };
  };
  const baseOmissions = async () => {
    const inventory = await hostAdapter.readInventory();
    return inventory.rowOmissions ?? [];
  };
  return buildDesktopPort({
    captureSnapshot,
    projectSnapshot,
    transaction: resolvedTransaction,
    profileDir: resolvedProfileDir,
    dshVersion: facts.dshVersion ?? hostAdapter.dshVersion,
    capture: baseCapture,
    target: baseTarget,
    omissions: baseOmissions,
    policy,
    ...(approvals === null ? {} : { approvals }),
  });
}
