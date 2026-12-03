import { itemCategory, sameItem } from '../plan/canonical.mjs';
import {
  captureReplica,
  emptyReplica,
  materializeReplica,
  mergeReplicas,
  validateReplica,
} from '../plan/replica.mjs';
import { describeKey } from '../plan/replica-format.mjs';
import { legacyRowsForApply } from '../plan/replica-rows.mjs';
import { logicalPathKey } from '../snapshot/canonical.mjs';
import { projectEmptyPluginOrders } from './empty-plugin-orders.mjs';
import { SyncError } from './errors.mjs';
import { archiveOmission, isPluginIdentity, normalizeOmission, normalizeOmissions, OMISSION_SUBJECT } from './omissions.mjs';
import { digestValue, sha256Hex } from './observation.mjs';

const PRIVATE_ROW_REASONS = new Set(['row-excluded', 'device-local-row']);
const PRIVATE_FIELD_REASONS = new Set(['device-local-field', 'secret-field', 'protected-field']);
const MARKER_REASONS = new Set(['marker-unreadable', 'invalid-marker']);
const FILE_ROOTS = new Set(['agents-home', 'dsh-home']);

export function replicaCoverageOmissions(records) {
  return normalizeOmissions(records).map((omission) => {
    if (omission.subject !== OMISSION_SUBJECT.FILE || omission.filePath === null) return omission;
    const path = logicalPathKey(omission.filePath);
    if (omission.category !== 'skill' || !MARKER_REASONS.has(omission.reason) || !path.endsWith('/skill.md')) return omission;
    return { ...omission, filePath: omission.filePath.slice(0, omission.filePath.lastIndexOf('/')) };
  });
}

export function replicaCaptureOmissions(records, localRecords) {
  const details = [];
  const detailedReasons = new Set();
  for (const record of localRecords) {
    const { category, reason, subject } = normalizeOmission(record);
    if (category !== 'plugin' || subject !== OMISSION_SUBJECT.NONE) continue;
    const local = { category, reason, subject };
    const name = record.name ?? record.scope;
    const rowId = record.rowId ?? record.path;
    const field = record.field ?? record.path;
    const slot = record.slot ?? record.scope;
    if (PRIVATE_ROW_REASONS.has(reason) && typeof rowId === 'string' && rowId !== '$') {
      details.push({ ...local, rowId });
    } else if (PRIVATE_FIELD_REASONS.has(reason) && isPluginIdentity(name) && typeof field === 'string') {
      details.push({ ...local, name, field });
    } else if (reason === 'built-in-not-portable' && isPluginIdentity(slot)) {
      details.push({ ...local, slot });
    } else {
      continue;
    }
    detailedReasons.add(reason);
  }
  for (const { category, reason, subject } of records) {
    if (category !== 'plugin' || subject !== OMISSION_SUBJECT.NONE || detailedReasons.has(reason)) continue;
    const fallback = PRIVATE_ROW_REASONS.has(reason) ? OMISSION_SUBJECT.ROW
      : PRIVATE_FIELD_REASONS.has(reason) ? OMISSION_SUBJECT.CONFIG
        : reason === 'built-in-not-portable' ? OMISSION_SUBJECT.PACKAGE : null;
    if (fallback) details.push({ category, subject: fallback, reason: 'coverage-unavailable' });
  }
  return [...records, ...details];
}

export function replicaArchiveOmissions(records) {
  const safe = [];
  for (const record of normalizeOmissions(records)) {
    if (record.subject === OMISSION_SUBJECT.NONE) continue;
    const portable = archiveOmission(record);
    if (!portable || (record.subject === OMISSION_SUBJECT.FILE && !FILE_ROOTS.has(portable.scope))) {
      safe.push({ category: 'global', scope: '$', reason: 'coverage-unavailable' });
      continue;
    }
    if (record.subject !== OMISSION_SUBJECT.FILE || record.reason === 'private-profile') delete portable.path;
    if (!/^[a-z][a-z0-9-]{0,63}$/u.test(portable.reason)) portable.reason = 'coverage-unavailable';
    if (normalizeOmission(portable).subject !== record.subject) {
      safe.push({ category: 'global', scope: '$', reason: 'coverage-unavailable' });
    } else {
      safe.push(portable);
    }
  }
  return safe;
}

export function replicaLedgerDigest(ledger) {
  return digestValue(ledger);
}

