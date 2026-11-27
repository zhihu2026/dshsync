import { SnapshotError } from './canonical.mjs';
import { isDshSyncPackage, rowHasCondition } from './facts.mjs';
import { assertItemCategory } from './items.mjs';
import { isPackageName } from './policy.mjs';

const ORDER_KEYS = new Set(['order:bundles', 'order:rows']);

function invalidOrder(message) {
  return new SnapshotError('INVALID_ORDER', message);
}

function rowRecordsFromItems(items) {
  const rows = new Map();
  for (const item of items) {
    if (item?.kind !== 'setting' || typeof item.key !== 'string' || !item.key.startsWith('plugin-row:')) continue;
    const rest = item.key.slice('plugin-row:'.length);
    const hash = rest.indexOf('#');
    if (hash <= 0 || hash === rest.length - 1) {
      rows.set(`invalid-${item.key}`, { valid: false });
      continue;
    }
    let id;
    try {
      id = decodeURIComponent(rest.slice(0, hash));
    } catch {
      rows.set(`invalid-${item.key}`, { valid: false });
      continue;
    }
    const name = rest.slice(hash + 1);
    const value = item.value;
    const valid = typeof value?.name === 'string' && value.name.length > 0
      && value.name === name
      && typeof value.disabled === 'boolean';
    if (!valid || rows.has(id)) {
      rows.set(id, { valid: false });
    } else {
      rows.set(id, { valid: true, name, disabled: value.disabled });
    }
  }
  return rows;
}

/** Validate order payloads, identities, category and duplicate membership. */
export function validateOrderItems(items) {
  if (!Array.isArray(items)) throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot items must be an array');
  const rowRecords = rowRecordsFromItems(items);
  const result = {};
  const seenOrderKeys = new Set();
  for (const item of items) {
    if (item?.kind !== 'order') continue;
    assertItemCategory(item);
    if (!ORDER_KEYS.has(item.key)) throw invalidOrder(`unsupported order key: ${item.key}`);
    if (seenOrderKeys.has(item.key)) throw invalidOrder(`duplicate order item: ${item.key}`);
    seenOrderKeys.add(item.key);
    if (!Array.isArray(item.value)) throw invalidOrder(`${item.key} value must be an array`);
    if (item.value.length > 10_000) throw invalidOrder(`${item.key} has too many entries`);
    const seen = new Set();
    for (const entry of item.value) {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw invalidOrder(`${item.key} entries must be non-empty strings`);
      }
      if (entry.length > 1024 || /[\u0000-\u001f\u007f]/.test(entry)) {
        throw invalidOrder(`${item.key} entry is not a safe identity: ${entry}`);
      }
      if (seen.has(entry)) throw invalidOrder(`${item.key} repeats ${entry}`);
      seen.add(entry);
      if (item.key === 'order:bundles' && !isPackageName(entry)) {
        throw invalidOrder(`order:bundles entry is not a package identity: ${entry}`);
      }
      if (item.key === 'order:rows') {
        const row = rowRecords.get(entry);
        if (row === undefined || row.valid !== true) {
          throw invalidOrder(`order:rows entry has no valid matching row item: ${entry}`);
        }
        if (row.disabled !== false) throw invalidOrder(`order:rows entry names a disabled row: ${entry}`);
      }
    }
    result[item.key] = [...item.value];
  }
  return result;
}

function setOf(values) {
  return new Set(Array.isArray(values) ? values.filter((value) => typeof value === 'string') : []);
}

function targetSets(target) {
  const installed = Array.isArray(target?.installed) ? target.installed : [];
  const builtins = setOf(target?.builtinPackages);
  const locals = setOf(target?.localPackages);
  const preserved = setOf(target?.preservedPackages);
  const self = new Set();
  for (const record of installed) {
    if (record === null || typeof record !== 'object') continue;
    const names = [record.name, record.slot, record.source?.name, record.source?.alias]
      .filter((name) => typeof name === 'string');
    if (record.source?.kind === 'built-in') for (const name of names) builtins.add(name);
    if (record.source?.kind === 'local') for (const name of names) locals.add(name);
    if (names.some((name) => isDshSyncPackage(name))) {
      for (const name of names) self.add(name);
    }
  }
  return {
    exclude: setOf(target?.excludePackages),
    protectedPackages: setOf(target?.protectedPackages),
    builtins,
    locals,
    preserved,
    self,
    protectedRowIds: new Set([
      ...setOf(target?.protectedRowIds),
      ...setOf(target?.protectedRows),
    ]),
  };
}

