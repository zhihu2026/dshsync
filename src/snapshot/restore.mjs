import { canonicalJson, SnapshotError } from './canonical.mjs';
import { isDshSyncPackage } from './capture.mjs';
import {
  createPortablePolicy,
  isDynamicValue,
  classifyField,
  validatePortableValue,
  validatePackageSource,
  sanitizePackageSource,
  decodeConfigFieldPath,
  FIELD_PORTABILITY,
} from './policy.mjs';
import { planSnapshotFiles, SNAPSHOT_CATEGORIES } from './files.mjs';
import { assertItemCategory } from './items.mjs';
import { projectOrders } from './orders.mjs';

const PROTECTED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const INDEX_PATTERN = /^(0|[1-9][0-9]*)$/;

function cloneJson(value) {
  return structuredClone(value);
}

function isConditionValue(value) {
  return isDynamicValue(value) || (typeof value === 'string' && value.trim().startsWith('!!js'));
}

function rowHasCondition(row) {
  return row !== undefined && row !== null && (
    isConditionValue(row.disabled)
    || isConditionValue(row.disabledRaw)
    || isConditionValue(row.rawDisabled)
    || isConditionValue(row.disabledExpression)
    || isConditionValue(row.condition)
  );
}

function occupantReason(facts, current, slot) {
  if (current === undefined) return undefined;
  const names = [slot, current.slot, current.name, current.source?.name, current.source?.alias];
  if (current.source?.kind === 'built-in') return 'built-in-occupant';
  const exclusion = packageExclusionReason(facts, ...names);
  if (exclusion !== undefined || current.protected === true) return 'protected-occupant';
  if (current.source?.kind === 'local') return 'unverified-local-occupant';
  return undefined;
}

function sourceValidForRecord(record, slot) {
  if (record === undefined) return false;
  const result = validatePackageSource({
    name: record.name,
    version: record.version,
    source: record.source,
    contentFingerprint: record.contentFingerprint,
    alias: record.slot ?? slot,
  });
  return result.ok === true;
}

function targetFacts(target) {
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

function excludedRowName(facts, ...names) {
  return names.some((name) => (
    typeof name === 'string'
    && (isDshSyncPackage(name) || facts.excludePackages.includes(name) || facts.protectedPackages.includes(name))
  ));
}

function knownProviderRoute(facts, plugin, route) {
  return facts.providerRoutes.includes(route) || facts.providerRoutes.includes(`${plugin}:${route}`);
}

function packageExclusionReason(facts, ...names) {
  const clean = names.filter((name) => typeof name === 'string' && name.length > 0);
  if (clean.some((name) => isDshSyncPackage(name) || facts.excludePackages.includes(name))) return 'self-package';
  if (clean.some((name) => facts.protectedPackages.includes(name))) return 'protected-package';
  return undefined;
}

function sourcesAgree(existing, incoming) {
  if (existing === undefined || incoming === undefined) return false;
  try {
    const left = sanitizePackageSource(existing);
    const right = sanitizePackageSource(incoming);
    if (left === null || right === null) return false;
    return canonicalJson(left) === canonicalJson(right);
  } catch {
    return false;
  }
}

function parsePluginKey(key) {
  const configPrefix = 'plugin-config:';
  const rowPrefix = 'plugin-row:';
  if (typeof key !== 'string') return undefined;
  const decodeId = (value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return undefined;
    }
  };
  if (key.startsWith(configPrefix)) {
    const rest = key.slice(configPrefix.length);
    const first = rest.indexOf('#');
    const second = rest.indexOf('#', first + 1);
    if (first <= 0 || second <= first + 1 || second === rest.length - 1) return undefined;
    const id = decodeId(rest.slice(0, first));
    const plugin = rest.slice(first + 1, second);
    const field = rest.slice(second + 1);
    if (id === undefined || plugin.length === 0 || field.length === 0) return undefined;
    return { kind: 'config', id, plugin, field };
  }
  if (key.startsWith(rowPrefix)) {
    const rest = key.slice(rowPrefix.length);
    const separator = rest.indexOf('#');
    if (separator <= 0 || separator === rest.length - 1) return undefined;
    const id = decodeId(rest.slice(0, separator));
    const plugin = rest.slice(separator + 1);
    if (id === undefined || plugin.length === 0) return undefined;
    return { kind: 'row', id, plugin };
  }
  return undefined;
}

