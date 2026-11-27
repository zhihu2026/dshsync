import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { itemFingerprint, SnapshotError } from './canonical.mjs';
import {
  collectPortableConfig,
  createPortablePolicy,
  parsePackageSource,
} from './policy.mjs';
import { captureGlobalFiles, SNAPSHOT_CATEGORIES } from './files.mjs';

export const SNAPSHOT_SCHEMA = 'dshsync/snapshot@1';

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function packageNameFromModule(moduleName) {
  if (typeof moduleName !== 'string' || moduleName.length === 0) return undefined;
  if (moduleName.startsWith('@')) {
    const parts = moduleName.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined;
  }
  return moduleName.split('/')[0];
}

function installedPath(profileDir, name) {
  return join(profileDir, 'node_modules', ...name.split('/'));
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

async function hashDirectory(root) {
  const hash = createHash('sha256');
  const walk = async (directory, prefix) => {
    const entries = (await readdir(directory, { withFileTypes: true }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const absolutePath = join(directory, entry.name);
      const relativePath = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(absolutePath, relativePath);
      } else if (info.isFile()) {
        hash.update(relativePath);
        hash.update('\u0000');
        hash.update((info.mode & 0o111) === 0 ? '644' : '755');
        hash.update('\u0000');
        hash.update(await readFile(absolutePath));
        hash.update('\u0000');
      }
    }
  };
  await walk(root, '');
  return `sha256:${hash.digest('hex')}`;
}

function compareOmissions(left, right) {
  return `${left.category}\u0000${left.scope}\u0000${left.path ?? ''}\u0000${left.reason}`
    .localeCompare(`${right.category}\u0000${right.scope}\u0000${right.path ?? ''}\u0000${right.reason}`);
}

function enabledOrderRows({ manifest, inventory, dependencyNames }) {
  const rows = new Map();
  const order = [];
  const entries = Array.isArray(inventory) ? inventory : inventory?.entries;
  if (Array.isArray(entries) && entries.length > 0) {
    for (const entry of entries) {
      if (typeof entry?.entryId !== 'string' || entry.entryId.length === 0) continue;
      const name = packageNameFromModule(entry.moduleName);
      if (name === undefined || !dependencyNames.has(name)) continue;
      if (!rows.has(entry.entryId)) rows.set(entry.entryId, { id: entry.entryId, name, disabled: entry.enabled !== true });
      if (entry.enabled === true) order.push(entry.entryId);
    }
  } else {
    const bundles = manifest?.dsh?.profile?.bundles;
    if (Array.isArray(bundles)) {
      for (const bundle of bundles) {
        if (typeof bundle !== 'string' || !dependencyNames.has(bundle) || rows.has(bundle)) continue;
        rows.set(bundle, { id: bundle, name: bundle, disabled: false });
        order.push(bundle);
      }
    }
  }
  return { rows, order: [...new Set(order)] };
}

async function capturePlugins({ profileDir, manifest, inventory, omissions }) {
  const dependencies = manifest.dependencies;
  if (dependencies !== undefined && (dependencies === null || typeof dependencies !== 'object')) {
    throw new SnapshotError('INVALID_PROFILE', 'profile dependencies must be an object');
  }
  const names = Object.keys(dependencies ?? {}).sort();
  const dependencyNames = new Set(names);
  const items = [];

  for (const name of names) {
    const spec = dependencies[name];
    const path = installedPath(profileDir, name);
    const linkInfo = await lstatOrNull(path);
    if (linkInfo === null) {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, path: name, reason: 'plugin-not-installed' });
      continue;
    }
    const localMapping = linkInfo.isSymbolicLink();
    if (!localMapping && !linkInfo.isDirectory()) {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, path: name, reason: 'plugin-not-a-directory' });
      continue;
    }
    let packageDir;
    try {
      packageDir = localMapping ? await realpath(path) : path;
    } catch {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, path: name, reason: 'local-mapping-unreadable' });
      continue;
    }
    let packageManifest;
    try {
      packageManifest = await readJson(join(packageDir, 'package.json'));
    } catch (error) {
      const reason = error?.code === 'MANIFEST_INVALID' ? 'plugin-manifest-invalid' : 'plugin-manifest-unreadable';
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, path: name, reason });
      continue;
    }
    if (packageManifest === undefined || typeof packageManifest !== 'object') {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, path: name, reason: 'plugin-manifest-missing' });
      continue;
    }
    const actualName = typeof packageManifest.name === 'string' ? packageManifest.name : name;
    const alias = typeof spec === 'string' && spec.startsWith('npm:');
    if (actualName !== name && !alias) {
      omissions.push({
        category: SNAPSHOT_CATEGORIES.PLUGIN,
        scope: name,
        path: name,
        reason: localMapping ? 'local-mapping-mismatch' : 'plugin-manifest-mismatch',
      });
      continue;
    }
    const version = packageManifest.version;
    if (typeof version !== 'string' || version.length === 0) {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, path: name, reason: 'plugin-version-missing' });
      continue;
    }
    const contentFingerprint = await hashDirectory(packageDir);
    const parsed = parsePackageSource({ name, spec, actualName, actualVersion: version });
    if (parsed.reason !== undefined) {
      omissions.push({ category: SNAPSHOT_CATEGORIES.PLUGIN, scope: name, path: name, reason: parsed.reason });
    }
    const value = {
      name: actualName,
      version,
      source: parsed.source,
      contentFingerprint,
      ...(actualName === name ? {} : { alias: name }),
    };
    items.push({
      key: `plugin:${name}`,
      kind: 'plugin',
      category: SNAPSHOT_CATEGORIES.PLUGIN,
      value,
      fingerprint: itemFingerprint('plugin', value),
    });
  }

  const rowState = enabledOrderRows({ manifest, inventory, dependencyNames });
  items.push({
    key: 'order:enabled-plugins',
    kind: 'order',
    category: SNAPSHOT_CATEGORIES.PLUGIN,
    value: rowState.order,
    fingerprint: itemFingerprint('order', rowState.order),
  });

  return { items, rows: rowState.rows, order: rowState.order };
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

