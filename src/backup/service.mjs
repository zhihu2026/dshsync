import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import {
  SnapshotError,
  captureSnapshot,
  snapshotEntries,
  snapshotFromEntries,
} from '../snapshot/index.mjs';
import { packSnapshot, unpackSnapshot } from '../vault/snapshot.mjs';
import { SealError } from '../vault/seal.mjs';
import { ZipError } from '../vault/zip.mjs';
import { BackupError } from './errors.mjs';
import { validateBackupImport } from './import.mjs';
import {
  normalizeTime,
  planBackupSchedule,
  readBackupSettings,
  validateBackupSettings,
  writeBackupSettings,
} from './settings.mjs';
import { createBackupArchiveStore } from './store.mjs';

const MAX_PASSPHRASE_BYTES = 1024;

async function resolveBackupDirectory(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\u0000')) {
    throw new BackupError('INVALID_DIRECTORY', 'a dedicated backup directory is required');
  }
  if (!isAbsolute(value)) {
    throw new BackupError('INVALID_DIRECTORY', 'backup directory must be an absolute path');
  }
  const directory = resolve(value);
  if (directory === '/') {
    throw new BackupError('INVALID_DIRECTORY', 'backup directory must be a dedicated folder, not the filesystem root');
  }
  let info;
  try {
    info = await stat(directory);
  } catch (error) {
    throw new BackupError('INVALID_DIRECTORY', 'backup directory must already exist', {
      cause: error?.code,
    });
  }
  if (!info.isDirectory()) {
    throw new BackupError('INVALID_DIRECTORY', 'backup directory must be a directory');
  }
  return directory;
}

function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new BackupError('INVALID_PASSPHRASE', 'an independent backup passphrase is required');
  }
  if (Buffer.byteLength(passphrase, 'utf8') > MAX_PASSPHRASE_BYTES) {
    throw new BackupError('INVALID_PASSPHRASE', `backup passphrase must not exceed ${MAX_PASSPHRASE_BYTES} bytes`);
  }
}

function toDate(value, name) {
  const milliseconds = normalizeTime(value, name);
  return new Date(milliseconds);
}

function mapOpenError(error) {
  if (error instanceof SealError) {
    if (error.code === 'AUTH_FAILED') {
      return new BackupError('WRONG_PASSPHRASE', 'backup could not be opened with the configured passphrase', {
        cause: error.code,
      });
    }
    return new BackupError('MALFORMED_ARCHIVE', error.message, { cause: error.code });
  }
  if (error instanceof ZipError || error instanceof SnapshotError) {
    return new BackupError('MALFORMED_ARCHIVE', error.message, { cause: error.code });
  }
  return error;
}

/**
 * Device-local encrypted backup service. It stores only M4 portable snapshot
 * archives sealed with the independent passphrase; remote vault state and the
 * DSH data root are never touched. Scheduling is a purity seam: callers supply
 * the clock and invoke `runScheduledBackup`; this module never starts timers.
 */
export async function createLocalBackupService(options = {}) {
  const directory = await resolveBackupDirectory(options.directory);
  validatePassphrase(options.passphrase);
  const passphrase = options.passphrase;
  const settings = options.settings === undefined
    ? await readBackupSettings(directory)
    : validateBackupSettings(options.settings);
  let currentSettings = settings;
  const clock = typeof options.now === 'function' ? options.now : () => new Date();
  const store = createBackupArchiveStore({ directory });

  function currentDate() {
    return toDate(clock(), 'now');
  }

  async function backupNow({ snapshot } = {}) {
    const entries = snapshotEntries(snapshot);
    const createdAt = currentDate();
    const envelope = packSnapshot(entries, passphrase);
    const record = await store.write(envelope, { createdAt });
    const pruned = await store.prune(currentSettings.retain);
    return Object.freeze({
      id: record.id,
      path: record.path,
      createdAt: createdAt.getTime(),
      createdAtIso: record.createdAtIso,
      sizeBytes: record.sizeBytes,
      envelopeSha256: record.envelopeSha256,
      schema: snapshot.schema ?? 'dshsync/snapshot@1',
      dshVersion: snapshot.source.dshVersion,
      itemCount: snapshot.items.length,
      fileCount: snapshot.items.filter((item) => item.kind === 'file').length,
      totalFileBytes: snapshot.stats?.totalFileBytes ?? 0,
      pruned: pruned.pruned,
      retained: pruned.retained,
      pruneFailures: pruned.failures,
    });
  }

  async function captureAndBackup(captureOptions = {}) {
    const snapshot = await captureSnapshot(captureOptions);
    return backupNow({ snapshot });
  }

  async function listVersions() {
    const entries = await store.list();
    return entries.map((entry) => ({
      id: entry.id,
      createdAt: entry.createdAt,
      createdAtIso: entry.createdAtIso,
      sequence: entry.sequence,
      sizeBytes: entry.sizeBytes,
      status: entry.status,
    }));
  }

  async function openVersion(id) {
    const record = await store.readEnvelope(id);
    let snapshot;
    try {
      const entries = unpackSnapshot(record.bytes, passphrase);
      snapshot = await snapshotFromEntries(entries);
    } catch (error) {
      throw mapOpenError(error);
    }
    return {
      snapshot,
      metadata: {
        id: record.id,
        createdAt: record.createdAt,
        createdAtIso: record.createdAtIso,
        sizeBytes: record.sizeBytes,
        envelopeSha256: record.envelopeSha256,
        schema: snapshot.schema,
        dshVersion: snapshot.source.dshVersion,
        itemCount: snapshot.items.length,
        fileCount: snapshot.items.filter((item) => item.kind === 'file').length,
        omissionCount: snapshot.omissions.length,
      },
    };
  }

  async function exportVersion(id) {
    return store.exportVersion(id);
  }

  function planSchedule({ now, lastBackupAt = null } = {}) {
    return planBackupSchedule({
      settings: currentSettings,
      now: now ?? currentDate(),
      lastBackupAt,
    });
  }

  async function runScheduledBackup({ capture, now, lastBackupAt } = {}) {
    if (typeof capture !== 'function') {
      throw new BackupError('INVALID_CAPTURE', 'scheduled backups require a capture function');
    }
    const nowValue = now ?? currentDate();
    const last = lastBackupAt === undefined ? await store.latestCreatedAt() : lastBackupAt;
    const plan = planBackupSchedule({ settings: currentSettings, now: nowValue, lastBackupAt: last });
    if (!plan.due) {
      return { ran: false, reason: plan.reason, nextDueAt: plan.nextDueAt, plan };
    }
    const snapshot = await capture();
    const version = await backupNow({ snapshot });
    return { ran: true, reason: 'due', version, nextDueAt: plan.nextDueAt, plan };
  }

  async function updateSettings(patch) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new BackupError('INVALID_SETTINGS', 'backup settings patch must be an object');
    }
    const next = validateBackupSettings({ ...currentSettings, ...patch });
    await writeBackupSettings(directory, next);
    currentSettings = next;
    return next;
  }

  async function validateImport(bytes, { dshVersion } = {}) {
    return validateBackupImport(bytes, { passphrase, dshVersion });
  }

  return Object.freeze({
    directory,
    get settings() {
      return currentSettings;
    },
    backupNow,
    captureAndBackup,
    listVersions,
    openVersion,
    exportVersion,
    planSchedule,
    runScheduledBackup,
    updateSettings,
    validateImport,
  });
}
