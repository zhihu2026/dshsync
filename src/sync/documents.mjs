import { SyncError } from './errors.mjs';
import { archiveOmissions } from './omissions.mjs';
import { sha256Hex } from './observation.mjs';

function missing(code, message, details) {
  throw new SyncError(code, message, details);
}

function equalsBytes(left, right) {
  return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.equals(right);
}

export function createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema }) {
  if (typeof snapshotEntries !== 'function' || typeof snapshotFromEntries !== 'function') {
    throw new SyncError('invalid-config', 'snapshotEntries and snapshotFromEntries are required');
  }

  async function decode(entries) {
    const snapshot = await snapshotFromEntries(entries);
    if (schema !== undefined && snapshot.schema !== schema) {
      missing('snapshot-invalid', 'unexpected snapshot schema', { schema: snapshot.schema ?? null });
    }
    return { items: snapshot.items, snapshot };
  }

  async function encode({ items, previous = null, source = null, readBlob }) {
    if (!Array.isArray(items)) missing('invalid-config', 'items must be an array');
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

    const effectiveSource = source ?? previous?.source ?? { kind: 'dshsync' };
    const omissions = archiveOmissions(previous?.omissions ?? []);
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
    return entries;
  }

  return { decode, encode, equalsBytes };
}
