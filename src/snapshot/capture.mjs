import { lstat, opendir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { itemFingerprint, SnapshotError } from './canonical.mjs';
import { stagedPackageFingerprint } from './package.mjs';
import {
  collectPortableConfig,
  createPortablePolicy,
  encodeConfigFieldPath,
  isDynamicValue,
  sanitizePackageSource,
  validatePackageSource,
} from './policy.mjs';
import { captureGlobalFiles, SNAPSHOT_CATEGORIES } from './files.mjs';
import {
  hasRawCondition,
  isConditionValue,
  isDshSyncPackage,
} from './facts.mjs';

export const SNAPSHOT_SCHEMA = 'dshsync/snapshot@1';

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export { isDshSyncPackage };

function excludedPackage(name, extra = []) {
  return isDshSyncPackage(name) || extra.includes(name);
}


function compareOmissions(left, right) {
  return `${left.category}\u0000${left.scope}\u0000${left.path ?? ''}\u0000${left.reason}`
    .localeCompare(`${right.category}\u0000${right.scope}\u0000${right.path ?? ''}\u0000${right.reason}`);
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function readJson(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw new SnapshotError('MANIFEST_UNREADABLE', 'a package manifest could not be read');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SnapshotError('MANIFEST_INVALID', 'a package manifest is not valid JSON');
  }
}

async function installedPackage(profileDir, name) {
  const path = join(profileDir, 'node_modules', ...name.split('/'));
  const info = await lstatOrNull(path);
  if (info === null) return undefined;
  const local = info.isSymbolicLink();
  if (!local && !info.isDirectory()) return undefined;
  let packageDir;
  try {
    packageDir = local ? await realpath(path) : path;
  } catch {
    return { unreadable: true };
  }
  const manifest = await readJson(join(packageDir, 'package.json'));
  if (manifest === undefined || manifest === null || typeof manifest !== 'object') {
    return { unreadable: true };
  }
  return {
    local,
    packageDir,
    name: typeof manifest.name === 'string' ? manifest.name : name,
    version: typeof manifest.version === 'string' ? manifest.version : undefined,
    fingerprint: await stagedPackageFingerprint(packageDir),
  };
}

function validFingerprint(value) {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

async function trustedPluginItems({ profileDir, inventory, omissions, excluded }) {
  const items = [];
  const seenSlots = new Set();
  const managed = new Map();
  const builtIn = new Set();
  const excludedNames = new Set();
  const slotById = new Map();
  const negativeRowIds = new Set();
  const attemptedSlots = new Set();
  const successfulSlots = new Set();
  for (const record of inventory.plugins ?? []) {
    if (record === null || typeof record !== 'object' || typeof record.name !== 'string') continue;
    const slot = typeof record.slot === 'string' && record.slot.length > 0
      ? record.slot
      : typeof record.dependencyName === 'string' && record.dependencyName.length > 0
        ? record.dependencyName
        : record.source?.kind === 'registry' && typeof record.source.alias === 'string' && record.source.alias.length > 0
          ? record.source.alias
          : record.name;
    const canonicalName = record.source?.kind === 'registry'
      && typeof record.source.name === 'string' && record.source.name.length > 0
      ? record.source.name
      : record.name;
    if (typeof record.patchId === 'string' && record.patchId.length > 0) {
      slotById.set(record.patchId, { slot, name: canonicalName });
    }
    const nameExcluded = excluded(record.name) || excluded(canonicalName);
    const slotExcluded = excluded(slot);
    if (nameExcluded || slotExcluded) {
      if (nameExcluded) {
        excludedNames.add(record.name);
        excludedNames.add(canonicalName);
        excludedNames.add(slot);
      }
      if (slotExcluded) excludedNames.add(slot);
      if (typeof record.patchId === 'string' && record.patchId.length > 0) negativeRowIds.add(record.patchId);
      continue;
    }
    if (record.source?.kind === 'built-in') {
      if (typeof record.patchId === 'string' && record.patchId.length > 0) {
        builtIn.add(record.patchId);
        negativeRowIds.add(record.patchId);
      }
      continue;
    }
    attemptedSlots.add(slot);
    if (typeof record.version !== 'string' || record.version.length === 0) {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: record.name, reason: 'plugin-version-missing' });
      continue;
    }
    const installKey = slot;
    const installed = await installedPackage(profileDir, installKey);
    let contentFingerprint = record.contentFingerprint;
    if (installed !== undefined && !installed.unreadable) {
      if (installed.name !== canonicalName || installed.version !== record.version) {
        omissions.push({
          category: SNAPSHOT_CATEGORIES.PLUGIN,
          scope: record.name,
          reason: 'installed-metadata-mismatch',
        });
        continue;
      }
      if (validFingerprint(contentFingerprint) && contentFingerprint !== installed.fingerprint) {
        omissions.push({
          category: SNAPSHOT_CATEGORIES.PLUGIN,
          scope: record.name,
          reason: 'content-fingerprint-mismatch',
        });
        continue;
      }
      contentFingerprint = installed.fingerprint;
    }
    if (!validFingerprint(contentFingerprint)) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: record.name,
        reason: 'content-fingerprint-missing',
      });
      continue;
    }
    const validation = validatePackageSource({
      name: canonicalName,
      version: record.version,
      source: record.source,
      contentFingerprint,
      alias: slot,
    });
    if (!validation.ok) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: record.name,
        path: record.name,
        reason: validation.reason,
      });
      continue;
    }
    const sanitizedSource = sanitizePackageSource(record.source);
    const value = {
      name: canonicalName,
      slot,
      version: record.version,
      source: sanitizedSource === null
        ? null
        : { ...sanitizedSource, ...(slot === canonicalName ? {} : { alias: slot }) },
      contentFingerprint,
    };
    successfulSlots.add(slot);
    if (!seenSlots.has(slot)) {
      seenSlots.add(slot);
      items.push({
        key: `plugin:${slot}`,
        kind: 'plugin',
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        value,
        fingerprint: itemFingerprint('plugin', value),
      });
    }
    if (typeof record.patchId === 'string' && record.patchId.length > 0) {
      const conditional = hasRawCondition(
        record.disabled,
        record.disabledRaw,
        record.rawDisabled,
        record.disabledExpression,
        record.condition,
      );
      managed.set(record.patchId, {
        id: record.patchId,
        name: canonicalName,
        disabled: record.enabled === false,
        conditional,
      });
      if (conditional) {
        omissions.push({
          category: SNAPSHOT_CATEGORIES.PLUGIN,
          scope: canonicalName,
          path: record.patchId,
          reason: 'conditional-enablement',
        });
      }
    } else {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: record.name,
        path: record.name,
        reason: 'row-id-unresolved',
      });
    }
  }
  return {
    items,
    managed,
    builtIn,
    excludedNames,
    slotById,
    negativeRowIds,
    failedSlots: new Set([...attemptedSlots].filter((slot) => !successfulSlots.has(slot))),
  };
}

