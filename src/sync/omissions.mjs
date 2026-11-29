/**
 * Capture omissions and the keys they are able to obscure.
 *
 * An omission says that one observation is missing. What it can hide depends
 * on what the missing observation was:
 *
 * - a global or truncated capture hides everything;
 * - a device-local, secret or protected field hides nothing: it is not
 *   evidence that an item is missing;
 * - a file omission hides files under one root;
 * - a package observation failure hides that package — matched by its exact
 *   canonical name or its exact slot — the rows and configurations of that
 *   plugin, and its membership in the bundle order;
 * - a row uncertainty hides that row's membership and enablement — matched by
 *   the exact stable row id when the Host knows it, otherwise by the exact
 *   plugin name — the configurations of that row, and its membership in the
 *   enabled row order;
 * - a configuration field uncertainty hides the configurations of that plugin
 *   only; it never hides the enablement row.
 *
 * Anything the sync does not recognize fails closed and hides everything.
 */

/** What an omission is about, and therefore what it can hide. */
export const OMISSION_SUBJECT = Object.freeze({
  GLOBAL: 'global',
  NONE: 'none',
  FILE: 'file',
  PACKAGE: 'package',
  ROW: 'row',
  CONFIG: 'config',
});

const GLOBAL_REASONS = new Set(['omissions-truncated', 'work-limit', 'private-boundary-unavailable']);

const NEVER_COVER_REASONS = new Set([
  'device-local-field',
  'secret-field',
  'protected-field',
  'device-local-row',
  'row-excluded',
  'built-in-not-portable',
  'self-package',
]);

const ROW_REASONS = new Set([
  'row-id-unresolved',
  'row-name-mismatch',
  'slot-conflict',
  'row-not-managed',
  'conditional-enablement',
]);

/**
 * The row reasons whose path is the stable row id. `row-id-unresolved` is
 * deliberately absent: M4 puts the Host entry id there, which is not a row id
 * and must never be matched against a snapshot key.
 */
const STABLE_ROW_ID_REASONS = new Set([
  'row-name-mismatch',
  'slot-conflict',
  'row-not-managed',
  'conditional-enablement',
]);

const CONFIG_REASONS = new Set([
  'invalid-config',
  'dynamic-value',
  'unknown-field',
  'invalid-value',
  'nonportable-field',
  'unrepresentable-field',
]);

const FILE_CATEGORIES = new Set(['skill', 'instruction']);

/** The plugin a row or config key belongs to, or null for every other key. */
export function rowPluginName(key) {
  if (typeof key !== 'string') return null;
  if (key.startsWith('plugin-row:')) {
    const rest = key.slice('plugin-row:'.length);
    const separator = rest.indexOf('#');
    if (separator <= 0 || separator === rest.length - 1) return null;
    return rest.slice(separator + 1);
  }
  if (key.startsWith('plugin-config:')) {
    const rest = key.slice('plugin-config:'.length);
    const first = rest.indexOf('#');
    if (first <= 0) return null;
    const last = rest.lastIndexOf('#');
    return last > first ? rest.slice(first + 1, last) : rest.slice(first + 1);
  }
  return null;
}

/** The stable row id a row or config key carries, decoded. */
export function rowItemId(key) {
  if (typeof key !== 'string') return null;
  const prefix = key.startsWith('plugin-row:')
    ? 'plugin-row:'
    : key.startsWith('plugin-config:')
      ? 'plugin-config:'
      : null;
  if (prefix === null) return null;
  const rest = key.slice(prefix.length);
  const separator = rest.indexOf('#');
  if (separator <= 0) return null;
  try {
    return decodeURIComponent(rest.slice(0, separator));
  } catch {
    return null;
  }
}

