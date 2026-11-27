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
    const canonical = typeof record.name === 'string' && record.name.length > 0
      ? record.name
      : typeof record.slot === 'string' ? record.slot : undefined;
    const slot = typeof record.slot === 'string' && record.slot.length > 0 ? record.slot : canonical;
    const names = namesOf(record);
    const canonicalExcluded = canonical !== undefined && excludePackages.has(canonical);
    const canonicalProtected = canonical !== undefined && protectedPackages.has(canonical);
    if (canonical !== undefined && isDshSyncPackage(canonical)) {
      for (const name of names) selfPackages.add(name);
    } else {
      for (const name of names) if (isDshSyncPackage(name)) selfPackages.add(name);
    }
    if (canonicalExcluded) for (const name of names) excludePackages.add(name);
    else if (slot !== undefined && names.some((name) => excludePackages.has(name))) {
      for (const name of names) if (name !== canonical) excludePackages.add(name);
    }
    if (canonicalProtected) for (const name of names) protectedPackages.add(name);
    else if (slot !== undefined && names.some((name) => protectedPackages.has(name))) {
      for (const name of names) if (name !== canonical) protectedPackages.add(name);
    }
    if (record.source?.kind === 'built-in') for (const name of names) builtinPackages.add(name);
    if (record.source?.kind === 'local') for (const name of names) localPackages.add(name);
  }
  for (const row of Array.isArray(target?.rows) ? target.rows : []) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue;
    rowsById.set(row.id, row);
    const names = [row.id, row.slot, row.name].filter((name) => typeof name === 'string' && name.length > 0);
    const slot = typeof row.slot === 'string' && row.slot.length > 0 ? row.slot : row.name;
    if (row.protected === true || row.local === true || row.deviceLocal === true || row.managed === false) {
      protectedRowIds.add(row.id);
    }
    if (names.some((name) => isDshSyncPackage(name))
      || (typeof row.name === 'string' && excludePackages.has(row.name))
      || (typeof slot === 'string' && (excludePackages.has(slot) || protectedPackages.has(slot)))) {
      protectedRowIds.add(row.id);
    }
    if (names.some((name) => protectedPackages.has(name))) protectedRowIds.add(row.id);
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