async function fallbackPluginItems({ profileDir, manifest, omissions, excluded }) {
  const items = [];
  const dependencies = manifest.dependencies ?? {};
  for (const name of Object.keys(dependencies).sort()) {
    if (excluded(name)) continue;
    const installed = await installedPackage(profileDir, name);
    if (installed === undefined) {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, reason: 'plugin-not-installed' });
      continue;
    }
    if (installed.unreadable || typeof installed.version !== 'string' || !installed.name) {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, reason: 'plugin-manifest-unreadable' });
      continue;
    }
    if (!installed.local) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: name,
        path: name,
        reason: 'provenance-unverified',
      });
      continue;
    }
    if (installed.name !== name) {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, reason: 'local-mapping-mismatch' });
      continue;
    }
    const source = { kind: 'local' };
    const validation = validatePackageSource({
      name: installed.name,
      version: installed.version,
      source,
      contentFingerprint: installed.fingerprint,
    });
    if (!validation.ok) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: name,
        path: name,
        reason: validation.reason,
      });
      continue;
    }
    const value = {
      name: installed.name,
      slot: name,
      version: installed.version,
      source,
      contentFingerprint: installed.fingerprint,
    };
    items.push({
      key: `plugin:${name}`,
      kind: 'plugin',
      category: SNAPSHOT_CATEGORIES.PLUGIN,
      value,
      fingerprint: itemFingerprint('plugin', value),
    });
  }
  return items;
}

function encodeRowId(id) {
  return encodeURIComponent(id);
}

