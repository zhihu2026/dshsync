import { lstatSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
import {
  EXCLUDED_FILES,
  credentialPathReason,
  isCredentialDirectory,
  isCredentialFile,
  isExcludedDirectory,
  isProtectedDirectory,
  isWithin,
} from './paths.mjs';
import { validateSnapshotFiles } from './layout.mjs';
import { listAnchoredDirectory, readAnchoredFile } from './native-read.mjs';

export const SNAPSHOT_CATEGORIES = Object.freeze({
  PLUGIN: 'plugin',
  INSTRUCTION: 'instruction',
  SKILL: 'skill',
});

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function resolveLimits(policy, overrides = {}) {
  const base = policy?.limits ?? createPortablePolicy().limits;
  const limits = {
    maxFileBytes: overrides.maxFileBytes ?? base.maxFileBytes,
    maxTotalBytes: overrides.maxTotalBytes ?? base.maxTotalBytes,
    maxFiles: overrides.maxFiles ?? base.maxFiles,
    maxDepth: overrides.maxDepth ?? base.maxDepth,
    maxVisitedEntries: overrides.maxVisitedEntries ?? base.maxVisitedEntries,
    maxOmissions: overrides.maxOmissions ?? base.maxOmissions,
  };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new SnapshotError('INVALID_LIMIT', `${name} must be a non-negative integer`);
    }
  }
  for (const name of ['maxVisitedEntries', 'maxOmissions']) {
    if (limits[name] < 1) throw new SnapshotError('INVALID_LIMIT', `${name} must be at least 1`);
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

function sortEntries(entries) {
  return entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

function addOmission(state, category, scope, path, reason) {
  if (state.omissions.length >= state.limits.maxOmissions - 1) {
    if (!state.omissionsCapped) {
      state.omissions.push({ category: 'global', scope: '$', reason: 'omissions-truncated' });
      state.omissionsCapped = true;
    }
    return;
  }
  state.omissions.push({ category, scope, path, reason });
}

async function canonicalPrivateRoots(paths) {
  if (paths === undefined) return [];
  if (!Array.isArray(paths)) throw new SnapshotError('INVALID_PRIVATE_ROOT', 'privateRoots must be an array');
  const roots = [];
  for (const path of paths) {
    if (typeof path !== 'string' || !isAbsolute(path)) {
      throw new SnapshotError('INVALID_PRIVATE_ROOT', 'private roots must be absolute paths');
    }
    let resolvedPath;
    try {
      resolvedPath = await realpath(path);
    } catch {
      resolvedPath = resolve(path);
    }
    if (!roots.includes(resolvedPath)) roots.push(resolvedPath);
  }
  return roots;
}

function privateBoundaryReason(realPath, privateRoots) {
  return privateRoots.some((root) => isWithin(root, realPath)) ? 'private-profile' : undefined;
}

async function canonicalApprovedRoots(paths) {
  if (paths === undefined) return { roots: [], bindings: new Map() };
  if (!Array.isArray(paths)) throw new SnapshotError('INVALID_APPROVED_ROOT', 'approvedSourceRoots must be an array');
  const roots = [];
  const bindings = new Map();
  for (const path of paths) {
    if (typeof path !== 'string' || !isAbsolute(path)) {
      throw new SnapshotError('INVALID_APPROVED_ROOT', 'approved source roots must be absolute paths');
    }
    let real;
    try {
      real = await realpath(path);
    } catch {
      throw new SnapshotError('INVALID_APPROVED_ROOT', 'an approved source root does not exist');
    }
    let info;
    try {
      info = await stat(real, { bigint: true });
    } catch {
      throw new SnapshotError('INVALID_APPROVED_ROOT', 'an approved source root is unavailable');
    }
    if (!info.isDirectory()) throw new SnapshotError('INVALID_APPROVED_ROOT', 'an approved source root is not a directory');
    if (!roots.includes(real)) roots.push(real);
    if (!registerRootBinding(bindings, real, real, identityKey(info))) {
      throw new SnapshotError('INVALID_APPROVED_ROOT', 'an approved source root changed during capture');
    }
  }
  return { roots, bindings };
}

/**
 * Select the authorization base for one admitted home or skill root. The
 * production callers use this single selector; a linked root keeps the
 * explicit ancestor that authorized it, while an ordinary root keeps the
 * binding of its own admitted home so a broader approval cannot widen it.
 */
export function selectAdmissionBase({
  kind, linked, canonicalPath, ownIdentity, explicitBase, explicitBinding, homeCanonicalPath, homeBinding,
}) {
  if (kind === 'home') {
    if (linked && explicitBase !== undefined) {
      return explicitBinding === undefined
        ? { reason: 'approved-boundary-unavailable' }
        : { binding: explicitBinding };
    }
    return { binding: { anchor: canonicalPath, identity: ownIdentity } };
  }
  if (!linked) {
    if (homeBinding === undefined || typeof homeCanonicalPath !== 'string') {
      return { reason: 'approved-boundary-unavailable' };
    }
    if (!isWithin(homeCanonicalPath, canonicalPath) || !isWithin(homeBinding.anchor, canonicalPath)) {
      return { reason: 'root-outside-approved' };
    }
    return { binding: homeBinding };
  }
  if (explicitBase !== undefined) {
    return explicitBinding === undefined
      ? { reason: 'approved-boundary-unavailable' }
      : { binding: explicitBinding };
  }
  if (homeBinding !== undefined && isWithin(homeBinding.anchor, canonicalPath)) {
    return { binding: homeBinding };
  }
  return { reason: 'root-outside-approved' };
}

/**
 * Record an authorization binding for one allowed root path. The anchor is the
 * approved root/home object that authorized this root; identities captured
 * earlier are immutable for the capture.
 */
export function registerRootBinding(bindings, rootPath, anchor, identity) {
  const existing = bindings.get(rootPath);
  if (existing !== undefined) {
    return existing.anchor === anchor && existing.identity === identity;
  }
  bindings.set(rootPath, { anchor, identity });
  return true;
}

function containingRoot(roots, candidate) {
  let selected;
  for (const root of roots) {
    if (isWithin(root, candidate) && (selected === undefined || root.length > selected.length)) selected = root;
  }
  return selected;
}

async function resolveEntry(absolutePath, allowedRoots, privateRoots = []) {
  const info = await lstat(absolutePath, { bigint: true });
  if (info.isSymbolicLink()) {
    let realPath;
    try {
      realPath = await realpath(absolutePath);
    } catch {
      return { kind: 'broken-link' };
    }
    if (privateBoundaryReason(realPath, privateRoots) !== undefined) return { kind: 'private', realPath };
    if (containingRoot(allowedRoots, realPath) === undefined) return { kind: 'outside' };
    const target = await stat(realPath, { bigint: true });
    return {
      kind: target.isDirectory() ? 'directory' : target.isFile() ? 'file' : 'other',
      realPath,
      info: target,
      symlink: true,
    };
  }
  const realPath = await realpath(absolutePath);
  if (privateBoundaryReason(realPath, privateRoots) !== undefined) return { kind: 'private', realPath };
  if (info.isDirectory()) return { kind: 'directory', realPath, info };
  if (info.isFile()) return { kind: 'file', realPath, info };
  return { kind: 'other', info };
}

function canonicalAdmissionReason(realPath, boundaries, kind, privateRoots = []) {
  const privateReason = privateBoundaryReason(realPath, privateRoots);
  if (privateReason !== undefined) return privateReason;
  const containing = boundaries.filter((root) => isWithin(root, realPath));
  if (containing.length === 0) return 'symlink-outside-approved';
  const fullReason = credentialPathReason(realPath);
  if (fullReason !== undefined) return fullReason;
  let broadest = containing[0];
  for (const root of containing) {
    if (root.length < broadest.length) broadest = root;
  }
  const relativePath = relative(broadest, realPath);
  const relativeReason = credentialPathReason(relativePath);
  if (relativeReason !== undefined) return relativeReason;
  return undefined;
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

function identityKey(statInfo) {
  return `${statInfo.dev}:${statInfo.ino}`;
}

/**
 * Compare the directory identities carried by an admission record. The native
 * helper performs the descriptor-relative walk; this pure comparator remains
 * as the unit-level contract for identity chain structure.
 */
export function approvedDirectoryReason(chain, observedIdentities) {
  if (chain === null || typeof chain !== 'object'
    || !Array.isArray(chain.components) || !Array.isArray(chain.identities)
    || chain.components.length === 0 || chain.components.length !== chain.identities.length) {
    return 'approved-directory-unavailable';
  }
  if (!Array.isArray(observedIdentities) || observedIdentities.length !== chain.identities.length) {
    return 'approved-directory-unavailable';
  }
  for (const [index, identity] of observedIdentities.entries()) {
    if (identity !== chain.identities[index]) return 'approved-directory-changed';
  }
  return undefined;
}

/** Unit-level regular-file identity contract used by the legacy comparator test. */
export function approvedHandleReason(info, admission) {
  if (info === null || typeof info !== 'object' || typeof info.isFile !== 'function') {
    return 'file-identity-unavailable';
  }
  if (info.isFile() !== true) return 'not-regular-file';
  if (admission === null || typeof admission !== 'object') return 'approved-boundary-unavailable';
  if (!Array.isArray(admission.allowedRoots) || admission.allowedRoots.length === 0
    || !Array.isArray(admission.privateRoots)) return 'approved-boundary-unavailable';
  if (typeof admission.expectedIdentity !== 'string' || admission.expectedIdentity.length === 0) {
    return 'approved-boundary-unavailable';
  }
  if (identityKey(info) !== admission.expectedIdentity) return 'approved-object-mismatch';
  return undefined;
}

function validComponentName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255
    && name !== '.' && name !== '..' && name.includes('/') === false && name.includes('\0') === false;
}

const MAX_LIST_BYTES = 65536;

function recordWatchDirectory(state, category, directory, identity, matchName) {
  if (!state.fileWatch?.categories.includes(category)) return;
  const { privateRoots, privateIdentities } = state;
  if (privateIdentities.uncertain || privateIdentities.identities.has(identity)
    || privateBoundaryReason(directory, privateRoots) !== undefined
    || credentialPathReason(directory) !== undefined) return;
  const existing = state.watchDirectories.get(directory);
  if (existing !== undefined) {
    if (existing.identity === identity) existing.matchers.push(matchName);
    return;
  }
  const matchers = [matchName];
  const accepts = (name) => validComponentName(name) && !EXCLUDED_FILES.has(name)
    && credentialPathReason(name) === undefined && matchers.some((match) => match(name))
    && privateBoundaryReason(join(directory, name), privateRoots) === undefined;
  state.watchDirectories.set(directory, { directory, identity, accepts, matchers });
}

export function resolveScopedBinding(scopedBindings, explicitBindings, scopeKey, rootReal, realPath) {
  const exact = explicitBindings.get(rootReal);
  if (exact !== undefined && isWithin(exact.anchor, realPath)) return exact;
  const scoped = typeof scopeKey === 'string' ? scopedBindings.get(scopeKey) : undefined;
  if (scoped !== undefined && isWithin(scoped.anchor, realPath) && isWithin(scoped.anchor, rootReal)) {
    return scoped;
  }
  return exact;
}

export async function rememberDirectoryIdentity(state, path, admittedIdentity) {
  const existing = state.directoryIdentities.get(path);
  if (existing !== undefined) {
    if (admittedIdentity !== undefined && admittedIdentity !== existing) {
      return { reason: 'approved-directory-changed' };
    }
    return { identity: existing };
  }
  if (admittedIdentity !== undefined) {
    state.directoryIdentities.set(path, admittedIdentity);
    return { identity: admittedIdentity };
  }
  let info;
  try {
    info = await stat(path, { bigint: true });
  } catch {
    return { reason: 'approved-directory-unavailable' };
  }
  if (!info.isDirectory()) return { reason: 'approved-directory-changed' };
  const identity = identityKey(info);
  state.directoryIdentities.set(path, identity);
  return { identity };
}

async function observeAnchoredDirectory(
  state,
  roots,
  scopedBindings,
  explicitBindings,
  scopeKey,
  realPath,
  admittedIdentity,
) {
  const rootReal = containingRoot(roots, realPath);
  if (rootReal === undefined) return { reason: 'approved-boundary-unavailable' };
  const binding = resolveScopedBinding(scopedBindings, explicitBindings, scopeKey, rootReal, realPath);
  if (binding === undefined || !isWithin(binding.anchor, realPath)) {
    return { reason: 'approved-boundary-unavailable' };
  }
  if (typeof admittedIdentity !== 'string' || admittedIdentity.length === 0) {
    return { reason: 'approved-boundary-unavailable' };
  }
  const relativePath = relative(binding.anchor, realPath);
  if (isAbsolute(relativePath) || relativePath.startsWith(`..${sep}`) || relativePath === '..') {
    return { reason: 'approved-boundary-unavailable' };
  }
  const components = relativePath.split(sep).filter((name) => name.length > 0);
  if (components.some((name) => !validComponentName(name))) {
    return { reason: 'approved-boundary-unavailable' };
  }
  const anchorCheck = await rememberDirectoryIdentity(state, binding.anchor, binding.identity);
  if (anchorCheck.reason !== undefined) return { reason: 'approved-directory-changed' };
  const anchorIdentity = anchorCheck.identity;
  if (components.length === 0) {
    const zeroHop = await rememberDirectoryIdentity(state, realPath, admittedIdentity);
    if (zeroHop.reason !== undefined) return { reason: 'approved-directory-changed' };
    return { anchor: binding.anchor, anchorIdentity, directories: [] };
  }
  const directories = [];
  let current = binding.anchor;
  for (const [index, name] of components.entries()) {
    current = join(current, name);
    const observed = await rememberDirectoryIdentity(
      state,
      current,
      index === components.length - 1 ? admittedIdentity : undefined,
    );
    if (observed.reason !== undefined) return { reason: observed.reason };
    directories.push({ name, identity: observed.identity });
  }
  return { anchor: binding.anchor, anchorIdentity, directories };
}

async function listDirectoryVerified(state, directoryReal, roots, scopeKey, admittedIdentity) {
  const remaining = state.limits.maxVisitedEntries - state.visitedEntries;
  if (remaining <= 0) {
    state.workExhausted = true;
    return { reason: 'work-limit' };
  }
  const observed = await observeAnchoredDirectory(
    state,
    roots,
    state.rootBindings,
    state.explicitBindings,
    scopeKey,
    directoryReal,
    admittedIdentity,
  );
  if (observed.reason !== undefined) return { reason: 'directory-unreadable' };
  const listed = await listAnchoredDirectory({
    anchor: observed.anchor,
    anchorIdentity: observed.anchorIdentity,
    directories: observed.directories,
    maxEntries: remaining,
    maxBytes: MAX_LIST_BYTES,
  });
  if (listed.reason === 'work-limit') {
    state.workExhausted = true;
    return { reason: 'work-limit' };
  }
  if (listed.reason === 'name-bytes-limit') {
    state.visitedEntries += listed.scannedEntries ?? 0;
    return { reason: 'name-bytes-limit' };
  }
  if (listed.reason !== undefined) return { reason: 'directory-unreadable' };
  state.visitedEntries += listed.count;
  return {
    entries: listed.entries.map((name) => ({ name })).sort((left, right) => (
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    )),
  };
}

/**
 * Observe the anchor, every directory component and the leaf identity that the
 * native helper must re-establish through descriptor-relative opens. A missing
 * or non-directory observation fails closed before a subprocess is started.
 */
async function observeAnchoredTarget(state, roots, scopedBindings, explicitBindings, scopeKey, realPath, expectedInfo) {
  const rootReal = containingRoot(roots, realPath);
  if (rootReal === undefined) return { reason: 'approved-boundary-unavailable' };
  const binding = resolveScopedBinding(scopedBindings, explicitBindings, scopeKey, rootReal, realPath);
  if (binding === null || typeof binding !== 'object'
    || typeof binding.anchor !== 'string' || typeof binding.identity !== 'string') {
    return { reason: 'approved-boundary-unavailable' };
  }
  if (!isWithin(binding.anchor, realPath) || !isWithin(binding.anchor, rootReal)) {
    return { reason: 'approved-boundary-unavailable' };
  }
  const anchorCheck = await rememberDirectoryIdentity(state, binding.anchor, binding.identity);
  if (anchorCheck.reason !== undefined) return { reason: 'approved-directory-changed' };
  const anchorIdentity = anchorCheck.identity;
  const relativePath = relative(binding.anchor, realPath);
  if (relativePath.length === 0 || isAbsolute(relativePath)) {
    return { reason: 'approved-boundary-unavailable' };
  }
  const components = relativePath.split(sep);
  if (components.length === 0 || components.some((name) => !validComponentName(name))) {
    return { reason: 'approved-boundary-unavailable' };
  }

  const directories = [];
  let current = binding.anchor;
  for (const name of components.slice(0, -1)) {
    current = join(current, name);
    const observed = await rememberDirectoryIdentity(state, current, undefined);
    if (observed.reason !== undefined) return { reason: observed.reason };
    directories.push({ name, identity: observed.identity });
  }

  if (expectedInfo === undefined || expectedInfo === null) {
    return { reason: 'approved-boundary-unavailable' };
  }
  return {
    anchor: binding.anchor,
    anchorIdentity,
    directories,
    leaf: { name: components[components.length - 1], identity: identityKey(expectedInfo) },
  };
}

async function privateIdentityState(privateRoots) {
  const identities = new Set();
  let uncertain = false;
  for (const path of privateRoots) {
    try {
      const info = await stat(path, { bigint: true });
      identities.add(identityKey(info));
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') uncertain = true;
    }
  }
  return { identities, uncertain };
}

async function captureFile(state, options) {
  const { realPath, logicalPath, category, rootId } = options;
  if (state.outputExhausted || state.workExhausted) return false;
  const remainingTotal = state.limits.maxTotalBytes - state.totalBytes;
  if (remainingTotal <= 0) {
    addOmission(state, category, rootId, logicalPath, 'total-too-large');
    state.outputExhausted = true;
    return false;
  }
  if (state.privateIdentities.uncertain) {
    addOmission(state, category, rootId, logicalPath, 'file-identity-unavailable');
    return false;
  }
  const roots = Array.isArray(options.allowedRoots) ? options.allowedRoots : state.allowedRoots;
  const observed = await observeAnchoredTarget(
    state,
    roots,
    state.rootBindings,
    state.explicitBindings,
    options.scopeKey,
    realPath,
    options.info,
  );
  if (observed.reason !== undefined) {
    addOmission(state, category, rootId, logicalPath, observed.reason);
    return false;
  }
  const read = await readAnchoredFile({
    anchor: observed.anchor,
    anchorIdentity: observed.anchorIdentity,
    directories: observed.directories,
    leaf: observed.leaf,
    maxFileBytes: state.limits.maxFileBytes,
    totalBytes: remainingTotal,
    denyIdentities: [...state.privateIdentities.identities],
  });
  if (read.reason !== undefined) {
    if (read.reason === 'total-too-large') {
      addOmission(state, category, rootId, logicalPath, 'total-too-large');
      state.outputExhausted = true;
      return false;
    }
    addOmission(state, category, rootId, logicalPath, read.reason);
    return false;
  }
  if (state.fileCount + 1 > state.limits.maxFiles) {
    addOmission(state, category, rootId, logicalPath, 'too-many-files');
    state.outputExhausted = true;
    return false;
  }
  const bytes = read.bytes;
  const mode = normalizeMode(read.mode);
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
  if (read.mtimeMs !== undefined) state.editTimes[item.key] = read.mtimeMs;
  recordWatchDirectory(
    state, category, dirname(realPath), observed.directories.at(-1)?.identity ?? observed.anchorIdentity,
    (name) => name === observed.leaf.name,
  );
  state.fileCount += 1;
  state.totalBytes += bytes.length;
  return true;
}

async function captureSkillTree(state, options) {
  const {
    directoryReal, rootReal, rootId, logicalPrefix, depth, skipMarker, scopeKey, admittedIdentity,
  } = options;
  const prelistedEntries = options.entries;
  if (state.outputExhausted || state.workExhausted) return;
  if (depth > state.limits.maxDepth) {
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
  let entries = prelistedEntries;
  if (entries === undefined) {
    const listing = await listDirectoryVerified(state, directoryReal, state.allowedRoots, scopeKey, admittedIdentity);
    if (listing.reason !== undefined) {
      state.activeDirectories.delete(directoryReal);
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPrefix, listing.reason);
      return;
    }
    entries = listing.entries;
  }
  recordWatchDirectory(state, SNAPSHOT_CATEGORIES.SKILL, directoryReal, admittedIdentity, () => true);

  for (const entry of entries) {
    if (state.outputExhausted || state.workExhausted) break;
    if (skipMarker && depth === 0 && entry.name === 'SKILL.md') continue;
    if (EXCLUDED_FILES.has(entry.name)) continue;
    const absolutePath = join(directoryReal, entry.name);
    const logicalPath = `${logicalPrefix}/${entry.name}`;
    if (isExcludedDirectory(entry.name)) {
      addOmission(
        state,
        SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        logicalPath,
        isProtectedDirectory(entry.name) ? 'credential-ancestry' : 'excluded-directory',
      );
      continue;
    }
    const logicalCredentialReason = credentialPathReason(logicalPath);
    if (logicalCredentialReason !== undefined) {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, logicalCredentialReason);
      continue;
    }
    try {
      assertSafeRelativePath(logicalPath);
    } catch {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'unsafe-path');
      continue;
    }
    let resolved;
    try {
      resolved = await resolveEntry(absolutePath, state.allowedRoots, state.privateRoots);
    } catch {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'unreadable-entry');
      continue;
    }
    if (resolved.kind === 'private') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'private-profile');
      continue;
    }
    if (resolved.kind === 'outside') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, 'symlink-outside-approved');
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
    const targetReason = canonicalAdmissionReason(resolved.realPath, state.allowedRoots, resolved.kind, state.privateRoots);
    if (targetReason !== undefined) {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath, targetReason);
      continue;
    }
    if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPath)) continue;
    if (resolved.kind === 'directory') {
      await captureSkillTree(state, {
        directoryReal: resolved.realPath,
        rootReal,
        rootId,
        logicalPrefix: logicalPath,
        depth: depth + 1,
        scopeKey,
        admittedIdentity: identityKey(resolved.info),
      });
    } else {
      await captureFile(state, {
        realPath: resolved.realPath,
        logicalPath,
        category: SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        info: resolved.info,
        allowedRoots: state.allowedRoots,
        scopeKey,
      });
    }
  }
  state.activeDirectories.delete(directoryReal);
}

