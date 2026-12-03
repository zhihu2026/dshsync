import { itemCategory } from '../plan/canonical.mjs';
import { itemFingerprint } from '../snapshot/canonical.mjs';

export function projectEmptyPluginOrders({ localItems, targetItems, categories }) {
  if (targetItems === null || !categories?.includes('plugin')
    || targetItems.some(item => itemCategory(item) === 'plugin')) return targetItems;

  const localKeys = new Set(localItems.map(item => item.key));
  const orders = localItems.filter(item => item.kind === 'order' && (item.key === 'order:bundles' || item.key === 'order:rows'));
  const projected = orders.map(({ key, kind, value: current }) => {
    const value = key === 'order:bundles' ? (current ?? []).filter(slot => !localKeys.has(`plugin:${slot}`)) : [];
    return { key, kind, category: 'plugin', value, fingerprint: itemFingerprint(kind, value) };
  });
  return [...targetItems, ...projected];
}
