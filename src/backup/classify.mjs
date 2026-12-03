import { createDecipheriv, pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';
import { SnapshotError, snapshotFromEntries } from '../snapshot/index.mjs';
import { inspectSealHeader, SEAL_LIMITS, SEAL_PARAMETERS, SealError } from '../vault/seal.mjs';
import { ZipError, readZip } from '../vault/zip.mjs';
import { SyncError } from '../sync/errors.mjs';
import { inspectSnapshotMetadata, inspectSnapshotSource, MAX_SNAPSHOT_ITEMS, SNAPSHOT_SCHEMA } from './shape.mjs';
import { digestPrefix, parseVersionId, sha256Hex } from './versions.mjs';

export const SEAL_MAGIC = 'DSHSEAL1';
export const MAX_BACKUP_ARCHIVE_BYTES = SEAL_LIMITS.maxEnvelopeBytes;
const MAX_PASSPHRASE_BYTES = 1024;
const pbkdf2Async = promisify(pbkdf2);

function malformed(code, message) {
  return { ok: false, reason: 'malformed', code, message };
}

function validPassphrase(passphrase) {
  return typeof passphrase === 'string'
    && passphrase.length > 0
    && Buffer.byteLength(passphrase, 'utf8') <= MAX_PASSPHRASE_BYTES;
}

/**
 * Asynchronous envelope authentication using M2's exported seal header,
 * parameters and limits but the non-blocking Node `pbkdf2` API, so routine
 * Desktop list/cadence scans do not occupy the event loop for each version.
 * The M2 seal module itself is not modified.
 */
async function unsealAsync(buffer, passphrase) {
  const header = inspectSealHeader(buffer);
  if (header.ciphertextLength !== header.plaintextLength) {
    throw new SealError('BAD_ENVELOPE', 'sealed envelope ciphertext length does not match its declared plaintext length');
  }
  if (header.plaintextLength > SEAL_LIMITS.maxPlaintextBytes) {
    throw new SealError('PAYLOAD_TOO_LARGE', 'sealed payload exceeds the supported size');
  }
  const headerBytes = buffer.subarray(0, header.headerLength);
  const tagStart = buffer.length - SEAL_PARAMETERS.tagBytes;
  const ciphertext = buffer.subarray(header.headerLength, tagStart);
  const tag = buffer.subarray(tagStart);
  const key = await pbkdf2Async(
    passphrase,
    header.salt,
    header.iterations,
    SEAL_PARAMETERS.keyBytes,
    'sha256',
  );
  try {
    const decipher = createDecipheriv(SEAL_PARAMETERS.cipher, key, header.iv);
    decipher.setAAD(headerBytes);
    decipher.setAuthTag(tag);
    let plaintext;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new SealError('AUTH_FAILED', 'sealed envelope authentication failed');
    }
    if (plaintext.length !== header.plaintextLength) {
      throw new SealError('AUTH_FAILED', 'sealed envelope plaintext length does not match its header');
    }
    return plaintext;
  } finally {
    key.fill(0);
  }
}

/**
 * Bounded authenticated classification shared by list, read, export, cadence
 * and retention: envelope size/magic, seal authentication, ZIP limits, full
 * snapshot layout/fingerprints and bounded source/omission/stat metadata.
 */
export async function inspectBackupEnvelope(bytes, { passphrase, decodeSnapshot = snapshotFromEntries } = {}) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    return malformed('INVALID_ARCHIVE_INPUT', 'archive bytes must be a Buffer or Uint8Array');
  }
  if (!validPassphrase(passphrase)) {
    return malformed('BAD_PASSPHRASE', 'a valid passphrase is required to inspect an archive');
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
    const zipBytes = await unsealAsync(buffer, passphrase);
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

  const manifestEntry = entries.find((entry) => entry.path === 'snapshot.json');
  let backupCoverage;
  if (manifestEntry !== undefined) {
    let rawManifest;
    try {
      rawManifest = JSON.parse(Buffer.from(manifestEntry.data).toString('utf8'));
    } catch {
      return malformed('INVALID_MANIFEST', 'snapshot.json is not valid JSON');
    }
    if (rawManifest === null || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
      return malformed('INVALID_MANIFEST', 'snapshot.json root must be an object');
    }
    const hasBackupCoverage = Object.hasOwn(rawManifest, 'backupCoverage');
    if ((Object.hasOwn(rawManifest, 'omissions') || hasBackupCoverage) && !Array.isArray(rawManifest.omissions)) {
      return malformed('INVALID_METADATA', 'explicit snapshot omissions must be an array');
    }
    if (hasBackupCoverage) backupCoverage = rawManifest.backupCoverage;
  }

  let snapshot;
  try {
    snapshot = await decodeSnapshot(entries);
  } catch (error) {
    if (error instanceof SnapshotError) return malformed(error.code, error.message);
    if (error instanceof SyncError) return malformed(error.details.reason ?? error.code, error.message);
    throw error;
  }
  if (snapshot.items.length > MAX_SNAPSHOT_ITEMS) {
    return malformed('INVALID_MANIFEST', 'snapshot item count is out of bounds');
  }
  if (snapshot.schema !== SNAPSHOT_SCHEMA) {
    return malformed('INVALID_MANIFEST', 'snapshot schema is not supported');
  }
  const source = inspectSnapshotSource(snapshot.source);
  if (!source.ok) {
    return malformed('INVALID_SOURCE', `snapshot source is invalid: ${source.reason}`);
  }
  const portableEntries = snapshot.replica === undefined ? entries : entries.filter(entry => entry.path !== 'replica.json');
  if (backupCoverage !== undefined) snapshot = { ...snapshot, backupCoverage };
  const metadata = inspectSnapshotMetadata(snapshot, portableEntries);
  if (!metadata.ok) {
    return malformed('INVALID_METADATA', `snapshot metadata is invalid: ${metadata.reason}`);
  }

  return {
    ok: true,
    snapshot,
    entries,
    derived: metadata.derived,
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
    derived: inspected.derived,
    envelopeSha256: inspected.envelopeSha256,
    sizeBytes: inspected.sizeBytes,
  };
}