function rootBoundaryCredentialReason(rootReal) {
  return credentialPathReason(rootReal) !== undefined ? 'root-credential' : undefined;
}

async function captureSkillRoot(state, options) {
  const { rootId, rootDir, homeAdmission } = options;
  let rootInfo;
  try {
    rootInfo = await lstatOrNull(rootDir);
  } catch {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'root-unreadable');
    return;
  }
  if (rootInfo === null) return;
  let rootReal;
  try {
    rootReal = await realpath(rootDir);
  } catch {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'root-unreadable');
    return;
  }
  let info;
  try {
    info = await stat(rootReal, { bigint: true });
  } catch {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'skill-root-unusable');
    return;
  }
  if (!info.isDirectory()) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'skill-root-unusable');
    return;
  }
  if (!rootInfo.isSymbolicLink()
    && (!isWithin(homeAdmission.canonicalPath, rootReal)
      || !isWithin(homeAdmission.binding.anchor, rootReal))) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'root-outside-approved');
    return;
  }
  const scopeKey = `skill:${rootId}`;
  const exactExplicit = state.explicitBindings.get(rootReal);
  let selection;
  if (exactExplicit !== undefined) {
    if (identityKey(info) !== exactExplicit.identity) {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'approved-boundary-unavailable');
      return;
    }
    selection = { binding: exactExplicit };
  } else {
    const explicitBase = containingRoot(state.approvedRoots, rootReal);
    const explicitBinding = explicitBase === undefined ? undefined : state.explicitBindings.get(explicitBase);
    selection = selectAdmissionBase({
      kind: 'skill',
      linked: rootInfo.isSymbolicLink(),
      canonicalPath: rootReal,
      ownIdentity: identityKey(info),
      explicitBase,
      explicitBinding,
      homeCanonicalPath: homeAdmission.canonicalPath,
      homeBinding: homeAdmission.binding,
    });
  }
  if (selection.reason !== undefined
    || !registerRootBinding(state.rootBindings, scopeKey, selection.binding.anchor, selection.binding.identity)) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', selection.reason ?? 'approved-boundary-unavailable');
    return;
  }
  const privateRootReason = privateBoundaryReason(rootReal, state.privateRoots);
  if (privateRootReason !== undefined) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', privateRootReason);
    return;
  }
  const boundaryReason = rootBoundaryCredentialReason(rootReal);
  if (boundaryReason !== undefined) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', boundaryReason);
    return;
  }
  const scopedRoots = [rootReal, ...state.approvedRoots];
  const previousAllowed = state.allowedRoots;
  state.allowedRoots = scopedRoots;
  const rootListing = await listDirectoryVerified(state, rootReal, scopedRoots, scopeKey, identityKey(info));
  if (rootListing.reason !== undefined) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', rootListing.reason);
    return;
  }
  recordWatchDirectory(state, SNAPSHOT_CATEGORIES.SKILL, rootReal, identityKey(info),
    (name) => options.skipSystem !== true || name !== '.system');
  const entries = rootListing.entries;
  for (const entry of entries) {
    if (state.outputExhausted || state.workExhausted) break;
    if (options.skipSystem === true && entry.name === '.system') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'excluded-system');
      continue;
    }
    if (EXCLUDED_FILES.has(entry.name)) continue;
    const absolutePath = join(rootReal, entry.name);
    if (isExcludedDirectory(entry.name)) {
      addOmission(
        state,
        SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        entry.name,
        isProtectedDirectory(entry.name) ? 'credential-ancestry' : 'excluded-directory',
      );
      continue;
    }
    const entryCredentialReason = credentialPathReason(entry.name);
    if (entryCredentialReason !== undefined) {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, entryCredentialReason);
      continue;
    }
    try {
      assertSafeRelativePath(entry.name);
    } catch {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'unsafe-path');
      continue;
    }
    let resolved;
    try {
      resolved = await resolveEntry(absolutePath, scopedRoots, state.privateRoots);
    } catch {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'unreadable-entry');
      continue;
    }
    if (resolved.kind === 'private') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'private-profile');
      continue;
    }
    if (resolved.kind === 'outside') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'symlink-outside-approved');
      continue;
    }
    if (resolved.kind === 'broken-link') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'broken-symlink');
      continue;
    }
    if (resolved.kind !== 'directory' && resolved.kind !== 'file') continue;
    const targetReason = canonicalAdmissionReason(resolved.realPath, scopedRoots, resolved.kind, state.privateRoots);
    if (targetReason !== undefined) {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, targetReason);
      continue;
    }
    if (resolved.kind === 'directory') {
      if (isExcludedDirectory(entry.name)) continue;
      if (state.traversedDirectories.has(resolved.realPath)
        || state.enumeratedDirectories.has(resolved.realPath)) {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'duplicate-target');
        continue;
      }
      const originIdentity = await rememberDirectoryIdentity(
        state,
        resolved.realPath,
        identityKey(resolved.info),
      );
      if (originIdentity.reason !== undefined) {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, originIdentity.reason);
        continue;
      }
      const skillFile = join(resolved.realPath, 'SKILL.md');
      const skillResolved = await resolveEntry(skillFile, scopedRoots, state.privateRoots).catch((error) => ({
        kind: error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'missing' : 'unreadable',
      }));
      const markerLogicalPath = `${entry.name}/SKILL.md`;
      if (skillResolved.kind === 'private') {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, markerLogicalPath, 'private-profile');
        continue;
      }
      if (skillResolved.kind === 'unreadable') {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, markerLogicalPath, 'marker-unreadable');
        continue;
      }
      if (skillResolved.kind === 'outside') {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, markerLogicalPath, 'symlink-outside-approved');
        continue;
      }
      if (skillResolved.kind === 'broken-link') {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, markerLogicalPath, 'broken-symlink');
        continue;
      }
      if (skillResolved.kind === 'missing') continue;
      if (skillResolved.kind !== 'file') {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, markerLogicalPath, 'invalid-marker');
        continue;
      }
      if (basename(skillResolved.realPath) !== 'SKILL.md') {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, markerLogicalPath, 'invalid-marker');
        continue;
      }
      if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name)) continue;
      const markerAdmission = canonicalAdmissionReason(skillResolved.realPath, scopedRoots, 'file', state.privateRoots);
      if (markerAdmission !== undefined) {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, markerLogicalPath, markerAdmission);
        continue;
      }
      if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.SKILL, rootId, markerLogicalPath)) continue;
      const skillListing = await listDirectoryVerified(
        state,
        resolved.realPath,
        scopedRoots,
        scopeKey,
        identityKey(resolved.info),
      );
      const resourceByteLimited = skillListing.reason === 'name-bytes-limit';
      if (skillListing.reason === undefined || resourceByteLimited) {
        state.enumeratedDirectories.add(resolved.realPath);
      }
      if (skillListing.reason !== undefined && !resourceByteLimited) {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, skillListing.reason);
        continue;
      }
      const markerCaptured = await captureFile(state, {
        realPath: skillResolved.realPath,
        logicalPath: markerLogicalPath,
        category: SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        info: skillResolved.info,
        allowedRoots: scopedRoots,
        scopeKey,
      });
      if (resourceByteLimited) {
        if (markerCaptured) state.traversedDirectories.add(resolved.realPath);
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'name-bytes-limit');
        continue;
      }
      if (!markerCaptured) continue;
      await captureSkillTree(state, {
        directoryReal: resolved.realPath,
        rootReal,
        rootId,
        logicalPrefix: entry.name,
        depth: 0,
        skipMarker: true,
        scopeKey,
        admittedIdentity: identityKey(resolved.info),
        entries: skillListing.entries,
      });
    } else if (entry.name.endsWith('.md')) {
      if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name)) continue;
      await captureFile(state, {
        realPath: resolved.realPath,
        logicalPath: entry.name,
        category: SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        info: resolved.info,
        allowedRoots: scopedRoots,
        scopeKey,
      });
    }
  }
  state.allowedRoots = previousAllowed;
}