function mergeOrder(before, requested, preserved) {
  const preservedSet = new Set(preserved);
  const requestedSet = new Set(requested);
  const effective = [];
  let index = 0;
  for (const entry of before) {
    if (preservedSet.has(entry)) effective.push(entry);
    else if (index < requested.length) effective.push(requested[index++]);
  }
  while (index < requested.length) effective.push(requested[index++]);
  const removed = before.filter((entry) => !preservedSet.has(entry) && !requestedSet.has(entry));
  return { effective, removed };
}

/**
 * Validate and project snapshot order against trusted target facts. M4 only
 * returns the plan; M6/M5 own applying bundle or row enablement.
 */
export function projectOrders({ items, target } = {}) {
  if (!Array.isArray(items)) throw new SnapshotError('INVALID_ITEMS', 'items must be an array');
  for (const item of items) assertItemCategory(item);
  const orders = validateOrderItems(items);
  const facts = targetSets(target);
  const beforeBundles = Array.isArray(target?.bundleOrder) ? [...target.bundleOrder] : [];
  const beforeRows = Array.isArray(target?.rowOrder) ? [...target.rowOrder] : [];

  const isExcludedPackage = (name) => typeof name === 'string' && (
    isDshSyncPackage(name)
    || facts.self.has(name)
    || facts.exclude.has(name)
    || facts.protectedPackages.has(name)
  );
  const isPreservedBundle = (name) => typeof name === 'string' && (
    isExcludedPackage(name)
    || facts.builtins.has(name)
    || facts.locals.has(name)
    || facts.preserved.has(name)
  );
  const bundlesPresent = Object.hasOwn(orders, 'order:bundles');
  const rawBundles = orders['order:bundles'] ?? [];
  const requestedBundles = bundlesPresent
    ? [...new Set(rawBundles.filter((name) => !isPreservedBundle(name)))]
    : [];
  const excludedBundles = rawBundles.filter((name) => isPreservedBundle(name));
  const preservedBundles = beforeBundles.filter(isPreservedBundle);
  const mergedBundles = bundlesPresent
    ? mergeOrder(beforeBundles, requestedBundles, preservedBundles)
    : { effective: [...beforeBundles], removed: [] };
  const bundles = {
    present: bundlesPresent,
    requested: requestedBundles,
    managedSlots: [...requestedBundles],
    preserved: preservedBundles,
    before: beforeBundles,
    ...mergedBundles,
    excludedRequested: excludedBundles,
  };

  const rowMap = new Map();
  for (const row of Array.isArray(target?.rows) ? target.rows : []) {
    if (row !== null && typeof row === 'object' && typeof row.id === 'string') rowMap.set(row.id, row);
  }
  const isPreservedRow = (id) => {
    const row = rowMap.get(id);
    if (row === undefined) return facts.protectedRowIds.has(id);
    if (row.local === true || row.deviceLocal === true || row.protected === true || row.managed === false) return true;
    if (rowHasCondition(row)) return true;
    if (facts.protectedRowIds.has(id)) return true;
    return [id, row.slot, row.name].some((name) => typeof name === 'string' && (
      isDshSyncPackage(name) || facts.exclude.has(name) || facts.protectedPackages.has(name)
    ));
  };
  const rowsPresent = Object.hasOwn(orders, 'order:rows');
  const rawRows = orders['order:rows'] ?? [];
  const requestedRows = rowsPresent
    ? [...new Set(rawRows.filter((id) => !isPreservedRow(id)))]
    : [];
  const excludedRows = rawRows.filter(isPreservedRow);
  const preservedRows = beforeRows.filter(isPreservedRow);
  const mergedRows = rowsPresent
    ? mergeOrder(beforeRows, requestedRows, preservedRows)
    : { effective: [...beforeRows], removed: [] };
  const rows = {
    present: rowsPresent,
    requested: requestedRows,
    managedIds: [...requestedRows],
    preserved: preservedRows,
    before: beforeRows,
    ...mergedRows,
    excludedRequested: excludedRows,
  };

  return { bundles, rows, blocked: false };
}