export function replicaContains(replica, candidate) {
  return replicaLedgerDigest(mergeReplicas(replica, candidate)) === replicaLedgerDigest(replica);
}

export function checkedReplica(snapshot, categories, digestItems) {
  if (!snapshot?.replica || !Array.isArray(snapshot.categories)) {
    throw new SyncError('snapshot-format-unsupported', '服务器快照缺少 v2 同步账本或分类范围。');
  }
  let materialized;
  try {
    validateReplica(snapshot.replica);
    materialized = materializeReplica(snapshot.replica);
  } catch {
    throw new SyncError('snapshot-invalid', '服务器快照的同步账本无效。');
  }
  if (materialized.items.some((item) => !categories.includes(item.category ?? item.kind))
    || digestItems(materialized.items) !== digestItems(snapshot.items)) {
    throw new SyncError('snapshot-invalid', '服务器快照内容与同步账本不一致。');
  }
  return snapshot.replica;
}

export function initialReplica({ base = emptyReplica(), items, blobs, deviceId, categories, omissions }) {
  return captureReplica({ base, previous: null, items, blobs, deviceId, categories, omissions });
}

export function localReplicaState(state, identity) {
  const saved = state.replicaSync;
  if (saved?.vaultId === identity.vaultId && saved?.connectionId === identity.connectionId
    && saved?.deviceId === identity.deviceId) return saved;
  return {
    ...identity,
    adopted: {}, bases: {}, pending: {}, pendingBases: {},
    appliedRevision: null, remoteRevision: null, publishedRevision: null, legacyRevision: null,
    installFailure: null,
  };
}

function retainBases(sync) {
  const kept = new Set([...Object.values(sync.adopted), ...Object.values(sync.pendingBases ?? {})]);
  sync.bases = Object.fromEntries(Object.entries(sync.bases).filter(([revision]) => kept.has(revision)));
}

function clearPending(sync, category) {
  delete sync.pending[category];
  if (sync.pendingBases) delete sync.pendingBases[category];
}

export function forgetReplicaScopes(sync, categories) {
  for (const category of categories) {
    delete sync.adopted[category];
    clearPending(sync, category);
  }
  if (!Object.values(sync.adopted).includes(sync.appliedRevision)) {
    sync.appliedRevision = Object.values(sync.adopted)[0] ?? null;
  }
  retainBases(sync);
}

export function adoptReplica(sync, { revision, replica, categories, legacy, preservePending = false }) {
  if (categories.length > 0) {
    sync.bases[revision] = replica;
    for (const category of categories) {
      const previousRevision = sync.pendingBases?.[category] ?? sync.adopted[category];
      sync.adopted[category] = revision;
      const pending = sync.pending[category];
      if (preservePending && pending) {
        const baseline = scopeReplica(replica, category);
        // A merge can change the winner without changing the Profile. Keep the
        // observation that was actually visible to the local editor.
        if (replicaLedgerDigest(mergeReplicas(baseline, pending)) !== replicaLedgerDigest(baseline)) {
          (sync.pendingBases ??= {})[category] = previousRevision;
          continue;
        }
      }
      clearPending(sync, category);
    }
    sync.appliedRevision = revision;
  }
  if (legacy) sync.legacyRevision = revision;
  else {
    sync.remoteRevision = revision;
    sync.legacyRevision = null;
  }
  sync.installFailure = null;
  retainBases(sync);
}

export function replicaBaselineItems(sync, categories) {
  const wanted = new Set(categories);
  const items = [];
  for (const revision of new Set(categories.map((category) => sync.adopted[category]).filter(Boolean))) {
    const replica = sync.bases[revision];
    for (const item of materializeReplica(replica).items) {
      const category = item.category ?? item.kind;
      if (wanted.has(category) && sync.adopted[category] === revision) items.push(item);
    }
  }
  return items;
}

function scopeReplica(replica, category) {
  const generations = replica.generations.filter(({ key }) => describeKey(key).category === category);
  const digests = new Set();
  for (const { writes } of generations) {
    for (const { item } of writes) {
      if (item?.kind === 'file') digests.add(item.value.contentDigest);
    }
  }
  const blobs = Object.fromEntries([...digests].sort().map((digest) => [digest, replica.blobs[digest]]));
  const { orderObservations, ...rest } = replica;
  return { ...rest, generations, blobs,
    ...(category === 'plugin' && orderObservations ? { orderObservations } : {}) };
}

