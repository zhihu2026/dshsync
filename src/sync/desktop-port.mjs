import { createHash } from 'node:crypto';
import { SyncError } from './errors.mjs';
import { isPluginIdentity, normalizeOmission, normalizeOmissions, OMISSION_SUBJECT } from './omissions.mjs';

/**
 * The Host reports a contribution row whose id it could not resolve as a raw
 * record. The engine only understands scoped omissions, so the record is
 * converted here, at the boundary. The Host identifiers it carries are not
 * copied: they never reach the engine, the diagnostics or the vault.
 */
function rowCoverageOmissions(records) {
  return normalizeOmissions((Array.isArray(records) ? records : []).map((record) => ({
    category: 'plugin',
    subject: 'row',
    scope: typeof record?.name === 'string' && record.name.length > 0 ? record.name : '$',
    ...(typeof record?.slot === 'string' && record.slot.length > 0 ? { slot: record.slot } : {}),
    reason: typeof record?.reason === 'string' && record.reason.length > 0 ? record.reason : 'row-id-unresolved',
  })));
}

/**
 * The raw Host record of a contribution row whose id could not be resolved.
 * The boundary converts it into the row coverage it describes; the Host
 * identifiers it carries do not travel further.
 */
function isRawHostRow(record) {
  return record !== null
    && typeof record === 'object'
    && record.category === undefined
    && record.subject === undefined
    && record.scopeKind === undefined
    && typeof record.entryId === 'string';
}

/** Every omission the boundary hands over is a record the sync understands. */
function boundaryOmissions(records) {
  return normalizeOmissions((Array.isArray(records) ? records : []).map((record) => (
    isRawHostRow(record)
      ? {
        category: 'plugin',
        subject: 'row',
        scope: typeof record.name === 'string' && record.name.length > 0 ? record.name : '$',
        ...(typeof record.slot === 'string' && record.slot.length > 0 ? { slot: record.slot } : {}),
        reason: typeof record.reason === 'string' && record.reason.length > 0 ? record.reason : 'row-id-unresolved',
      }
      : record
  )));
}

function logicalOmissionIdentity(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
    && !value.startsWith('~') && !/[/\\:\u0000-\u001f\u007f]/u.test(value) && value !== '$';
}

function replicaExclusions(records) {
  const exclusions = new Map();
  for (const record of records) {
    const { category, subject, reason } = normalizeOmission(record);
    if (category !== 'plugin' || subject !== OMISSION_SUBJECT.NONE) continue;
    const slot = isPluginIdentity(record.slot) ? record.slot : undefined;
    const scope = [record.scope, record.name, slot].find(isPluginIdentity);
    if (scope === undefined) continue;
    const entry = { category, subject, scope, ...(slot === undefined ? {} : { slot }), reason };
    if (reason === 'row-excluded' || reason === 'device-local-row') {
      const id = record.rowId ?? record.path;
      if (!logicalOmissionIdentity(id)) continue;
      entry.rowId = id;
    } else if (reason === 'device-local-field' || reason === 'secret-field' || reason === 'protected-field') {
      const field = record.field ?? record.path;
      if (!logicalOmissionIdentity(field)) continue;
      entry.field = field;
    } else if (reason !== 'built-in-not-portable') {
      continue;
    }
    const key = JSON.stringify([reason, scope, slot, entry.rowId, entry.field]);
    exclusions.set(key, entry);
  }
  return [...exclusions.values()];
}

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

/**
 * The M4 plugin key contract: `plugin-row:<encoded-id>#<plugin>` and
 * `plugin-config:<encoded-id>#<plugin>#<field>`.
 */