function captureConfigs({ pluginConfigs, policy, omissions, rows }) {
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
    if (typeof record.disabled === 'boolean') {
      rows.set(record.id, { id: record.id, name: record.name, disabled: record.disabled });
    } else if (existing === undefined) {
      rows.set(record.id, { id: record.id, name: record.name, disabled: undefined });
    }
    const collected = collectPortableConfig({ pluginName: record.name, config: record.config, policy });
    const keys = keysForRow(record.id, record.name);
    for (const field of collected.fields) {
      const value = field.value;
      items.push({
        key: keys.config(field.path),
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

/**
 * Capture one Desktop user-global profile: exact third-party plugin versions,
 * immutable sources, enabled order, explicitly portable configuration fields,
 * the two AGENTS.md roots and both skill roots.
 *
 * Credentials, login state, device-private fields and inventory runtime state
 * never enter the returned items, omissions or blobs.
 */
export async function captureSnapshot(options = {}) {
  if (typeof options.profileDir !== 'string' || options.profileDir.length === 0) {
    throw new SnapshotError('INVALID_PROFILE', 'profileDir is required');
  }
  if (typeof options.dshVersion !== 'string' || !VERSION_PATTERN.test(options.dshVersion)) {
    throw new SnapshotError('INVALID_VERSION', 'dshVersion must be the exact trusted Desktop version');
  }
  const policy = options.policy ?? createPortablePolicy();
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

  const plugins = await capturePlugins({
    profileDir: options.profileDir,
    manifest,
    inventory: options.inventory,
    omissions,
  });
  const configItems = captureConfigs({
    pluginConfigs: options.pluginConfigs,
    policy,
    omissions,
    rows: plugins.rows,
  });
  const orderItem = plugins.items.find((item) => item.key === 'order:enabled-plugins');
  const enabledRowIds = plugins.order.filter((id) => plugins.rows.get(id)?.disabled !== true);
  orderItem.value = enabledRowIds;
  orderItem.fingerprint = itemFingerprint('order', enabledRowIds);

  const rowItems = [...plugins.rows.values()]
    .filter((row) => typeof row.disabled === 'boolean')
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
  const fileCapture = await captureGlobalFiles({
    dshHome: options.dshHome,
    agentsHome: options.agentsHome,
    policy,
    limits: options.limits,
  });
  omissions.push(...fileCapture.omissions);

  const items = [...plugins.items, ...rowItems, ...configItems, ...fileCapture.items]
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  omissions.sort(compareOmissions);

  const fileItems = items.filter((item) => item.kind === 'file');
  return {
    schema: SNAPSHOT_SCHEMA,
    source: {
      kind: 'dsh-desktop',
      dshVersion: options.dshVersion,
      os: options.os ?? process.platform,
      profile: options.profile ?? 'desktop',
    },
    items,
    omissions,
    blobs: fileCapture.blobs,
    stats: {
      itemCount: items.length,
      fileCount: fileItems.length,
      totalFileBytes: fileCapture.stats.totalBytes,
      omissionCount: omissions.length,
    },
  };
}
