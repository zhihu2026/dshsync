import { isDeepStrictEqual } from 'node:util';
import { compareEvents, describeKey, generationId } from '../plan/replica-format.mjs';
import { materializeReplica } from '../plan/replica.mjs';
import { snapshotFromEntries as decodePortableSnapshot } from '../snapshot/archive.mjs';
import { ZIP_LIMITS } from '../vault/zip.mjs';
import { SyncError } from './errors.mjs';
import { archiveOmission, archiveOmissions, normalizeOmission, OMISSION_SUBJECT } from './omissions.mjs';
import { sha256Hex } from './observation.mjs';
import { normalizeCategories, SYNC_CATEGORIES } from './settings.mjs';

const REPLICA_PATH = 'replica.json';
const FORMAT_VERSION = 2;
const PUBLICATION_FIELDS = ['vaultId', 'deviceId', 'parentRevision'];
const WEBDAV_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/u;
const REVISION_ID = /^[0-9a-f]{64}$/u;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function missing(code, message, details) {
  throw new SyncError(code, message, details);
}

function equalsBytes(left, right) {
  return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.equals(right);
}

function invalidReplica(reason, message) {
  missing('snapshot-invalid', message, { reason });
}

function assertEntrySize(bytes) {
  if (bytes > ZIP_LIMITS.maxEntryBytes) {
    missing('snapshot-too-large', 'archive entry exceeds the ZIP size limit', { reason: 'ENTRY_TOO_LARGE' });
  }
}

function assertArchiveSize(entries) {
  if (!Array.isArray(entries)) return;
  if (entries.length > ZIP_LIMITS.maxEntries) {
    missing('snapshot-too-large', 'archive exceeds the ZIP entry count limit', { reason: 'TOO_MANY_ENTRIES' });
  }
  let total = 0;
  for (const entry of entries) {
    if (!(entry?.data instanceof Uint8Array)) continue;
    assertEntrySize(entry.data.byteLength);
    total += entry.data.byteLength;
    if (total > ZIP_LIMITS.maxTotalBytes) {
      missing('snapshot-too-large', 'archive exceeds the ZIP contents size limit', { reason: 'TOTAL_TOO_LARGE' });
    }
  }
}

