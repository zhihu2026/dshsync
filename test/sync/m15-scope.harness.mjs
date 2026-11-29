import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpath, rm } from 'node:fs/promises';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { captureSnapshot, itemFingerprint } from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { setupWorld, DEVICE_A, DEVICE_A as A, DEVICE_B as B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT } from './helpers/world.mjs';
import { pluginItem, orderItem, settingItem, fileItem } from './helpers/items.mjs';

const version = '0.2.2-rc.5';
const portable = '@deepseek-ai/dsh-skill-filesystem';
const rowId = 'portable-skill-row';

async function fixtureWithRow(t, options = {}) {
  const fixture = await makeFixture({
    packages: { [portable]: { name: portable, version, bundle: true } },
    patch: `- id: ${rowId}\n  name: "${portable}"\n  config:\n    watch: true\n${options.disabled === true ? '  disabled: true\n' : ''}`,
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const host = makeLiveHost(fixture);
  // The running Host knows the row, so M5 can apply a row enablement.
  host.entries.push({ options: { id: rowId, name: portable, config: { watch: options.localWatch ?? true } }, entryId: `entry:${rowId}`, fiber: {} });
  if (options.disabled === true) {
    host.state.disabledRows.set(rowId, true);
    host.entries[host.entries.length - 1].options.disabled = true;
  }
  // The fixture Host reads the row enablement from the static patch file, so
  // the runtime inventory reports the state the Host really holds.
  const rawInventory = host.inventory.bind(host);
  host.inventory = async () => {
    const inventory = await rawInventory();
    inventory.rows = inventory.rows.map((row) => ({
      ...row,
      disabled: host.state.disabledRows.has(row.id) ? host.state.disabledRows.get(row.id) : row.disabled,
    }));
    return inventory;
  };
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const captureFor = (activeHost) => async () => {
    const inventory = await activeHost.inventory();
    // The runtime enablement is what the Host really holds, so the capture
    // reports it instead of the static patch file.
    const rows = inventory.rows.filter((entry) => entry.id === rowId).map((entry) => ({
      ...entry,
      managed: true,
      disabled: activeHost.state?.disabledRows?.get(rowId) === true,
    }));
    const plugins = inventory.plugins.filter((entry) => entry.slot === portable).map((entry) => ({ ...entry, ...(rows.length ? { patchId: rowId } : {}) }));
    return captureSnapshot({
      profileDir: fixture.profileDir,
      dshHome: roots['dsh-home'],
      agentsHome: roots['agents-home'],
      dshVersion: version,
      inventory: { ...inventory, plugins, rows, bundleOrder: [], rowOrder: [] },
      pluginConfigs: activeHost.entries.filter((entry) => entry.options.id === rowId).map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })),
    });
  };
  const targetFor = (activeHost) => async () => ({ roots, installed: (await activeHost.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] });
  const transaction = await createTransaction(fixture, { host });
  const m4 = await import('../../src/snapshot/index.mjs');
  const portFor = (tx, activeHost = host) => buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: captureFor(activeHost),
    projectSnapshot: m4.projectSnapshot,
    transaction: tx,
    target: targetFor(activeHost),
  });
  return { fixture, host, transaction, port: portFor(transaction), portFor, roots };
}

function rowEnablementItem(disabled) {
  const value = { name: portable, disabled };
  return {
    key: `plugin-row:${rowId}#${portable}`,
    kind: 'setting',
    category: 'plugin',
    value,
    fingerprint: itemFingerprint('setting', value),
  };
}

test('a real M4 row disable reaches M5 with the approved row effect', async (t) => {
  const { fixture, host, transaction, port } = await fixtureWithRow(t);
  const requests = [];
  const m4 = await import('../../src/snapshot/index.mjs');
  const capturingTransaction = { ...transaction, async apply(request) { requests.push(request); return transaction.apply(request); } };
  const capturingPort = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: port.capture,
    projectSnapshot: m4.projectSnapshot,
    transaction: capturingTransaction,
    target: async () => ({ roots: { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) }, installed: (await host.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] }),
  });
  const w = await setupWorld(t, { desktopB: capturingPort });
  const local = await capturingPort.capture();
  const items = [
    ...local.items.filter((entry) => entry.key !== `plugin-row:${rowId}#${portable}`),
    rowEnablementItem(true),
  ];
  await w.publishDirect({ items, blobs: local.blobs });

  const preview = await w.engines[B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(requests.length, 1, JSON.stringify(applied));
  assert.equal(requests[0].rows.applied.length, 1, 'the approved row disable must reach M5');
  assert.equal(requests[0].rows.applied[0].field, 'disabled');
  assert.equal(requests[0].rows.applied[0].value, true);
  assert.equal(requests[0].rows.rows.length, 1, 'the approved row must be sent to M5');
  assert.equal(requests[0].rows.changes.length, 1, 'the approved row change must be sent to M5');
  assert.ok(['applied', 'pending'].includes(applied.status), JSON.stringify(applied));
  // The Host really holds the disabled row after the transaction.
  assert.equal(host.state.disabledRows.get(rowId), true, 'the row must be disabled in the runtime inventory');
  const runtimeRow = (await host.inventory()).rows.find((entry) => entry.id === rowId);
  assert.equal(runtimeRow?.disabled, true, 'the runtime inventory must report the disabled row');
});

