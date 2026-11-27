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

export function targetFacts(target) {
  return {
    excludePackages: Array.isArray(target?.excludePackages) ? target.excludePackages : [],
    protectedPackages: Array.isArray(target?.protectedPackages) ? target.protectedPackages : [],
    protectedRowIds: new Set([
      ...(Array.isArray(target?.protectedRowIds) ? target.protectedRowIds : []),
      ...(Array.isArray(target?.protectedRows) ? target.protectedRows : []),
    ]),
    providerRoutes: Array.isArray(target?.providerRoutes) ? target.providerRoutes : [],
  };
}

export function packageExclusionReason(facts, ...names) {
  const clean = names.filter((name) => typeof name === 'string' && name.length > 0);
  if (clean.some((name) => isDshSyncPackage(name) || facts.excludePackages.includes(name))) return 'self-package';
  if (clean.some((name) => facts.protectedPackages.includes(name))) return 'protected-package';
  return undefined;
}

export function excludedRowName(facts, ...names) {
  return names.some((name) => typeof name === 'string' && (
    isDshSyncPackage(name)
    || facts.excludePackages.includes(name)
    || facts.protectedPackages.includes(name)
  ));
}
