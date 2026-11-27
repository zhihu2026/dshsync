import { constants, lstatSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  assertSafeRelativePath,
  blobRef,
  itemFingerprint,
  logicalPathKey,
  normalizeMode,
  sha256Digest,
  SnapshotError,
} from './canonical.mjs';
import { createPortablePolicy } from './policy.mjs';

export const SNAPSHOT_CATEGORIES = Object.freeze({
  PLUGIN: 'plugin',
  INSTRUCTION: 'instruction',
  SKILL: 'skill',
});

const EXCLUDED_DIRECTORIES = new Set([
  'node_modules', '.git', '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.hg', '.svn',
]);

const EXCLUDED_FILES = new Set(['.DS_Store']);

const CREDENTIAL_BASENAMES = new Set([
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.htpasswd', '.dockercfg',
  'auth.json', 'credentials.json', 'secrets.json', 'cookies.json', 'login.json',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa.pub', 'id_ed25519.pub',
]);

function isCredentialFile(name) {
  const lower = name.toLowerCase();
  if (lower.startsWith('.env')) return true;
  if (CREDENTIAL_BASENAMES.has(lower)) return true;
  if (/\.(pem|key|p12|pfx|kdbx|jks|ppk)$/i.test(lower)) return true;
  if (/(^|\.)(credentials|secrets|cookies|auth)\.(json|yml|yaml|toml|ini)$/i.test(lower)) return true;
  return false;
}

function isWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(`../`));
}

function resolveLimits(policy, overrides = {}) {
  const base = policy?.limits ?? createPortablePolicy().limits;
  const limits = {
    maxFileBytes: overrides.maxFileBytes ?? base.maxFileBytes,
    maxTotalBytes: overrides.maxTotalBytes ?? base.maxTotalBytes,
    maxFiles: overrides.maxFiles ?? base.maxFiles,
    maxDepth: overrides.maxDepth ?? base.maxDepth,
  };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new SnapshotError('INVALID_LIMIT', `${name} must be a non-negative integer`);
    }
  }
  return limits;
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function resolveEntry(absolutePath, rootReal) {
  const info = await lstat(absolutePath);
  if (info.isSymbolicLink()) {
    let realPath;
    try {
      realPath = await realpath(absolutePath);
    } catch {
      return { kind: 'broken-link' };
    }
    if (!isWithin(rootReal, realPath)) return { kind: 'outside' };
    const target = await stat(realPath);
    return {
      kind: target.isDirectory() ? 'directory' : target.isFile() ? 'file' : 'other',
      realPath,
      info: target,
      symlink: true,
    };
  }
  if (info.isDirectory()) {
    return { kind: 'directory', realPath: await realpath(absolutePath), info };
  }
  if (info.isFile()) return { kind: 'file', realPath: absolutePath, info };
  return { kind: 'other', info };
}

function addOmission(state, category, scope, path, reason) {
  state.omissions.push({ category, scope, path, reason });
}

function reserveLogicalPath(state, category, rootId, logicalPath) {
  const key = logicalPathKey(`${category}/${rootId}/${logicalPath}`);
  if (state.paths.has(key)) {
    addOmission(state, category, rootId, logicalPath, 'path-collision');
    return false;
  }
  state.paths.add(key);
  return true;
}

async function captureFile(state, limits, options) {
  const { absolutePath, realPath, logicalPath, category, rootId } = options;
  const info = options.info ?? await stat(realPath);
  if (info.size > limits.maxFileBytes) {
    addOmission(state, category, rootId, logicalPath, 'file-too-large');
    return;
  }
  if (state.fileCount + 1 > limits.maxFiles) {
    addOmission(state, category, rootId, logicalPath, 'too-many-files');
    return;
  }
  if (state.totalBytes + info.size > limits.maxTotalBytes) {
    addOmission(state, category, rootId, logicalPath, 'total-too-large');
    return;
  }
  const bytes = await readFile(realPath);
  const mode = normalizeMode(info.mode);
  const contentDigest = sha256Digest(bytes);
  const value = { root: rootId, path: logicalPath, mode, contentDigest };
  const fingerprint = itemFingerprint('file', value);
  const item = {
    key: `file:${category}/${rootId}/${logicalPath}`,
    kind: 'file',
    category,
    value,
    fingerprint,
    ref: blobRef(contentDigest),
  };
  state.blobs.set(contentDigest, bytes);
  state.items.push(item);
  state.fileCount += 1;
  state.totalBytes += bytes.length;
}

