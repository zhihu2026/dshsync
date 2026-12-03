import {
  assertSafeRelativePath,
  itemFingerprint,
  normalizeMode,
  sha256Digest,
  SnapshotError,
} from './canonical.mjs';
import { SNAPSHOT_SCHEMA } from './capture.mjs';
import { validateSnapshotFiles } from './layout.mjs';
import { assertItemCategory } from './items.mjs';
import { validateOrderItems } from './orders.mjs';

const ROOT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function archivePathFor(file) {
  const { category, value, path } = file;
  if (!ROOT_PATTERN.test(value.root)) throw new SnapshotError('INVALID_FILE_LAYOUT', 'unsupported root id');
  const archivePath = `files/${category}/${value.root}/${path}`;
  assertSafeRelativePath(archivePath);
  return archivePath;
}

function validateItems(items) {
  if (!Array.isArray(items)) throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot items must be an array');
  const keys = new Set();
  for (const item of items) {
    if (typeof item?.key !== 'string' || item.key.length === 0) {
      throw new SnapshotError('INVALID_SNAPSHOT', 'each snapshot item needs a logical key');
    }
    if (keys.has(item.key)) throw new SnapshotError('DUPLICATE_KEY', `duplicate snapshot item key: ${item.key}`);
    keys.add(item.key);
    if (typeof item.kind !== 'string' || item.kind.length === 0) {
      throw new SnapshotError('INVALID_SNAPSHOT', `item ${item.key} has no kind`);
    }
    if (typeof item.fingerprint !== 'string' || item.fingerprint.length === 0) {
      throw new SnapshotError('MISSING_FINGERPRINT', `item ${item.key} has no fingerprint`);
    }
    if (item.fingerprint !== itemFingerprint(item.kind, item.value)) {
      throw new SnapshotError('FINGERPRINT_MISMATCH', `item ${item.key} fingerprint does not match its value`);
    }
    assertItemCategory(item);
  }
  validateOrderItems(items);
  return validateSnapshotFiles(items);
}

/** JSON-safe snapshot manifest; file bytes live in archive entries, not here. */
export function snapshotManifest(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot must be an object');
  }
  if (snapshot.source === null || typeof snapshot.source !== 'object') {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot source metadata is required');
  }
  validateItems(snapshot.items);
  if (!Array.isArray(snapshot.omissions ?? [])) {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot omissions must be an array');
  }
  const items = cloneJson(snapshot.items);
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
 * exactly the validated relative file bytes with minimal modes.
 */
export function snapshotEntries(snapshot) {
  if (!(snapshot?.blobs instanceof Map)) {
    throw new SnapshotError('INVALID_SNAPSHOT', 'snapshot.blobs must be a Map');
  }
  const manifest = snapshotManifest(snapshot);
  const files = validateSnapshotFiles(snapshot.items);
  const entries = [{
    path: 'snapshot.json',
    data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
    mode: 0o644,
  }];
  const seen = new Set(['snapshot.json']);
  for (const file of files) {
    const path = archivePathFor(file);
    if (seen.has(path)) throw new SnapshotError('DUPLICATE_ENTRY', `duplicate archive path: ${path}`);
    seen.add(path);
    const contentDigest = file.value.contentDigest;
    if (!DIGEST_PATTERN.test(contentDigest)) {
      throw new SnapshotError('INVALID_FILE_LAYOUT', `file item ${file.item.key} has no content digest`);
    }
    const bytes = snapshot.blobs.get(contentDigest);
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
      throw new SnapshotError('MISSING_BLOB', `missing file bytes for ${file.item.key}`);
    }
    const buffer = Buffer.from(bytes);
    if (sha256Digest(buffer) !== contentDigest) {
      throw new SnapshotError('DIGEST_MISMATCH', `file bytes do not match ${file.item.key}`);
    }
    entries.push({
      path,
      data: buffer,
      mode: normalizeMode(file.value.mode),
    });
  }
  entries.splice(1, entries.length - 1, ...entries.slice(1).sort((left, right) => (
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  )));
  return entries;
}

function invalid(message) {
  return new SnapshotError('INVALID_ARCHIVE', message);
}

/** Restore a snapshot from archive entries, verifying the entire layout. */
export async function snapshotFromEntries(entries) {
  if (!Array.isArray(entries)) throw invalid('archive entries must be an array');
  const byPath = new Map();
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string') {
      throw invalid('each archive entry needs a path');
    }
    assertSafeRelativePath(entry.path);
    if (entry.type !== undefined && entry.type !== 'file') {
      throw invalid(`archive entry ${entry.path} must be a file`);
    }
    if (byPath.has(entry.path)) throw invalid(`duplicate archive entry: ${entry.path}`);
    if (!Buffer.isBuffer(entry.data) && !(entry.data instanceof Uint8Array)) {
      throw invalid(`archive entry ${entry.path} has no bytes`);
    }
    if (!Number.isSafeInteger(entry.mode)) throw invalid(`archive entry ${entry.path} has no mode`);
    if (entry.mode !== 0o644 && entry.mode !== 0o755) {
      throw new SnapshotError('MODE_MISMATCH', `unsupported archive mode for ${entry.path}`);
    }
    byPath.set(entry.path, entry);
  }
  const manifestEntry = byPath.get('snapshot.json');
  if (manifestEntry === undefined) throw new SnapshotError('MISSING_MANIFEST', 'snapshot.json is missing');
  if (manifestEntry.mode !== 0o644) {
    throw new SnapshotError('MODE_MISMATCH', 'snapshot.json must be mode 0644');
  }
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
  const files = validateItems(manifest.items);
  if (manifest.omissions !== undefined && !Array.isArray(manifest.omissions)) {
    throw new SnapshotError('INVALID_MANIFEST', 'snapshot omissions must be an array');
  }

  const expected = new Set(['snapshot.json']);
  const blobs = new Map();
  for (const file of files) {
    const path = archivePathFor(file);
    expected.add(path);
    const entry = byPath.get(path);
    if (entry === undefined) throw new SnapshotError('MISSING_BLOB', `missing archive entry for ${file.item.key}`);
    const bytes = Buffer.from(entry.data);
    const contentDigest = file.value.contentDigest;
    if (sha256Digest(bytes) !== contentDigest) {
      throw new SnapshotError('DIGEST_MISMATCH', `file bytes do not match ${file.item.key}`);
    }
    if (normalizeMode(entry.mode) !== file.value.mode) {
      throw new SnapshotError('MODE_MISMATCH', `file mode does not match ${file.item.key}`);
    }
    blobs.set(contentDigest, bytes);
  }
  for (const path of byPath.keys()) {
    if (!expected.has(path)) throw new SnapshotError('UNEXPECTED_ENTRY', `unexpected archive entry: ${path}`);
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