async function captureInstruction(state, options) {
  const { rootId, homeAdmission } = options;
  const homeReal = homeAdmission.canonicalPath;
  const path = join(homeReal, 'AGENTS.md');
  let info;
  try {
    info = await lstatOrNull(path);
  } catch {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', 'unreadable-entry');
    return;
  }
  if (info === null) return;
  const privateHome = privateBoundaryReason(homeReal, state.privateRoots);
  if (privateHome !== undefined) {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', privateHome);
    return;
  }
  const homeBoundary = rootBoundaryCredentialReason(homeReal);
  if (homeBoundary !== undefined) {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', 'home-credential');
    return;
  }
  const scopeKey = `instruction:${rootId}`;
  const allowed = [homeReal, ...state.approvedRoots];
  let resolved;
  try {
    resolved = await resolveEntry(path, allowed, state.privateRoots);
  } catch {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', 'unreadable-entry');
    return;
  }
  if (resolved.kind === 'private') {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', 'private-profile');
    return;
  }
  if (resolved.kind === 'outside') {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', 'symlink-outside-approved');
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
  const targetReason = canonicalAdmissionReason(resolved.realPath, allowed, 'file', state.privateRoots);
  if (targetReason !== undefined) {
    addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md', targetReason);
    return;
  }
  if (!reserveLogicalPath(state, SNAPSHOT_CATEGORIES.INSTRUCTION, rootId, 'AGENTS.md')) return;
  await captureFile(state, {
    realPath: resolved.realPath,
    logicalPath: 'AGENTS.md',
    category: SNAPSHOT_CATEGORIES.INSTRUCTION,
    rootId,
    info: resolved.info,
    allowedRoots: allowed,
    scopeKey,
  });
}

const KNOWN_SYSTEM_ALIASES = new Map([
  ['/tmp', '/private/tmp'],
  ['/var', '/private/var'],
  ['/etc', '/private/etc'],
]);

export async function homeLinkReason(home, realHome, approvedRoots) {
  let requiresGrant = false;
  if (credentialPathReason(home) !== undefined || credentialPathReason(realHome) !== undefined) {
    return { reason: 'home-credential' };
  }
  const segments = home.split(sep).filter((segment) => segment.length > 0);
  let current = sep;
  for (const segment of segments) {
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return { linked: requiresGrant };
      return { reason: 'home-unreadable' };
    }
    if (!info.isSymbolicLink()) continue;
    let aliasTarget;
    try {
      aliasTarget = await realpath(current);
    } catch {
      return { reason: 'home-unreadable' };
    }
    const known = KNOWN_SYSTEM_ALIASES.get(current);
    const knownAlias = known !== undefined && resolve(aliasTarget) === resolve(known);
    if (!knownAlias) {
      if (containingRoot(approvedRoots, realHome) === undefined) {
        return { reason: 'home-outside-approved' };
      }
      requiresGrant = true;
    }
  }
  return { linked: requiresGrant };
}