function explicitSubject(record) {
  const kind = record?.scopeKind ?? record?.subject;
  if (typeof kind !== 'string') return null;
  if (kind === 'row') return OMISSION_SUBJECT.ROW;
  if (kind === 'config') return OMISSION_SUBJECT.CONFIG;
  if (kind === 'package') return OMISSION_SUBJECT.PACKAGE;
  if (kind === 'file') return OMISSION_SUBJECT.FILE;
  if (kind === 'global') return OMISSION_SUBJECT.GLOBAL;
  if (kind === 'none') return OMISSION_SUBJECT.NONE;
  return null;
}

function classify({ category, reason, explicit }) {
  if (explicit !== null) return explicit;
  if (category === 'global' || GLOBAL_REASONS.has(reason)) return OMISSION_SUBJECT.GLOBAL;
  if (NEVER_COVER_REASONS.has(reason)) return OMISSION_SUBJECT.NONE;
  if (category !== null && FILE_CATEGORIES.has(category)) return OMISSION_SUBJECT.FILE;
  if (ROW_REASONS.has(reason)) return OMISSION_SUBJECT.ROW;
  if (CONFIG_REASONS.has(reason)) return OMISSION_SUBJECT.CONFIG;
  if (category === 'plugin') return OMISSION_SUBJECT.PACKAGE;
  return OMISSION_SUBJECT.GLOBAL;
}

/**
 * One omission in the shape the sync matches against. Host identifiers that
 * the sync cannot vouch for never enter this record: the public diagnostics
 * are built from it.
 */
export function normalizeOmission(record) {
  if (record === null || typeof record !== 'object') {
    return {
      category: null,
      scope: null,
      reason: null,
      subject: OMISSION_SUBJECT.GLOBAL,
      filePath: null,
      rowId: null,
      field: null,
      explicit: false,
    };
  }
  if (typeof record.subject === 'string') {
    return {
      category: typeof record.category === 'string' ? record.category : null,
      scope: typeof record.scope === 'string' ? record.scope : null,
      reason: typeof record.reason === 'string' ? record.reason : null,
      subject: record.subject,
      filePath: typeof record.filePath === 'string' ? record.filePath : null,
      rowId: typeof record.rowId === 'string' ? record.rowId : null,
      field: typeof record.field === 'string' ? record.field : null,
      explicit: true,
    };
  }
  const reason = typeof record.reason === 'string' ? record.reason : null;
  const category = typeof record.category === 'string' ? record.category : null;
  const scope = typeof record.scope === 'string' && record.scope.length > 0
    ? record.scope
    : typeof record.name === 'string' && record.name.length > 0
      ? record.name
      : null;
  const path = typeof record.path === 'string' && record.path.length > 0 ? record.path : null;
  const explicit = explicitSubject(record);
  const subject = classify({ category, reason, explicit });
  const rowId = typeof record.rowId === 'string' && record.rowId.length > 0
    ? record.rowId
    : subject === OMISSION_SUBJECT.ROW && reason !== null && STABLE_ROW_ID_REASONS.has(reason)
      ? path
      : null;
  return {
    category,
    scope,
    reason,
    subject,
    filePath: subject === OMISSION_SUBJECT.FILE ? path : null,
    rowId,
    field: subject === OMISSION_SUBJECT.CONFIG
      ? (typeof record.field === 'string' && record.field.length > 0 ? record.field : path)
      : null,
    explicit: explicit !== null,
  };
}

/**
 * The identity of the coverage an omission carries. Two omissions with the
 * same identity hide the same keys, so only one of them has to be kept.
 */
export function coverageKey(omission) {
  const scope = omission.scope ?? '';
  switch (omission.subject) {
    case OMISSION_SUBJECT.GLOBAL:
      return `global\u0000${omission.reason ?? ''}`;
    case OMISSION_SUBJECT.NONE:
      return `none\u0000${scope}\u0000${omission.reason ?? ''}`;
    case OMISSION_SUBJECT.FILE:
      return `file\u0000${scope}\u0000${omission.filePath ?? ''}`;
    case OMISSION_SUBJECT.PACKAGE:
      return `package\u0000${scope}`;
    case OMISSION_SUBJECT.ROW:
      return `row\u0000${scope}\u0000${omission.rowId ?? ''}`;
    case OMISSION_SUBJECT.CONFIG:
      return `config\u0000${scope}\u0000${omission.field ?? ''}`;
    default:
      return `unknown\u0000${omission.reason ?? ''}`;
  }
}

