/**
 * Capture omissions and the keys they are able to obscure.
 *
 * The capture states what an omission is about and which identity it carries:
 * the canonical plugin name, the slot, the stable row id and the
 * configuration field. The sync never reconstructs that identity from a reason
 * string — an omission it does not understand hides everything.
 *
 * - a global or truncated capture hides everything;
 * - valid device-local, secret and protected exclusions hide nothing: they
 *   are not evidence that an item is missing;
 * - a file omission hides a path or an entire root;
 * - a package observation failure hides that package — matched by its exact
 *   canonical name or its exact slot — the rows and configurations of that
 *   plugin, and its membership in the bundle order;
 * - a row uncertainty hides that row — matched by the exact stable row id
 *   when the Host knows it, and by the exact plugin name only when it does
 *   not — the configurations of that row, and its membership in the enabled
 *   row order;
 * - a configuration field uncertainty hides the configurations of that plugin
 *   only; it never hides the enablement row.
 */

import { assertSafeRelativePath } from '../snapshot/canonical.mjs';

/** Whether a stated subject is one the sync understands. */
export function isKnownOmissionSubject(value) {
  return typeof value === 'string' && SUBJECTS.has(value);
}

/** What an omission is about, and therefore what it can hide. */
export const OMISSION_SUBJECT = Object.freeze({
  GLOBAL: 'global',
  NONE: 'none',
  FILE: 'file',
  PACKAGE: 'package',
  ROW: 'row',
  CONFIG: 'config',
});

const SUBJECTS = new Set(Object.values(OMISSION_SUBJECT));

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

const FILE_CATEGORIES = new Set(['skill', 'instruction']);
const OMISSION_CATEGORIES = new Set(['plugin', 'skill', 'instruction', 'global']);