function parsePluginKey(key) {
  const decodeId = (value) => {
    try { return decodeURIComponent(value); } catch { return null; }
  };
  if (typeof key !== 'string') return null;
  if (key.startsWith('plugin-config:')) {
    const rest = key.slice('plugin-config:'.length);
    const first = rest.indexOf('#');
    const second = rest.indexOf('#', first + 1);
    if (first <= 0 || second <= first + 1 || second === rest.length - 1) return null;
    const id = decodeId(rest.slice(0, first));
    const plugin = rest.slice(first + 1, second);
    const field = rest.slice(second + 1);
    if (id === null || plugin.length === 0 || field.length === 0) return null;
    return { kind: 'config', id, plugin, field };
  }
  if (key.startsWith('plugin-row:')) {
    const rest = key.slice('plugin-row:'.length);
    const separator = rest.indexOf('#');
    if (separator <= 0 || separator === rest.length - 1) return null;
    const id = decodeId(rest.slice(0, separator));
    const plugin = rest.slice(separator + 1);
    if (id === null || plugin.length === 0) return null;
    return { kind: 'row', id, plugin };
  }
  return null;
}

/**
 * The refusals that fall inside the approved scope. A refusal about an object
 * the plan never touched cannot block the approved effect.
 */
function scopeRefusals(projected, scope) {
  const refusals = [];
  if (scope.empty) return projectionRefusal(projected);
  for (const plugin of projected.plugins?.actions ?? []) {
    if (plugin.action !== 'blocked') continue;
    const name = plugin.name ?? plugin.slot ?? null;
    if (name !== null && !scope.plugins.has(name)) continue;
    refusals.push({ area: 'plugin', name, reason: plugin.reason });
  }
  for (const refused of projected.configs?.refused ?? []) {
    const key = typeof refused.key === 'string' ? refused.key : null;
    const parsed = key === null ? null : parsePluginKey(key);
    if (parsed !== null) {
      const inside = parsed.kind === 'row'
        ? scope.enablement.some((entry) => entry.id === parsed.id && entry.plugin === parsed.plugin)
        : scope.fields.some((entry) => entry.id === parsed.id && entry.plugin === parsed.plugin && entry.field === parsed.field);
      if (!inside) continue;
      refusals.push({ area: 'config', key, reason: refused.reason });
      continue;
    }
    if (typeof refused.rowId === 'string'
      && ![...scope.enablement, ...scope.fields].some((entry) => entry.id === refused.rowId)) continue;
    refusals.push({ area: 'config', key, reason: refused.reason });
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

function rowUnsetForRemovedSetting(item) {
  const parsed = parsePluginKey(item.key);
  return parsed?.kind === 'config' ? { rowId: parsed.id, field: parsed.field } : null;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function requireHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function codeUnitOrder(left, right) {
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
}

function snapshotDigest(items, blobs, coverage = null) {
  const sortedItems = [...items].sort(codeUnitOrder);
  const digests = new Set();
  for (const item of sortedItems) {
    if (item?.kind === 'file' && typeof item.value?.contentDigest === 'string') digests.add(item.value.contentDigest);
  }
  const rows = [...digests].sort().map((digest) => {
    const bytes = blobs instanceof Map ? blobs.get(digest) : undefined;
    if (!bytes) throw new SyncError('missing-local-blob', '本机文件字节不可用，拒绝继续。');
    const actual = requireHash(Buffer.from(bytes));
    if (`sha256:${actual}` !== digest) throw new SyncError('blob-digest-mismatch', '本机文件字节与其摘要不一致，拒绝继续。');
    return [digest, actual];
  });
  return `sha256:${requireHash(stableStringify({ items: sortedItems, blobs: rows, coverage: coverage ?? null }))}`;
}

function fileWriteDescriptor(item) {
  return {
    key: item.key,
    category: item.category,
    root: item.value.root,
    path: item.value.path,
    mode: item.value.mode,
    contentDigest: item.value.contentDigest,
    fingerprint: item.fingerprint,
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
  return [...map.values()].sort(codeUnitOrder);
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
    const extraOmissions = [
      ...(Array.isArray(extraCapture.omissions) ? extraCapture.omissions : []),
      ...(typeof omissions === 'function' ? await omissions() : (omissions ?? [])),
    ];
    const observedOmissions = Array.isArray(snapshot.omissions) ? snapshot.omissions : [];
    return {
      items: snapshot.items,
      dshVersion: snapshot.source?.dshVersion ?? dshVersion,
      omissions: boundaryOmissions([
        ...observedOmissions,
        ...(Array.isArray(extraOmissions) ? extraOmissions : []),
      ]),
      replicaOmissions: replicaExclusions(observedOmissions),
      absentKeys: null,
      source: snapshot.source,
      ...(snapshot.editTimes === undefined ? {} : { editTimes: snapshot.editTimes }),
      snapshot: snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.omissions)
        ? { ...snapshot, omissions: normalizeOmissions(snapshot.omissions) }
        : snapshot,
      blobs: snapshot.blobs instanceof Map ? snapshot.blobs : new Map(),
      coverage: {
        sourceRoots: extraCapture.approvedSourceRoots ?? extraCapture.rootApprovals ?? null,
        hostCwd: extraCapture.hostCwd ?? null,
        hostHome: extraCapture.hostHome ?? null,
        roots: extraCapture.roots ?? null,
      },
    };
  }

  function readBlob(ref) {
    const digest = digestOf(ref);
    const bytes = digest === null ? null : lastSnapshot?.blobs?.get(digest);
    if (!bytes) throw new SyncError('missing-local-blob', 'local blob is unavailable');
    return Buffer.from(bytes);
  }

  async function prepareRequest(request = {}) {
    const current = await captureLocal();
    if (typeof request.approvedSnapshotDigest === 'string'
      && snapshotDigest(current.items, current.blobs, current.coverage) !== request.approvedSnapshotDigest) {
      return { status: 'rejected', code: 'local-changed-after-approval', reason: 'the local snapshot changed after preview' };
    }
    const blobs = new Map(current.blobs);
    if (request.blobs instanceof Map) {
      for (const [digest, bytes] of request.blobs) {
        blobs.set(digest, Buffer.from(bytes));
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
    const remainingKeys = new Set(resultItems.map((item) => item.key));
    const installedFacts = effectiveTarget?.installed ?? [];
    const approvedPackageSlots = Array.isArray(request.affected)
      ? new Set(request.affected.filter((entry) => entry.kind === 'plugin' && typeof entry.key === 'string' && entry.key.startsWith('plugin:'))
        .map((entry) => entry.key.slice('plugin:'.length)))
      : null;
    const approvedPackageActions = (entry) => approvedPackageSlots === null || approvedPackageSlots.has(entry.slot ?? entry.name);
    const packageRemovals = current.items
      .filter((item) => item.kind === 'plugin' && !remainingKeys.has(item.key))
      .flatMap((item) => {
        const name = item.key.startsWith('plugin:') ? item.key.slice('plugin:'.length) : item.value?.name;
        const installed = installedFacts.find((entry) => (entry.slot ?? entry.name) === name);
        if (!installed) return [];
        return [{
          slot: installed.slot ?? name,
          name: installed.name ?? name,
          action: 'remove',
          version: installed.version ?? item.value?.version,
          contentFingerprint: installed.contentFingerprint ?? item.value?.contentFingerprint,
        }];
      })
      .filter(approvedPackageActions);
    const removedSlots = new Set(packageRemovals.map((entry) => entry.slot));
    const targetRows = effectiveTarget?.rows ?? [];
    const scope = approvedScope(request);
    const removedRows = new Set();
    const removedSettings = new Set();
    const rowDeletes = [];
    const settingsByRow = Map.groupBy(current.items.filter((item) => parsePluginKey(item.key)), (item) => parsePluginKey(item.key).id);
    const targetById = Map.groupBy(targetRows, (row) => row.id);
    const survivingRows = new Set(resultItems.map((item) => parsePluginKey(item.key)?.id));
    for (const [id, [row, ...duplicates]] of targetById) {
      if (duplicates.length > 0 || row.managed !== true || survivingRows.has(id)) continue;
      if (row.origin !== 'profile' && !removedSlots.has(row.slot)) continue;
      const rowKey = `plugin-row:${encodeURIComponent(id)}#${row.name}`;
      const settings = settingsByRow.get(id) ?? [];
      if (!settings.some((item) => item.key === rowKey) || settings.some((item) => parsePluginKey(item.key).plugin !== row.name)) continue;
      if (!scope.empty && !scope.enablement.some((entry) => entry.id === id && entry.plugin === row.name)) continue;
      if (row.origin === 'profile') rowDeletes.push({ id, name: row.name, slot: row.slot });
      removedRows.add(id);
      for (const item of settings) removedSettings.add(item.key);
    }
    for (const row of targetRows) {
      if (row.origin !== 'profile' || !removedSlots.has(row.slot) || removedRows.has(row.id)) continue;
      return { status: 'rejected', code: 'row-removal-incomplete', reason: '卸载涉及未批准移除的 Profile 实例。' };
    }
    const unsupported = (request.actions ?? []).find((action) => action.action === 'delete'
      && (action.kind === 'order' || (action.kind === 'setting' && action.key.startsWith('plugin-row:')
        && !removedSettings.has(action.key))));
    if (unsupported) {
      return {
        status: 'rejected',
        code: 'unsupported-effect',
        reason: '该动作包含 Desktop 事务无法安全表达的行/顺序删除，已拒绝。',
        effect: {
          key: unsupported.key,
          kind: unsupported.kind,
          reason: unsupported.kind === 'order' ? 'order-removal-unsupported' : 'row-removal-unsupported',
        },
      };
    }
    let projected;
    try {
      projected = projectSnapshot({ snapshot, target: effectiveTarget, policy });
    } catch (error) {
      return { status: 'rejected', code: 'projection-invalid', reason: error.message, details: { source: error.code ?? null } };
    }
    const rowEffects = scopedRowEffects(projected.configs ?? {}, scope);
    const scopedRefusals = scopeRefusals(projected, scope);
    if (scopedRefusals.length > 0) {
      return {
        status: 'rejected',
        code: 'projection-blocked',
        refusals: scopedRefusals,
      };
    }
    const currentOrder = orderFromItems(current.items);
    const resultOrder = orderFromItems(resultItems);
    const currentBundles = current.items.find((item) => item.key === 'order:bundles');
    const resultBundles = resultItems.find((item) => item.key === 'order:bundles');
    const currentRows = current.items.find((item) => item.key === 'order:rows');
    const resultRows = resultItems.find((item) => item.key === 'order:rows');
    const bundlesChanged = currentBundles?.fingerprint !== resultBundles?.fingerprint;
    const rowsChanged = currentRows?.fingerprint !== resultRows?.fingerprint;
    const orderChanged = bundlesChanged || rowsChanged;
    const files = projected.files ?? { writes: [], omissions: [] };
    const currentByKey = new Map(current.items.map((item) => [item.key, item]));
    const resultByKey = new Map(resultItems.map((item) => [item.key, item]));
    const changedFiles = new Set();
    for (const item of resultItems) {
      if (item.kind !== 'file') continue;
      const previous = currentByKey.get(item.key);
      if (!previous || previous.fingerprint !== item.fingerprint) changedFiles.add(item.key);
    }
    const deletedFiles = current.items
      .filter((item) => item.kind === 'file' && !resultByKey.has(item.key))
      .map((item) => ({
        key: item.key,
        category: item.category,
        root: item.value.root,
        path: item.value.path,
        expectedContentDigest: item.value.contentDigest,
        action: 'delete',
      }));
    const projectedOmissions = files.omissions ?? [];
    const SAFE_ROOT_NAME = new Set(['dsh-home', 'agents-home']);
    const safeNameOf = (entry) => (SAFE_ROOT_NAME.has(entry.scope) ? entry.scope : null);
    const unsafeOmission = projectedOmissions.some((entry) => {
      if (entry.category === 'global') return true;
      if (entry.category !== undefined && entry.category !== 'instruction' && entry.category !== 'skill') return false;
      const overlapsFile = (category, root, path) => {
        if (entry.category !== undefined && category !== entry.category) return false;
        if (entry.scope !== undefined && entry.scope !== root) return false;
        if (!entry.path) return true;
        return path === entry.path || (typeof path === 'string' && path.startsWith(`${entry.path}/`));
      };
      if (deletedFiles.some((file) => overlapsFile(file.category, file.root, file.path))) return true;
      return [...changedFiles].some((key) => {
        const item = resultByKey.get(key) ?? currentByKey.get(key);
        return item?.kind === 'file' && overlapsFile(item.category, item.value?.root, item.value?.path);
      });
    });
    if (unsafeOmission) {
      return {
        status: 'rejected',
        code: 'projection-incomplete',
        refusals: projectedOmissions
          .filter((entry) => entry.category === 'global'
            || (entry.category === undefined || entry.category === 'instruction' || entry.category === 'skill'))
          .slice(0, 20)
          .map((entry) => ({
            area: 'file',
            reason: entry.reason,
            ...(entry.category === undefined ? {} : { category: entry.category }),
            ...(safeNameOf(entry) === null ? {} : { name: safeNameOf(entry) }),
          })),
      };
    }
    const writes = (files.writes ?? [])
      .filter((write) => write.key === undefined || changedFiles.has(write.key))
      .map((write) => ({ ...write, contentDigest: write.contentDigest ?? write.value?.contentDigest }));
    const rowsUnset = current.items
      .filter((item) => item.kind === 'setting' && item.category === 'plugin' && !resultByKey.has(item.key))
      .map((item) => ({ item, unset: rowUnsetForRemovedSetting(item) }))
      .filter((entry) => {
        if (entry.unset === null || removedSettings.has(entry.item.key)) return false;
        if (scope.empty) return true;
        const parsed = parsePluginKey(entry.item.key);
        if (parsed === null || parsed.kind !== 'config') return false;
        return scope.fields.some((approved) => approved.id === parsed.id
          && approved.plugin === parsed.plugin
          && approved.field === parsed.field);
      })
      .map((entry) => entry.unset);
    const packages = {
      ...(projected.plugins ?? { actions: [], blocked: false }),
      actions: [...(projected.plugins?.actions ?? []).filter(approvedPackageActions), ...packageRemovals],
    };
    const projectedOrders = projected.orders;
    const protectedPackages = effectiveTarget?.protectedPackages ?? [];
    const installs = packages.actions.some((entry) => entry.action === 'install');
    const followsRemoval = (before, after, removed) => Array.isArray(before) && Array.isArray(after)
      && before.some((id) => removed.has(id))
      && stableStringify(before.filter((id) => !removed.has(id))) === stableStringify(after);
    const bundlesFollowRemoval = !installs && followsRemoval(currentOrder?.bundles, resultOrder?.bundles, removedSlots)
      && followsRemoval(effectiveTarget?.bundleOrder, projectedOrders?.bundles?.effective, removedSlots);
    const rowsFollowRemoval = !installs && followsRemoval(currentOrder?.rows, resultOrder?.rows, removedRows)
      && followsRemoval(effectiveTarget?.rowOrder, projectedOrders?.rows?.effective, removedRows);
    const bundlesPresent = projectedOrders?.bundles?.present === true && bundlesChanged && !bundlesFollowRemoval;
    const rowsPresent = projectedOrders?.rows?.present === true && rowsChanged && !rowsFollowRemoval;
    const managedSlots = Array.isArray(projectedOrders?.bundles?.managedSlots)
      ? projectedOrders.bundles.managedSlots
      : Array.isArray(projectedOrders?.bundles?.requested)
        ? projectedOrders.bundles.requested
        : installedFacts
          .filter((entry) => entry.source?.kind !== 'built-in' && !protectedPackages.includes(entry.slot) && !protectedPackages.includes(entry.name))
          .map((entry) => entry.slot)
          .filter(Boolean);
    const managedIds = Array.isArray(projectedOrders?.rows?.managedIds)
      ? projectedOrders.rows.managedIds
      : Array.isArray(projectedOrders?.rows?.requested)
        ? projectedOrders.rows.requested
        : [];
    const profileOrder = rowsPresent && (effectiveTarget?.canWriteProfileRows === true || targetRows.some((row) => row.origin === 'profile'
      || (bundlesPresent && row.origin === 'bundle')));
    const rowEnablementChange = rowEffects.applied.some((entry) => entry.field === 'disabled' && entry.changed === true);
    if (rowsPresent && !profileOrder && !rowEnablementChange) {
      return {
        status: 'rejected',
        code: 'unsupported-effect',
        reason: '当前 Desktop 事务无法表达已启用行的纯顺序重排，已拒绝。',
        effect: { key: 'order:rows', kind: 'order', reason: 'row-order-unsupported' },
      };
    }
    const packageEffect = (packages.actions ?? []).some((action) => action.action === 'install' || action.action === 'remove');
    const packageTouchesManagedSlot = (packages.actions ?? []).some((action) => (action.action === 'install' || action.action === 'remove')
      && managedSlots.includes(action.slot ?? action.name));
    const orderInvariant = !bundlesPresent && !bundlesFollowRemoval && packageEffect && packageTouchesManagedSlot
      && Array.isArray(effectiveTarget?.bundleOrder) && effectiveTarget.bundleOrder.length > 0;
    let order = (bundlesPresent || rowsPresent) && orderChanged
      ? {
        ...(bundlesPresent ? {
          bundles: Array.isArray(projectedOrders?.bundles?.effective)
            ? projectedOrders.bundles.effective
            : resultOrder?.bundles ?? [],
          managedSlots,
        } : {}),
        ...(rowsPresent ? {
          rows: managedIds,
          ...(profileOrder ? { effectiveRows: projectedOrders.rows.effective } : {}),
        } : {}),
      }
      : null;
    if (orderInvariant && order === null) {
      order = { bundles: [...effectiveTarget.bundleOrder], managedSlots };
    }
    const expectedFileActions = (request.actions ?? []).filter((action) => action.kind === 'file');
    if (expectedFileActions.length > 0 && writes.length === 0 && deletedFiles.length === 0) {
      return {
        status: 'rejected',
        code: 'projection-incomplete',
        reason: '本机文件动作存在，但投影没有产生任何文件写入或删除。',
        refusals: [{ area: 'file', reason: 'no-file-effects' }],
      };
    }
    const m5Request = {
      planRevision: request.planRevision,
      ...(request.syncAttempt === undefined ? {} : { syncAttempt: request.syncAttempt }),
      ...(typeof request.approvedSnapshotDigest === 'string' && typeof request.approvedLocalDigest === 'string'
        && typeof request.expectedAfterSnapshotDigest === 'string'
        ? {
          semanticIdentity: {
            approvedSnapshotDigest: request.approvedSnapshotDigest,
            approvedLocalDigest: request.approvedLocalDigest,
            expectedAfterSnapshotDigest: request.expectedAfterSnapshotDigest,
          },
        }
        : {}),
      expectedLocalDigest: request.expectedLocalDigest,
      dshVersion: request.dshVersion ?? dshVersion,
      packages,
      rows: {
        rows: rowEffects.rows,
        changes: rowEffects.changes,
        applied: rowEffects.applied,
        unset: rowsUnset,
        ...(rowDeletes.length === 0 ? {} : { deletes: rowDeletes }),
        blocked: false,
      },
      order,
      files: {
        writes,
        deletes: deletedFiles,
        blobs,
      },
      approvals: request.approvals ?? approvals ?? { builds: [] },
      affected: request.affected ?? [],
      target: effectiveTarget,
      ...(policy === undefined ? {} : { portablePolicy: policy }),
    };
    return { status: 'ready', m5Request, requestSummary: {
      writes: writes.length,
      deletes: deletedFiles.length,
      blobs: blobs instanceof Map ? blobs.size : 0,
      roots: effectiveTarget?.roots && typeof effectiveTarget.roots === 'object' ? Object.keys(effectiveTarget.roots).sort() : [],
      changedLocalItems: changedFiles.size,
      expectedFileActions: expectedFileActions.length,
    } };
  }

  /**
   * The approved scope of a request.
   *
   * Only the plugin rows and leaf fields the plan approved may be written, so
   * an unrelated row, a refusal outside the scope or a whole-profile
   * projection cannot widen the effect. The key format follows the M4
   * contract: `plugin-row:<encoded-id>#<plugin>` and
   * `plugin-config:<encoded-id>#<plugin>#<field>`.
   */
  function approvedScope(request) {
    const affected = Array.isArray(request.affected) ? request.affected : [];
    const fields = [];
    const enablement = [];
    const plugins = new Set();
    for (const entry of affected) {
      if (!entry || typeof entry.key !== 'string') continue;
      const parsed = parsePluginKey(entry.key);
      if (parsed !== null) {
        if (parsed.kind === 'config') fields.push({ id: parsed.id, plugin: parsed.plugin, field: parsed.field });
        else enablement.push({ id: parsed.id, plugin: parsed.plugin });
        plugins.add(parsed.plugin);
        continue;
      }
      if (entry.key.startsWith('plugin:')) {
        plugins.add(entry.key.slice('plugin:'.length));
      }
    }
    return { fields, enablement, plugins, empty: affected.length === 0 };
  }

  function scopedRowEffects(effects, scope) {
    const rows = effects.rows ?? [];
    const changes = effects.changes ?? [];
    const applied = effects.applied ?? [];
    if (scope.empty) return { rows: [...rows], changes: [...changes], applied: [...applied] };
    const approved = (entry) => {
      const id = entry.rowId ?? entry.id;
      if (typeof id !== 'string') return false;
      const plugin = typeof entry.plugin === 'string' ? entry.plugin : null;
      if (plugin === null) return false;
      if (entry.field === 'disabled') {
        return scope.enablement.some((entry2) => entry2.id === id && entry2.plugin === plugin);
      }
      return scope.fields.some((entry2) => entry2.id === id && entry2.plugin === plugin && entry2.field === entry.field);
    };
    const kept = applied.filter(approved);
    const keptIds = new Set(kept.map((entry) => entry.rowId ?? entry.id));
    for (const entry of scope.enablement) keptIds.add(entry.id);
    for (const entry of scope.fields) keptIds.add(entry.id);
    const scopedRows = (entries) => entries.filter((row) => keptIds.has(row.rowId ?? row.id)).map((row) => {
      const id = row.rowId ?? row.id;
      if (scope.enablement.some((entry) => entry.id === id && entry.plugin === row.name)) return row;
      const { disabled, ...configOnly } = row;
      return configOnly;
    });
    return {
      applied: kept,
      rows: scopedRows(rows),
      changes: scopedRows(changes),
    };
  }

  /**
   * The read-only Desktop check: M5 itself refuses a request it cannot
   * express, so the same request must be offered to it before any publish.
   */
  async function preflight(request = {}) {
    const prepared = await prepareRequest(request);
    if (prepared.status !== 'ready') return prepared;
    if (typeof transaction.preflight !== 'function') return { status: 'ready' };
    let checked;
    try {
      checked = await transaction.preflight(prepared.m5Request);
    } catch (error) {
      return { status: 'rejected', code: 'desktop-preflight-failed', reason: error?.message ?? 'Desktop 只读检查失败。' };
    }
    if (checked?.ok === false) {
      return {
        status: 'rejected',
        code: checked.code ?? 'unsupported-effect',
        reason: 'Desktop 事务无法安全表达本次变更，已在发布前拒绝。',
        refusals: checked.refusals ?? [],
      };
    }
    return { status: 'ready' };
  }

  async function apply(request = {}) {
    const prepared = await prepareRequest(request);
    if (prepared.status !== 'ready') return prepared;
    const result = await transaction.apply(prepared.m5Request);
    return { ...result, requestSummary: prepared.requestSummary };
  }

  return {
    capture: captureLocal,
    readBlob,
    preflight,
    apply,
    ...(typeof transaction.localDigest === 'function' ? { localDigest: () => transaction.localDigest() } : {}),
    ...(typeof transaction.status === 'function' ? { status: () => transaction.status() } : {}),
    ...(typeof transaction.recover === 'function' ? { recover: (options) => transaction.recover(options) } : {}),
    ...(typeof transaction.undo === 'function' ? { undo: (options) => transaction.undo(options) } : {}),
    ...(typeof transaction.beginSyncAttempt === 'function' ? { beginSyncAttempt: (attempt) => transaction.beginSyncAttempt(attempt) } : {}),
    ...(typeof transaction.retireSyncAttempt === 'function' ? { retireSyncAttempt: (attempt) => transaction.retireSyncAttempt(attempt) } : {}),
    ...(typeof transaction.acknowledgeSyncAttempt === 'function' ? { acknowledgeSyncAttempt: (attempt) => transaction.acknowledgeSyncAttempt(attempt) } : {}),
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
    hostCwd,
    hostHome,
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
    const configs = typeof hostAdapter.pluginConfigs === 'function' ? await hostAdapter.pluginConfigs(inventory) : [];
    const configById = new Map((configs ?? []).map((entry) => [entry.id, entry]));
    const rows = (inventory.rows ?? []).map((row) => {
      const config = configById.get(row.id);
      return {
        ...row,
        ...(config === undefined ? {} : { config: config.config ?? {} }),
        ...(config?.disabled === undefined ? {} : { disabled: config.disabled }),
        ...(config?.disabledRaw === undefined ? {} : { disabledRaw: config.disabledRaw }),
      };
    });
    for (const [id, config] of configById) {
      if (!rows.some((row) => row.id === id)) rows.push({ id, name: config.name, config: config.config ?? {}, ...(config.disabled === undefined ? {} : { disabled: config.disabled }) });
    }
    return {
      roots,
      installed: inventory.plugins ?? [],
      localMappings: inventory.localMappings ?? [],
      rows,
      protectedRowIds: inventory.protectedRowIds ?? (typeof facts.protectedRowIds !== 'undefined' ? facts.protectedRowIds : []),
      protectedPackages: inventory.protectedPackages ?? facts.protectedPackages ?? [],
      excludePackages: inventory.excludePackages ?? facts.excludePackages ?? [],
      providerRoutes: inventory.providerRoutes ?? facts.providerRoutes ?? [],
      ...(hostAdapter.host?.profilePatch === undefined ? {} : { canWriteProfileRows: true }),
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
      pluginConfigs: await hostAdapter.pluginConfigs(inventory),
      omissions: rowCoverageOmissions(inventory.rowOmissions),
      ...(hostCwd === undefined ? {} : { hostCwd }),
      ...(hostHome === undefined ? {} : { hostHome }),
      ...(typeof capture === 'function' ? await capture() : capture ?? {}),
    };
  };
  return buildDesktopPort({
    captureSnapshot,
    projectSnapshot,
    transaction: resolvedTransaction,
    profileDir: resolvedProfileDir,
    dshVersion: facts.dshVersion ?? hostAdapter.dshVersion,
    capture: baseCapture,
    target: baseTarget,
    policy,
    ...(approvals === null ? {} : { approvals }),
  });
}