function keysForRow(id, name) {
  const encoded = encodeRowId(id);
  return {
    row: `plugin-row:${encoded}#${name}`,
    config: (field) => `plugin-config:${encoded}#${name}#${field}`,
  };
}

function captureConfigs({
  pluginConfigs, policy, omissions, rows, excluded, eligibleRowIds, negativeRowIds, slotById,
}) {
  const items = [];
  if (pluginConfigs === undefined) return items;
  if (!Array.isArray(pluginConfigs)) {
    throw new SnapshotError('INVALID_CONFIG', 'pluginConfigs must be an array');
  }
  const records = [];
  const rowIds = new Set();
  for (const record of pluginConfigs) {
    if (record === null || typeof record !== 'object'
      || typeof record.id !== 'string' || record.id.length === 0
      || typeof record.name !== 'string' || record.name.length === 0) {
      throw new SnapshotError('INVALID_CONFIG', 'each plugin configuration needs a stable row id and plugin name');
    }
    if (rowIds.has(record.id)) {
      throw new SnapshotError('INVALID_CONFIG', `duplicate plugin row id: ${record.id}`);
    }
    rowIds.add(record.id);
    records.push(record);
  }
  records.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  for (const record of records) {
    const slot = typeof record.slot === 'string' && record.slot.length > 0
      ? record.slot
      : slotById.get(record.id)?.slot ?? record.name;
    if (excluded(record.name) || excluded(slot) || negativeRowIds.has(record.id)) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: record.name,
        path: record.id,
        reason: 'row-excluded',
      });
      continue;
    }
    if (!eligibleRowIds.has(record.id)) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: record.name,
        path: record.id,
        reason: 'row-not-managed',
      });
      continue;
    }
    const existing = rows.get(record.id);
    if (existing !== undefined && existing.name !== record.name) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: record.name,
        path: record.id,
        reason: 'row-name-mismatch',
      });
      continue;
    }
    const conditional = hasRawCondition(
      record.disabled,
      record.disabledRaw,
      record.rawDisabled,
      record.disabledExpression,
      record.condition,
    );
    if (conditional) {
      rows.set(record.id, {
        id: record.id,
        name: record.name,
        disabled: existing?.disabled,
        conditional: true,
      });
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: record.name,
        path: record.id,
        reason: 'conditional-enablement',
      });
    } else if (typeof record.disabled === 'boolean') {
      rows.set(record.id, {
        id: record.id,
        name: record.name,
        disabled: record.disabled,
        conditional: existing?.conditional === true,
      });
    } else if (existing === undefined) {
      rows.set(record.id, { id: record.id, name: record.name, disabled: undefined, conditional: false });
    }
    const collected = collectPortableConfig({ pluginName: record.name, config: record.config, policy });
    const keys = keysForRow(record.id, record.name);
    for (const field of collected.fields) {
      const value = field.value;
      const encodedField = encodeConfigFieldPath(field.segments);
      if (encodedField === undefined) {
        omissions.push({
          category: SNAPSHOT_CATEGORIES.PLUGIN,
          scope: record.name,
          path: field.path,
          reason: 'unrepresentable-field',
        });
        continue;
      }
      items.push({
        key: keys.config(encodedField),
        kind: 'setting',
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        value,
        fingerprint: itemFingerprint('setting', value),
      });
    }
    for (const omission of collected.omissions) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: record.name,
        path: omission.path,
        reason: omission.reason,
      });
    }
  }
  return items;
}

function selectedBundleOrder(manifest, inventory, excludedNames, excluded, failedSlots) {
  const source = Array.isArray(inventory?.bundleOrder) ? inventory.bundleOrder : manifest?.dsh?.profile?.bundles;
  if (!Array.isArray(source)) return [];
  const order = [];
  for (const name of source) {
    if (typeof name !== 'string' || excludedNames.has(name) || excluded(name)
      || failedSlots?.has(name) || order.includes(name)) continue;
    order.push(name);
  }
  return order;
}

function enabledRowOrder(inventory, rows) {
  const source = Array.isArray(inventory?.rowOrder)
    ? inventory.rowOrder
    : [...rows.values()].filter((row) => row.disabled === false).map((row) => row.id);
  const order = [];
  for (const id of source) {
    if (typeof id !== 'string' || order.includes(id)) continue;
    const row = rows.get(id);
    if (row === undefined || row.disabled === true || row.conditional === true) continue;
    order.push(id);
  }
  return order;
}

