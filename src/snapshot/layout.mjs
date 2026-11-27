import {
  assertSafeRelativePath,
  itemFingerprint,
  logicalPathKey,
  SnapshotError,
} from './canonical.mjs';
import { hasCredentialComponent } from './paths.mjs';

export const FILE_CATEGORIES = Object.freeze({
  INSTRUCTION: 'instruction',
  SKILL: 'skill',
});

const ROOTS = new Set(['dsh-home', 'agents-home']);
const MODES = new Set([0o644, 0o755]);
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const INSTRUCTION_FILE = 'AGENTS.md';

function invalid(message) {
  return new SnapshotError('INVALID_FILE_LAYOUT', message);
}

function validDigest(value) {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

/**
 * Enforce the exact file content scope shared by entry creation, archive
 * decoding and direct restore planning: only both user-global AGENTS.md files
 * and real skill resources (flat `<name>.md` or `<dir>/...` with `<dir>/SKILL.md`),
 * collision-free, with exact modes, semantic keys/refs and fingerprints.
 */
export function validateSnapshotFiles(items) {
  if (!Array.isArray(items)) throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot items must be an array');
  const files = [];
  const byPath = new Map();
  const seenKeys = new Set();

  for (const item of items) {
    if (item?.kind !== 'file') continue;
    if (typeof item.key !== 'string' || item.key.length === 0) throw invalid('file item has no key');
    if (seenKeys.has(item.key)) throw new SnapshotError('DUPLICATE_KEY', `duplicate item key: ${item.key}`);
    seenKeys.add(item.key);
    const category = item.category;
    if (category !== FILE_CATEGORIES.INSTRUCTION && category !== FILE_CATEGORIES.SKILL) {
      throw invalid(`unsupported file category: ${String(category)}`);
    }
    const value = item.value;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw invalid(`file item ${item.key} has no value`);
    }
    if (!ROOTS.has(value.root)) throw invalid(`unsupported file root: ${String(value.root)}`);
    if (typeof value.path !== 'string') throw invalid(`file item ${item.key} has no path`);
    let path;
    try {
      path = assertSafeRelativePath(value.path);
    } catch {
      throw invalid(`unsafe file path: ${value.path}`);
    }
    if (!MODES.has(value.mode)) throw new SnapshotError('INVALID_MODE', `unsupported file mode: ${String(value.mode)}`);
    if (!validDigest(value.contentDigest)) throw invalid(`file item ${item.key} has no content digest`);
    if (typeof item.fingerprint !== 'string' || item.fingerprint.length === 0) {
      throw new SnapshotError('MISSING_FINGERPRINT', `file item ${item.key} has no fingerprint`);
    }
    if (item.fingerprint !== itemFingerprint('file', value)) {
      throw new SnapshotError('FINGERPRINT_MISMATCH', `file item ${item.key} fingerprint does not match its value`);
    }
    if (item.ref !== `blob:${value.contentDigest}`) {
      throw invalid(`file item ${item.key} ref does not match its content digest`);
    }
    if (item.key !== `file:${category}/${value.root}/${path}`) {
      throw invalid(`file item key does not match category/root/path: ${item.key}`);
    }
    if (hasCredentialComponent(path)) throw invalid(`file path names a credential or excluded component: ${path}`);

    if (category === FILE_CATEGORIES.INSTRUCTION) {
      if (path !== INSTRUCTION_FILE) throw invalid(`instruction path must be ${INSTRUCTION_FILE}: ${path}`);
    } else {
      const segments = path.split('/');
      if (value.root === 'dsh-home' && (segments[0] === '.system' || path.startsWith('.system/'))) {
        throw invalid(`.system skill content is not synced: ${path}`);
      }
      if (segments.length === 1) {
        if (!segments[0].endsWith('.md')) {
          throw invalid(`flat skill must be an exact .md file: ${path}`);
        }
      } else if (segments[0].length === 0) {
        throw invalid(`skill path has no directory: ${path}`);
      }
    }

    const logical = logicalPathKey(`${category}/${value.root}/${path}`);
    if (byPath.has(logical)) throw new SnapshotError('PATH_COLLISION', `colliding file path: ${path}`);
    byPath.set(logical, { item, value, category, path });
    files.push({ item, value, category, path });
  }

  const filePaths = new Map();
  const rawFilePaths = new Set();
  const directorySpellings = new Map();
  for (const file of files) {
    filePaths.set(logicalPathKey(`${file.category}/${file.value.root}/${file.path}`), file);
    rawFilePaths.add(`${file.category}/${file.value.root}/${file.path}`);
    const segments = file.path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const rawDirectory = segments.slice(0, index).join('/');
      const directoryKey = logicalPathKey(`${file.category}/${file.value.root}/${rawDirectory}`);
      const existing = directorySpellings.get(directoryKey);
      if (existing !== undefined && existing !== rawDirectory) {
        throw new SnapshotError('PATH_COLLISION', `directory spelling collides: ${existing} vs ${rawDirectory}`);
      }
      directorySpellings.set(directoryKey, rawDirectory);
    }
  }

  for (const file of files) {
    const segments = file.path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const prefix = logicalPathKey(`${file.category}/${file.value.root}/${segments.slice(0, index).join('/')}`);
      if (filePaths.has(prefix)) {
        throw new SnapshotError('PATH_COLLISION', `file path is also a directory: ${file.path}`);
      }
    }
    if (file.category === FILE_CATEGORIES.SKILL && segments.length >= 2) {
      const marker = `${file.category}/${file.value.root}/${segments[0]}/SKILL.md`;
      if (!rawFilePaths.has(marker)) {
        throw invalid(`skill bundle has no exact ${segments[0]}/SKILL.md marker`);
      }
    }
  }

  return files;
}
