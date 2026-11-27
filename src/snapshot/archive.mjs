import {
  assertSafeRelativePath,
  itemFingerprint,
  normalizeMode,
  sha256Digest,
  SnapshotError,
} from './canonical.mjs';
import { SNAPSHOT_SCHEMA } from './capture.mjs';

const ROOT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

const FILE_CATEGORIES = new Set(['instruction', 'skill']);

function archivePathFor(item) {
  if (!FILE_CATEGORIES.has(item.category)) {
    throw new SnapshotError('INVALID_FILE_ITEM', `unsupported file category: ${String(item.category)}`);
  }
  const value = item.value;
  if (value === null || typeof value !== 'object'
    || typeof value.root !== 'string' || !ROOT_PATTERN.test(value.root)
    || typeof value.path !== 'string') {
    throw new SnapshotError('INVALID_FILE_ITEM', `invalid file item ${item.key}`);
  }
  assertSafeRelativePath(value.path);
  const path = `files/${item.category}/${value.root}/${value.path}`;
  assertSafeRelativePath(path);
  return path;
}

/** JSON-safe snapshot manifest; file bytes live in archive entries, not here. */
export function snapshotManifest(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot must be an object');
  }
  if (snapshot.source === null || typeof snapshot.source !== 'object') {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot source metadata is required');
  }
  if (!Array.isArray(snapshot.items)) throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot items must be an array');
  if (!Array.isArray(snapshot.omissions ?? [])) throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot omissions must be an array');
  const items = cloneJson(snapshot.items);
  const keys = new Set();
  for (const item of items) {
    if (typeof item?.key !== 'string' || item.key.length === 0) {
      throw new SnapshotError('INVALID_SNAPSHOT', 'each snapshot item needs a logical key');
    }
    if (keys.has(item.key)) throw new SnapshotError('DUPLICATE_KEY', `duplicate snapshot item key: ${item.key}`);
    keys.add(item.key);
  }
  const omissions = cloneJson(snapshot.omissions ?? []);
  return {
    schema: snapshot.schema ?? SNAPSHOT_SCHEMA,
    source: cloneJson(snapshot.source),
    items,
    omissions,
    stats: snapshot.stats ?? {
      itemCount: items.length,
      fileCount: items.filter((item) => item.kind === 'file').length,
      totalFileBytes: 0,
      omissionCount: omissions.length,
    },
  };
}

/**
 * Archive entries consumable by the vault ZIP writer: one JSON manifest plus
 * relative-path file bytes with minimal modes.
 */
export function snapshotEntries(snapshot) {
  if (!(snapshot?.blobs instanceof Map)) {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot.blobs must be a Map');
  }
  const manifest = snapshotManifest(snapshot);
  const entries = [{
    path: 'snapshot.json',
    data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
    mode: 0o644,
  }];
  const seen = new Set(['snapshot.json']);
  for (const item of snapshot.items) {
    if (item?.kind !== 'file') continue;
    const path = archivePathFor(item);
    if (seen.has(path)) throw new SnapshotError('DUPLICATE_ENTRY', `duplicate archive path: ${path}`);
    seen.add(path);
    const contentDigest = item.value?.contentDigest;
    if (typeof contentDigest !== 'string' || !contentDigest.startsWith('sha256:')) {
      throw new SnapshotError('MISSING_CONTENT_DIGEST', `file item ${item.key} has no content digest`);
    }
    const bytes = snapshot.blobs.get(contentDigest);
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
      throw new SnapshotError('MISSING_BLOB', `missing file bytes for ${item.key}`);
    }
    const buffer = Buffer.from(bytes);
    if (sha256Digest(buffer) !== contentDigest) {
      throw new SnapshotError('DIGEST_MISMATCH', `file bytes do not match ${item.key}`);
    }
    entries.push({
      path,
      data: buffer,
      mode: normalizeMode(item.value?.mode ?? 0o644),
    });
  }
  return entries;
}

function invalid(message) {
  return new SnapshotError('INVALID_ARCHIVE', message);
}

