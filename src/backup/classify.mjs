import { SnapshotError, snapshotFromEntries } from '../snapshot/index.mjs';
import { SEAL_LIMITS, SealError, unseal } from '../vault/seal.mjs';
import { ZipError, readZip } from '../vault/zip.mjs';
import { inspectSnapshotSource, SNAPSHOT_SCHEMA } from './shape.mjs';
import { digestPrefix, parseVersionId, sha256Hex } from './versions.mjs';

export const SEAL_MAGIC = 'DSHSEAL1';
export const MAX_BACKUP_ARCHIVE_BYTES = SEAL_LIMITS.maxEnvelopeBytes;

function malformed(code, message) {
  return { ok: false, reason: 'malformed', code, message };
}

/**
 * Bounded authenticated classification shared by list, read, export, cadence
 * and retention: envelope size/magic, seal authentication, ZIP limits, full
 * snapshot layout/fingerprint validation and the positive source schema.
 */
export async function inspectBackupEnvelope(bytes, { passphrase } = {}) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    return malformed('INVALID_ARCHIVE_INPUT', 'archive bytes must be a Buffer or Uint8Array');
  }
  const buffer = Buffer.from(bytes);
  if (buffer.length < SEAL_MAGIC.length
    || buffer.subarray(0, SEAL_MAGIC.length).toString('ascii') !== SEAL_MAGIC) {
    return malformed('NOT_SEALED', 'archive is not an encrypted DSHSEAL1 envelope');
  }
  if (buffer.length > MAX_BACKUP_ARCHIVE_BYTES) {
    return malformed('ARCHIVE_TOO_LARGE', 'archive exceeds the sealed envelope size bound');
  }

  let entries;
  try {
    const zipBytes = unseal(buffer, passphrase);
    entries = readZip(zipBytes);
  } catch (error) {
    if (error instanceof SealError) {
      if (error.code === 'AUTH_FAILED') {
        return {
          ok: false,
          reason: 'locked',
          code: 'AUTH_FAILED',
          message: 'archive could not be decrypted with the supplied passphrase',
        };
      }
      return malformed(error.code, error.message);
    }
    if (error instanceof ZipError) return malformed(error.code, error.message);
    throw error;
  }

  let snapshot;
  try {
    snapshot = await snapshotFromEntries(entries);
  } catch (error) {
    if (error instanceof SnapshotError) return malformed(error.code, error.message);
    throw error;
  }
  if (snapshot.schema !== SNAPSHOT_SCHEMA) {
    return malformed('INVALID_MANIFEST', 'snapshot schema is not supported');
  }
  const source = inspectSnapshotSource(snapshot.source);
  if (!source.ok) {
    return malformed('INVALID_SOURCE', `snapshot source is invalid: ${source.reason}`);
  }

  return {
    ok: true,
    snapshot,
    entries,
    dshVersion: source.dshVersion,
    envelopeSha256: sha256Hex(buffer),
    sizeBytes: buffer.length,
  };
}

/**
 * Restore-group-aware classification of one own-named archive. Only `ok`
 * means authenticated, structurally valid, filename-digest-matching and from
 * the same passphrase and DSH build; `locked`, `foreign` and `corrupt` restores
 * are never counted or deleted by retention.
 */
export async function classifyBackupArchive({
  bytes,
  name,
  passphrase,
  expectedDshVersion,
}) {
  const parsed = parseVersionId(name);
  if (parsed === null) return { status: 'corrupt', reason: 'invalid-name' };
  if (digestPrefix(bytes) !== parsed.digest8) {
    return { status: 'corrupt', reason: 'name-digest-mismatch' };
  }
  const inspected = await inspectBackupEnvelope(bytes, { passphrase });
  if (!inspected.ok) {
    return {
      status: inspected.reason === 'locked' ? 'locked' : 'corrupt',
      reason: inspected.code,
    };
  }
  if (inspected.dshVersion !== expectedDshVersion) {
    return {
      status: 'foreign',
      reason: 'dsh-version',
      dshVersion: inspected.dshVersion,
    };
  }
  return {
    status: 'ok',
    dshVersion: inspected.dshVersion,
    snapshot: inspected.snapshot,
    entries: inspected.entries,
    envelopeSha256: inspected.envelopeSha256,
    sizeBytes: inspected.sizeBytes,
  };
}