test('a real M4 row enable reaches M5 with the approved row effect', async (t) => {
  // The row starts disabled in the local profile, so the server enables it.
  const { fixture, host, transaction, port } = await fixtureWithRow(t, { disabled: true });
  const requests = [];
  const m4 = await import('../../src/snapshot/index.mjs');
  const capturingTransaction = { ...transaction, async apply(request) { requests.push(request); return transaction.apply(request); } };
  const capturingPort = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: port.capture,
    projectSnapshot: m4.projectSnapshot,
    transaction: capturingTransaction,
    target: async () => ({ roots: { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) }, installed: (await host.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] }),
  });
  const w = await setupWorld(t, { desktopB: capturingPort });
  const local = await capturingPort.capture();
  // The local row is disabled in the profile, the server row is enabled: the
  // approved local effect is to enable it again.
  const items = [
    ...local.items.filter((entry) => entry.key !== `plugin-row:${rowId}#${portable}`),
    rowEnablementItem(false),
  ];
  await w.publishDirect({ items, blobs: local.blobs });
  const preview = await w.engines[B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(requests.length, 1, JSON.stringify(applied));
  assert.equal(requests[0].rows.applied.length, 1, 'the approved row enable must reach M5');
  assert.equal(requests[0].rows.applied[0].field, 'disabled');
  assert.equal(requests[0].rows.applied[0].value, false);
  assert.ok(['applied', 'pending'].includes(applied.status), JSON.stringify(applied));
  // The Host really holds the enabled row after the transaction.
  assert.equal(host.state.disabledRows.get(rowId), false, 'the row must be enabled in the runtime inventory');
  const runtimeRow = (await host.inventory()).rows.find((entry) => entry.id === rowId);
  assert.equal(runtimeRow?.disabled, false, 'the runtime inventory must report the enabled row');
});

test('a real M4 leaf update reaches M5 with only the approved leaf', async (t) => {
  const { fixture, host, transaction, port } = await fixtureWithRow(t);
  const requests = [];
  const m4 = await import('../../src/snapshot/index.mjs');
  const capturingTransaction = { ...transaction, async apply(request) { requests.push(request); return transaction.apply(request); } };
  const capturingPort = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: port.capture,
    projectSnapshot: m4.projectSnapshot,
    transaction: capturingTransaction,
    target: async () => ({ roots: { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) }, installed: (await host.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] }),
  });
  const w = await setupWorld(t, { desktopB: capturingPort });
  const local = await capturingPort.capture();
  const leaf = {
    key: `plugin-config:${rowId}#${portable}#watch`,
    kind: 'setting',
    category: 'plugin',
    value: false,
    fingerprint: itemFingerprint('setting', false),
  };
  const items = [
    ...local.items.filter((entry) => entry.key !== leaf.key && entry.key !== `plugin-row:${rowId}#${portable}`),
    rowEnablementItem(false),
    leaf,
  ];
  await w.publishDirect({ items, blobs: local.blobs });

  const preview = await w.engines[B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(requests.length, 1, JSON.stringify(applied));
  const fields = requests[0].rows.applied.map((entry) => entry.field).sort();
  assert.deepEqual(fields, ['watch'], 'only the approved leaf may be written');
  assert.ok(['applied', 'pending'].includes(applied.status), JSON.stringify(applied));
  const runtimeRow = (await host.inventory()).rows.find((entry) => entry.id === rowId);
  assert.equal(runtimeRow?.config?.watch, false, 'the runtime inventory must report the new leaf value');
});

test('a normal publish records the raw digest of the same head read', async (t) => {
  const w = await setupWorld(t);
  const seedFile = fileItem('instruction', 'agents-home', 'AGENTS.md', 'v1\n');
  for (const item of [pluginItem('alpha', '1.0.0'), orderItem('order:bundles', ['alpha']), settingItem('plugin-config:row-1#alpha#color', 'blue'), seedFile.item]) {
    w.desktops[DEVICE_A].setItem(item, item.kind === 'file' ? seedFile.blob : undefined);
  }
  await w.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seen = [];
  const stateStore = {
    async read() { return w.states[DEVICE_A].read(); },
    async write(next) {
      const committed = next?.operation?.committed ?? null;
      if (committed !== null) seen.push(committed);
      return w.states[DEVICE_A].write(next);
    },
    async clear() { return w.states[DEVICE_A].clear(); },
    snapshot: () => w.states[DEVICE_A].snapshot(),
  };
  const engine = createSyncEngine({
    plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT,
    store: w.stores[DEVICE_A], peers: w.peerRegistries[DEVICE_A], stateStore,
    desktop: w.desktops[DEVICE_A], deviceId: DEVICE_A, vaultId: w.vaultId,
    dshVersion: w.versions[DEVICE_A], passphraseProvider: async () => w.passphrase, now: w.clock,
  });
  const preview = await engine.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await engine.apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(seen.length > 0, true, 'the publish must persist a committed observation');
  const headRead = await w.stores[DEVICE_A].readHead({ allowMissingEtag: true });
  const expected = createHash('sha256').update(Buffer.from(headRead.raw)).digest('hex');
  assert.equal(seen[0].rawDigest, expected, 'the committed observation must carry the raw digest of the same read');
  assert.equal(seen[0].revision, headRead.head.revision);
});
