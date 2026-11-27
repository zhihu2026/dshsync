import { constants, lstatSync } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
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

function enterWork(state) {
  if (state.workExhausted) return false;
  if (state.visitedEntries >= state.limits.maxVisitedEntries) {
    state.workExhausted = true;
    addOmission(state, 'global', '$', undefined, 'work-limit');
    return false;
  }
  state.visitedEntries += 1;
  return true;
}

async function listDirBounded(state, directory) {
  const entries = [];
  let dir;
  try {
    dir = await opendir(directory);
  } catch {
    return { entries, reason: 'directory-unreadable' };
  }
  try {
    for await (const entry of dir) {
      if (state.workExhausted) break;
      if (!enterWork(state)) break;
      entries.push(entry);
    }
  } catch {
    return { entries, reason: 'directory-unreadable' };
  } finally {
    try {
      await dir.close();
    } catch (error) {
      if (error?.code !== 'ERR_DIR_CLOSED') return { entries, reason: 'directory-unreadable' };
    }
  }
  return { entries: sortEntries(entries) };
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
  if (paths === undefined) return [];
  if (!Array.isArray(paths)) throw new SnapshotError('INVALID_APPROVED_ROOT', 'approvedSourceRoots must be an array');
  const roots = [];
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
    const info = await stat(real);
    if (!info.isDirectory()) throw new SnapshotError('INVALID_APPROVED_ROOT', 'an approved source root is not a directory');
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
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
 * Bind the approved canonical regular-file observation to the object actually
 * opened. The caller has already applied the canonical path admission; a
 * mismatch here means the path no longer denotes the observed object.
 */
function directoryOpenFlags() {
  return constants.O_RDONLY | constants.O_DIRECTORY;
}

function fileOpenFlags() {
  return constants.O_RDONLY | constants.O_NOFOLLOW;
}

async function closeHandles(handles) {
  for (const handle of handles ?? []) {
    try {
      await handle.close();
    } catch {
      // The directory object was already verified; a close failure cannot add bytes.
    }
  }
}

/**
 * Compare the directory objects observed after the file open with the chain
 * held from admission. Any missing observation fails closed; any identity
 * change means the path no longer descends through the admitted directories.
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

/**
 * Hold every directory object from the approved root down to the file's
 * parent. Node exposes no dirfd-relative open, so this is the strongest
 * supported anchor: the handles pin the admitted objects while the file is
 * opened and a fresh path observation is compared with them.
 */
async function holdDirectoryChain(rootReal, parentPath) {
  const relativePath = relative(rootReal, parentPath);
  if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
    return { reason: 'approved-directory-unavailable' };
  }
  const components = [rootReal];
  let current = rootReal;
  for (const segment of relativePath.split(sep).filter((segment) => segment.length > 0)) {
    current = join(current, segment);
    components.push(current);
  }
  const handles = [];
  const identities = [];
  for (const component of components) {
    let handle;
    try {
      handle = await open(component, directoryOpenFlags());
    } catch {
      await closeHandles(handles);
      return { reason: 'approved-directory-unavailable' };
    }
    let info;
    try {
      info = await handle.stat({ bigint: true });
    } catch {
      try { await handle.close(); } catch { /* ignore */ }
      await closeHandles(handles);
      return { reason: 'approved-directory-unavailable' };
    }
    if (!info.isDirectory()) {
      try { await handle.close(); } catch { /* ignore */ }
      await closeHandles(handles);
      return { reason: 'approved-directory-changed' };
    }
    handles.push(handle);
    identities.push(identityKey(info));
  }
  return { root: rootReal, components, identities, handles };
}

async function observeDirectoryChain(chain) {
  const observedIdentities = [];
  for (const component of chain.components) {
    let info;
    try {
      info = await stat(component, { bigint: true });
    } catch {
      return { reason: 'approved-directory-unavailable' };
    }
    if (!info.isDirectory()) return { reason: 'approved-directory-changed' };
    observedIdentities.push(identityKey(info));
  }
  return { observedIdentities };
}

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

async function openAndReadBounded(realPath, maxBytes, privateIdentities, admission) {
  let handle;
  try {
    handle = await open(realPath, fileOpenFlags());
  } catch (error) {
    return { reason: error?.code === 'ELOOP' ? 'approved-object-mismatch' : 'read-failed' };
  }
  let outcome;
  try {
    outcome = await readHandleBounded(realPath, handle, maxBytes, privateIdentities, admission);
  } catch {
    outcome = { reason: 'read-failed' };
  }
  let closeFailed = false;
  try {
    await handle.close();
  } catch {
    closeFailed = true;
  }
  if (closeFailed && outcome.reason === undefined) return { reason: 'read-failed' };
  return outcome;
}