const PROFILE_BACKUP_PATTERN = /^cordis\.patch\.yml\.bak-[0-9]+(?:-[0-9]+)?$/;
const CREDENTIALS_LOCAL_PATTERN = /^(?:@[^/]+\/)?dsh-credentials-local$/;
const CREDENTIALS_FILENAME = '.credentials.yaml';

function isCredentialsLocalRecord(record) {
  return [record?.name, record?.slot].some((name) => (
    typeof name === 'string' && CREDENTIALS_LOCAL_PATTERN.test(name)
  ));
}

function trustedResolve(base, value) {
  if (isAbsolute(value)) return value;
  if (typeof base === 'string' && isAbsolute(base)) return resolve(base, value);
  return undefined;
}

/**
 * Provider-specific facts only. Tagged rc.5 `resolveSpec` passes an explicit
 * `path` byte-for-byte to `resolve`, while `resolveDshHome` keeps an empty
 * explicit value and expands only `~`, `~/` and `~\\` against the account home.
 * A missing trusted fact leaves the store unresolved instead of guessing.
 */
function expandProviderHome(value, hostHome) {
  if (!value.startsWith('~')) return { value };
  if (value !== '~' && !value.startsWith('~/') && !value.startsWith('~\\')) return { value };
  if (typeof hostHome !== 'string' || !isAbsolute(hostHome)) return { incomplete: true };
  if (value === '~') return { value: hostHome };
  return { value: join(hostHome, value.slice(2)) };
}

function resolveProviderLocation(value, hostCwd) {
  if (isAbsolute(value)) return value;
  if (typeof hostCwd === 'string' && isAbsolute(hostCwd)) return resolve(hostCwd, value);
  return undefined;
}

function providerStorePaths(config, hostCwd, hostHome) {
  if (config.path !== undefined) {
    if (typeof config.path !== 'string') return { incomplete: true };
    const resolved = resolveProviderLocation(config.path, hostCwd);
    return resolved === undefined ? { incomplete: true } : { paths: [resolved] };
  }
  if (config.dshHome !== undefined) {
    if (typeof config.dshHome !== 'string') return { incomplete: true };
    const expanded = expandProviderHome(config.dshHome, hostHome);
    if (expanded.incomplete) return expanded;
    const resolved = resolveProviderLocation(expanded.value, hostCwd);
    if (resolved === undefined) return { incomplete: true };
    return { paths: [join(resolved, CREDENTIALS_FILENAME)] };
  }
  return { paths: [] };
}

function credentialsLocalPrivatePaths(pluginConfigs, facts, limit) {
  const paths = [];
  let candidates = 0;
  let complete = true;
  for (const record of Array.isArray(pluginConfigs) ? pluginConfigs : []) {
    if (record === null || typeof record !== 'object' || !isCredentialsLocalRecord(record)) continue;
    candidates += 1;
    if (candidates > limit) {
      complete = false;
      break;
    }
    const config = record.config;
    if (config === null || typeof config !== 'object') {
      complete = false;
      break;
    }
    const stores = providerStorePaths(config, facts.hostCwd, facts.hostHome);
    if (stores.incomplete) {
      complete = false;
      break;
    }
    paths.push(...stores.paths);
  }
  return { paths, complete };
}

async function profileBackupPrivatePaths(profileDir, limit) {
  const paths = [];
  let visited = 0;
  let complete = true;
  let dir;
  try {
    dir = await opendir(profileDir);
  } catch (error) {
    return { paths, visited, complete: error?.code === 'ENOENT' || error?.code === 'ENOTDIR' };
  }
  try {
    for await (const entry of dir) {
      if (visited >= limit) {
        complete = false;
        break;
      }
      visited += 1;
      if (PROFILE_BACKUP_PATTERN.test(entry.name)) paths.push(join(profileDir, entry.name));
    }
  } catch {
    complete = false;
  } finally {
    try {
      await dir.close();
    } catch (error) {
      if (error?.code !== 'ERR_DIR_CLOSED') complete = false;
    }
  }
  return { paths, visited, complete };
}

