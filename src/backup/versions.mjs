import { createHash } from 'node:crypto';
import { BackupError } from './errors.mjs';

export const BACKUP_FILE_PREFIX = 'dshsync-backup-';
export const BACKUP_FILE_EXTENSION = '.dshbackup';

const VERSION_PATTERN = /^dshsync-backup-(\d{8}T\d{6}Z)-(\d{4,})-([0-9a-f]{8})\.dshbackup$/;
const DIGEST_PREFIX_PATTERN = /^[0-9a-f]{8}$/;

function pad(value, width) {
  return String(value).padStart(width, '0');
}

function validDate(value) {
  return value instanceof Date && Number.isFinite(value.getTime());
}

export function formatVersionTimestamp(date) {
  if (!validDate(date)) {
    throw new BackupError('INVALID_TIME', 'backup creation time must be a valid Date');
  }
  return [
    pad(date.getUTCFullYear(), 4),
    pad(date.getUTCMonth() + 1, 2),
    pad(date.getUTCDate(), 2),
    'T',
    pad(date.getUTCHours(), 2),
    pad(date.getUTCMinutes(), 2),
    pad(date.getUTCSeconds(), 2),
    'Z',
  ].join('');
}

export function versionFileName({ createdAt, sequence, digest8 }) {
  if (!validDate(createdAt)) {
    throw new BackupError('INVALID_TIME', 'backup creation time must be a valid Date');
  }
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new BackupError('INVALID_SEQUENCE', 'backup sequence must be a positive integer');
  }
  if (typeof digest8 !== 'string' || !DIGEST_PREFIX_PATTERN.test(digest8)) {
    throw new BackupError('INVALID_DIGEST', 'backup digest prefix must be eight lowercase hex characters');
  }
  return `${BACKUP_FILE_PREFIX}${formatVersionTimestamp(createdAt)}-${pad(sequence, 4)}-${digest8}${BACKUP_FILE_EXTENSION}`;
}

export function parseVersionId(id) {
  if (typeof id !== 'string') return null;
  const match = VERSION_PATTERN.exec(id);
  if (match === null) return null;
  const stamp = match[1];
  const createdAt = Date.UTC(
    Number(stamp.slice(0, 4)),
    Number(stamp.slice(4, 6)) - 1,
    Number(stamp.slice(6, 8)),
    Number(stamp.slice(9, 11)),
    Number(stamp.slice(11, 13)),
    Number(stamp.slice(13, 15)),
  );
  const date = new Date(createdAt);
  if (!validDate(date) || formatVersionTimestamp(date) !== stamp) return null;
  const sequence = Number(match[2]);
  if (!Number.isSafeInteger(sequence) || sequence < 1) return null;
  return {
    id,
    createdAt,
    createdAtIso: date.toISOString(),
    sequence,
    digest8: match[3],
  };
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function digestPrefix(bytes) {
  return sha256Hex(bytes).slice(0, 8);
}