function replicaCategories(categories) {
  if (!Array.isArray(categories) || categories.length > SYNC_CATEGORIES.length) {
    invalidReplica('INVALID_REPLICA_COVERAGE', 'replica.json requires an explicit list of sync categories');
  }
  try {
    return normalizeCategories(categories);
  } catch {
    invalidReplica('INVALID_REPLICA_COVERAGE', 'replica.json contains invalid sync categories');
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasPublication(value) {
  return isRecord(value) && Object.hasOwn(value, 'publication');
}

function validatePublication(value) {
  if (!isRecord(value) || Reflect.ownKeys(value).length !== PUBLICATION_FIELDS.length
    || !PUBLICATION_FIELDS.every((key) => Object.hasOwn(value, key))) {
    invalidReplica('INVALID_PUBLICATION', 'publication requires vaultId, deviceId and parentRevision');
  }
  const { vaultId, deviceId, parentRevision } = value;
  if (typeof vaultId !== 'string' || !WEBDAV_ID.test(vaultId)
    || typeof deviceId !== 'string' || !WEBDAV_ID.test(deviceId)
    || (parentRevision !== null && (typeof parentRevision !== 'string' || !REVISION_ID.test(parentRevision)))) {
    invalidReplica('INVALID_PUBLICATION', 'publication has an invalid vault, device or parent revision');
  }
  return { vaultId, deviceId, parentRevision };
}

function rejectPortablePublication(entries) {
  const data = Array.isArray(entries) ? entries.find((entry) => entry?.path === 'snapshot.json')?.data : undefined;
  if (!(data instanceof Uint8Array)) return;
  let manifest;
  try {
    manifest = JSON.parse(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8'));
  } catch {
    return;
  }
  if (hasPublication(manifest) || hasPublication(manifest?.source)) {
    invalidReplica('INVALID_PUBLICATION', 'publication is only supported in the v2 replica manifest');
  }
}

function readReplicaManifest(entry) {
  if (!(entry.data instanceof Uint8Array) || entry.mode !== 0o644
    || (entry.type !== undefined && entry.type !== 'file')) {
    invalidReplica('INVALID_REPLICA_MANIFEST', 'replica.json must be a regular file with mode 0644');
  }
  let manifest;
  try {
    manifest = JSON.parse(UTF8_DECODER.decode(entry.data));
  } catch {
    invalidReplica('INVALID_REPLICA_MANIFEST', 'replica.json is not valid UTF-8 JSON');
  }
  const published = hasPublication(manifest);
  if (!isRecord(manifest) || manifest.formatVersion !== FORMAT_VERSION || !isRecord(manifest.replica)
    || Object.keys(manifest).length !== (published ? 4 : 3) || !Object.hasOwn(manifest, 'categories')) {
    invalidReplica('INVALID_REPLICA_MANIFEST', 'replica.json does not match the supported revision format');
  }
  const categories = replicaCategories(manifest.categories);
  return { replica: manifest.replica, categories, ...(published ? { publication: validatePublication(manifest.publication) } : {}) };
}

function replicaSnapshot(replica, categories) {
  let snapshot;
  try {
    snapshot = materializeReplica(replica);
  } catch {
    invalidReplica('INVALID_REPLICA', 'revision has an invalid replica ledger');
  }
  if (replica.generations.some(({ key }) => !categories.includes(describeKey(key).category))) {
    invalidReplica('INVALID_REPLICA_COVERAGE', 'ledger contains a generation outside its recorded sync categories');
  }
  return snapshot;
}

function assertReplicaItems(items, materialized) {
  if (items.length !== materialized.length) {
    invalidReplica('REPLICA_SNAPSHOT_MISMATCH', 'replica ledger and snapshot contain different items');
  }
  const byKey = new Map(materialized.map((item) => [item.key, item]));
  for (const item of items) {
    const candidate = byKey.get(item?.key);
    if (!candidate || candidate.kind !== item.kind || candidate.category !== item.category
      || candidate.fingerprint !== item.fingerprint || candidate.ref !== item.ref) {
      invalidReplica('REPLICA_SNAPSHOT_MISMATCH', 'replica ledger and snapshot contain different items');
    }
    byKey.delete(item.key);
  }
}

function generationsIn(replica, categories) {
  return new Map(replica.generations
    .filter(({ key }) => categories.includes(describeKey(key).category))
    .map((record) => [generationId(record), {
      ...record,
      writes: [...record.writes].sort(compareEvents),
      deletes: [...record.deletes].sort(compareEvents),
    }]));
}

function revisionOmissions(records, categories) {
  if (!Array.isArray(records)) {
    invalidReplica('INVALID_REPLICA_COVERAGE', 'snapshot omissions must be an array');
  }
  const omissions = [];
  let unknownCoverage = false;
  for (const record of records) {
    const { category, subject } = normalizeOmission(record);
    if (subject !== OMISSION_SUBJECT.GLOBAL && category !== null && !categories.includes(category)) continue;
    const portable = archiveOmission(record);
    if (portable !== null && normalizeOmission(portable).subject === subject) {
      omissions.push(portable);
    } else if (subject !== OMISSION_SUBJECT.NONE) {
      unknownCoverage = true;
    }
  }
  if (unknownCoverage && !omissions.some((omission) => omission.category === 'global')) {
    omissions.push({ category: 'global', scope: '$', reason: 'coverage-unavailable' });
  }
  return omissions;
}

async function decodeArchive(entries, snapshotFromEntries) {
  assertArchiveSize(entries);
  const replicaEntries = Array.isArray(entries) ? entries.filter((entry) => entry?.path === REPLICA_PATH) : [];
  if (replicaEntries.length > 1) invalidReplica('DUPLICATE_ENTRY', 'archive contains more than one replica.json');
  const [entry] = replicaEntries;
  const manifest = entry === undefined ? null : readReplicaManifest(entry);
  const portable = entry === undefined ? entries : entries.filter((candidate) => candidate !== entry);
  const snapshot = await snapshotFromEntries(portable);
  rejectPortablePublication(portable);
  if (manifest === null) return snapshot;
  const materialized = replicaSnapshot(manifest.replica, manifest.categories);
  assertReplicaItems(snapshot.items, materialized.items);
  for (const [digest, bytes] of snapshot.blobs) {
    if (!equalsBytes(bytes, materialized.blobs.get(digest))) {
      invalidReplica('REPLICA_SNAPSHOT_MISMATCH', 'replica file bytes do not match the portable snapshot');
    }
  }
  return { ...snapshot, ...manifest };
}

export async function decodeSyncArchive(entries) {
  return decodeArchive(entries, decodePortableSnapshot);
}

function writeReplicaEntry(replica, categories, publication) {
  const manifest = { formatVersion: FORMAT_VERSION, categories, replica };
  if (publication !== undefined) manifest.publication = publication;
  let text;
  try {
    text = `${JSON.stringify(manifest)}\n`;
  } catch {
    invalidReplica('INVALID_REPLICA', 'replica ledger cannot be serialized as JSON');
  }
  assertEntrySize(Buffer.byteLength(text, 'utf8'));
  return { path: REPLICA_PATH, data: Buffer.from(text, 'utf8'), mode: 0o644 };
}

async function readPortableBlobs(items, previous, readBlob) {
  if (typeof readBlob !== 'function') missing('invalid-config', 'readBlob is required');
  const previousBlobs = previous?.blobs instanceof Map ? previous.blobs : new Map();
  const blobs = new Map();
  for (const item of items) {
    if (item?.kind !== 'file') continue;
    const digest = item.value?.contentDigest;
    if (typeof digest !== 'string' || !digest.startsWith('sha256:')) {
      missing('snapshot-invalid', `file item ${item.key} has no content digest`);
    }
    if (blobs.has(digest)) continue;
    const cached = previousBlobs.get(digest);
    if (cached && sha256Hex(Buffer.from(cached)) === digest.slice('sha256:'.length)) {
      blobs.set(digest, Buffer.from(cached));
      continue;
    }
    const ref = item.ref ?? digest;
    const bytes = await readBlob(ref);
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
      missing('missing-local-blob', `local blob for ${item.key} is unavailable`, { key: item.key });
    }
    const buffer = Buffer.from(bytes);
    if (sha256Hex(buffer) !== digest.slice('sha256:'.length)) {
      missing('blob-digest-mismatch', `local blob for ${item.key} does not match its digest`, { key: item.key });
    }
    blobs.set(digest, buffer);
  }
  return blobs;
}

export function createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema }) {
  if (typeof snapshotEntries !== 'function' || typeof snapshotFromEntries !== 'function') {
    throw new SyncError('invalid-config', 'snapshotEntries and snapshotFromEntries are required');
  }

  async function decode(entries) {
    const snapshot = await decodeArchive(entries, snapshotFromEntries);
    if (schema !== undefined && snapshot.schema !== schema) {
      missing('snapshot-invalid', 'unexpected snapshot schema', { schema: snapshot.schema ?? null });
    }
    return { items: snapshot.items, snapshot };
  }

  async function encode({
    items, previous = null, source = null, readBlob, replica, categories, publication, omissions: observedOmissions,
  }) {
    if (!Array.isArray(items)) missing('invalid-config', 'items must be an array');
    const versioned = replica !== undefined || categories !== undefined
      || previous?.replica != null || previous?.categories != null;
    const effectiveSource = source ?? previous?.source ?? { kind: 'dshsync' };
    if (hasPublication(effectiveSource) || (!versioned && publication !== undefined)) {
      invalidReplica('INVALID_PUBLICATION', 'publication is only supported in the v2 replica manifest');
    }
    const publicationRecord = publication === undefined ? undefined : validatePublication(publication);
    let blobs;
    let omissions;
    let replicaEntry;
    if (versioned) {
      if (!isRecord(replica)) invalidReplica('INVALID_REPLICA_MANIFEST', 'v2 revision requires a replica ledger');
      const coverage = replicaCategories(categories);
      const priorCoverage = previous?.categories == null ? [] : replicaCategories(previous.categories);
      const disabled = priorCoverage.filter((category) => !coverage.includes(category));
      const retainedCoverage = [...coverage, ...disabled].sort();
      const materialized = replicaSnapshot(replica, retainedCoverage);
      assertReplicaItems(items, materialized.items);
      if (disabled.length > 0 && (!previous.replica || !isDeepStrictEqual(
        generationsIn(previous.replica, disabled), generationsIn(replica, disabled),
      ))) {
        invalidReplica('REPLICA_SNAPSHOT_MISMATCH', 'scoped revision must preserve the ledger of disabled categories');
      }
      blobs = materialized.blobs;
      const priorOmissions = previous?.omissions ?? [];
      omissions = observedOmissions === undefined
        ? revisionOmissions(priorOmissions, retainedCoverage)
        : revisionOmissions(observedOmissions, coverage);
      if (observedOmissions !== undefined && disabled.length > 0) {
        omissions.push(...revisionOmissions(priorOmissions, disabled));
      }
      replicaEntry = writeReplicaEntry(replica, retainedCoverage, publicationRecord);
    } else {
      blobs = await readPortableBlobs(items, previous, readBlob);
      omissions = archiveOmissions(previous?.omissions ?? []);
    }

    const fileItems = items.filter((item) => item.kind === 'file');
    let totalFileBytes = 0;
    for (const item of fileItems) totalFileBytes += blobs.get(item.value.contentDigest)?.length ?? 0;
    const snapshot = {
      schema: previous?.schema ?? schema ?? (source?.schema ?? undefined),
      source: effectiveSource,
      items,
      omissions,
      stats: {
        itemCount: items.length,
        fileCount: fileItems.length,
        totalFileBytes,
        omissionCount: omissions.length,
      },
      blobs,
    };
    if (snapshot.schema === undefined) delete snapshot.schema;
    let entries;
    try {
      entries = snapshotEntries(snapshot);
    } catch (error) {
      if (error instanceof SyncError) throw error;
      missing('snapshot-invalid', `could not build snapshot archive: ${error.message}`, {
        reason: error.code ?? null,
      });
    }
    if (replicaEntry !== undefined) {
      entries = [...entries, replicaEntry];
      assertArchiveSize(entries);
    }
    return entries;
  }

  return { decode, encode, equalsBytes };
}
