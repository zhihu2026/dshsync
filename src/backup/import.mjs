import { inspectBackupEnvelope } from './classify.mjs';
import { BackupError } from './errors.mjs';
import { assertDshVersion, SNAPSHOT_SCHEMA } from './shape.mjs';
import { sha256Hex } from './versions.mjs';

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
 * Pure import preflight sharing the same bounded authenticated inspection as
 * the backup store. It returns a preview for the Desktop preview/confirmation
 * flow and never writes a target profile or constructs an apply plan.
 */
export async function validateBackupImport(bytes, options = {}) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new BackupError('INVALID_ARCHIVE_INPUT', 'archive bytes must be a Buffer or Uint8Array');
  }
  const passphrase = options.passphrase;
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new BackupError('INVALID_PASSPHRASE', 'an independent passphrase is required to validate an archive');
  }
  const expected = assertDshVersion(options.dshVersion, 'expected dshVersion');

  const inspected = await inspectBackupEnvelope(bytes, { passphrase });
  if (!inspected.ok) {
    if (inspected.reason === 'locked') {
      return failure('WRONG_PASSPHRASE', [{
        code: inspected.code,
        message: inspected.message,
      }]);
    }
    if (inspected.code === 'NOT_SEALED') {
      return failure('NOT_ENCRYPTED', [{
        code: inspected.code,
        message: inspected.message,
      }]);
    }
    return failure('MALFORMED_ARCHIVE', [{ code: inspected.code, message: inspected.message }]);
  }
  if (inspected.dshVersion !== expected) {
    return failure('DSH_VERSION_MISMATCH', [{
      code: 'DSH_VERSION_MISMATCH',
      message: 'archive was captured for a different DSH version',
      expected,
      actual: inspected.dshVersion,
    }], { expectedDshVersion: expected, actualDshVersion: inspected.dshVersion });
  }

  const snapshot = inspected.snapshot;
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
      entries: inspected.entries.map(entrySummary),
      snapshot,
    },
  };
}
