export const sameVersions = { local: '0.2.2-rc.5', remote: '0.2.2-rc.5' };

export function setting(key, value, extra = {}) {
  return { key, kind: 'setting', value, ...extra };
}

export function fileItem(key, fingerprint, ref, extra = {}) {
  return { key, kind: 'file', fingerprint, ref, ...extra };
}

export function orderItem(key, value, extra = {}) {
  return { key, kind: 'order', value: [...value], ...extra };
}

export function byKey(plan, key) {
  return plan.items.find((entry) => entry.key === key);
}

export function sorted(items) {
  return [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function applyPlanLocally(plan, local) {
  const map = new Map(local.map((item) => [item.key, item]));
  for (const entry of plan.items) {
    if (entry.action === 'pull') map.set(entry.key, entry.item);
    else if (entry.action === 'delete-local' || entry.action === 'delete-both') map.delete(entry.key);
  }
  return sorted([...map.values()]);
}

export function applyUndoActions(undo, current) {
  const map = new Map(current.map((item) => [item.key, item]));
  for (const action of undo.actions) {
    if (action.action === 'restore') map.set(action.key, action.item);
    else if (action.action === 'delete') map.delete(action.key);
  }
  return sorted([...map.values()]);
}

export function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}