async function readHandleBounded(realPath, handle, maxBytes, privateIdentities, admission) {
  let info;
  try {
    info = await handle.stat({ bigint: true });
  } catch {
    return { reason: 'file-identity-unavailable' };
  }
  if (privateIdentities.uncertain) return { reason: 'file-identity-unavailable' };
  if (privateIdentities.identities.has(identityKey(info))) return { reason: 'private-profile' };
  if (info.nlink > 1n) return { reason: 'hardlink-unverified' };
  const admissionReason = approvedHandleReason(info, admission);
  if (admissionReason !== undefined) return { reason: admissionReason };
  const observedDirectories = await observeDirectoryChain(admission.directoryChain);
  if (observedDirectories.reason !== undefined) return { reason: observedDirectories.reason };
  const directoryReason = approvedDirectoryReason(
    admission.directoryChain,
    observedDirectories.observedIdentities,
  );
  if (directoryReason !== undefined) return { reason: directoryReason };
  const boundaryReason = canonicalAdmissionReason(realPath, admission.allowedRoots, 'file', admission.privateRoots);
  if (boundaryReason !== undefined) return { reason: boundaryReason };
  const size = Number(info.size);
  if (!Number.isSafeInteger(size)) return { reason: 'file-too-large', size: Number.MAX_SAFE_INTEGER };
  if (size > maxBytes) return { reason: 'size-over-budget', size };
  const chunks = [];
  let total = 0;
  while (total <= maxBytes) {
    const readSize = Math.min(64 * 1024, maxBytes + 1 - total);
    if (readSize <= 0) break;
    const chunk = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await handle.read(chunk, 0, readSize, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > maxBytes) return { reason: 'size-over-budget', size: total };
  }
  if (total !== size) return { reason: 'size-over-budget', size: total };
  return { bytes: Buffer.concat(chunks), size, mode: Number(info.mode & 0o7777n) };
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
  const cap = Math.min(state.limits.maxFileBytes, remainingTotal);
  const roots = Array.isArray(options.allowedRoots) ? options.allowedRoots : state.allowedRoots;
  const rootReal = containingRoot(roots, realPath);
  if (rootReal === undefined) {
    addOmission(state, category, rootId, logicalPath, 'approved-boundary-unavailable');
    return false;
  }
  const directoryChain = await holdDirectoryChain(rootReal, dirname(realPath));
  if (directoryChain.reason !== undefined) {
    addOmission(state, category, rootId, logicalPath, directoryChain.reason);
    return false;
  }
  const admission = {
    expectedIdentity: options.info === undefined ? undefined : identityKey(options.info),
    allowedRoots: roots,
    privateRoots: state.privateRoots,
    directoryChain,
  };
  let read;
  try {
    read = await openAndReadBounded(realPath, cap, state.privateIdentities, admission);
  } finally {
    await closeHandles(directoryChain.handles);
  }
  if (read.reason !== undefined) {
    if (read.reason === 'size-over-budget') {
      const reason = read.size > state.limits.maxFileBytes ? 'file-too-large' : 'total-too-large';
      addOmission(state, category, rootId, logicalPath, reason);
      if (read.size > state.limits.maxFileBytes) return false;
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
  state.fileCount += 1;
  state.totalBytes += bytes.length;
  return true;
}

async function captureSkillTree(state, options) {
  const { directoryReal, rootReal, rootId, logicalPrefix, depth, skipMarker } = options;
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
  const listing = await listDirBounded(state, directoryReal);
  if (listing.reason !== undefined) {
    state.activeDirectories.delete(directoryReal);
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, logicalPrefix, listing.reason);
    return;
  }
  const entries = listing.entries;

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
    const resolved = await resolveEntry(absolutePath, state.allowedRoots, state.privateRoots);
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
      });
    } else {
      await captureFile(state, {
        realPath: resolved.realPath,
        logicalPath,
        category: SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        info: resolved.info,
        allowedRoots: state.allowedRoots,
      });
    }
  }
  state.activeDirectories.delete(directoryReal);
}

function rootBoundaryCredentialReason(rootReal) {
  return credentialPathReason(rootReal) !== undefined ? 'root-credential' : undefined;
}