async function captureSkillTree(state, limits, options) {
  const { directoryReal, rootReal, rootId, logicalPrefix, depth } = options;
  if (depth > limits.maxDepth) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPrefix, 'too-deep');
    return;
  }
  if (state.activeDirectories.has(directoryReal)) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPrefix, 'symlink-cycle');
    return;
  }
  if (state.traversedDirectories.has(directoryReal)) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPrefix, 'duplicate-target');
    return;
  }
  state.activeDirectories.add(directoryReal);
  state.traversedDirectories.add(directoryReal);
  const entries = (await readdir(directoryReal, { withFileTypes: true }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  for (const entry of entries) {
    if (EXCLUDED_FILES.has(entry.name)) continue;
    const absolutePath = join(directoryReal, entry.name);
    const logicalPath = `${logicalPrefix}/${entry.name}`;
    if (isCredentialFile(entry.name)) {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'credential-file');
      continue;
    }
    const resolved = await resolveEntry(absolutePath, rootReal);
    if (resolved.kind === 'outside') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'symlink-outside-root');
      continue;
    }
    if (resolved.kind === 'broken-link') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'broken-symlink');
      continue;
    }
    if (resolved.kind === 'other') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'unsupported-entry');
      continue;
    }
    if (resolved.kind === 'directory' && EXCLUDED_DIRECTORIES.has(entry.name)) {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'excluded-directory');
      continue;
    }
    if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath)) continue;
    if (resolved.kind === 'directory') {
      await captureSkillTree(state, limits, {
        directoryReal: resolved.realPath,
        rootReal,
        rootId,
        logicalPrefix: logicalPath,
        depth: depth + 1,
      });
    } else {
      await captureFile(state, limits, {
        absolutePath,
        realPath: resolved.realPath,
        logicalPath,
        category: SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        info: resolved.info,
      });
    }
  }
  state.activeDirectories.delete(directoryReal);
}

async function captureSkillRoot(state, limits, options) {
  const { rootId, rootDir } = options;
  let rootReal;
  try {
    rootReal = await realpath(rootDir);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
    throw error;
  }
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'skill-root-unusable');
    return;
  }
  const entries = (await readdir(rootReal, { withFileTypes: true }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const entry of entries) {
    if (EXCLUDED_FILES.has(entry.name)) continue;
    const absolutePath = join(rootDir, entry.name);
    if (isCredentialFile(entry.name)) {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'credential-file');
      continue;
    }
    const resolved = await resolveEntry(absolutePath, rootReal);
    if (resolved.kind === 'outside') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'symlink-outside-root');
      continue;
    }
    if (resolved.kind === 'broken-link') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'broken-symlink');
      continue;
    }
    if (resolved.kind !== 'directory' && resolved.kind !== 'file') continue;
    if (resolved.kind === 'directory') {
      if (EXCLUDED_DIRECTORIES.has(entry.name)) continue;
      const skillFile = join(resolved.realPath, 'SKILL.md');
      const skillResolved = await resolveEntry(skillFile, rootReal).catch(() => ({ kind: 'missing' }));
      if (skillResolved.kind !== 'file') continue;
      if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name)) continue;
      await captureSkillTree(state, limits, {
        directoryReal: resolved.realPath,
        rootReal,
        rootId,
        logicalPrefix: entry.name,
        depth: 0,
      });
    } else if (entry.name.toLowerCase().endsWith('.md')) {
      if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name)) continue;
      await captureFile(state, limits, {
        absolutePath,
        realPath: resolved.realPath,
        logicalPath: entry.name,
        category: SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        info: resolved.info,
      });
    }
  }
}