export function captureReplicaEdits(sync, { local, categories, editTimes }) {
  let changed = false;
  for (const category of categories) {
    const revision = sync.pendingBases?.[category] ?? sync.adopted[category];
    if (!revision) continue;
    const base = scopeReplica(sync.bases[revision], category);
    const previous = sync.pending[category] ?? null;
    if (category === 'plugin' && previous === null) {
      const pluginItems = local.items.filter(item => itemCategory(item) === category);
      const emptyOrders = projectEmptyPluginOrders({ localItems: pluginItems, targetItems: [], categories: [category] });
      if (pluginItems.every(item => emptyOrders.some(order => order.key === item.key && sameItem(order, item)))
        && materializeReplica(base).items.length === 0) continue;
    }
    // Independently adopted categories can use different causal bases. Give
    // each device's category stream a distinct, stable counter namespace.
    const deviceId = `${category}-${sha256Hex(sync.deviceId)}`;
    const pending = captureReplica({
      base,
      previous,
      deviceId,
      items: local.items,
      blobs: local.blobs ?? new Map(),
      editTimes: { ...local.editTimes, ...editTimes },
      categories: [category],
      omissions: local.replicaOmissions,
    });
    const currentDigest = replicaLedgerDigest(previous ?? base);
    const pendingDigest = replicaLedgerDigest(pending);
    if (pendingDigest === currentDigest) continue;
    if (pendingDigest === replicaLedgerDigest(base)) clearPending(sync, category);
    else sync.pending[category] = pending;
    changed = true;
  }
  if (changed) retainBases(sync);
  return changed;
}

export function mergeReplicaEdits(replica, pending, categories) {
  let merged = replica;
  for (const category of categories) {
    if (pending[category]) merged = mergeReplicas(merged, pending[category]);
  }
  return merged;
}

export function replicaView(replica) {
  return materializeReplica(replica);
}

export function replicaPlan({ plan, mode, local, remote, target, categories, publicationCategories, firstJoin, categorySeed, rejoin, publish, ledger, omissions = [] }) {
  const versions = { local: local.dshVersion, remote: remote.dshVersion };
  const localTarget = projectEmptyPluginOrders({
    localItems: local.items, targetItems: legacyRowsForApply(target?.items ?? null, local.items, ledger),
    categories: categories.filter(category => remote.snapshot?.categories?.includes(category)),
  });
  const localPlan = plan.buildPlan({
    mode: 'follow-server',
    local: local.items,
    remote: localTarget,
    base: firstJoin ? null : [],
    versions,
    categories,
  });
  const remotePlan = publish && plan.buildPlan({
    mode: 'bidirectional',
    firstJoinAuthority: 'local',
    local: target.items,
    remote: remote.items,
    base: null,
    versions,
    categories: publicationCategories,
  });
  const localRows = new Map(localPlan.items.map((entry) => [entry.key, entry]));
  for (const entry of remotePlan?.items ?? []) {
    if (entry.action !== 'keep' && (localRows.get(entry.key)?.action ?? 'keep') === 'keep') {
      localRows.set(entry.key, { ...entry, previousLocal: localRows.get(entry.key)?.previousLocal ?? null });
    }
  }
  const items = [...localRows.values()].sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
  const status = localPlan.status === 'blocked' ? 'blocked' : publish || localPlan.status === 'ready' ? 'ready' : 'noop';
  const summary = { ...localPlan.summary, total: items.length };
  if (remotePlan) {
    for (const key of ['push', 'deleteRemote', 'overwritesRemote']) summary[key] = remotePlan.summary[key];
    summary.keep = items.filter((entry) => entry.action === 'keep').length;
  }
  const { revision: _revision, ...body } = localPlan;
  const result = {
    ...body,
    mode,
    status,
    firstJoin: firstJoin || categorySeed,
    firstJoinAuthority: categorySeed ? 'local' : firstJoin ? (remote.items === null ? 'local' : 'server') : null,
    digests: { ...body.digests, remote: remote.items === null || categorySeed ? null : plan.stateDigest(remote.items, { categories }) },
    items,
    sides: { local: localPlan.sides.local, remote: remotePlan?.sides?.remote ?? [] },
    summary,
    replicaChanges: publish,
    replicaDigest: ledger ? replicaLedgerDigest(ledger) : null,
    omittedCategories: omissions,
    ...(categorySeed ? { categorySeed } : {}),
    ...(rejoin.length > 0 ? { rejoinCategories: rejoin } : {}),
  };
  return { ...result, revision: plan.digestOf(result) };
}
