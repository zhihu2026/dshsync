import { SnapshotError } from './canonical.mjs';

const PLUGIN_SETTING_PREFIXES = ['plugin-config:', 'plugin-row:'];
const PLUGIN_ORDER_KEYS = new Set(['order:bundles', 'order:rows']);

/** Canonical category for a recognized M4 item, or undefined for an unknown shape. */
export function itemCategory(item) {
  const key = item?.key;
  if (typeof key !== 'string') return undefined;
  if (item.kind === 'plugin' && key.startsWith('plugin:')) return 'plugin';
  if (item.kind === 'setting' && PLUGIN_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'plugin';
  if (item.kind === 'order' && PLUGIN_ORDER_KEYS.has(key)) return 'plugin';
  if (item.kind === 'file' && key.startsWith('file:instruction/')) return 'instruction';
  if (item.kind === 'file' && key.startsWith('file:skill/')) return 'skill';
  return undefined;
}

/** Enforce kind/key/category ownership so a disabled category cannot execute another effect. */
export function assertItemCategory(item) {
  const expected = itemCategory(item);
  if (expected === undefined) {
    throw new SnapshotError('INVALID_ITEM', `unknown snapshot item kind/key: ${String(item?.key)}`);
  }
  if (item.category !== expected) {
    throw new SnapshotError(
      'CATEGORY_MISMATCH',
      `item ${item.key} kind ${item.kind} requires category ${expected}`,
    );
  }
  return expected;
}
