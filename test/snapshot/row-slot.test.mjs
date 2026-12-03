import assert from 'node:assert/strict';
import test from 'node:test';
import { captureSnapshot, createPortablePolicy, itemFingerprint, snapshotEntries, snapshotFromEntries } from '../../src/snapshot/index.mjs';
import { captureReplica, materializeReplica } from '../../src/plan/replica.mjs';
import { byKey, makeProfile } from './helpers.mjs';

const name = '@acme/wrapper';
const left = '@acme/wrapper-left';
const right = '@acme/wrapper-right';
const provider = '@acme/provider';
const dshVersion = '0.2.2-rc.5';
const declared = (slot, canonical, patchId, rowName = canonical) => ({
  slot, name: canonical, version: '1.0.0', patchId, rowName, enabled: true,
  source: { kind: 'registry', name: canonical, version: '1.0.0', ...(slot === canonical ? {} : { alias: slot }) },
});
const row = (id, slot, rowName, extra = {}) => ({ id, slot, name: rowName, managed: true, disabled: false, ...extra });

async function aliases(t) {
  const profile = await makeProfile(t, { plugins: [
    { name: left, manifestName: name, spec: `npm:${name}@1.0.0`, version: '1.0.0' },
    { name: right, manifestName: name, spec: `npm:${name}@1.0.0`, version: '1.0.0' },
    { name: provider, spec: '1.0.0', version: '1.0.0' },
  ] });
  const inventory = {
    dshVersion,
    plugins: [declared(left, name, 'left'), declared(right, name, 'right'), declared(provider, provider, 'provider')],
    rows: [row('left', undefined, name), row('right', right, name), row('delegate', right, provider), row('provider', provider, provider)],
    bundleOrder: [left, right, provider],
    rowOrder: ['left', 'right', 'delegate', 'provider'],
  };
  return { ...profile, dshVersion, inventory };
}

test('capture binds each instance of a shared canonical package to its own alias slot', async (t) => {
  const options = await aliases(t);
  const snapshot = await captureSnapshot(options);
  for (const [id, slot] of [['left', left], ['right', right]]) {
    const item = byKey(snapshot.items, `plugin-row:${id}#${name}`);
    const value = { name, disabled: false, slot };
    assert.deepEqual(item?.value, value);
    assert.equal(item.fingerprint, itemFingerprint('setting', value));
  }
});

test('capture lets the ledger retire a delegated instance with its owning slot', async (t) => {
  const options = await aliases(t);
  const delegate = `plugin-row:delegate#${provider}`;
  const delegateConfig = `plugin-config:delegate#${provider}#enabledFlag`;
  const policy = createPortablePolicy({ pluginSchemas: { [provider]: { fields: {
    enabledFlag: { portability: 'portable', type: 'boolean' },
  } } } });
  const pluginConfigs = [{ id: 'delegate', name: provider, slot: right, config: { enabledFlag: true } }];
  const initial = await captureSnapshot({ ...options, policy, pluginConfigs });
  const base = captureReplica({ ...initial, categories: ['plugin'], deviceId: 'fixture-seed' });
  assert.deepEqual(byKey(initial.items, delegate)?.value, { name: provider, slot: right, disabled: false });
  assert.equal(byKey(initial.items, delegateConfig)?.value, true);

  const inventory = {
    ...options.inventory,
    plugins: options.inventory.plugins.filter(plugin => plugin.slot !== right),
    bundleOrder: [left, provider],
  };
  const observed = await captureSnapshot({ ...options, inventory, policy, pluginConfigs });
  const ledger = captureReplica({ ...observed, base, categories: ['plugin'], deviceId: 'fixture-uninstall' });
  const live = materializeReplica(ledger).items;
  assert.equal(byKey(live, delegate), undefined);
  assert.equal(byKey(live, delegateConfig), undefined);
  assert.equal(byKey(live, `plugin-row:provider#${provider}`)?.value.disabled, false);
  assert.equal(byKey(live, `plugin-row:left#${name}`)?.value.slot, left);
});

test('config fallback ownership does not become row slot evidence', async (t) => {
  const options = await aliases(t);
  const inventory = {
    ...options.inventory,
    rows: [...options.inventory.rows, row('unproven', undefined, name)],
    rowOrder: [...options.inventory.rowOrder, 'unproven'],
  };
  const snapshot = await captureSnapshot({ ...options, inventory,
    pluginConfigs: [{ id: 'unproven', slot: left, name, config: {} }],
  });
  assert.deepEqual(byKey(snapshot.items, `plugin-row:unproven#${name}`)?.value, { name, disabled: false });
});

test('a v1 row without slot metadata still round-trips through the portable decoder', async (t) => {
  const options = await aliases(t);
  const snapshot = await captureSnapshot(options);
  const key = `plugin-row:provider#${provider}`;
  const value = { name: provider, disabled: false };
  const legacy = {
    ...snapshot,
    items: snapshot.items.map(item => item.key === key ? { ...item, value, fingerprint: itemFingerprint('setting', value) } : item),
  };
  const decoded = await snapshotFromEntries(snapshotEntries(legacy));
  assert.deepEqual(byKey(decoded.items, key), byKey(legacy.items, key));
});
