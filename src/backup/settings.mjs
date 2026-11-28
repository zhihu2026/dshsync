import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { publishFileExclusive, replaceFileDurable } from './atomic.mjs';
import { BackupError } from './errors.mjs';

export const BACKUP_SETTINGS_SCHEMA = 'dshsync/backup-settings@1';
export const BACKUP_SETTINGS_FILE = 'backup-settings.json';

export const BACKUP_FREQUENCIES = Object.freeze(['off', '1h', '6h', '1d', '1w']);
export const BACKUP_RETENTION_OPTIONS = Object.freeze([3, 7, 14, 30]);

const INTERVALS = Object.freeze({
  off: null,
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000,
});

const DEFAULT_RETAIN = 7;
const SETTINGS_KEYS = new Set(['enabled', 'frequency', 'retain']);

export const DEFAULT_BACKUP_SETTINGS = Object.freeze({
  enabled: false,
  frequency: 'off',
  retain: DEFAULT_RETAIN,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeFrequency(value) {
  if (value === 0) return 'off';
  if (typeof value === 'string' && BACKUP_FREQUENCIES.includes(value)) return value;
  throw new BackupError(
    'INVALID_FREQUENCY',
    `backup frequency must be one of ${BACKUP_FREQUENCIES.join(', ')} (0 means off)`,
    { frequency: value },
  );
}

export function validateBackupSettings(value = undefined) {
  if (value === undefined) return DEFAULT_BACKUP_SETTINGS;
  if (!isPlainObject(value)) {
    throw new BackupError('INVALID_SETTINGS', 'backup settings must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!SETTINGS_KEYS.has(key)) {
      throw new BackupError('INVALID_SETTINGS', `unsupported backup setting: ${key}`);
    }
  }
  const has = (key) => Object.prototype.hasOwnProperty.call(value, key);
  const enabled = has('enabled') ? value.enabled : false;
  if (typeof enabled !== 'boolean') {
    throw new BackupError('INVALID_SETTINGS', 'backup enabled must be a boolean');
  }
  const frequency = normalizeFrequency(has('frequency') ? value.frequency : 'off');
  const retain = has('retain') ? value.retain : DEFAULT_RETAIN;
  if (!BACKUP_RETENTION_OPTIONS.includes(retain)) {
    throw new BackupError(
      'INVALID_RETENTION',
      `backup retention must be one of ${BACKUP_RETENTION_OPTIONS.join(', ')}`,
      { retain },
    );
  }
  return Object.freeze({ enabled, frequency, retain });
}

export function settingsEqual(left, right) {
  return left.enabled === right.enabled
    && left.frequency === right.frequency
    && left.retain === right.retain;
}

export function backupIntervalMs(frequency) {
  return INTERVALS[normalizeFrequency(frequency)];
}

export function normalizeTime(value, name) {
  let milliseconds;
  if (value instanceof Date) {
    milliseconds = value.getTime();
  } else if (typeof value === 'number') {
    milliseconds = value;
  } else {
    milliseconds = Number.NaN;
  }
  if (!Number.isFinite(milliseconds)) {
    throw new BackupError('INVALID_TIME', `${name} must be a valid Date or finite epoch milliseconds`);
  }
  return milliseconds;
}

/**
 * Pure cadence seam. With no prior valid version the next tick is due
 * immediately; with a prior manual or automatic version it is due one whole
 * interval after that version. Nothing here reads a clock or schedules work.
 */
export function planBackupSchedule({ settings, now, lastBackupAt = null } = {}) {
  const current = validateBackupSettings(settings);
  const nowMs = normalizeTime(now, 'now');
  const lastMs = lastBackupAt === null || lastBackupAt === undefined
    ? null
    : normalizeTime(lastBackupAt, 'lastBackupAt');
  const intervalMs = INTERVALS[current.frequency];

  if (!current.enabled) {
    return {
      enabled: false,
      frequency: current.frequency,
      intervalMs,
      due: false,
      nextDueAt: null,
      lastBackupAt: lastMs,
      reason: 'disabled',
    };
  }
  if (intervalMs === null) {
    return {
      enabled: true,
      frequency: current.frequency,
      intervalMs,
      due: false,
      nextDueAt: null,
      lastBackupAt: lastMs,
      reason: 'frequency-off',
    };
  }
  if (lastMs === null) {
    return {
      enabled: true,
      frequency: current.frequency,
      intervalMs,
      due: true,
      nextDueAt: nowMs + intervalMs,
      lastBackupAt: null,
      reason: 'due',
    };
  }
  const due = nowMs >= lastMs + intervalMs;
  return {
    enabled: true,
    frequency: current.frequency,
    intervalMs,
    due,
    nextDueAt: lastMs + intervalMs,
    lastBackupAt: lastMs,
    reason: due ? 'due' : 'not-due',
  };
}

/**
 * Settings ownership is part of the folder contract: a foreign or malformed
 * `backup-settings.json` is never adopted and never overwritten. The file must
 * be a verified regular file (no symlink) with exactly `schema` + `settings`.
 */
export async function loadBackupSettings(directory) {
  const path = join(directory, BACKUP_SETTINGS_FILE);
  let handle;
  let text;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === 'ENOENT') return { found: false, settings: DEFAULT_BACKUP_SETTINGS };
    throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings could not be read safely', {
      cause: error?.code,
    });
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings must be a regular file');
    }
    text = await handle.readFile({ encoding: 'utf8' });
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings could not be read safely', {
      cause: error?.code,
    });
  } finally {
    await handle.close();
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings are not valid JSON');
  }
  const keys = isPlainObject(raw) ? Object.keys(raw) : [];
  if (keys.length !== 2 || !keys.includes('schema') || !keys.includes('settings')) {
    throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings file shape is not owned by this service');
  }
  if (raw.schema !== BACKUP_SETTINGS_SCHEMA) {
    throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings schema is not owned by this service');
  }
  if (!isPlainObject(raw.settings)) {
    throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings payload is missing');
  }
  const settingKeys = Object.keys(raw.settings);
  if (settingKeys.length !== SETTINGS_KEYS.size
    || settingKeys.some((key) => !SETTINGS_KEYS.has(key))) {
    throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings payload is incomplete or not owned');
  }
  try {
    return { found: true, settings: validateBackupSettings(raw.settings) };
  } catch (error) {
    throw new BackupError('INVALID_SETTINGS_FILE', `backup settings are invalid: ${error.message}`, {
      cause: error.code,
    });
  }
}

export async function readBackupSettings(directory) {
  return (await loadBackupSettings(directory)).settings;
}

export async function writeBackupSettings(directory, settings) {
  const validated = validateBackupSettings(settings);
  const path = join(directory, BACKUP_SETTINGS_FILE);
  const body = Buffer.from(
    `${JSON.stringify({ schema: BACKUP_SETTINGS_SCHEMA, settings: validated }, null, 2)}\n`,
    'utf8',
  );
  const state = await loadBackupSettings(directory);
  if (!state.found) {
    try {
      await publishFileExclusive(path, body, { mode: 0o600 });
      return validated;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const raced = await loadBackupSettings(directory);
      if (!raced.found) {
        throw new BackupError('INVALID_SETTINGS_FILE', 'backup settings ownership could not be established');
      }
    }
  }
  await replaceFileDurable(path, body, { mode: 0o600 });
  return validated;
}