/** Restore a snapshot from archive entries, verifying every file digest. */
export async function snapshotFromEntries(entries) {
  if (!Array.isArray(entries)) throw invalid('archive entries must be an array');
  const byPath = new Map();
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string') {
      throw invalid('each archive entry needs a path');
    }
    assertSafeRelativePath(entry.path);
    if (byPath.has(entry.path)) throw invalid(`duplicate archive entry: ${entry.path}`);
    if (!Buffer.isBuffer(entry.data) && !(entry.data instanceof Uint8Array)) {
      throw invalid(`archive entry ${entry.path} has no bytes`);
    }
    if (!Number.isSafeInteger(entry.mode)) throw invalid(`archive entry ${entry.path} has no mode`);
    byPath.set(entry.path, entry);
  }
  const manifestEntry = byPath.get('snapshot.json');
  if (manifestEntry === undefined) throw new SnapshotError('MISSING_MANIFEST', 'snapshot.json is missing');
  let manifest;
  try {
    manifest = JSON.parse(Buffer.from(manifestEntry.data).toString('utf8'));
  } catch {
    throw new SnapshotError('INVALID_MANIFEST', 'snapshot.json is not valid JSON');
  }
  if (manifest?.schema !== SNAPSHOT_SCHEMA) {
    throw new SnapshotError('INVALID_MANIFEST', 'unsupported snapshot schema');
  }
  if (manifest.source === null || typeof manifest.source !== 'object') {
    throw new SnapshotError('INVALID_MANIFEST', 'snapshot source metadata is missing');
  }
  if (!Array.isArray(manifest.items)) throw new SnapshotError('INVALID_MANIFEST', 'snapshot items must be an array');
  if (!Array.isArray(manifest.omissions ?? [])) throw new SnapshotError('INVALID_MANIFEST', 'snapshot omissions must be an array');
  const keys = new Set();
  for (const item of manifest.items) {
    if (typeof item?.key !== 'string' || item.key.length === 0) {
      throw new SnapshotError('INVALID_MANIFEST', 'each snapshot item needs a logical key');
    }
    if (keys.has(item.key)) throw new SnapshotError('INVALID_MANIFEST', `duplicate snapshot item key: ${item.key}`);
    keys.add(item.key);
  }

  const blobs = new Map();
  const referenced = new Set(['snapshot.json']);
  for (const item of manifest.items) {
    if (item !== null && typeof item === 'object' && typeof item.fingerprint === 'string') {
      const fingerprint = itemFingerprint(item.kind, item.value);
      if (fingerprint !== item.fingerprint) {
        throw new SnapshotError('FINGERPRINT_MISMATCH', `item fingerprint does not match ${item.key}`);
      }
    }
    if (item?.kind !== 'file') continue;
    const path = archivePathFor(item);
    referenced.add(path);
    const entry = byPath.get(path);
    if (entry === undefined) throw new SnapshotError('MISSING_BLOB', `missing archive entry for ${item.key}`);
    const contentDigest = item.value?.contentDigest;
    if (typeof contentDigest !== 'string' || !contentDigest.startsWith('sha256:')) {
      throw new SnapshotError('INVALID_MANIFEST', `file item ${item.key} has no content digest`);
    }
    const bytes = Buffer.from(entry.data);
    if (sha256Digest(bytes) !== contentDigest) {
      throw new SnapshotError('DIGEST_MISMATCH', `file bytes do not match ${item.key}`);
    }
    if (normalizeMode(entry.mode) !== normalizeMode(item.value?.mode ?? 0o644)) {
      throw new SnapshotError('MODE_MISMATCH', `file mode does not match ${item.key}`);
    }
    blobs.set(contentDigest, bytes);
  }
  for (const path of byPath.keys()) {
    if (path.startsWith('files/') && !referenced.has(path)) {
      throw new SnapshotError('UNEXPECTED_ENTRY', `archive entry ${path} is not referenced by the manifest`);
    }
  }
  return {
    schema: manifest.schema,
    source: manifest.source,
    items: manifest.items,
    omissions: manifest.omissions ?? [],
    stats: manifest.stats,
    blobs,
  };
}