/**
 * Capture the two user-global instruction files and both skill roots using
 * bounded work, approved canonical link targets, credential exclusions on
 * logical and target paths, and binary-safe minimal modes.
 */
export async function captureGlobalFiles(options) {
  if (typeof options?.dshHome !== 'string' || options.dshHome.length === 0) {
    throw new SnapshotError('INVALID_HOME', 'dshHome is required');
  }
  if (typeof options.agentsHome !== 'string' || options.agentsHome.length === 0) {
    throw new SnapshotError('INVALID_HOME', 'agentsHome is required');
  }
  if (!isAbsolute(options.dshHome) || !isAbsolute(options.agentsHome)) {
    throw new SnapshotError('INVALID_HOME', 'user-global homes must be absolute paths');
  }
  const policy = options.policy ?? createPortablePolicy();
  const limits = resolveLimits(policy, options.limits);
  const fileWatch = typeof options.fileWatch?.onTargets === 'function' && Array.isArray(options.fileWatch.categories)
    ? options.fileWatch : undefined;
  if (options.privateBoundaryIncomplete === true) {
    fileWatch?.onTargets([]);
    return {
      items: [],
      blobs: new Map(),
      editTimes: {},
      omissions: [{ category: 'global', scope: '$', reason: 'private-boundary-unavailable' }],
      stats: { fileCount: 0, totalBytes: 0 },
    };
  }
  const approved = await canonicalApprovedRoots(options.approvedSourceRoots).catch((error) => {
    fileWatch?.onTargets([]);
    throw error;
  });
  const approvedRoots = approved.roots;
  const explicitBindings = approved.bindings;
  const directoryIdentities = new Map();
  for (const [path, binding] of explicitBindings) directoryIdentities.set(path, binding.identity);
  const privateRoots = await canonicalPrivateRoots(options.privateRoots);
  const privateIdentities = await privateIdentityState(privateRoots);
  const state = {
    items: [],
    blobs: new Map(),
    editTimes: {},
    omissions: [],
    paths: new Set(),
    activeDirectories: new Set(),
    traversedDirectories: new Set(),
    enumeratedDirectories: new Set(),
    allowedRoots: [],
    approvedRoots,
    rootBindings: new Map(),
    explicitBindings,
    directoryIdentities,
    privateRoots,
    privateIdentities,
    fileWatch,
    watchDirectories: new Map(),
    limits,
    fileCount: 0,
    totalBytes: 0,
    visitedEntries: 0,
    workExhausted: false,
    outputExhausted: false,
    omissionsCapped: false,
  };

  const homes = [
    { rootId: 'dsh-home', home: options.dshHome, skipSystem: true },
    { rootId: 'agents-home', home: options.agentsHome, skipSystem: false },
  ];
  for (const home of homes) {
    let homeReal;
    try {
      homeReal = await realpath(home.home);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
      addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, home.rootId, 'AGENTS.md', 'home-unreadable');
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, home.rootId, '$', 'home-unreadable');
      continue;
    }
    const homeReason = await homeLinkReason(home.home, homeReal, approvedRoots);
    if (homeReason.reason !== undefined) {
      addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, home.rootId, 'AGENTS.md', homeReason.reason);
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, home.rootId, '$', homeReason.reason);
      continue;
    }
    let homeInfo;
    try {
      homeInfo = await stat(homeReal, { bigint: true });
    } catch {
      addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, home.rootId, 'AGENTS.md', 'home-unreadable');
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, home.rootId, '$', 'home-unreadable');
      continue;
    }
    if (!homeInfo.isDirectory()) {
      addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, home.rootId, 'AGENTS.md', 'home-unreadable');
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, home.rootId, '$', 'home-unreadable');
      continue;
    }
    const homeIdentity = await rememberDirectoryIdentity(state, homeReal, identityKey(homeInfo));
    if (homeIdentity.reason !== undefined) {
      addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, home.rootId, 'AGENTS.md', homeIdentity.reason);
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, home.rootId, '$', homeIdentity.reason);
      continue;
    }
    const explicitBase = containingRoot(approvedRoots, homeReal);
    const explicitBinding = explicitBase === undefined ? undefined : state.explicitBindings.get(explicitBase);
    const selection = selectAdmissionBase({
      kind: 'home',
      linked: homeReason.linked,
      canonicalPath: homeReal,
      ownIdentity: identityKey(homeInfo),
      explicitBase,
      explicitBinding,
    });
    if (selection.reason !== undefined
      || !registerRootBinding(
        state.rootBindings,
        `instruction:${home.rootId}`,
        selection.binding.anchor,
        selection.binding.identity,
      )) {
      addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, home.rootId, 'AGENTS.md', 'approved-boundary-unavailable');
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, home.rootId, '$', 'approved-boundary-unavailable');
      continue;
    }
    const homeAdmission = { canonicalPath: homeReal, binding: selection.binding };
    recordWatchDirectory(state, SNAPSHOT_CATEGORIES.INSTRUCTION, homeReal, homeIdentity.identity,
      (name) => name === 'AGENTS.md');
    recordWatchDirectory(state, SNAPSHOT_CATEGORIES.SKILL, homeReal, homeIdentity.identity,
      (name) => name === 'skills');
    await captureInstruction(state, { rootId: home.rootId, homeAdmission });
    await captureSkillRoot(state, {
      rootId: home.rootId,
      rootDir: join(homeReal, 'skills'),
      homeAdmission,
      skipSystem: home.skipSystem,
    });
  }

  if (fileWatch !== undefined) {
    fileWatch.onTargets([...state.watchDirectories.values()].map(({ directory, identity, accepts }) => ({
      directory, identity, accepts,
    })));
  }
  state.items.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  state.omissions.sort((left, right) => `${left.category}\u0000${left.scope}\u0000${left.path ?? ''}\u0000${left.reason}`
    .localeCompare(`${right.category}\u0000${right.scope}\u0000${right.path ?? ''}\u0000${right.reason}`));
  return {
    items: state.items,
    blobs: state.blobs,
    editTimes: state.editTimes,
    omissions: state.omissions,
    stats: { fileCount: state.fileCount, totalBytes: state.totalBytes },
  };
}