async function captureInstruction(state, limits, options) {
  const { rootId, home } = options;
  const path = join(home, 'AGENTS.md');
  let homeReal;
  try {
    homeReal = await realpath(home);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  const info = await lstatOrNull(path);
  if (info === null) return;
  const resolved = await resolveEntry(path, homeReal);
  if (resolved.kind === 'outside') {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', 'symlink-outside-root');
    return;
  }
  if (resolved.kind === 'broken-link') {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', 'broken-symlink');
    return;
  }
  if (resolved.kind !== 'file') {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', 'not-a-file');
    return;
  }
  if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md')) return;
  await captureFile(state, limits, {
    absolutePath: path,
    realPath: resolved.realPath,
    logicalPath: 'AGENTS.md',
    category: SNAPSHOT_CATEGORIES.INSTRUCTION,
    rootId,
    info: resolved.info,
  });
}

/**
 * Capture the two user-global instruction files and both user-global skill
 * roots with bounded traversal, root containment, credential exclusion,
 * collision detection and minimal mode preservation.
 */
export async function captureGlobalFiles(options) {
  if (typeof options?.dshHome !== 'string' || options.dshHome.length === 0) {
    throw new SnapshotError('INVALID_HOME', 'dshHome is required');
  }
  if (typeof options.agentsHome !== 'string' || options.agentsHome.length === 0) {
    throw new SnapshotError('INVALID_HOME', 'agentsHome is required');
  }
  const policy = options.policy ?? createPortablePolicy();
  const limits = resolveLimits(policy, options.limits);
  const state = {
    items: [],
    blobs: new Map(),
    omissions: [],
    paths: new Set(),
    activeDirectories: new Set(),
    traversedDirectories: new Set(),
    fileCount: 0,
    totalBytes: 0,
  };

  await captureInstruction(state, limits, { rootId: 'dsh-home', home: options.dshHome });
  await captureInstruction(state, limits, { rootId: 'agents-home', home: options.agentsHome });
  await captureSkillRoot(state, limits, {
    rootId: 'dsh-home',
    rootDir: join(options.dshHome, 'skills'),
  });
  await captureSkillRoot(state, limits, {
    rootId: 'agents-home',
    rootDir: join(options.agentsHome, 'skills'),
  });

  state.items.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  state.omissions.sort(compareOmissions);
  return {
    items: state.items,
    blobs: state.blobs,
    omissions: state.omissions,
    stats: { fileCount: state.fileCount, totalBytes: state.totalBytes },
  };
}

function compareOmissions(left, right) {
  return `${left.category}\u0000${left.scope}\u0000${left.path ?? ''}\u0000${left.reason}`
    .localeCompare(`${right.category}\u0000${right.scope}\u0000${right.path ?? ''}\u0000${right.reason}`);
}

function baseForCategory(category, rootAbs) {
  if (category === SNAPSHOT_CATEGORIES.INSTRUCTION) return rootAbs;
  if (category === SNAPSHOT_CATEGORIES.SKILL) return join(rootAbs, 'skills');
  throw new SnapshotError('UNSUPPORTED_CATEGORY', `unsupported file category: ${category}`);
}

/**
 * Pure file restore plan. Every destination component is checked for symlinks
 * and non-files before any write; unrelated target files are never listed.
 */
export function planSnapshotFiles({ snapshot, roots } = {}) {
  if (snapshot === undefined || !Array.isArray(snapshot.items)) {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot.items must be an array');
  }
  if (roots === null || typeof roots !== 'object') {
    throw new SnapshotError('INVALID_ROOTS', 'roots must map root ids to directories');
  }
  const blobs = snapshot.blobs;
  if (!(blobs instanceof Map)) throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot.blobs must be a Map');
  const writes = [];
  const omissions = [];
  const destinations = new Map();
  const rootCache = new Map();

  for (const item of snapshot.items) {
    if (item?.kind !== 'file') continue;
    const category = item.category;
    if (category !== SNAPSHOT_CATEGORIES.INSTRUCTION && category !== SNAPSHOT_CATEGORIES.SKILL) {
      omissions.push({ category, scope: item.key, path: item.key, reason: 'unsupported-category' });
      continue;
    }
    const value = item.value;
    if (value === null || typeof value !== 'object' || typeof value.root !== 'string'
      || typeof value.path !== 'string' || !Number.isSafeInteger(value.mode)) {
      omissions.push({ category, scope: item.key, path: item.key, reason: 'invalid-file-item' });
      continue;
    }
    let safePath;
    try {
      safePath = assertSafeRelativePath(value.path);
    } catch {
      omissions.push({ category, scope: value.root, path: value.path, reason: 'unsafe-path' });
      continue;
    }
    const root = roots[value.root];
    if (typeof root !== 'string' || root.length === 0) {
      omissions.push({ category, scope: value.root, path: safePath, reason: 'unknown-root' });
      continue;
    }
    if (!isAbsolute(root)) {
      omissions.push({ category, scope: value.root, path: safePath, reason: 'root-not-absolute' });
      continue;
    }
    let rootAbs = rootCache.get(value.root);
    if (rootAbs === undefined) {
      rootAbs = resolve(root);
      rootCache.set(value.root, rootAbs);
    }
    const contentDigest = value.contentDigest;
    if (typeof contentDigest !== 'string' || !contentDigest.startsWith('sha256:')) {
      omissions.push({ category, scope: value.root, path: safePath, reason: 'missing-content-digest' });
      continue;
    }
    const bytes = blobs.get(contentDigest);
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
      omissions.push({ category, scope: value.root, path: safePath, reason: 'missing-blob' });
      continue;
    }
    const buffer = Buffer.from(bytes);
    if (sha256Digest(buffer) !== contentDigest) {
      omissions.push({ category, scope: value.root, path: safePath, reason: 'blob-mismatch' });
      continue;
    }
    const baseAbs = baseForCategory(category, rootAbs);
    const destAbs = resolve(baseAbs, safePath);
    const collisionKey = logicalPathKey(`${category}/${value.root}/${safePath}`);
    if (destinations.has(collisionKey)) {
      omissions.push({ category, scope: value.root, path: safePath, reason: 'destination-collision' });
      continue;
    }
    const refusal = checkDestinationChain(rootAbs, destAbs);
    if (refusal !== null) {
      omissions.push({ category, scope: value.root, path: safePath, reason: refusal.reason });
      continue;
    }
    destinations.set(collisionKey, destAbs);
    writes.push({
      key: item.key,
      category,
      root: value.root,
      path: safePath,
      mode: normalizeMode(value.mode),
      fingerprint: item.fingerprint,
      contentDigest,
    });
  }
  return { writes, omissions };
}

