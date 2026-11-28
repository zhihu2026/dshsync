import { createHash } from 'node:crypto';

/** Error with a stable machine-readable code. */
export class SnapshotError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SnapshotError';
    this.code = code;
    Object.assign(this, details);
  }
}

function assertJsonValue(value, seen, path) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new SnapshotError('INVALID_VALUE', `${path} is not a finite number`);
    return;
  }
  if (value === undefined) throw new SnapshotError('INVALID_VALUE', `${path} is undefined`);
  if (typeof value !== 'object') throw new SnapshotError('INVALID_VALUE', `${path} is not JSON-compatible`);
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof Date) {
    throw new SnapshotError('INVALID_VALUE', `${path} is not a plain JSON value`);
  }
  if (seen.has(value)) throw new SnapshotError('INVALID_VALUE', `${path} contains a cycle`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertJsonValue(value[index], seen, `${path}[${index}]`);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new SnapshotError('INVALID_VALUE', `${path} is not a plain object`);
    }
    for (const key of Object.keys(value)) {
      assertJsonValue(value[key], seen, `${path}.${key}`);
    }
  }
  seen.delete(value);
}

/** Stable JSON text for fingerprints; rejects values JSON cannot represent. */
export function canonicalJson(value) {
  assertJsonValue(value, new Set(), '$');
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === 'object') {
    const sorted = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new SnapshotError('INVALID_VALUE', `unsupported object key: ${key}`);
      }
      sorted[key] = sortValue(value[key]);
    }
    return sorted;
  }
  return value;
}

/** Digest a buffer, byte array, or UTF-8 string. */
export function sha256Digest(data) {
  const bytes = Buffer.isBuffer(data)
    ? data
    : typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : Buffer.from(data);
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * Semantic identity for an item: kind plus canonical value. File values carry
 * both `contentDigest` and `mode`, so a chmod-only edit changes this fingerprint
 * even though the raw blob digest stays the same.
 */
export function itemFingerprint(kind, value) {
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new SnapshotError('INVALID_ITEM', 'item kind must be a non-empty string');
  }
  return sha256Digest(canonicalJson({ kind, value }));
}

export function blobRef(fingerprint) {
  return `blob:${fingerprint}`;
}

/** Case- and Unicode-normalization-insensitive logical path identity. */
export function logicalPathKey(path) {
  if (typeof path !== 'string') throw new SnapshotError('UNSAFE_PATH', 'path must be a string');
  return path.normalize('NFC').toLowerCase();
}

const RESERVED_SEGMENTS = new Set(['', '.', '..']);

/** Reject absolute, traversal, control-character and ambiguous archive paths. */
export function assertSafeRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new SnapshotError('UNSAFE_PATH', 'path must be a non-empty string');
  }
  if (path.includes('\u0000') || /[\u0000-\u001f\u007f]/.test(path)) {
    throw new SnapshotError('UNSAFE_PATH', `path contains control characters: ${JSON.stringify(path)}`);
  }
  if (path.includes('\\')) throw new SnapshotError('UNSAFE_PATH', `path must use forward slashes: ${path}`);
  if (path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:/.test(path)) {
    throw new SnapshotError('UNSAFE_PATH', `path must be relative: ${path}`);
  }
  for (const segment of path.split('/')) {
    if (RESERVED_SEGMENTS.has(segment)) {
      throw new SnapshotError('UNSAFE_PATH', `path is not a safe relative path: ${path}`);
    }
    if (segment.includes(':') || segment.endsWith('.') || segment.endsWith(' ')) {
      throw new SnapshotError('UNSAFE_PATH', `path segment is ambiguous on some platforms: ${path}`);
    }
  }
  if (Buffer.byteLength(path, 'utf8') > 1024) {
    throw new SnapshotError('UNSAFE_PATH', 'path exceeds 1024 bytes');
  }
  return path;
}

/** Minimal portable mode: preserve only the executable bit. */
export function normalizeMode(mode) {
  if (typeof mode !== 'number' || !Number.isSafeInteger(mode)) {
    throw new SnapshotError('INVALID_MODE', 'file mode must be an integer');
  }
  return (mode & 0o111) === 0 ? 0o644 : 0o755;
}
