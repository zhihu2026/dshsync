import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { captureSnapshot, createPortablePolicy, snapshotEntries } from '../snapshot/index.mjs';
import { packSnapshot } from '../vault/snapshot.mjs';
import { classifyBackupArchive } from './classify.mjs';
import { BackupError } from './errors.mjs';
import { validateBackupImport } from './import.mjs';
import {
  DEFAULT_BACKUP_SETTINGS,
  loadBackupSettings,
  normalizeTime,
  planBackupSchedule,
  settingsEqual,
  validateBackupSettings,
  writeBackupSettings,
} from './settings.mjs';
import {
  assertCapturedSnapshotShape,
  assertDshVersion,
  BACKUP_COVERAGE_VERSION,
  DESKTOP_PROFILE,
  inspectSnapshotMetadata,
  SOURCE_OS,
} from './shape.mjs';
import { createBackupArchiveStore } from './store.mjs';
import { archiveOmissions } from '../sync/omissions.mjs';

const MAX_PASSPHRASE_BYTES = 1024;
const CAPTURE_OPTION_KEYS = Object.freeze([
  'profileDir',
  'dshHome',
  'agentsHome',
  'inventory',
  'pluginConfigs',
  'approvedSourceRoots',
  'privatePaths',
  'hostCwd',
  'hostHome',
  'limits',
  'excludePackages',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function validateBackupDirectory(value) {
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

function platformOs() {
  if (!SOURCE_OS.includes(process.platform)) {
    throw new BackupError('INVALID_CAPTURE_OPTIONS', `unsupported platform: ${process.platform}`);
  }
  return process.platform;
}

function sanitizeCaptureOptions(value, dshVersion) {
  if (value === undefined) value = {};
  if (!isPlainObject(value)) {
    throw new BackupError('INVALID_CAPTURE_OPTIONS', 'capture options must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!CAPTURE_OPTION_KEYS.includes(key)) {
      throw new BackupError('INVALID_CAPTURE_OPTIONS', `capture option is not allowed: ${key}`, { key });
    }
  }
  return {
    ...value,
    dshVersion,
    policy: createPortablePolicy(),
    os: platformOs(),
    profile: DESKTOP_PROFILE,
  };
}

/**
 * Device-local encrypted backup service. The only writer is M11's internal
 * trusted M4 capture; callers never supply snapshot objects, renderer profile
 * values or policy overrides. Scheduling is a purity seam driven by the caller.
 */
export async function createLocalBackupService(options = {}) {
  const directory = await validateBackupDirectory(options.directory);
  validatePassphrase(options.passphrase);
  const passphrase = options.passphrase;
  const dshVersion = assertDshVersion(options.dshVersion);

  const loaded = await loadBackupSettings(directory);
  let currentSettings;
  if (loaded.found) {
    currentSettings = loaded.settings;
    if (options.settings !== undefined) {
      const explicit = validateBackupSettings(options.settings);
      if (!settingsEqual(explicit, currentSettings)) {
        throw new BackupError('SETTINGS_CONFLICT', 'settings conflict with the folder-owned settings file');
      }
    }
  } else {
    currentSettings = options.settings === undefined
      ? DEFAULT_BACKUP_SETTINGS
      : validateBackupSettings(options.settings);
  }

  const clock = typeof options.now === 'function' ? options.now : () => new Date();
  const store = createBackupArchiveStore({
    directory,
    lockWaitMs: options.lockWaitMs,
    classificationLimit: options.classificationLimit,
    syncDirectory: options.syncDirectory,
    classify: ({ bytes, name }) => classifyBackupArchive({
      bytes,
      name,
      passphrase,
      expectedDshVersion: dshVersion,
    }),
  });

  async function loadActiveSettings() {
    const state = await loadBackupSettings(directory);
    if (state.found) currentSettings = state.settings;
    return currentSettings;
  }

  function currentDate() {
    return new Date(normalizeTime(clock(), 'now'));
  }

  function serializeCapturedOmissions(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.omissions)) return snapshot;
    // The archive keeps its fixed four-key omission format; the sync-only
    // subject/slot identity stays runtime state. A projected-away record is
    // gone from the archive, so the derived metadata is recomputed from what
    // is actually serialized.
    const omissions = archiveOmissions(snapshot.omissions);
    const stats = snapshot.stats !== null && typeof snapshot.stats === 'object'
      ? { ...snapshot.stats, omissionCount: omissions.length }
      : snapshot.stats;
    return { ...snapshot, omissions, ...(stats === undefined ? {} : { stats }) };
  }

  async function capturePortable(captureOptions) {
    const sanitized = sanitizeCaptureOptions(captureOptions, dshVersion);
    const captured = await captureSnapshot(sanitized);
    const snapshot = { ...serializeCapturedOmissions(captured), backupCoverage: BACKUP_COVERAGE_VERSION };
    assertCapturedSnapshotShape(snapshot, { dshVersion });
    const entries = snapshotEntries(snapshot);
    const [manifestEntry] = entries;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
    manifest.backupCoverage = snapshot.backupCoverage;
    manifestEntry.data = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const metadata = inspectSnapshotMetadata(snapshot, entries);
    if (!metadata.ok) {
      throw new BackupError('INVALID_SNAPSHOT', `captured snapshot metadata is invalid: ${metadata.reason}`, {
        reason: metadata.reason,
      });
    }
    return { snapshot, entries };
  }

  async function writeCaptured({ snapshot, entries, createdAt, scheduled = false }) {
    const envelope = packSnapshot(entries, passphrase);
    const commit = await store.commit(envelope, {
      createdAt,
      retain: currentSettings.retain,
      requireEnabled: scheduled,
      settingsProvider: loadActiveSettings,
    });
    if (commit.activeSettings !== null) currentSettings = commit.activeSettings;
    if (commit.skipped === 'scheduling-disabled') return null;
    const record = commit.record;
    return Object.freeze({
      id: record.id,
      path: record.path,
      createdAt: record.createdAt,
      createdAtIso: record.createdAtIso,
      sizeBytes: record.sizeBytes,
      envelopeSha256: record.envelopeSha256,
      schema: snapshot.schema,
      dshVersion,
      itemCount: snapshot.items.length,
      fileCount: snapshot.items.filter((item) => item.kind === 'file').length,
      totalFileBytes: snapshot.stats?.totalFileBytes ?? 0,
      durable: commit.durability.durable,
      durability: commit.durability,
      retention: {
        skipped: commit.skipped,
        pruned: commit.prune.pruned,
        retained: commit.prune.retained,
        failures: commit.prune.failures,
      },
    });
  }

  async function captureAndBackup(captureOptions) {
    const { snapshot, entries } = await capturePortable(captureOptions);
    return writeCaptured({ snapshot, entries, createdAt: currentDate() });
  }

  async function cadenceStatus() {
    return store.latestValidVersion();
  }

  async function runScheduledBackup({ captureOptions, now, lastBackupAt } = {}) {
    const nowMs = normalizeTime(now ?? currentDate(), 'now');
    const active = await loadActiveSettings();
    const disabledPlan = planBackupSchedule({
      settings: active,
      now: nowMs,
      lastBackupAt: null,
    });
    if (!active.enabled || disabledPlan.intervalMs === null) {
      return { ran: false, reason: disabledPlan.reason, nextDueAt: disabledPlan.nextDueAt, plan: disabledPlan };
    }

    let last = lastBackupAt;
    let cadence = null;
    if (last === undefined) {
      cadence = await store.latestValidVersion();
      if (cadence.status === 'inconclusive') {
        return {
          ran: false,
          reason: 'classification-inconclusive',
          nextDueAt: null,
          cadence,
          plan: disabledPlan,
        };
      }
      last = cadence.status === 'ok' ? cadence.createdAt : null;
    }

    const plan = planBackupSchedule({ settings: active, now: nowMs, lastBackupAt: last });
    if (!plan.due) {
      return { ran: false, reason: plan.reason, nextDueAt: plan.nextDueAt, plan, cadence };
    }
    const { snapshot, entries } = await capturePortable(captureOptions);
    const version = await writeCaptured({
      snapshot,
      entries,
      createdAt: new Date(nowMs),
      scheduled: true,
    });
    if (version === null) {
      return {
        ran: false,
        reason: currentSettings.enabled ? 'frequency-off' : 'disabled',
        nextDueAt: null,
        plan,
        cadence,
      };
    }
    return {
      ran: true,
      reason: 'due',
      version,
      nextDueAt: version.createdAt + plan.intervalMs,
      plan,
      cadence,
    };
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
      ...entry.reason === undefined ? {} : { reason: entry.reason },
      ...entry.dshVersion === undefined ? {} : { dshVersion: entry.dshVersion },
    }));
  }

  async function openVersion(id) {
    const record = await store.readEnvelope(id);
    const snapshot = record.snapshot;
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

  async function verifyVersion(id) {
    return store.classifyVersion(id);
  }

  function planSchedule({ now, lastBackupAt = null } = {}) {
    return planBackupSchedule({
      settings: currentSettings,
      now: now ?? currentDate(),
      lastBackupAt,
    });
  }

  async function updateSettings(patch) {
    if (!isPlainObject(patch)) {
      throw new BackupError('INVALID_SETTINGS', 'backup settings patch must be an object');
    }
    const next = await store.withCoordinator(async () => {
      const state = await loadBackupSettings(directory);
      const base = state.found ? state.settings : currentSettings;
      const candidate = validateBackupSettings({ ...base, ...patch });
      await writeBackupSettings(directory, candidate);
      return candidate;
    });
    currentSettings = next;
    return currentSettings;
  }

  async function validateImport(bytes, { dshVersion: requested } = {}) {
    const expected = requested === undefined ? dshVersion : assertDshVersion(requested);
    if (expected !== dshVersion) {
      throw new BackupError('INVALID_DSH_VERSION', 'import validation must target the trusted DSH version');
    }
    return validateBackupImport(bytes, { passphrase, dshVersion: expected });
  }

  return Object.freeze({
    directory,
    dshVersion,
    get settings() {
      return currentSettings;
    },
    captureAndBackup,
    runScheduledBackup,
    listVersions,
    openVersion,
    exportVersion,
    verifyVersion,
    planSchedule,
    cadenceStatus,
    updateSettings,
    validateImport,
  });
}
