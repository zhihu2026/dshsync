import { BackupError } from './errors.mjs';

export const SNAPSHOT_SCHEMA = 'dshsync/snapshot@1';
export const DSH_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const DSH_VERSION_MAX_BYTES = 64;
export const DESKTOP_PROFILE = 'desktop';
export const SOURCE_OS = Object.freeze(['darwin', 'win32', 'linux']);
export const SNAPSHOT_SOURCE_KEYS = Object.freeze(['kind', 'dshVersion', 'os', 'profile']);
export const MAX_SNAPSHOT_ITEMS = 20000;
export const MAX_SNAPSHOT_OMISSIONS = 4096;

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