const ROW_REASONS = new Set([
  'row-id-unresolved',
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

/**
 * The reasons whose path is the stable row id. `row-id-unresolved` is
 * deliberately absent: M4 puts the Host entry id there, which is not a row
 * id and must never be matched against a snapshot key.
 */
const STABLE_ROW_ID_REASONS = new Set([
  'row-name-mismatch',
  'slot-conflict',
  'row-not-managed',
  'conditional-enablement',
]);

/**
 * A plugin identity: the shape M4's `isPackageName` accepts. Only such a
 * value may appear in the public diagnostics.
 */
const PACKAGE_IDENTITY = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const PACKAGE_IDENTITY_MAX_LENGTH = 214;

/**
 * The plugin key contract of M4: `plugin-row:<encoded-id>#<plugin>` and
 * `plugin-config:<encoded-id>#<plugin>#<field>`. The plugin name ends at the
 * second delimiter, so a configuration field may itself contain `#`. This
 * mirrors the parser M4 restores with; the two must agree.
 */
export function parsePluginKey(key) {
  const configPrefix = 'plugin-config:';
  const rowPrefix = 'plugin-row:';
  if (typeof key !== 'string') return undefined;
  const decodeId = (value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return undefined;
    }
  };
  if (key.startsWith(configPrefix)) {
    const rest = key.slice(configPrefix.length);
    const first = rest.indexOf('#');
    const second = rest.indexOf('#', first + 1);
    if (first <= 0 || second <= first + 1 || second === rest.length - 1) return undefined;
    const id = decodeId(rest.slice(0, first));
    const plugin = rest.slice(first + 1, second);
    const field = rest.slice(second + 1);
    if (id === undefined || plugin.length === 0 || field.length === 0) return undefined;
    return { kind: 'config', id, plugin, field };
  }
  if (key.startsWith(rowPrefix)) {
    const rest = key.slice(rowPrefix.length);
    const separator = rest.indexOf('#');
    if (separator <= 0 || separator === rest.length - 1) return undefined;
    const id = decodeId(rest.slice(0, separator));
    const plugin = rest.slice(separator + 1);
    if (id === undefined || plugin.length === 0) return undefined;
    return { kind: 'row', id, plugin };
  }
  return undefined;
}

/** Whether a value may be shown as a plugin identity in the diagnostics. */
export function isPluginIdentity(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= PACKAGE_IDENTITY_MAX_LENGTH
    && PACKAGE_IDENTITY.test(value);
}

function baseOmission(subject, category, reason) {
  return {
    subject,
    category,
    reason,
    name: null,
    slot: null,
    rowId: null,
    field: null,
    filePath: null,
    scope: null,
    explicit: false,
  };
}

/**
 * One omission in the shape the sync matches against. The identity the
 * capture states is kept as it is; the public diagnostics are derived from it
 * and never from a Host identifier.
 */
export function normalizeOmission(record) {
  if (record === null || typeof record !== 'object') {
    return baseOmission(OMISSION_SUBJECT.GLOBAL, null, null);
  }
  const category = typeof record.category === 'string' ? record.category : null;
  const reason = typeof record.reason === 'string' ? record.reason : null;
  if ((record.category != null && typeof record.category !== 'string')
    || (category !== null && !OMISSION_CATEGORIES.has(category))
    || (category !== 'plugin' && NEVER_COVER_REASONS.has(reason))
    || (FILE_CATEGORIES.has(category) && (ROW_REASONS.has(reason) || CONFIG_REASONS.has(reason)))) {
    return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
  }

  // Explicit classification is resolved before exclusions or category
  // narrowing. Malformed, unknown and contradictory statements fail closed.
  const hasSubject = Object.hasOwn(record, 'subject');
  const hasScopeKind = Object.hasOwn(record, 'scopeKind');
  const subjectValue = hasSubject ? record.subject : null;
  const scopeKindValue = hasScopeKind ? record.scopeKind : null;
  if ((hasSubject && typeof subjectValue !== 'string') || (hasScopeKind && typeof scopeKindValue !== 'string')) {
    return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
  }
  if (hasSubject && hasScopeKind && subjectValue !== scopeKindValue) {
    return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
  }
  const stated = hasSubject ? subjectValue : (hasScopeKind ? scopeKindValue : null);
  if (stated !== null) {
    if (stated === OMISSION_SUBJECT.GLOBAL || !SUBJECTS.has(stated)) {
      return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
    }
    if (NEVER_COVER_REASONS.has(reason) !== (stated === OMISSION_SUBJECT.NONE)) {
      return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
    }
    if (category !== null && category !== 'global'
      && ((stated === OMISSION_SUBJECT.FILE && !FILE_CATEGORIES.has(category))
        || ([OMISSION_SUBJECT.PACKAGE, OMISSION_SUBJECT.ROW, OMISSION_SUBJECT.CONFIG].includes(stated)
          && category !== 'plugin'))) {
      return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
    }
    if ((ROW_REASONS.has(reason) && stated !== OMISSION_SUBJECT.ROW)
      || (CONFIG_REASONS.has(reason) && stated !== OMISSION_SUBJECT.CONFIG)) {
      return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
    }
  }

  // A global sentinel is authoritative: no narrower rule may follow it.
  if (category === 'global' || GLOBAL_REASONS.has(reason)) {
    return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
  }
  // These are never evidence that an item is missing.
  if (NEVER_COVER_REASONS.has(reason)) {
    return { ...baseOmission(OMISSION_SUBJECT.NONE, category, reason), explicit: stated !== null };
  }

  if (stated !== null) return statedOmission(record, stated, category, reason);

  // A legacy record without a stated subject: the subject follows the reason
  // and the identity comes from the scope and the path the record states.
  if (category !== null && FILE_CATEGORIES.has(category)) {
    return statedOmission(record, OMISSION_SUBJECT.FILE, category, reason);
  }
  if (ROW_REASONS.has(reason)) {
    return statedOmission(record, OMISSION_SUBJECT.ROW, category, reason);
  }
  if (CONFIG_REASONS.has(reason)) {
    return statedOmission(record, OMISSION_SUBJECT.CONFIG, category, reason);
  }
  if (category === 'plugin') {
    return statedOmission(record, OMISSION_SUBJECT.PACKAGE, category, reason);
  }
  return baseOmission(OMISSION_SUBJECT.GLOBAL, category, reason);
}

function safeRelativePath(value) {
  try {
    return assertSafeRelativePath(value);
  } catch {
    return null;
  }
}

function fileOmissionPath(record) {
  const path = record.path;
  const filePath = record.filePath;
  if (path != null && filePath != null && path !== filePath) return null;
  const candidate = filePath ?? path;
  if (candidate === '$') return null;
  return safeRelativePath(candidate);
}

/**
 * One omission with the identity the record states. Only a valid plugin
 * identity may stand in for the name: a Host identifier that is not one is
 * dropped instead of published.
 */
function statedOmission(record, subject, category, reason) {
  // Only a valid plugin identity may stand in for the name: a Host
  // identifier that is not one is dropped instead of published.
  const name = isPluginIdentity(record.scope)
    ? record.scope
    : (isPluginIdentity(record.name) ? record.name : null);
  const slot = isPluginIdentity(record.slot) ? record.slot : null;
  const path = typeof record.path === 'string' && record.path.length > 0 ? record.path : null;
  const statedRowId = typeof record.rowId === 'string' && record.rowId.length > 0 ? record.rowId : null;
  const statedField = typeof record.field === 'string' && record.field.length > 0 ? record.field : null;
  // The path is the stable row id only for the reasons whose path M4 fills
  // with it; `row-id-unresolved` carries a Host entry id there instead.
  const rowId = subject === OMISSION_SUBJECT.ROW
    ? (statedRowId ?? (path !== null && reason !== null && STABLE_ROW_ID_REASONS.has(reason) ? path : null))
    : null;
  const field = subject === OMISSION_SUBJECT.CONFIG ? (statedField ?? path) : null;
  return {
    subject,
    category,
    reason,
    name,
    slot,
    rowId,
    field,
    filePath: subject === OMISSION_SUBJECT.FILE ? fileOmissionPath(record) : null,
    scope: subject === OMISSION_SUBJECT.FILE && typeof record.scope === 'string' ? record.scope : null,
    explicit: typeof record.subject === 'string' || typeof record.scopeKind === 'string',
  };
}

/**
 * The identity of the coverage an omission carries. Two omissions with the
 * same identity hide the same keys, so only one of them has to be kept.
 */
export function coverageKey(omission) {
  switch (omission.subject) {
    case OMISSION_SUBJECT.GLOBAL:
      return `global ${omission.reason ?? ''}`;
    case OMISSION_SUBJECT.NONE:
      return `none ${omission.name ?? ''} ${omission.rowId ?? ''} ${omission.reason ?? ''}`;
    case OMISSION_SUBJECT.FILE:
      return JSON.stringify([OMISSION_SUBJECT.FILE, omission.category, omission.scope, omission.filePath]);
    case OMISSION_SUBJECT.PACKAGE:
      return `package ${omission.name ?? ''} ${omission.slot ?? ''}`;
    case OMISSION_SUBJECT.ROW:
      return `row ${omission.name ?? ''} ${omission.rowId ?? ''}`;
    case OMISSION_SUBJECT.CONFIG:
      return `config ${omission.name ?? ''} ${omission.field ?? ''}`;
    default:
      return `unknown ${omission.reason ?? ''}`;
  }
}

/**
 * Normalize capture omissions and carry every coverage exactly once. A global
 * sentinel is never merged away, distinct row ids and configuration fields
 * stay distinct, and an explicitly stated record wins over the legacy record
 * that describes the same coverage.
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

/** The plugin identity a public diagnostic may show, or null. */
export function publicScope(omission) {
  if (omission === null || typeof omission !== 'object') return null;
  if (omission.subject === OMISSION_SUBJECT.FILE) {
    return typeof omission.scope === 'string' && omission.scope !== '$' ? omission.scope : null;
  }
  if (isPluginIdentity(omission.name)) return omission.name;
  if (isPluginIdentity(omission.slot)) return omission.slot;
  return null;
}

/**
 * True when the local capture holds the very same item: the same key with the
 * same fingerprint. An observation is verified exactly when capture could
 * read it, whatever an omission says about its siblings.
 */
function verified(item, local) {
  if (!(local instanceof Map)) return false;
  const present = local.get(item?.key);
  return present !== undefined && present?.fingerprint === item?.fingerprint;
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

/**
 * The members of an order the omission can be about: the row id it names, a
 * member whose companion row carries the exact plugin name, or — for the
 * bundle order — the slot or canonical name of the package that failed.
 */
function attributableMembers(omission, item, items) {
  const members = Array.isArray(item.value) ? item.value : [];
  if (omission.subject === OMISSION_SUBJECT.PACKAGE) {
    const { name, slot } = omission;
    return members.filter((member) => {
      if (name === null && slot === null) return true;
      if (name !== null && member === name) return true;
      if (slot !== null && member === slot) return true;
      const packaged = items.find((entry) => entry?.key === `plugin:${member}`);
      if (packaged === undefined) return false;
      return (name !== null && packaged.value?.name === name)
        || (slot !== null && packaged.value?.slot === slot);
    });
  }
  if (omission.rowId !== null) return members.filter((member) => member === omission.rowId);
  if (omission.name === null) return members;
  return members.filter((member) => items.some((entry) => {
    const parsed = parsePluginKey(entry?.key);
    return parsed !== undefined && parsed.kind === 'row' && parsed.id === member && parsed.plugin === omission.name;
  }));
}

/**
 * An order is uncertain only when a member the omission is about is missing
 * from the order the capture read: a member the local order still holds kept
 * its place.
 */
function orderThreatened(omission, item, items, local) {
  const present = local instanceof Map ? local.get(item?.key) : undefined;
  const kept = new Set(Array.isArray(present?.value) ? present.value : []);
  return attributableMembers(omission, item, items).some((member) => !kept.has(member));
}

function packageCovers(omission, item, items, local) {
  const key = typeof item?.key === 'string' ? item.key : '';
  if (item?.kind === 'order' && key === 'order:bundles') return orderThreatened(omission, item, items, local);
  if (verified(item, local)) return false;
  const name = omission.name;
  const slot = omission.slot;
  // The capture could not identify the failed slot: fail closed.
  if (name === null && slot === null) return true;
  if (item?.kind === 'plugin' && key.startsWith('plugin:')) {
    if (name !== null && item.value?.name === name) return true;
    if (slot !== null && item.value?.slot === slot) return true;
    return false;
  }
  if (item?.kind === 'setting') {
    const parsed = parsePluginKey(key);
    if (parsed === undefined) return false;
    return name !== null && parsed.plugin === name;
  }
  return false;
}

function rowCovers(omission, item, items, local) {
  const key = typeof item?.key === 'string' ? item.key : '';
  if (item?.kind === 'order' && key === 'order:rows') return orderThreatened(omission, item, items, local);
  if (item?.kind === 'setting') {
    const parsed = parsePluginKey(key);
    if (parsed === undefined) return false;
    // A conflicted stable id cannot be represented, so its row stays
    // threatened even if a copy exists; without an id the exact plugin name
    // applies, and a row the capture read is observed.
    if (omission.rowId !== null) return parsed.id === omission.rowId;
    if (verified(item, local)) return false;
    if (omission.name === null) return true;
    return parsed.plugin === omission.name;
  }
  return false;
}

function configCovers(omission, item) {
  if (item?.kind !== 'setting') return false;
  const parsed = parsePluginKey(typeof item?.key === 'string' ? item.key : '');
  if (parsed === undefined || parsed.kind !== 'config') return false;
  if (omission.name === null) return true;
  return parsed.plugin === omission.name;
}

/**
 * Whether a normalized omission can hide the given item.
 *
 * Uncertain coverage is a predicate on the observed local inventory: an
 * omission threatens an item only when it is in the omission's scope **and**
 * the local capture does not already hold the identical item. A row or
 * configuration the capture read is observed, and an enabled order whose
 * members are all present locally kept its membership. What the capture does
 * not hold stays threatened: an absent row or configuration, a lost order
 * member, and a stable-ID conflict the capture could not represent.
 */
export function omissionCovers(omission, item, items = [], local = new Map()) {
  if (omission === null || typeof omission !== 'object') return true;
  switch (omission.subject) {
    case OMISSION_SUBJECT.GLOBAL:
      return true;
    case OMISSION_SUBJECT.NONE:
      return false;
    case OMISSION_SUBJECT.FILE:
      return fileCovers(omission, item) && !verified(item, local);
    case OMISSION_SUBJECT.PACKAGE:
      return packageCovers(omission, item, items, local);
    case OMISSION_SUBJECT.ROW:
      return rowCovers(omission, item, items, local);
    case OMISSION_SUBJECT.CONFIG:
      return configCovers(omission, item) && !verified(item, local);
    default:
      return true;
  }
}

const SAFE_SCOPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_SERIALIZED_TEXT = 256;
const MAX_SERIALIZED_PATH = 1024;

/** A relative omission path: no absolute form, no URI, no traversal. */
function serializablePath(omission) {
  const candidate = omission.filePath ?? omission.rowId ?? omission.field;
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > MAX_SERIALIZED_PATH) {
    return null;
  }
  return safeRelativePath(candidate);
}

/** A serializable identity: a root name, a valid plugin identity or `$`. */
function serializableScope(omission) {
  if (omission.subject === OMISSION_SUBJECT.FILE) {
    return typeof omission.scope === 'string' && SAFE_SCOPE.test(omission.scope) ? omission.scope : null;
  }
  if (omission.category === 'global') return '$';
  if (isPluginIdentity(omission.name)) return omission.name;
  if (isPluginIdentity(omission.slot)) return omission.slot;
  return null;
}

/**
 * The one archive-safe projection of an omission. The serialized format is
 * fixed — category, scope, path, reason — and it never carries the internal
 * subject/slot identity or a Host identifier: an unknown category, an invalid
 * identity, an absolute or URI path are dropped instead of published.
 */
export function archiveOmission(record) {
  const omission = normalizeOmission(record);
  if (omission.reason === 'work-limit') return { category: 'global', scope: '$', reason: omission.reason };
  const category = omission.category;
  if (typeof category !== 'string' || !OMISSION_CATEGORIES.has(category)) return null;
  const reason = typeof omission.reason === 'string' ? omission.reason : null;
  if (reason === null || reason.length === 0 || reason.length > MAX_SERIALIZED_TEXT) return null;
  const scope = serializableScope(omission);
  if (scope === null) return null;
  const result = { category, scope, reason };
  const path = serializablePath(omission);
  if (path !== null) result.path = path;
  return result;
}

/** The archive-safe projection of a list of omissions. */
export function archiveOmissions(records) {
  return (Array.isArray(records) ? records : [])
    .map((record) => archiveOmission(record))
    .filter((entry) => entry !== null);
}
