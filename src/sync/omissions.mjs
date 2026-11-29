/**
 * Capture omissions and the keys they are able to obscure.
 *
 * A row uncertainty — a contribution row whose id the Host could not resolve,
 * a row whose name disagrees with the trusted metadata, a row or a config
 * field that could not be represented — describes one plugin's rows and
 * configurations. It never describes the package: the capture observes the
 * package on its own (name, slot, version, source, content fingerprint).
 *
 * Every other omission keeps the broad coverage the sync has always had: an
 * omission that may cover an existing key blocks the whole sync, and an
 * unknown or global omission blocks everything.
 */

export const ROW_SCOPED_OMISSION_REASONS = Object.freeze([
  'row-id-unresolved',
  'row-name-mismatch',
  'row-not-managed',
  'row-excluded',
  'conditional-enablement',
  'slot-conflict',
  'unrepresentable-field',
  'invalid-config',
  'dynamic-value',
  'unknown-field',
  'invalid-value',
  'nonportable-field',
]);

const ROW_REASONS = new Set(ROW_SCOPED_OMISSION_REASONS);

/**
 * The plugin a row or config key belongs to, or null for every other key.
 * `plugin-row:<id>#<plugin>` and `plugin-config:<id>#<plugin>#<field>`.
 */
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

/** True when the omission describes row-level uncertainty for one plugin. */
export function isRowScopedOmission(omission) {
  if (omission === null || typeof omission !== 'object') return false;
  if (omission.scopeKind !== undefined) return omission.scopeKind === 'row';
  return ROW_REASONS.has(omission.reason);
}

/** The plugin a row omission is about, or null when it names none. */
export function rowOmissionScope(omission) {
  if (typeof omission?.scope === 'string' && omission.scope.length > 0) return omission.scope;
  if (typeof omission?.name === 'string' && omission.name.length > 0) return omission.name;
  return null;
}

/** The identity of one row coverage, so the same uncertainty is carried once. */
export function rowCoverageKey(omission) {
  const scope = rowOmissionScope(omission) ?? '$';
  const reason = typeof omission?.reason === 'string' ? omission.reason : '';
  return JSON.stringify([scope, reason]);
}

/**
 * Merge capture omission lists, carrying each row coverage exactly once. The
 * same row uncertainty reaches the boundary from the capture and from the
 * Host facts; both describe the same rows.
 */
export function mergeOmissions(...lists) {
  const merged = [];
  const carried = new Set();
  for (const list of lists) {
    for (const omission of Array.isArray(list) ? list : []) {
      if (!isRowScopedOmission(omission)) {
        merged.push(omission);
        continue;
      }
      const key = rowCoverageKey(omission);
      if (carried.has(key)) continue;
      carried.add(key);
      merged.push(omission);
    }
  }
  return merged;
}