function parseFieldPath(field) {
  return decodeConfigFieldPath(field);
}

function own(node, key) {
  return node !== null && typeof node === 'object' && Object.hasOwn(node, key) ? node[key] : undefined;
}

function expectContainer(existing) {
  if (existing === undefined) return { create: {} };
  if (isConditionValue(existing)) return { error: 'target-expression' };
  if (Array.isArray(existing) || existing === null || typeof existing !== 'object') {
    return { error: 'path-conflict' };
  }
  return { container: existing };
}

function ensureContainer(node, segment) {
  if (isConditionValue(node) || Array.isArray(node)) return { error: 'target-expression' };
  if (node === null || typeof node !== 'object') return { error: 'path-conflict' };
  const expected = expectContainer(own(node, segment));
  if (expected.error !== undefined) return expected;
  if (expected.create !== undefined) node[segment] = expected.create;
  return { container: node[segment] };
}

function containsCondition(value, depth = 0) {
  if (depth > 8) return true;
  if (isConditionValue(value)) return true;
  if (Array.isArray(value)) return value.some((entry) => containsCondition(entry, depth + 1));
  if (value !== null && typeof value === 'object') {
    return Object.keys(value).some((key) => containsCondition(value[key], depth + 1));
  }
  return false;
}

function targetLeafError(descriptor, existing) {
  if (existing === undefined) return undefined;
  if (containsCondition(existing)) return 'target-expression';
  const list = descriptor.type === 'string[]' || descriptor.type === 'integer[]';
  if (list) return Array.isArray(existing) ? undefined : 'target-incompatible';
  return Array.isArray(existing) || existing === null || typeof existing === 'object'
    ? 'target-incompatible'
    : undefined;
}

function setField(config, segments, value, descriptor) {
  let node = config;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const result = ensureContainer(node, segments[index]);
    if (result.error !== undefined) return { error: result.error };
    node = result.container;
  }
  if (Array.isArray(node)) return { error: 'path-conflict' };
  const last = segments.at(-1);
  const previous = own(node, last);
  const error = targetLeafError(descriptor, previous);
  if (error !== undefined) return { error };
  node[last] = cloneJson(value);
  return { previous };
}

function targetRows(target) {
  if (Array.isArray(target?.rows)) return target.rows;
  if (target?.rows !== undefined) throw new SnapshotError('INVALID_TARGET', 'target.rows must be an array');
  return [];
}

/**
 * Merge portable per-row configuration and enablement into caller-resolved
 * effective target rows. Values are validated before any row can be created;
 * only authorized leaves are written; unrelated rows/fields stay untouched.
 */
