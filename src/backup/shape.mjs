import { BackupError } from './errors.mjs';

export const SNAPSHOT_SCHEMA = 'dshsync/snapshot@1';
export const BACKUP_COVERAGE_VERSION = 1;
export const DSH_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const DSH_VERSION_MAX_BYTES = 64;
export const DESKTOP_PROFILE = 'desktop';
export const SOURCE_OS = Object.freeze(['darwin', 'win32', 'linux']);
export const SNAPSHOT_SOURCE_KEYS = Object.freeze(['kind', 'dshVersion', 'os', 'profile']);
export const MAX_SNAPSHOT_ITEMS = 20000;
export const MAX_SNAPSHOT_OMISSIONS = 4096;
export const SNAPSHOT_STAT_KEYS = Object.freeze(['itemCount', 'fileCount', 'totalFileBytes', 'omissionCount']);
const OMISSION_KEYS = Object.freeze(['category', 'scope', 'path', 'reason']);
const MAX_OMISSION_TEXT = 256;
const MAX_OMISSION_PATH = 1024;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validDshVersion(value) {
  return typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= DSH_VERSION_MAX_BYTES
    && DSH_VERSION_PATTERN.test(value);
}

/** Positive schema for the exact source metadata M4 capture may produce. */
export function inspectSnapshotSource(source) {
  if (!isPlainObject(source)) return { ok: false, reason: 'source-missing' };
  const keys = Object.keys(source);
  if (keys.length !== SNAPSHOT_SOURCE_KEYS.length
    || keys.some((key) => !SNAPSHOT_SOURCE_KEYS.includes(key))) {
    return { ok: false, reason: 'source-shape' };
  }
  if (source.kind !== 'dsh-desktop') return { ok: false, reason: 'source-kind' };
  if (!validDshVersion(source.dshVersion)) return { ok: false, reason: 'source-dsh-version' };
  if (!SOURCE_OS.includes(source.os)) return { ok: false, reason: 'source-os' };
  if (source.profile !== DESKTOP_PROFILE) return { ok: false, reason: 'source-profile' };
  return { ok: true, dshVersion: source.dshVersion };
}

export function assertDshVersion(value, label = 'dshVersion') {
  if (!validDshVersion(value)) {
    throw new BackupError('INVALID_DSH_VERSION', `${label} must be the exact trusted Desktop version`);
  }
  return value;
}

function boundedString(value, maxBytes) {
  return typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= maxBytes;
}

/**
 * Bounded, exact metadata shape for archive/capture inspection. Counts and
 * total file bytes are derived from verified entries, never trusted from the
 * manifest; a present stats block must agree with those derived values.
 */
export function inspectSnapshotMetadata(snapshot, entries) {
  const coverage = snapshot.backupCoverage;
  if (coverage !== undefined && coverage !== BACKUP_COVERAGE_VERSION) {
    return { ok: false, reason: 'backup-coverage-version' };
  }
  if (!Array.isArray(snapshot.omissions) || snapshot.omissions.length > MAX_SNAPSHOT_OMISSIONS) {
    return { ok: false, reason: 'omissions-bounds' };
  }
  for (const omission of snapshot.omissions) {
    if (!isPlainObject(omission)) return { ok: false, reason: 'omission-shape' };
    const keys = Object.keys(omission);
    if (keys.some((key) => !OMISSION_KEYS.includes(key))) {
      return { ok: false, reason: 'omission-keys' };
    }
    if (!boundedString(omission.category, MAX_OMISSION_TEXT)
      || !boundedString(omission.scope, MAX_OMISSION_TEXT)
      || !boundedString(omission.reason, MAX_OMISSION_TEXT)) {
      return { ok: false, reason: 'omission-text' };
    }
    if (omission.path !== undefined && !boundedString(omission.path, MAX_OMISSION_PATH)) {
      return { ok: false, reason: 'omission-path' };
    }
    if (coverage !== undefined && omission.reason === 'work-limit'
      && (omission.category !== 'global' || omission.scope !== '$' || Object.hasOwn(omission, 'path'))) {
      return { ok: false, reason: 'work-limit-scope' };
    }
  }

  const fileItems = snapshot.items.filter((item) => item.kind === 'file');
  const derived = {
    itemCount: snapshot.items.length,
    fileCount: fileItems.length,
    totalFileBytes: entries
      .filter((entry) => entry.path !== 'snapshot.json')
      .reduce((total, entry) => total + Buffer.from(entry.data).length, 0),
    omissionCount: snapshot.omissions.length,
  };
  if (snapshot.stats !== undefined) {
    if (!isPlainObject(snapshot.stats)) return { ok: false, reason: 'stats-shape' };
    const keys = Object.keys(snapshot.stats);
    if (keys.length !== SNAPSHOT_STAT_KEYS.length
      || keys.some((key) => !SNAPSHOT_STAT_KEYS.includes(key))) {
      return { ok: false, reason: 'stats-keys' };
    }
    for (const key of SNAPSHOT_STAT_KEYS) {
      if (!Number.isSafeInteger(snapshot.stats[key]) || snapshot.stats[key] < 0) {
        return { ok: false, reason: 'stats-value' };
      }
    }
    for (const key of SNAPSHOT_STAT_KEYS) {
      if (snapshot.stats[key] === derived[key]) continue;
      // The genuine M4 encoder's omitted-stats fallback writes
      // totalFileBytes: 0 even when validated file entries exist; that exact
      // legacy placeholder stays compatible, while every other disagreement
      // (mismatched counts or a non-placeholder byte total) is malformed.
      const legacyPlaceholder = key === 'totalFileBytes'
        && snapshot.stats[key] === 0
        && derived.totalFileBytes > 0;
      if (!legacyPlaceholder) return { ok: false, reason: 'stats-mismatch' };
    }
  }
  return { ok: true, derived };
}

export function assertCapturedSnapshotShape(snapshot, { dshVersion }) {
  if (!isPlainObject(snapshot) || snapshot.schema !== SNAPSHOT_SCHEMA) {
    throw new BackupError('INVALID_SNAPSHOT', 'captured snapshot schema is not supported');
  }
  const source = inspectSnapshotSource(snapshot.source);
  if (!source.ok) {
    throw new BackupError('INVALID_SNAPSHOT_SOURCE', `captured snapshot source is invalid: ${source.reason}`, {
      reason: source.reason,
    });
  }
  if (source.dshVersion !== dshVersion) {
    throw new BackupError('INVALID_SNAPSHOT_SOURCE', 'captured snapshot does not match the trusted DSH version', {
      expected: dshVersion,
      actual: source.dshVersion,
    });
  }
  if (!Array.isArray(snapshot.items) || snapshot.items.length > MAX_SNAPSHOT_ITEMS) {
    throw new BackupError('INVALID_SNAPSHOT', 'captured snapshot item count is out of bounds');
  }
  if (!Array.isArray(snapshot.omissions) || snapshot.omissions.length > MAX_SNAPSHOT_OMISSIONS) {
    throw new BackupError('INVALID_SNAPSHOT', 'captured snapshot omission count is out of bounds');
  }
  if (!(snapshot.blobs instanceof Map)) {
    throw new BackupError('INVALID_SNAPSHOT', 'captured snapshot blobs are missing');
  }
  return snapshot;
}
