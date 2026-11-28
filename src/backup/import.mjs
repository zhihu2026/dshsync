import { SnapshotError, snapshotFromEntries } from '../snapshot/index.mjs';
import { SealError, unseal } from '../vault/seal.mjs';
import { ZipError, readZip } from '../vault/zip.mjs';
import { BackupError } from './errors.mjs';
import { sha256Hex } from './versions.mjs';

const SEAL_MAGIC = 'DSHSEAL1';
const DSH_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SNAPSHOT_SCHEMA = 'dshsync/snapshot@1';

function failure(code, issues, details = {}) {
  return {
    ok: false,
    code,
    issues,
    preview: null,
    applyPlan: null,
    ...details,
  };
}

function entrySummary(entry) {
  return {
    path: entry.path,
    type: entry.type,
    sizeBytes: entry.data.length,
    sha256: sha256Hex(entry.data),
  };
}

/**
 * Pure import preflight: it decrypts and validates an archive and returns a
 * preview for the Desktop preview/confirmation flow. It never writes a target
 * profile and never constructs an apply plan; failures return preview:null and
 * applyPlan:null so no execution path can consume them.
 */
export async function validateBackupImport(bytes, options = {}) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new BackupError('INVALID_ARCHIVE_INPUT', 'archive bytes must be a Buffer or Uint8Array');
  }
  const passphrase = options.passphrase;
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new BackupError('INVALID_PASSPHRASE', 'an independent passphrase is required to validate an archive');
  }
  const expected = options.dshVersion;
  if (typeof expected !== 'string' || !DSH_VERSION_PATTERN.test(expected)) {
    throw new BackupError('INVALID_OPTION', 'the exact current DSH version is required');
  }

  const buffer = Buffer.from(bytes);
  if (buffer.length < SEAL_MAGIC.length || buffer.subarray(0, SEAL_MAGIC.length).toString('ascii') !== SEAL_MAGIC) {
    return failure('NOT_ENCRYPTED', [{
      code: 'NOT_SEALED',
      message: 'archive is not an encrypted DSHSEAL1 envelope',
    }]);
  }

  let entries;
  try {
    const zipBytes = unseal(buffer, passphrase);
    entries = readZip(zipBytes);
  } catch (error) {
    if (error instanceof SealError) {
      if (error.code === 'AUTH_FAILED') {
        return failure('WRONG_PASSPHRASE', [{
          code: 'AUTH_FAILED',
          message: 'archive could not be decrypted with the supplied passphrase',
        }]);
      }
      return failure('MALFORMED_ARCHIVE', [{ code: error.code, message: error.message }]);
    }
    if (error instanceof ZipError) {
      return failure('MALFORMED_ARCHIVE', [{ code: error.code, message: error.message }]);
    }
    throw error;
  }

  let snapshot;
  try {
    snapshot = await snapshotFromEntries(entries);
  } catch (error) {
    if (error instanceof SnapshotError) {
      return failure('MALFORMED_ARCHIVE', [{ code: error.code, message: error.message }]);
    }
    throw error;
  }

  if (snapshot.source?.kind !== 'dsh-desktop') {
    return failure('MALFORMED_ARCHIVE', [{
      code: 'INVALID_SOURCE',
      message: 'archive source is not a DSH Desktop snapshot',
    }]);
  }

  const actual = snapshot.source?.dshVersion;
  if (actual !== expected) {
    return failure('DSH_VERSION_MISMATCH', [{
      code: 'DSH_VERSION_MISMATCH',
      message: 'archive was captured for a different DSH version',
      expected,
      actual,
    }], { expectedDshVersion: expected, actualDshVersion: actual });
  }

  return {
    ok: true,
    code: 'ok',
    issues: [],
    applyPlan: null,
    preview: {
      format: SNAPSHOT_SCHEMA,
      schema: snapshot.schema,
      source: snapshot.source,
      itemCount: snapshot.items.length,
      fileCount: snapshot.items.filter((item) => item.kind === 'file').length,
      omissionCount: snapshot.omissions.length,
      totalFileBytes: snapshot.stats?.totalFileBytes ?? 0,
      entries: entries.map(entrySummary),
      snapshot,
    },
  };
}
