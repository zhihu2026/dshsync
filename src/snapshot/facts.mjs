import { isDynamicValue } from './policy.mjs';

/** DSHSYNC must never sync, install, configure or reorder itself. */
export function isDshSyncPackage(name) {
  return typeof name === 'string' && /dshsync/i.test(name);
}

export function isConditionValue(value) {
  return isDynamicValue(value) || (typeof value === 'string' && value.trim().startsWith('!!js'));
}

export function hasRawCondition(...values) {
  return values.some((value) => isConditionValue(value));
}

export function rowHasCondition(row) {
  return row !== undefined && row !== null && (
    isConditionValue(row.disabled)
    || isConditionValue(row.disabledRaw)
    || isConditionValue(row.rawDisabled)
    || isConditionValue(row.disabledExpression)
    || isConditionValue(row.condition)
  );
}

export function containsCondition(value, depth = 0) {
  if (depth > 8) return true;
  if (isConditionValue(value)) return true;
  if (Array.isArray(value)) return value.some((entry) => containsCondition(entry, depth + 1));
  if (value !== null && typeof value === 'object') {
    return Object.keys(value).some((key) => containsCondition(value[key], depth + 1));
  }
  return false;
}

function namesOf(record) {
  return [record?.name, record?.slot, record?.source?.name, record?.source?.alias]
    .filter((name) => typeof name === 'string' && name.length > 0);
}

export function targetFacts(target) {
  const excludePackages = new Set(Array.isArray(target?.excludePackages) ? target.excludePackages : []);
  const protectedPackages = new Set(Array.isArray(target?.protectedPackages) ? target.protectedPackages : []);
  const selfPackages = new Set();
  const builtinPackages = new Set(Array.isArray(target?.builtinPackages) ? target.builtinPackages : []);
  const localPackages = new Set(Array.isArray(target?.localPackages) ? target.localPackages : []);
  const preservedPackages = new Set(Array.isArray(target?.preservedPackages) ? target.preservedPackages : []);
  const protectedRowIds = new Set([
    ...(Array.isArray(target?.protectedRowIds) ? target.protectedRowIds : []),
    ...(Array.isArray(target?.protectedRows) ? target.protectedRows : []),
  ]);
  const rowsById = new Map();
  const installed = Array.isArray(target?.installed) ? target.installed : [];
  for (const record of installed) {
    if (record === null || typeof record !== 'object') continue;
    const names = namesOf(record);
    if (names.some((name) => isDshSyncPackage(name))) for (const name of names) selfPackages.add(name);
    if (names.some((name) => protectedPackages.has(name))) for (const name of names) protectedPackages.add(name);
    if (names.some((name) => excludePackages.has(name))) for (const name of names) excludePackages.add(name);
    if (record.source?.kind === 'built-in') for (const name of names) builtinPackages.add(name);
    if (record.source?.kind === 'local') for (const name of names) localPackages.add(name);
  }
  for (const row of Array.isArray(target?.rows) ? target.rows : []) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue;
    rowsById.set(row.id, row);
    const names = [row.id, row.slot, row.name].filter((name) => typeof name === 'string' && name.length > 0);
    if (row.protected === true || row.local === true || row.deviceLocal === true || row.managed === false) {
      protectedRowIds.add(row.id);
    }
    if (names.some((name) => isDshSyncPackage(name)) || names.some((name) => excludePackages.has(name))) {
      for (const name of names) selfPackages.add(name);
    }
    if (names.some((name) => protectedPackages.has(name))) for (const name of names) protectedPackages.add(name);
  }
  return {
    excludePackages,
    protectedPackages,
    selfPackages,
    builtinPackages,
    localPackages,
    preservedPackages,
    protectedRowIds,
    rowsById,
    providerRoutes: Array.isArray(target?.providerRoutes) ? target.providerRoutes : [],
  };
}

export function packageExclusionReason(facts, ...names) {
  const clean = names.filter((name) => typeof name === 'string' && name.length > 0);
  if (clean.some((name) => isDshSyncPackage(name)
    || facts.excludePackages.has(name) || facts.selfPackages.has(name))) return 'self-package';
  if (clean.some((name) => facts.protectedPackages.has(name))) return 'protected-package';
  return undefined;
}

export function excludedRowName(facts, ...names) {
  return names.some((name) => typeof name === 'string' && (
    isDshSyncPackage(name)
    || facts.excludePackages.has(name)
    || facts.selfPackages.has(name)
    || facts.protectedPackages.has(name)
  ));
}
