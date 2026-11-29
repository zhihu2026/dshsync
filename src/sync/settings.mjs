import { SyncError } from './errors.mjs';

export const SYNC_MODES = Object.freeze(['bidirectional', 'follow-server']);
export const SYNC_CATEGORIES = Object.freeze(['plugin', 'instruction', 'skill']);
export const AUTO_SYNC_INTERVALS = Object.freeze([0, 3, 15, 30, 60]);

export const DEFAULT_SETTINGS = Object.freeze({
  mode: 'follow-server',
  follow: true,
  intervalMinutes: 3,
  categories: SYNC_CATEGORIES,
});

function invalid(message) {
  throw new SyncError('invalid-settings', message);
}

export function normalizeCategories(categories) {
  if (categories === undefined || categories === null) return [...SYNC_CATEGORIES];
  if (!Array.isArray(categories)) invalid('categories must be an array');
  const seen = new Set();
  for (const category of categories) {
    if (typeof category !== 'string' || !SYNC_CATEGORIES.includes(category)) {
      invalid(`unsupported sync category: ${String(category)}`);
    }
    if (seen.has(category)) invalid(`duplicate sync category: ${category}`);
    seen.add(category);
  }
  return [...seen].sort();
}

export function normalizeMode(mode) {
  if (mode === undefined || mode === null) return DEFAULT_SETTINGS.mode;
  if (!SYNC_MODES.includes(mode)) invalid(`unsupported sync mode: ${String(mode)}`);
  return mode;
}

export function normalizeInterval(minutes) {
  if (minutes === undefined || minutes === null) return DEFAULT_SETTINGS.intervalMinutes;
  if (!Number.isInteger(minutes) || !AUTO_SYNC_INTERVALS.includes(minutes)) {
    invalid(`auto sync interval must be one of ${AUTO_SYNC_INTERVALS.join(', ')}`);
  }
  return minutes;
}

export function normalizeSettings(input = {}) {
  const base = { ...DEFAULT_SETTINGS, categories: [...DEFAULT_SETTINGS.categories] };
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return base;
  }
  return {
    mode: normalizeMode(input.mode ?? base.mode),
    follow: input.follow === undefined ? base.follow : Boolean(input.follow),
    intervalMinutes: normalizeInterval(input.intervalMinutes ?? base.intervalMinutes),
    categories: normalizeCategories(input.categories ?? base.categories),
  };
}

export function applySettingsPatch(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    invalid('settings patch must be an object');
  }
  const known = ['mode', 'follow', 'intervalMinutes', 'categories'];
  for (const key of Object.keys(patch)) {
    if (!known.includes(key)) invalid(`unknown settings field: ${key}`);
  }
  const merged = { ...normalizeSettings(base), ...patch };
  return normalizeSettings(merged);
}
