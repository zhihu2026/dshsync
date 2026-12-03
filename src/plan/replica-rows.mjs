import { itemFingerprint } from '../snapshot/canonical.mjs';
import { isPluginIdentity, parsePluginKey } from '../sync/omissions.mjs';

const CAPTURED_ROW_SLOT = Symbol.for('dshsync.captured-row-slot');

export function capturedRowSlot(item) {
  return item?.value?.slot ?? item?.[CAPTURED_ROW_SLOT];
}

export function withRowSlot(item, slot) {
  const value = { name: item.value.name, disabled: item.value.disabled, ...(slot === undefined ? {} : { slot }) };
  return { ...item, value, fingerprint: itemFingerprint('setting', value) };
}

export function legacyRowValue(item) {
  return item?.value?.slot === undefined ? item : withRowSlot(item, undefined);
}

export function legacyRowsForApply(items, localItems, ledger) {
  if (items === null) return null;
  const local = new Map(localItems.map((item) => [item.key, item]));
  const target = new Map(items.map((item) => [item.key, item]));
  const bound = new Set(ledger?.generations.filter(({ parent, writes }) => parent !== null && writes.length > 0)
    .map(({ key }) => key));
  return items.map((item) => {
    const row = parsePluginKey(item.key);
    if (row?.kind !== 'row' || typeof item.value?.disabled !== 'boolean') return item;
    if (item.value.slot === row.plugin) return legacyRowValue(item);
    if (item.value.slot !== undefined || bound.has(item.key)) return item;
    const current = local.get(item.key);
    const slot = capturedRowSlot(current);
    if (!isPluginIdentity(slot) || slot === row.plugin) return item;
    const localPackage = local.get(`plugin:${slot}`);
    const targetPackage = target.get(`plugin:${slot}`);
    const name = localPackage?.value?.name;
    if (!isPluginIdentity(name) || targetPackage?.value?.name !== name
      || localPackage.kind !== 'plugin' || targetPackage.kind !== 'plugin'
      || (localPackage.value.slot ?? name) !== slot || (targetPackage.value.slot ?? name) !== slot) return item;
    return withRowSlot(item, slot);
  });
}
