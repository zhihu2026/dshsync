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

function isName(value) {
  return typeof value === 'string' && value.length > 0;
}

function aliasSlotsOf(record, canonical, slot) {
  const aliases = new Set();
  if (isName(slot)) aliases.add(slot);
  if (isName(record?.source?.alias)) aliases.add(record.source.alias);
  if (aliases.size === 0 && isName(canonical)) aliases.add(canonical);
  return aliases;
}

function recordIdentity(record) {
  const canonical = isName(record?.name) ? record.name : (isName(record?.slot) ? record.slot : undefined);
  if (canonical === undefined) return undefined;
  const slot = isName(record.slot) ? record.slot : canonical;
  return { canonical, slot, aliases: aliasSlotsOf(record, canonical, slot), record };
}

function declaredMembership(declared, canonicalNames, slotNames) {
  const canonical = new Set();
  const slots = new Set();
  for (const name of declared) {
    if (canonicalNames.has(name)) canonical.add(name);
    else if (slotNames.has(name)) slots.add(name);
    else {
      canonical.add(name);
      slots.add(name);
    }
  }
  return { canonical, slots };
}

/**
 * Immutable target facts, kept structurally separate: declared and installed
 * canonical names in one set family, explicit and canonically-derived slot
 * identities in another. A canonical fact never becomes a canonical fact for
 * another package merely because an alias string collides with its name.
 */
export function targetFacts(target) {
  const records = [];
  const canonicalNames = new Set();
  const slotNames = new Set();
  for (const record of Array.isArray(target?.installed) ? target.installed : []) {
    if (record === null || typeof record !== 'object') continue;
    const identity = recordIdentity(record);
    if (identity === undefined) continue;
    records.push(identity);
    canonicalNames.add(identity.canonical);
    for (const alias of identity.aliases) slotNames.add(alias);
  }

  const declaredExclude = Array.isArray(target?.excludePackages) ? target.excludePackages : [];
  const declaredProtect = Array.isArray(target?.protectedPackages) ? target.protectedPackages : [];
  const exclude = declaredMembership(declaredExclude, canonicalNames, slotNames);
  const protect = declaredMembership(declaredProtect, canonicalNames, slotNames);

  const selfCanonical = new Set();
  const selfSlots = new Set();
  const excludedSlots = exclude.slots;
  const protectedSlots = protect.slots;
  const builtinSlots = new Set(Array.isArray(target?.builtinPackages) ? target.builtinPackages : []);
  const localSlots = new Set(Array.isArray(target?.localPackages) ? target.localPackages : []);
  const preservedSlots = new Set(Array.isArray(target?.preservedPackages) ? target.preservedPackages : []);

  for (const identity of records) {
    const { canonical, record } = identity;
    if (isDshSyncPackage(canonical)) {
      selfCanonical.add(canonical);
      for (const alias of identity.aliases) selfSlots.add(alias);
    } else {
      for (const alias of identity.aliases) if (isDshSyncPackage(alias)) selfSlots.add(alias);
    }
    if (exclude.canonical.has(canonical)) {
      for (const alias of identity.aliases) excludedSlots.add(alias);
    }
    if (protect.canonical.has(canonical)) {
      for (const alias of identity.aliases) protectedSlots.add(alias);
    }
    if (record.source?.kind === 'built-in') for (const alias of identity.aliases) builtinSlots.add(alias);
    if (record.source?.kind === 'local') for (const alias of identity.aliases) localSlots.add(alias);
  }

  const protectedRowIds = new Set([
    ...(Array.isArray(target?.protectedRowIds) ? target.protectedRowIds : []),
    ...(Array.isArray(target?.protectedRows) ? target.protectedRows : []),
  ]);
  const rowsById = new Map();
  for (const row of Array.isArray(target?.rows) ? target.rows : []) {
    if (row === null || typeof row !== 'object' || !isName(row.id)) continue;
    rowsById.set(row.id, row);
    const rowName = isName(row.name) ? row.name : row.slot;
    const rowSlot = isName(row.slot) ? row.slot : rowName;
    if (row.protected === true || row.local === true || row.deviceLocal === true || row.managed === false
      || (isName(rowName) && (
        isDshSyncPackage(rowName)
        || selfCanonical.has(rowName)
        || exclude.canonical.has(rowName)
        || protect.canonical.has(rowName)
      ))
      || (isName(rowSlot) && (
        isDshSyncPackage(rowSlot)
        || selfSlots.has(rowSlot)
        || excludedSlots.has(rowSlot)
        || protectedSlots.has(rowSlot)
      ))) {
      protectedRowIds.add(row.id);
    }
  }
  return {
    excludedCanonical: exclude.canonical,
    protectedCanonical: protect.canonical,
    selfCanonical,
    excludedSlots,
    protectedSlots,
    selfSlots,
    builtinSlots,
    localSlots,
    preservedSlots,
    protectedRowIds,
    rowsById,
    providerRoutes: Array.isArray(target?.providerRoutes) ? target.providerRoutes : [],
  };
}

export function packageExclusionReason(facts, canonicalName, slotName) {
  if (isDshSyncPackage(canonicalName)
    || isDshSyncPackage(slotName)
    || facts.selfCanonical.has(canonicalName)
    || facts.selfSlots.has(slotName)
    || facts.excludedCanonical.has(canonicalName)
    || facts.excludedSlots.has(slotName)) return 'self-package';
  if (facts.protectedCanonical.has(canonicalName) || facts.protectedSlots.has(slotName)) return 'protected-package';
  return undefined;
}

export function excludedRowName(facts, canonicalName, slotName) {
  if (isDshSyncPackage(canonicalName) || isDshSyncPackage(slotName)
    || facts.selfCanonical.has(canonicalName) || facts.selfSlots.has(slotName)) return true;
  if (facts.excludedCanonical.has(canonicalName) || facts.excludedSlots.has(slotName)) return true;
  return facts.protectedCanonical.has(canonicalName) || facts.protectedSlots.has(slotName);
}
