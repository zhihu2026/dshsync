import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { decodeSyncArchive } from '../sync/documents.mjs';
import { inspectBackupEnvelope, MAX_BACKUP_ARCHIVE_BYTES } from './classify.mjs';
import { BackupError } from './errors.mjs';
import { assertDshVersion, SNAPSHOT_SCHEMA } from './shape.mjs';
import { sha256Hex } from './versions.mjs';

export function backupImportFormat(path) {
  const extension = typeof path === 'string' ? extname(path).toLowerCase() : '';
  if (!['.seal', '.dshbackup'].includes(extension) || !isAbsolute(path) || path.includes('\0')) {
    throw new BackupError('DSHSYNC_BACKUP_IMPORT_INVALID', 'Choose the absolute path of an encrypted .seal or .dshbackup file');
  }
  return extension === '.seal' ? 'seal' : 'backup';
}

export async function readBackupImportFile(path) {
  backupImportFormat(path);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const started = await handle.stat({ bigint: true });
    if (!started.isFile()) throw new BackupError('DSHSYNC_BACKUP_IMPORT_INVALID', 'The backup path is not a regular file');
    if (started.size > MAX_BACKUP_ARCHIVE_BYTES) {
      throw new BackupError('DSHSYNC_BACKUP_IMPORT_TOO_LARGE', 'The backup file exceeds the sealed envelope bound');
    }
    const bytes = Buffer.allocUnsafe(Number(started.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, Math.min(bytes.length - offset, 1024 * 1024), offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const ended = await handle.stat({ bigint: true });
    if (offset !== bytes.length || ended.size !== started.size || ended.ctimeNs !== started.ctimeNs || ended.mtimeNs !== started.mtimeNs) {
      throw new BackupError('DSHSYNC_BACKUP_IMPORT_INVALID', 'The backup file changed while being read');
    }
    return bytes;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError('DSHSYNC_BACKUP_IMPORT_INVALID', 'The backup file cannot be opened as a regular no-follow file');
  } finally {
    await handle?.close().catch(() => {});
  }
}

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

  const inspected = await inspectBackupEnvelope(bytes, { passphrase, decodeSnapshot: decodeSyncArchive });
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
  const derived = inspected.derived;
  return {
    ok: true,
    code: 'ok',
    issues: [],
    applyPlan: null,
    preview: {
      format: SNAPSHOT_SCHEMA,
      formatVersion: snapshot.replica === undefined ? 1 : 2,
      schema: snapshot.schema,
      source: snapshot.source,
      itemCount: derived.itemCount,
      fileCount: derived.fileCount,
      omissionCount: derived.omissionCount,
      totalFileBytes: derived.totalFileBytes,
      entries: inspected.entries.map(entrySummary),
      snapshot,
    },
  };
}