function baseForCategory(category, rootAbs) {
  if (category === SNAPSHOT_CATEGORIES.INSTRUCTION) return rootAbs;
  if (category === SNAPSHOT_CATEGORIES.SKILL) return join(rootAbs, 'skills');
  throw new SnapshotError('UNSUPPORTED_CATEGORY', `unsupported file category: ${category}`);
}

function rootChainReason(rootAbs) {
  const segments = rootAbs.split(sep).filter((segment) => segment.length > 0);
  let current = sep;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return 'root-missing';
      return 'root-unreadable';
    }
    if (info.isSymbolicLink()) {
      return index === segments.length - 1 ? 'root-symlink' : 'root-ancestor-symlink';
    }
    if (!info.isDirectory()) return 'root-not-directory';
  }
  return undefined;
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

/**
 * Strictly read-only restore plan. The whole snapshot file layout is validated
 * first; then each destination root/ancestor and component is checked for
 * links. M4 never mutates the target; M5 owns anchored writes and rollback.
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
  const files = validateSnapshotFiles(snapshot.items);
  const writes = [];
  const omissions = [];
  const rootReasons = new Map();

  for (const file of files) {
    const { item, value, category, path } = file;
    const root = roots[value.root];
    if (typeof root !== 'string' || root.length === 0) {
      omissions.push({ category, scope: value.root, path, reason: 'unknown-root' });
      continue;
    }
    if (!isAbsolute(root)) {
      omissions.push({ category, scope: value.root, path, reason: 'root-not-absolute' });
      continue;
    }
    const rootAbs = resolve(root);
    let rootReason = rootReasons.get(rootAbs);
    if (rootReason === undefined) {
      rootReason = rootChainReason(rootAbs) ?? null;
      rootReasons.set(rootAbs, rootReason);
    }
    if (rootReason !== null) {
      omissions.push({ category, scope: value.root, path, reason: rootReason });
      continue;
    }
    const contentDigest = value.contentDigest;
    if (!DIGEST_PATTERN.test(contentDigest)) {
      omissions.push({ category, scope: value.root, path, reason: 'invalid-content-digest' });
      continue;
    }
    const bytes = blobs.get(contentDigest);
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
      omissions.push({ category, scope: value.root, path, reason: 'missing-blob' });
      continue;
    }
    const buffer = Buffer.from(bytes);
    if (sha256Digest(buffer) !== contentDigest) {
      omissions.push({ category, scope: value.root, path, reason: 'blob-mismatch' });
      continue;
    }
    const baseAbs = baseForCategory(category, rootAbs);
    const destAbs = resolve(baseAbs, path);
    const refusal = checkDestinationChain(rootAbs, destAbs);
    if (refusal !== null) {
      omissions.push({ category, scope: value.root, path, reason: refusal.reason });
      continue;
    }
    writes.push({
      key: item.key,
      category,
      root: value.root,
      path,
      mode: normalizeMode(value.mode),
      fingerprint: item.fingerprint,
      contentDigest,
    });
  }
  return { writes, omissions };
}
