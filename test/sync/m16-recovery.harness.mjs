import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpath, rm } from 'node:fs/promises';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { captureSnapshot, itemFingerprint } from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { setupWorld, DEVICE_A as A, DEVICE_B as B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const portable = '@deepseek-ai/dsh-skill-filesystem';
const rowId = 'portable-skill-row';

async function fixtureWithRow(t) {
  const base = await makeFixture({
    packages: { [portable]: { name: portable, version, bundle: true } },
    patch: `- id: ${rowId}\n  name: "${portable}"\n  config:\n    watch: true\n`,
  });
  t.after(() => rm(base.root, { recursive: true, force: true }));
  const host = makeLiveHost(base);
  host.entries.push({ options: { id: rowId, name: portable, config: { watch: true } }, entryId: `entry:${rowId}`, fiber: {} });
  const roots = { 'dsh-home': await realpath(base.dshHome), 'agents-home': await realpath(base.agentsHome) };
  const capture = async () => {
    const inventory = await host.inventory();
    const rows = inventory.rows.filter((entry) => entry.id === rowId).map((entry) => ({ ...entry, managed: true }));
    const plugins = inventory.plugins.filter((entry) => entry.slot === portable).map((entry) => ({ ...entry, ...(rows.length ? { patchId: rowId } : {}) }));
    return captureSnapshot({
      profileDir: base.profileDir,
      dshHome: roots['dsh-home'],
      agentsHome: roots['agents-home'],
      dshVersion: version,
      inventory: { ...inventory, plugins, rows, bundleOrder: [], rowOrder: [] },
      pluginConfigs: host.entries.filter((entry) => entry.options.id === rowId).map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })),
    });
  };
  const target = async () => ({ roots, installed: (await host.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] });
  const transaction = await createTransaction(base, { host });
  const m4 = await import('../../src/snapshot/index.mjs');
  const port = buildDesktopPort({ profileDir: base.profileDir, dshVersion: version, captureSnapshot: capture, projectSnapshot: m4.projectSnapshot, transaction, target });
  return { base, host, roots, transaction, port };
}

function engineFor(world, desktop, options = {}) {
  return createSyncEngine({
    plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT,
    store: options.store ?? world.stores[B], peers: world.peerRegistries[B],
    stateStore: options.stateStore ?? world.states[B], desktop,
    deviceId: B, vaultId: world.vaultId, dshVersion: version,
    passphraseProvider: async () => world.passphrase, now: world.clock,
  });
}

async function portableItems(base) {
  const value = {
    name: portable,
    slot: portable,
    version,
    source: { kind: 'registry', name: portable, version },
    contentFingerprint: await base.packageFingerprint(portable, version),
  };
  return [
    { key: `plugin:${portable}`, kind: 'plugin', category: 'plugin', value, fingerprint: itemFingerprint('plugin', value) },
    { key: `plugin-row:${rowId}#${portable}`, kind: 'setting', category: 'plugin', value: { name: portable, disabled: false }, fingerprint: itemFingerprint('setting', { name: portable, disabled: false }) },
    { key: `plugin-config:${rowId}#${portable}#watch`, kind: 'setting', category: 'plugin', value: true, fingerprint: itemFingerprint('setting', true) },
  ];
}