function explicitPrivatePaths(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new SnapshotError('INVALID_PRIVATE_ROOT', 'privatePaths must be an array');
  }
  return value;
}

/**
 * Capture one Desktop user-global profile using trusted Desktop metadata.
 * Exact versions/sources, selected bundle order, effective row order, portable
 * typed leaves, both AGENTS.md roots and skill content are included; runtime
 * state, credentials, device-private fields and DSHSYNC itself never are.
 */
export async function captureSnapshot(options = {}) {
  if (typeof options.profileDir !== 'string' || options.profileDir.length === 0) {
    throw new SnapshotError('INVALID_PROFILE', 'profileDir is required');
  }
  const inventory = options.inventory;
  const dshVersion = options.dshVersion ?? inventory?.dshVersion;
  if (typeof dshVersion !== 'string' || !VERSION_PATTERN.test(dshVersion)) {
    throw new SnapshotError('INVALID_VERSION', 'dshVersion must be the exact trusted Desktop version');
  }
  const policy = options.policy ?? createPortablePolicy();
  const extraExclusions = Array.isArray(options.excludePackages) ? options.excludePackages : [];
  const excluded = (name) => excludedPackage(name, extraExclusions);
  const omissions = [];

  let manifest;
  try {
    manifest = await readJson(join(options.profileDir, 'package.json'));
  } catch (error) {
    throw new SnapshotError('INVALID_PROFILE', error.message);
  }
  if (manifest === undefined || manifest === null || typeof manifest !== 'object') {
    throw new SnapshotError('INVALID_PROFILE', 'profile package.json is missing');
  }

  let pluginItems;
  const rows = new Map();
  let excludedNames = new Set();
  let eligibleRowIds = new Set();
  let negativeRowIds = new Set();
  let slotById = new Map();
  let failedSlots = new Set();
  if (inventory !== undefined) {
    if (inventory === null || typeof inventory !== 'object') {
      throw new SnapshotError('INVALID_INVENTORY', 'inventory must be trusted Desktop metadata');
    }
    const trusted = await trustedPluginItems({
      profileDir: options.profileDir,
      inventory,
      omissions,
      excluded,
    });
    pluginItems = trusted.items;
    failedSlots = trusted.failedSlots;
    const builtInRows = trusted.builtIn;
    excludedNames = new Set(trusted.excludedNames);
    const negativeReasons = new Map();
    const factsById = new Map();
    const addFact = (id, slot, name) => {
      if (typeof id !== 'string' || id.length === 0) return;
      const facts = factsById.get(id) ?? { slots: new Set(), names: new Set() };
      if (typeof slot === 'string' && slot.length > 0) facts.slots.add(slot);
      if (typeof name === 'string' && name.length > 0) facts.names.add(name);
      factsById.set(id, facts);
    };
    for (const [id, meta] of trusted.slotById) addFact(id, meta.slot, meta.name);
    for (const record of Array.isArray(options.pluginConfigs) ? options.pluginConfigs : []) {
      if (record === null || typeof record !== 'object' || typeof record.id !== 'string') continue;
      addFact(record.id, record.slot, record.name);
    }
    for (const row of Array.isArray(inventory.rows) ? inventory.rows : []) {
      if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue;
      addFact(row.id, row.slot, row.name);
    }
    const conflictRowIds = new Set();
    const negativeRowIds = new Set(trusted.negativeRowIds);
    slotById = new Map();
    for (const [id, facts] of factsById) {
      if (facts.slots.size > 1) {
        conflictRowIds.add(id);
        negativeRowIds.add(id);
        negativeReasons.set(id, 'slot-conflict');
        continue;
      }
      const slot = [...facts.slots][0];
      const name = [...facts.names][0];
      if (slot !== undefined) slotById.set(id, { slot, name });
      const namesExcluded = [...facts.names].some((factName) => excluded(factName));
      for (const factSlot of facts.slots) {
        if (namesExcluded || excluded(factSlot)) {
          excludedNames.add(factSlot);
          negativeRowIds.add(id);
          negativeReasons.set(id, 'row-excluded');
        }
      }
      for (const factName of facts.names) {
        if (excluded(factName)) {
          excludedNames.add(factName);
          negativeRowIds.add(id);
          negativeReasons.set(id, 'row-excluded');
        }
      }
    }
    for (const id of builtInRows) {
      negativeRowIds.add(id);
      negativeReasons.set(id, 'row-not-managed');
    }
    for (const row of Array.isArray(inventory.rows) ? inventory.rows : []) {
      if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || row.id.length === 0) continue;
      if (row.managed === false || row.local === true || row.deviceLocal === true) {
        negativeRowIds.add(row.id);
        negativeReasons.set(row.id, 'row-not-managed');
      }
      if (typeof row.name === 'string' && excluded(row.name)) {
        negativeRowIds.add(row.id);
        negativeReasons.set(row.id, 'row-excluded');
      }
    }
    for (const row of trusted.managed.values()) {
      if (negativeRowIds.has(row.id)) continue;
      if (!rows.has(row.id)) rows.set(row.id, row);
    }
    const orderedManagedIds = new Set(
      Array.isArray(inventory.rowOrder) ? inventory.rowOrder.filter((id) => typeof id === 'string') : [],
    );
    const managedNames = new Set([...trusted.managed.values()].map((row) => row.name));
    eligibleRowIds = new Set(
      [...trusted.managed.keys(), ...orderedManagedIds]
        .filter((id) => !builtInRows.has(id) && !negativeRowIds.has(id)),
    );
    for (const omission of Array.isArray(inventory.rowOmissions) ? inventory.rowOmissions : []) {
      if (omission === null || typeof omission !== 'object') continue;
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: typeof omission.name === 'string' ? omission.name : String(omission.entryId ?? '$'),
        path: typeof omission.entryId === 'string' ? omission.entryId : undefined,
        reason: typeof omission.reason === 'string' ? omission.reason : 'row-id-unresolved',
      });
    }
    for (const row of inventory.rows ?? []) {
      if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || row.id.length === 0) {
        if (typeof row?.name === 'string') {
          omissions.push({
            category: SNAPSHOT_CATEGORIES.PLUGIN,
            scope: row.name,
            reason: 'row-id-unresolved',
          });
        }
        continue;
      }
      if (negativeRowIds.has(row.id) || excluded(row.name) || builtInRows.has(row.id) || row.managed === false) {
        rows.delete(row.id);
        eligibleRowIds.delete(row.id);
        omissions.push({
          category: SNAPSHOT_CATEGORIES.PLUGIN,
          scope: row.name,
          path: row.id,
          reason: negativeReasons.get(row.id) ?? 'row-not-managed',
        });
        continue;
      }
      if (!trusted.managed.has(row.id) && !orderedManagedIds.has(row.id)
        && row.managed !== true && !managedNames.has(row.name)) continue;
      const current = rows.get(row.id);
      if (current !== undefined && current.name !== row.name) {
        omissions.push({
          category: SNAPSHOT_CATEGORIES.PLUGIN,
          scope: row.name,
          path: row.id,
          reason: 'row-name-mismatch',
        });
        continue;
      }
      const conditional = hasRawCondition(
        row.disabledRaw,
        row.rawDisabled,
        row.disabledExpression,
        row.condition,
      ) || isConditionValue(row.disabled) || current?.conditional === true;
      rows.set(row.id, {
        id: row.id,
        name: row.name,
        disabled: typeof row.disabled === 'boolean' ? row.disabled : current?.disabled,
        conditional,
      });
      eligibleRowIds.add(row.id);
      if (conditional) {
        omissions.push({
          category: SNAPSHOT_CATEGORIES.PLUGIN,
          scope: row.name,
          path: row.id,
          reason: 'conditional-enablement',
        });
      }
    }
  } else {
    pluginItems = await fallbackPluginItems({
      profileDir: options.profileDir,
      manifest,
      omissions,
      excluded,
    });
    eligibleRowIds = new Set(pluginItems.map((item) => item.value.slot ?? item.key.slice('plugin:'.length)));
    negativeRowIds = new Set();
    slotById = new Map();
  }

  const configItems = captureConfigs({
    pluginConfigs: options.pluginConfigs,
    policy,
    omissions,
    rows,
    excluded,
    eligibleRowIds,
    negativeRowIds,
    slotById,
  });

  const bundles = selectedBundleOrder(manifest, inventory, excludedNames, excluded, failedSlots);
  const bundleItem = {
    key: 'order:bundles',
    kind: 'order',
    category: SNAPSHOT_CATEGORIES.PLUGIN,
    value: bundles,
    fingerprint: itemFingerprint('order', bundles),
  };
  const rowOrder = enabledRowOrder(inventory, rows);
  const rowOrderItem = {
    key: 'order:rows',
    kind: 'order',
    category: SNAPSHOT_CATEGORIES.PLUGIN,
    value: rowOrder,
    fingerprint: itemFingerprint('order', rowOrder),
  };
  const rowItems = [...rows.values()]
    .filter((row) => typeof row.disabled === 'boolean' && row.conditional !== true && !excluded(row.name))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((row) => {
      const value = { name: row.name, disabled: row.disabled };
      return {
        key: `plugin-row:${encodeRowId(row.id)}#${row.name}`,
        kind: 'setting',
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        value,
        fingerprint: itemFingerprint('setting', value),
      };
    });

  const discoveryLimit = typeof options.limits?.maxVisitedEntries === 'number'
    && Number.isSafeInteger(options.limits.maxVisitedEntries)
    && options.limits.maxVisitedEntries >= 1
    ? options.limits.maxVisitedEntries
    : policy.limits.maxVisitedEntries;
  const backups = await profileBackupPrivatePaths(options.profileDir, discoveryLimit);
  let privateBoundaryIncomplete = backups.complete === false;
  let discoveredPrivate = [...backups.paths];
  if (!privateBoundaryIncomplete) {
    const providerFacts = { hostCwd: options.hostCwd, hostHome: options.hostHome };
    const providerBudget = Math.max(0, discoveryLimit - backups.visited);
    const credentials = credentialsLocalPrivatePaths(options.pluginConfigs, providerFacts, providerBudget);
    privateBoundaryIncomplete = credentials.complete === false;
    discoveredPrivate = [...discoveredPrivate, ...credentials.paths, ...explicitPrivatePaths(options.privatePaths)];
    if (!privateBoundaryIncomplete && (backups.visited > discoveryLimit
      || discoveredPrivate.length > discoveryLimit)) privateBoundaryIncomplete = true;
  }
  const privateRoots = [
    options.profileDir,
    join(options.profileDir, 'package.json'),
    join(options.profileDir, 'cordis.patch.yml'),
    join(options.profileDir, 'pnpm-lock.yaml'),
    join(options.profileDir, 'pnpm-workspace.yaml'),
    join(options.profileDir, 'compatibility.json'),
    join(options.profileDir, '.plugin-manager'),
    join(options.profileDir, '.dsh-module-fallback'),
    join(options.dshHome, 'profiles'),
    join(options.dshHome, 'package.json'),
    join(options.dshHome, 'cordis.patch.yml'),
    join(options.dshHome, '.credentials.yaml'),
    join(options.dshHome, '.env'),
    join(options.dshHome, '.env.local'),
    join(options.agentsHome, 'cordis.patch.yml'),
    join(options.agentsHome, '.credentials.yaml'),
    join(options.agentsHome, '.env'),
    join(options.agentsHome, '.env.local'),
    ...discoveredPrivate,
  ];
  const fileCapture = await captureGlobalFiles({
    dshHome: options.dshHome,
    agentsHome: options.agentsHome,
    policy,
    limits: options.limits,
    approvedSourceRoots: options.approvedSourceRoots,
    privateRoots,
    privateBoundaryIncomplete,
  });
  omissions.push(...fileCapture.omissions);

  const items = [...pluginItems, bundleItem, rowOrderItem, ...rowItems, ...configItems, ...fileCapture.items]
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  omissions.sort(compareOmissions);

  return {
    schema: SNAPSHOT_SCHEMA,
    source: {
      kind: 'dsh-desktop',
      dshVersion,
      os: options.os ?? process.platform,
      profile: options.profile ?? 'desktop',
    },
    items,
    omissions,
    blobs: fileCapture.blobs,
    stats: {
      itemCount: items.length,
      fileCount: items.filter((item) => item.kind === 'file').length,
      totalFileBytes: fileCapture.stats.totalBytes,
      omissionCount: omissions.length,
    },
  };
}