export function projectPluginRows({ items, policy, target } = {}) {
  if (!Array.isArray(items)) throw new SnapshotError('INVALID_ITEMS', 'items must be an array');
  const effectivePolicy = policy ?? createPortablePolicy();
  const inputRows = targetRows(target);
  const facts = targetFacts(target);

  const rows = [];
  const byId = new Map();
  const changes = new Map();
  for (const row of inputRows) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || row.id.length === 0
      || typeof row.name !== 'string' || row.name.length === 0) {
      throw new SnapshotError('INVALID_TARGET', 'each target row needs a stable id and plugin name');
    }
    if (byId.has(row.id)) throw new SnapshotError('INVALID_TARGET', `duplicate target row id: ${row.id}`);
    const copy = cloneJson(row);
    if (copy.config === undefined) copy.config = {};
    if (copy.config === null || typeof copy.config !== 'object' || Array.isArray(copy.config)) {
      throw new SnapshotError('INVALID_TARGET', `target config for row ${row.id} must be an object`);
    }
    byId.set(row.id, copy);
    rows.push(copy);
    changes.set(row.id, { id: row.id, changed: false, patch: 'keep' });
  }

  const applied = [];
  const refused = [];
  const createRow = (id, plugin) => {
    const row = { id, name: plugin, config: {} };
    byId.set(id, row);
    rows.push(row);
    changes.set(id, { id, changed: true, patch: 'create' });
    return row;
  };
  const markChanged = (id) => {
    const change = changes.get(id);
    change.changed = true;
    if (change.patch !== 'create') change.patch = 'update';
  };

  for (const item of items) {
    if (item?.category !== SNAPSHOT_CATEGORIES.PLUGIN) continue;
    if (item.kind !== 'setting' || !item.key.startsWith('plugin-config:') && !item.key.startsWith('plugin-row:')) continue;
    const parsed = parsePluginKey(item.key);
    if (parsed === undefined) {
      refused.push({ key: item.key, reason: 'invalid-key' });
      continue;
    }
    const targetRow = byId.get(parsed.id);
    if (excludedRowName(facts, parsed.plugin) || (typeof targetRow?.slot === 'string' && excludedRowName(facts, targetRow.slot))) {
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'self-package' });
      continue;
    }
    if (targetRow?.local === true) {
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'local-row' });
      continue;
    }
    if (targetRow?.deviceLocal === true) {
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'device-local-row' });
      continue;
    }
    if (facts.protectedRowIds.has(parsed.id) || targetRow?.protected === true || targetRow?.managed === false) {
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'protected-row' });
      continue;
    }

    if (parsed.kind === 'row') {
      const disabled = typeof item.value === 'boolean'
        ? item.value
        : item.value !== null && typeof item.value === 'object' && typeof item.value.disabled === 'boolean'
          ? item.value.disabled
          : undefined;
      if (disabled === undefined) {
        refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'invalid-enablement' });
        continue;
      }
      if (item.value !== null && typeof item.value === 'object'
        && typeof item.value.name === 'string' && item.value.name !== parsed.plugin) {
        refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'row-name-mismatch' });
        continue;
      }
      const existingRow = byId.get(parsed.id);
      if (rowHasCondition(existingRow)) {
        refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'target-expression' });
        continue;
      }
      let row = existingRow;
      const created = row === undefined;
      if (created) row = createRow(parsed.id, parsed.plugin);
      if (row.name !== parsed.plugin) {
        if (created) {
          byId.delete(parsed.id);
          rows.splice(rows.indexOf(row), 1);
          changes.delete(parsed.id);
        }
        refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'row-name-mismatch' });
        continue;
      }
      const previous = row.disabled;
      const changed = previous !== disabled;
      if (changed) {
        row.disabled = disabled;
        markChanged(parsed.id);
      }
      applied.push({
        rowId: parsed.id,
        plugin: parsed.plugin,
        field: 'disabled',
        previous,
        value: disabled,
        changed,
      });
      continue;
    }

    const segments = parseFieldPath(parsed.field);
    if (segments === undefined) {
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, field: parsed.field, reason: 'invalid-path' });
      continue;
    }
    if (isDynamicValue(item.value)) {
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, field: parsed.field, reason: 'dynamic-value' });
      continue;
    }
    const descriptor = classifyField(effectivePolicy, parsed.plugin, segments);
    if (descriptor.portability !== FIELD_PORTABILITY.PORTABLE) {
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, field: parsed.field, reason: 'nonportable-field' });
      continue;
    }
    const validated = validatePortableValue(descriptor, item.value);
    if (!validated.ok) {
      refused.push({
        key: item.key,
        rowId: parsed.id,
        plugin: parsed.plugin,
        field: parsed.field,
        reason: validated.reason,
      });
      continue;
    }
    const existingRow = byId.get(parsed.id);
    if (existingRow !== undefined && isConditionValue(existingRow.config)) {
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'config-root-expression' });
      continue;
    }
    const providerRouteField = effectivePolicy.pluginSchemas?.[parsed.plugin]?.providerRouteField;
    if (typeof providerRouteField === 'string' && segments[0] === providerRouteField && segments.length >= 3) {
      const route = segments[1];
      const providers = existingRow?.config?.[providerRouteField];
      const routeObject = providers !== null && typeof providers === 'object' && !Array.isArray(providers)
        && Object.hasOwn(providers, route)
        ? providers[route]
        : undefined;
      if (routeObject !== undefined && isConditionValue(routeObject)) {
        refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'target-expression' });
        continue;
      }
      if ((routeObject === undefined || routeObject === null || typeof routeObject !== 'object')
        && !knownProviderRoute(facts, parsed.plugin, route)) {
        refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'unknown-provider-route' });
        continue;
      }
    }

    let row = byId.get(parsed.id);
    const created = row === undefined;
    if (created) row = createRow(parsed.id, parsed.plugin);
    if (row.name !== parsed.plugin) {
      if (created) {
        byId.delete(parsed.id);
        rows.splice(rows.indexOf(row), 1);
        changes.delete(parsed.id);
      }
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, reason: 'row-name-mismatch' });
      continue;
    }
    const result = setField(row.config, segments, item.value, descriptor);
    if (result.error !== undefined) {
      if (created) {
        byId.delete(parsed.id);
        rows.splice(rows.indexOf(row), 1);
        changes.delete(parsed.id);
      }
      refused.push({ key: item.key, rowId: parsed.id, plugin: parsed.plugin, field: parsed.field, reason: result.error });
      continue;
    }
    const changed = JSON.stringify(result.previous) !== JSON.stringify(item.value);
    if (changed) markChanged(parsed.id);
    applied.push({
      rowId: parsed.id,
      plugin: parsed.plugin,
      field: parsed.field,
      previous: result.previous,
      value: cloneJson(item.value),
      changed,
    });
  }

  return {
    rows,
    changes: [...changes.values()],
    applied,
    refused,
    blocked: refused.length > 0,
  };
}