test('a remote-only publish completes the recovery from the authenticated revision', async (t) => {
  const world = await setupWorld(t);
  const portableValue = { name: portable, slot: portable, version, source: { kind: 'registry', name: portable, version }, contentFingerprint: 'sha256:portable' };
  world.desktops[B].setItem({ key: `plugin:${portable}`, kind: 'plugin', category: 'plugin', value: portableValue, fingerprint: itemFingerprint('plugin', portableValue) });
  await world.engines[B].configure({ mode: 'bidirectional' });
  // A status-shaped Desktop: it reports no journal and no receipt.
  world.desktops[B].status = async () => ({ transaction: null, invalidJournal: false, lastCommitted: null });

  let broken = false;
  const store = {
    ...world.stores[B],
    async publish(options) {
      const result = await world.stores[B].publish(options);
      broken = true;
      return { ...result, status: 'unknown' };
    },
    async readHead(options) {
      if (broken) throw new Error('head read-back unavailable');
      return world.stores[B].readHead(options);
    },
    async readRevision(revision) {
      if (broken) throw new Error('revision read-back unavailable');
      return world.stores[B].readRevision(revision);
    },
  };
  const engine = engineFor(world, world.desktops[B], { store });
  const preview = await engine.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.items.some((entry) => entry.action === 'push'), true, JSON.stringify(preview.plan.summary));
  const published = await engine.apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(published.status, 'unknown', JSON.stringify(published));
  const operation = (await world.states[B].read()).operation;
  assert.ok(operation !== null, 'the publish must leave a pending operation');
  assert.equal((operation.localActions ?? []).length, 0, 'a remote-only publish has no local effect');

  broken = false;
  const recovered = await engine.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal((await world.states[B].read()).operation, null);
});

test('a normal desktop commit completes the recovery from the committed identity', async (t) => {
  const world = await setupWorld(t);
  const portableValue = { name: portable, slot: portable, version, source: { kind: 'registry', name: portable, version }, contentFingerprint: 'sha256:portable' };
  world.desktops[B].setItem({ key: `plugin:${portable}`, kind: 'plugin', category: 'plugin', value: portableValue, fingerprint: itemFingerprint('plugin', portableValue) });
  await world.engines[B].configure({ mode: 'bidirectional' });
  const remoteBody = Buffer.from('server agents\n');
  const remoteDigest = createHash('sha256').update(remoteBody).digest('hex');
  const remoteValue = { root: 'agents-home', path: 'AGENTS.md', contentDigest: `sha256:${remoteDigest}`, mode: 0o644 };
  const remoteFile = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value: remoteValue, fingerprint: itemFingerprint('file', remoteValue), ref: `blob:sha256:${remoteDigest}` };
  await world.publishDirect({ items: [remoteFile], blobs: new Map([[`sha256:${remoteDigest}`, remoteBody]]) });

  // A Desktop that committed the write and reports the committed identity,
  // but whose first capture after the commit fails.
  let committed = false;
  let failed = false;
  const desktop = {
    ...world.desktops[B],
    async apply(request) {
      const result = await world.desktops[B].apply(request);
      committed = true;
      return result;
    },
    async capture(options) {
      if (committed && !failed) {
        failed = true;
        throw new Error('the local capture is temporarily unavailable');
      }
      return world.desktops[B].capture(options);
    },
    async status() {
      return {
        transaction: null,
        invalidJournal: false,
        lastCommitted: committed
          ? { state: 'committed', transactionId: 'tx-normal-commit', committedAt: '2026-01-01T00:00:00.000Z' }
          : null,
      };
    },
  };
  const engine = engineFor(world, desktop);
  const preview = await engine.preview({});
  assert.ok(['ready', 'noop'].includes(preview.status), JSON.stringify(preview));
  // The write is committed; the coordinator only loses the reply.
  let replied = false;
  const lossy = {
    ...desktop,
    async apply(request) {
      const result = await desktop.apply(request);
      return { status: 'unknown', code: 'write-outcome-unknown' };
    },
  };
  const lossyEngine = engineFor(world, lossy);
  const lossyPreview = await lossyEngine.preview({});
  const applied = await lossyEngine.apply({ revision: lossyPreview.observation.planRevision, seed: true, confirmFirstPull: true });
  console.log('APPLIED', JSON.stringify(applied).slice(0, 300));
  assert.equal(applied.status, 'unknown', JSON.stringify(applied));
  const operation = (await world.states[B].read()).operation;
  assert.ok(operation !== null, 'a failed capture must keep the operation');
  assert.equal(operation.desktopTransactionId, 'tx-normal-commit', 'the committed identity must be bound');

  const recovered = await engine.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-commit-verified');
  assert.equal((await world.states[B].read()).operation, null);
});