/**
 * Normalize capture omissions and carry every coverage exactly once. A global
 * sentinel is never merged away, distinct row ids and configuration fields
 * stay distinct, and an explicitly classified record wins over the legacy
 * record that describes the same coverage.
 */
export function normalizeOmissions(records) {
  const merged = [];
  const index = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const omission = normalizeOmission(record);
    const key = coverageKey(omission);
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, merged.length);
      merged.push(omission);
      continue;
    }
    if (omission.explicit && !merged[at].explicit) merged[at] = omission;
  }
  return merged;
}

function fileCovers(omission, item) {
  if (item?.kind !== 'file') return false;
  const root = item.value?.root;
  const path = item.value?.path;
  if (typeof omission.scope === 'string' && omission.scope !== '$' && omission.scope !== root) return false;
  if (typeof omission.filePath === 'string' && omission.filePath.length > 0) {
    return path === omission.filePath || (typeof path === 'string' && path.startsWith(`${omission.filePath}/`));
  }
  return omission.scope === root || omission.scope === '$' || omission.scope === null;
}

function packageCovers(omission, item, items) {
  const scope = omission.scope;
  if (scope === null || scope === '$') return true;
  const key = typeof item?.key === 'string' ? item.key : '';
  if (item?.kind === 'plugin' && key.startsWith('plugin:')) {
    return item.value?.name === scope || item.value?.slot === scope;
  }
  if (item?.kind === 'order' && key === 'order:bundles') {
    const members = Array.isArray(item.value) ? item.value : [];
    return members.some((member) => {
      if (member === scope) return true;
      const packaged = items.find((entry) => entry?.key === `plugin:${member}`);
      return packaged?.value?.name === scope;
    });
  }
  if (item?.kind === 'setting' && (key.startsWith('plugin-row:') || key.startsWith('plugin-config:'))) {
    return rowPluginName(key) === scope;
  }
  return false;
}

function rowCovers(omission, item) {
  const key = typeof item?.key === 'string' ? item.key : '';
  const scope = omission.scope;
  const known = scope !== null && scope !== '$';
  if (item?.kind === 'setting' && (key.startsWith('plugin-row:') || key.startsWith('plugin-config:'))) {
    if (omission.rowId !== null && rowItemId(key) === omission.rowId) return true;
    if (known && rowPluginName(key) === scope) return true;
    return omission.rowId === null && !known;
  }
  if (item?.kind === 'order' && key === 'order:rows') {
    if (omission.rowId === null) return false;
    const members = Array.isArray(item.value) ? item.value : [];
    return members.includes(omission.rowId);
  }
  return false;
}

function configCovers(omission, item) {
  const key = typeof item?.key === 'string' ? item.key : '';
  if (item?.kind !== 'setting' || !key.startsWith('plugin-config:')) return false;
  const scope = omission.scope;
  if (scope === null || scope === '$') return true;
  return rowPluginName(key) === scope;
}

/** Whether a normalized omission can hide the given item. */
export function omissionCovers(omission, item, items = []) {
  if (omission === null || typeof omission !== 'object') return true;
  switch (omission.subject) {
    case OMISSION_SUBJECT.GLOBAL:
      return true;
    case OMISSION_SUBJECT.NONE:
      return false;
    case OMISSION_SUBJECT.FILE:
      return fileCovers(omission, item);
    case OMISSION_SUBJECT.PACKAGE:
      return packageCovers(omission, item, items);
    case OMISSION_SUBJECT.ROW:
      return rowCovers(omission, item);
    case OMISSION_SUBJECT.CONFIG:
      return configCovers(omission, item);
    default:
      return true;
  }
}