/** Backwards-compatible name for the row-aware projection. */
export const projectPluginConfigs = projectPluginRows;

function indexBySlot(records) {
  const map = new Map();
  if (!Array.isArray(records)) return map;
  for (const record of records) {
    if (record !== null && typeof record === 'object' && typeof record.name === 'string') {
      const slot = typeof record.slot === 'string' && record.slot.length > 0 ? record.slot : record.name;
      map.set(slot, record);
    }
  }
  return map;
}

/**
 * Decide how each validated plugin descriptor reaches the target. A target
 * local mapping with the same full content hash is kept, never replaced; a
 * mapping with a different hash blocks instead of overwriting device state.
 */
export function projectPluginPackages({ items, target } = {}) {
  if (!Array.isArray(items)) throw new SnapshotError('INVALID_ITEMS', 'items must be an array');
  const installed = indexBySlot(target?.installed);
  const localMappings = indexBySlot(target?.localMappings);
  const facts = targetFacts(target);
  const actions = [];

  for (const item of items) {
    if (item?.kind !== 'plugin' || item.category !== 'plugin' || !item.key.startsWith('plugin:')) continue;
    const slot = item.key.slice('plugin:'.length);
    const value = item.value;
    if (value === null || typeof value !== 'object' || typeof value.version !== 'string'
      || typeof value.name !== 'string') {
      actions.push({ slot, name: slot, packageName: slot, action: 'blocked', reason: 'invalid-plugin-item', version: value?.version });
      continue;
    }
    if (typeof value.slot === 'string' && value.slot !== slot) {
      actions.push({ slot, name: value.name, packageName: value.name, action: 'blocked', reason: 'slot-mismatch', version: value.version });
      continue;
    }
    const canonicalName = value.name;
    const exclusion = packageExclusionReason(
      facts,
      slot,
      canonicalName,
      value.source?.name,
      value.source?.alias,
    );
    if (exclusion !== undefined) {
      actions.push({
        slot,
        name: canonicalName,
        packageName: canonicalName,
        action: 'blocked',
        reason: exclusion,
        version: value.version,
      });
      continue;
    }
    const validation = validatePackageSource({
      name: canonicalName,
      version: value.version,
      source: value.source,
      contentFingerprint: value.contentFingerprint,
      alias: slot,
    });
    if (!validation.ok) {
      actions.push({
        slot,
        name: canonicalName,
        packageName: canonicalName,
        action: 'blocked',
        reason: validation.reason,
        version: value.version,
      });
      continue;
    }
    const sameIdentity = (record) => record.name === canonicalName;
    const local = localMappings.get(slot);
    if (local !== undefined) {
      if (sameIdentity(local) && local.version === value.version
        && local.contentFingerprint === value.contentFingerprint) {
        actions.push({
          slot,
          name: canonicalName,
          packageName: canonicalName,
          action: 'keep-local',
          version: value.version,
          reason: 'local-mapping-match',
          contentFingerprint: value.contentFingerprint,
        });
      } else {
        actions.push({
          slot,
          name: canonicalName,
          packageName: canonicalName,
          action: 'blocked',
          reason: 'local-mapping-mismatch',
          version: value.version,
        });
      }
      continue;
    }
    const current = installed.get(slot);
    const blockedOccupant = occupantReason(facts, current, slot);
    if (blockedOccupant !== undefined) {
      actions.push({
        slot,
        name: canonicalName,
        packageName: canonicalName,
        action: 'blocked',
        reason: blockedOccupant,
        version: value.version,
      });
      continue;
    }
    if (value.source.kind === 'local') {
      actions.push({
        slot,
        name: canonicalName,
        packageName: canonicalName,
        action: 'blocked',
        reason: 'local-mapping-missing',
        version: value.version,
      });
      continue;
    }
    if (current !== undefined && sameIdentity(current)
      && current.version === value.version
      && current.contentFingerprint === value.contentFingerprint
      && sourceValidForRecord(current, slot)
      && sourcesAgree(current.source, value.source)) {
      actions.push({
        slot,
        name: canonicalName,
        packageName: canonicalName,
        action: 'keep',
        version: value.version,
        reason: 'installed-content-match',
        contentFingerprint: value.contentFingerprint,
        source: sanitizePackageSource(value.source),
      });
      continue;
    }
    actions.push({
      slot,
      name: canonicalName,
      packageName: canonicalName,
      action: 'install',
      version: value.version,
      source: sanitizePackageSource(value.source),
      contentFingerprint: value.contentFingerprint,
      verifyStagedContent: true,
      ...(current === undefined ? {} : {
        replacesVersion: current.version,
        ...(typeof current.contentFingerprint === 'string'
          ? { replacesFingerprint: current.contentFingerprint }
          : {}),
      }),
    });
  }

  actions.sort((left, right) => (left.slot < right.slot ? -1 : left.slot > right.slot ? 1 : 0));
  return { actions, blocked: actions.some((action) => action.action === 'blocked') };
}

/** Combined read-only projection: file plan, package decisions and config rows. */
export function projectSnapshot({ snapshot, target = {}, policy } = {}) {
  if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.items)) {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot.items must be an array');
  }
  for (const item of snapshot.items) assertItemCategory(item);
  const effectivePolicy = policy ?? createPortablePolicy();
  const files = planSnapshotFiles({ snapshot, roots: target.roots ?? {} });
  const plugins = projectPluginPackages({ items: snapshot.items, target });
  const configs = projectPluginRows({ items: snapshot.items, policy: effectivePolicy, target });
  const orders = projectOrders({ items: snapshot.items, target });
  return {
    files,
    plugins,
    configs,
    orders,
    blocked: plugins.blocked || configs.blocked,
  };
}
