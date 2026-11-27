import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const CANARY = Object.freeze({
  apiKey: 'CANARY-APIKEY-7f3a9c',
  cookie: 'CANARY-COOKIE-4d7e22',
  login: 'CANARY-LOGIN-STATE-9e21aa',
  devicePath: '/Users/canary/Device-Private-Profile',
  fiber: 'CANARY-FIBER-PHASE',
  diagnostic: 'CANARY-DIAGNOSTIC',
  credentialFile: 'CANARY-CREDENTIAL-FILE-1c0d77',
  outsideLink: 'CANARY-OUTSIDE-SYMLINK-0b8e55',
  header: 'CANARY-HEADER-91fa23',
  tarballExtra: 'CANARY-TARBALL-AUTH-8ac3b1',
});

export const GIT_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

export async function makeTemp(t, label = 'tmp') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `dshsync-${label}-`)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function writeText(path, text, mode) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  if (mode !== undefined) await chmod(path, mode);
}

export async function writeJson(path, value) {
  await writeText(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function writeBytes(path, bytes, mode) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  if (mode !== undefined) await chmod(path, mode);
}

export async function packageDir(profileDir, name) {
  return join(profileDir, 'node_modules', ...name.split('/'));
}

export async function installPackage(profileDir, name, options = {}) {
  const dir = options.realDir ?? await packageDir(profileDir, name);
  await mkdir(dirname(dir), { recursive: true });
  if (options.realDir !== undefined) {
    await symlink(options.realDir, await packageDir(profileDir, name));
  } else {
    await mkdir(dir, { recursive: true });
  }
  await writeJson(join(dir, 'package.json'), {
    name: options.manifestName ?? name,
    version: options.version ?? '1.0.0',
    ...options.packageJson,
  });
  for (const [path, content] of Object.entries(options.files ?? { 'index.js': 'export default 1;\n' })) {
    const target = join(dir, path);
    if (content && typeof content === 'object' && 'bytes' in content) {
      await writeBytes(target, content.bytes, content.mode);
    } else {
      await writeText(target, content, options.modes?.[path]);
    }
  }
  return dir;
}

/**
 * Create a Desktop profile with real manifest shape plus fixture packages.
 * `pluginPackage` entries are `{ name, spec, version, files }`.
 */
export async function makeProfile(t, options = {}) {
  const home = await makeTemp(t, 'home');
  const dshHome = join(home, 'dsh');
  const agentsHome = join(home, 'agents');
  const profileDir = join(dshHome, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  const dependencies = {};
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
  for (const plugin of options.plugins ?? []) {
    dependencies[plugin.name] = plugin.spec;
    if (!plugin.omitFromBundles) bundles.push(plugin.name);
    if (plugin.localDir !== undefined) {
      await installPackage(profileDir, plugin.name, {
        realDir: plugin.localDir,
        manifestName: plugin.manifestName,
        version: plugin.version,
        files: plugin.files,
        packageJson: plugin.packageJson,
      });
    } else if (!plugin.omitInstall) {
      await installPackage(profileDir, plugin.name, {
        version: plugin.version,
        files: plugin.files,
        packageJson: plugin.packageJson,
        modes: plugin.modes,
        manifestName: plugin.manifestName,
      });
    }
  }
  await writeJson(join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies,
    dsh: { profile: { bundles } },
  });
  return { home, dshHome, agentsHome, profileDir };
}

export function inventory(entries) {
  return {
    entries: entries.map((entry, index) => ({
      entryId: entry.entryId ?? `entry-${index}`,
      moduleName: entry.moduleName,
      enabled: entry.enabled ?? true,
      fiberPhase: entry.fiberPhase ?? 'active',
      ...entry.diagnostic === undefined ? {} : { diagnostic: entry.diagnostic },
    })),
  };
}

export function byKey(items, key) {
  return items.find((item) => item.key === key);
}

export function configItem(snapshotOrItems, plugin, field, rowId) {
  const items = Array.isArray(snapshotOrItems) ? snapshotOrItems : snapshotOrItems.items;
  const suffix = `#${plugin}#${field}`;
  const item = rowId === undefined
    ? items.find((entry) => entry.key.startsWith('plugin-config:') && entry.key.endsWith(suffix))
    : byKey(items, `plugin-config:${encodeURIComponent(rowId)}#${plugin}#${field}`);
  if (item === undefined) throw new Error(`missing config item ${plugin} ${field}`);
  return item;
}

export function settingItem(rowId, plugin, field, value) {
  return {
    key: `plugin-config:${encodeURIComponent(rowId)}#${plugin}#${field}`,
    kind: 'setting',
    category: 'plugin',
    value,
  };
}

export function rowItem(rowId, plugin, disabled) {
  return {
    key: `plugin-row:${encodeURIComponent(rowId)}#${plugin}`,
    kind: 'setting',
    category: 'plugin',
    value: { name: plugin, disabled },
  };
}

export function pluginItem(name, value) {
  return { key: `plugin:${name}`, kind: 'plugin', category: 'plugin', value };
}

export function fileItem(options) {
  const { category, root, path, fingerprint, contentDigest, mode } = options;
  return {
    key: `file:${category}/${root}/${path}`,
    kind: 'file',
    category,
    value: { root, path, mode, contentDigest },
    fingerprint,
    ref: `blob:${contentDigest}`,
  };
}

export function scanForStrings(entries, needles) {
  const hits = [];
  for (const entry of entries) {
    const text = Buffer.isBuffer(entry.data) ? entry.data.toString('utf8') : String(entry.data ?? '');
    for (const needle of needles) {
      if (text.includes(needle)) hits.push({ path: entry.path, needle });
    }
  }
  return hits;
}

export function jsonText(value) {
  return JSON.stringify(value);
}

export async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}


export function snapshotWith(items, blobs) {
  return {
    schema: 'dshsync/snapshot@1',
    source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'darwin', profile: 'desktop' },
    items,
    omissions: [],
    blobs,
  };
}