async function captureSkillRoot(state, options) {
  const { rootId, rootDir } = options;
  const rootInfo = await lstatOrNull(rootDir);
  if (rootInfo === null) return;
  let rootReal;
  try {
    rootReal = await realpath(rootDir);
  } catch {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'root-unreadable');
    return;
  }
  if (rootInfo.isSymbolicLink() && containingRoot(state.approvedRoots, rootReal) === undefined) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'root-outside-approved');
    return;
  }
  const info = await stat(rootReal);
  if (!info.isDirectory()) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', 'skill-root-unusable');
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
  const rootListing = await listDirBounded(state, rootReal);
  if (rootListing.reason !== undefined) {
    addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, '$', rootListing.reason);
    return;
  }
  const entries = rootListing.entries;
  for (const entry of entries) {
    if (state.outputExhausted || state.workExhausted) break;
    if (options.skipSystem === true && entry.name === '.system') {
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'excluded-system');
      continue;
    }
    if (EXCLUDED_FILES.has(entry.name)) continue;
    const absolutePath = join(rootDir, entry.name);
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
    const resolved = await resolveEntry(absolutePath, scopedRoots, state.privateRoots);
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
      if (state.traversedDirectories.has(resolved.realPath)) {
        addOmission(state, SNAPSHOT_CATEGORIES.SKILL, rootId, entry.name, 'duplicate-target');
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
      const markerCaptured = await captureFile(state, {
        realPath: skillResolved.realPath,
        logicalPath: markerLogicalPath,
        category: SNAPSHOT_CATEGORIES.SKILL,
        rootId,
        info: skillResolved.info,
        allowedRoots: scopedRoots,
      });
      if (!markerCaptured) continue;
      await captureSkillTree(state, {
        directoryReal: resolved.realPath,
        rootReal,
        rootId,
        logicalPrefix: entry.name,
        depth: 0,
        skipMarker: true,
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
      });
    }
  }
  state.allowedRoots = previousAllowed;
}

async function captureInstruction(state, options) {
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
  const allowed = [homeReal, ...state.approvedRoots];
  const resolved = await resolveEntry(path, allowed, state.privateRoots);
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
  });
}

const KNOWN_SYSTEM_ALIASES = new Map([
  ['/tmp', '/private/tmp'],
  ['/var', '/private/var'],
  ['/etc', '/private/etc'],
]);

async function homeLinkReason(home, approvedRoots) {
  let realHome;
  try {
    realHome = await realpath(home);
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    return 'home-unreadable';
  }
  if (credentialPathReason(home) !== undefined || credentialPathReason(realHome) !== undefined) {
    return 'home-credential';
  }
  const segments = home.split(sep).filter((segment) => segment.length > 0);
  let current = sep;
  for (const segment of segments) {
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      return 'home-unreadable';
    }
    if (!info.isSymbolicLink()) continue;
    let aliasTarget;
    try {
      aliasTarget = await realpath(current);
    } catch {
      return 'home-unreadable';
    }
    const known = KNOWN_SYSTEM_ALIASES.get(current);
    const knownAlias = known !== undefined && resolve(aliasTarget) === resolve(known);
    if (!knownAlias && containingRoot(approvedRoots, realHome) === undefined) {
      return 'home-outside-approved';
    }
  }
  return undefined;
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
  if (options.privateBoundaryIncomplete === true) {
    return {
      items: [],
      blobs: new Map(),
      omissions: [{ category: 'global', scope: '$', reason: 'private-boundary-unavailable' }],
      stats: { fileCount: 0, totalBytes: 0 },
    };
  }
  const approvedRoots = await canonicalApprovedRoots(options.approvedSourceRoots);
  const privateRoots = await canonicalPrivateRoots(options.privateRoots);
  const privateIdentities = await privateIdentityState(privateRoots);
  const state = {
    items: [],
    blobs: new Map(),
    omissions: [],
    paths: new Set(),
    activeDirectories: new Set(),
    traversedDirectories: new Set(),
    allowedRoots: [],
    approvedRoots,
    privateRoots,
    privateIdentities,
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
    const homeReason = await homeLinkReason(home.home, approvedRoots);
    if (homeReason !== undefined) {
      addOmission(state, SNAPSHOT_CATEGORIES.INSTRUCTION, home.rootId, 'AGENTS.md', homeReason);
      addOmission(state, SNAPSHOT_CATEGORIES.SKILL, home.rootId, '$', homeReason);
      continue;
    }
    await captureInstruction(state, { rootId: home.rootId, home: home.home });
    await captureSkillRoot(state, {
      rootId: home.rootId,
      rootDir: join(home.home, 'skills'),
      skipSystem: home.skipSystem,
    });
  }

  state.items.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  state.omissions.sort((left, right) => `${left.category}\u0000${left.scope}\u0000${left.path ?? ''}\u0000${left.reason}`
    .localeCompare(`${right.category}\u0000${right.scope}\u0000${right.path ?? ''}\u0000${right.reason}`));
  return {
    items: state.items,
    blobs: state.blobs,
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