function checkDestinationChain(rootAbs, destinationPath) {
  const relPath = relative(rootAbs, destinationPath);
  if (relPath.startsWith('..') || relPath.includes(`..${sep}`) || resolve(rootAbs, relPath) !== resolve(destinationPath)) {
    return { reason: 'unsafe-path' };
  }
  const segments = relPath.split(sep).filter((segment) => segment.length > 0);
  let current = rootAbs;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
      return { reason: 'destination-unreadable' };
    }
    const final = index === segments.length - 1;
    if (info.isSymbolicLink()) return { reason: 'destination-symlink' };
    if (!final && !info.isDirectory()) return { reason: 'destination-not-directory' };
    if (final && !info.isFile()) return { reason: 'destination-not-file' };
  }
  return null;
}

async function ensureDirectoryChain(rootAbs, directoryPath) {
  const relPath = relative(rootAbs, directoryPath);
  if (relPath.startsWith('..')) throw new SnapshotError('UNSAFE_PATH', 'directory escapes the approved root');
  const segments = relPath.split(sep).filter((segment) => segment.length > 0);
  let current = rootAbs;
  for (const segment of segments) {
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      try {
        await mkdir(current, 0o755);
      } catch (mkdirError) {
        if (mkdirError?.code !== 'EEXIST') throw mkdirError;
      }
      info = await lstat(current);
    }
    if (info.isSymbolicLink()) throw new SnapshotError('DESTINATION_SYMLINK', 'destination component is a link');
    if (!info.isDirectory()) throw new SnapshotError('DESTINATION_NOT_DIRECTORY', 'destination component is not a directory');
  }
}

/** Apply the plan with O_NOFOLLOW final opens; no destination link is followed. */
export async function writeSnapshotFiles({ snapshot, roots } = {}) {
  const plan = planSnapshotFiles({ snapshot, roots });
  const omissions = [...plan.omissions];
  const written = [];
  for (const write of plan.writes) {
    const rootAbs = resolve(roots[write.root]);
    const baseAbs = baseForCategory(write.category, rootAbs);
    const destAbs = resolve(baseAbs, write.path);
    const bytes = snapshot.blobs.get(write.contentDigest);
    try {
      await ensureDirectoryChain(rootAbs, dirname(destAbs));
      const handle = await open(
        destAbs,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
        write.mode,
      );
      try {
        await handle.writeFile(bytes);
        await handle.chmod(write.mode);
      } finally {
        await handle.close();
      }
      written.push(write);
    } catch (error) {
      const reason = error?.code === 'ELOOP' || error?.code === 'DESTINATION_SYMLINK'
        ? 'destination-symlink'
        : error?.code === 'DESTINATION_NOT_DIRECTORY'
          ? 'destination-not-directory'
          : 'write-failed';
      omissions.push({ category: write.category, scope: write.root, path: write.path, reason });
    }
  }
  return { written, omissions };
}
