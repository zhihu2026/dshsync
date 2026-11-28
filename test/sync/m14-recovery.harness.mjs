import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { captureSnapshot, itemFingerprint } from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { setupWorld, DEVICE_A as A, DEVICE_B as B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const portable = '@deepseek-ai/dsh-skill-filesystem';
const rowId = 'portable-skill-row';

async function fixtureWithRow(t) {
  const fixture = await makeFixture({
    packages: { [portable]: { name: portable, version, bundle: true } },
    patch: `- id: ${rowId}\n  name: "${portable}"\n  config:\n    watch: true\n`,
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  // The Host has no entry for the row yet, so M5 defers the row write.
  const host = makeLiveHost(fixture);
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const captureFor = (activeHost) => async () => {
    const host = activeHost;
    const inventory = await host.inventory();
    const rows = inventory.rows.filter((entry) => entry.id === rowId).map((entry) => ({ ...entry, managed: true }));
    const plugins = inventory.plugins.filter((entry) => entry.slot === portable).map((entry) => ({ ...entry, ...(rows.length ? { patchId: rowId } : {}) }));
    return captureSnapshot({
      profileDir: fixture.profileDir,
      dshHome: roots['dsh-home'],
      agentsHome: roots['agents-home'],
      dshVersion: version,
      inventory: { ...inventory, plugins, rows, bundleOrder: [], rowOrder: [] },
      pluginConfigs: host.entries.filter((entry) => entry.options.id === rowId).map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })),
    });
  };
  const targetFor = (activeHost) => async () => ({ roots, installed: (await activeHost.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] });
  const capture = captureFor(host);
  const target = targetFor(host);
  const transaction = await createTransaction(fixture, { host });
  const m4 = await import('../../src/snapshot/index.mjs');
  const portFor = (tx, activeHost = host) => buildDesktopPort({ profileDir: fixture.profileDir, dshVersion: version, captureSnapshot: captureFor(activeHost), projectSnapshot: m4.projectSnapshot, transaction: tx, target: targetFor(activeHost) });
  return { fixture, host, transaction, port: portFor(transaction), portFor, capture, roots };
}

async function portableItems(fixture) {
  const value = {
    name: portable,
    slot: portable,
    version,
    source: { kind: 'registry', name: portable, version },
    contentFingerprint: await fixture.packageFingerprint(portable, version),
  };
  return [
    { key: `plugin:${portable}`, kind: 'plugin', category: 'plugin', value, fingerprint: itemFingerprint('plugin', value) },
    { key: `plugin-row:${rowId}#${portable}`, kind: 'setting', category: 'plugin', value: { name: portable, disabled: false }, fingerprint: itemFingerprint('setting', { name: portable, disabled: false }) },
    { key: `plugin-config:${rowId}#${portable}#watch`, kind: 'setting', category: 'plugin', value: true, fingerprint: itemFingerprint('setting', true) },
  ];
}

test('a real M4 file-only projection reaches M5 with no row effects', async (t) => {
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
  const body = Buffer.from('server agents\n');
  const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const fileValue = { root: 'agents-home', path: 'AGENTS.md', contentDigest: digest, mode: 0o644 };
  const file = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value: fileValue, fingerprint: itemFingerprint('file', fileValue), ref: `blob:${digest}` };
  const blobs = new Map(local.blobs);
  blobs.set(digest, body);
  await w.publishDirect({ items: [...local.items.filter((entry) => entry.key !== file.key), file], blobs });

  const preview = await w.engines[B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].rows.applied, [], 'a file-only approval must not hand unapproved plugin rows to M5');
  assert.deepEqual(requests[0].rows.rows, [], 'a file-only approval must send no rows');
  assert.deepEqual(requests[0].rows.changes, [], 'a file-only approval must send no row changes');
});

test('a real M5 receipt with an inconsistent raw after-state does not complete the recovery', async (t) => {
  const { fixture, transaction, port, portFor } = await fixtureWithRow(t);
  const w = await setupWorld(t, { desktopB: port });
  const local = await port.capture();
  const items = [
    ...local.items.filter((entry) => !entry.key.startsWith(`plugin-row:${rowId}`) && !entry.key.startsWith(`plugin-config:${rowId}`) && !entry.key.startsWith(`plugin:${portable}`)),
    ...await portableItems(fixture),
  ];
  await w.publishDirect({ items, blobs: local.blobs });
  const preview = await w.engines[B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'pending', JSON.stringify(applied));
  const operation = (await w.states[B].read()).operation;
  const pending = (await transaction.status()).transaction;
  assert.equal(pending.state, 'restart-pending');
  assert.equal(pending.id, operation.desktopTransactionId);

  // The writer finishes the deferred transaction, so a genuine M5 receipt
  // exists for this operation.
  const nextHost = makeLiveHost(fixture);
  nextHost.bootId = 'boot-after-receipt';
  nextHost.entries.push({ options: { id: rowId, name: portable, config: {} }, entryId: `entry:${rowId}`, fiber: {} });
  const inventory = nextHost.inventory.bind(nextHost);
  nextHost.inventory = async () => {
    const result = await inventory();
    const entry = nextHost.entries.find((candidate) => candidate.options.id === rowId);
    if (!result.rows.some((candidate) => candidate.id === rowId)) result.rows.push({ id: rowId, entryId: entry.entryId, slot: portable, name: entry.options.name, disabled: false, config: structuredClone(entry.options.config) });
    if (!result.rowOrder.includes(rowId)) result.rowOrder.push(rowId);
    return result;
  };
  const restarted = await createTransaction(fixture, { host: nextHost });
  const outcome = await restarted.recover({ expectedTransaction: pending });
  assert.equal(outcome.status, 'committed', JSON.stringify(outcome));
  const receipt = (await restarted.status()).lastCommitted.receipt;
  assert.equal(receipt.id, pending.id);

  // The control image moves after the receipt, so the stored raw after-state
  // no longer matches the live control image.
  const controlPath = join(fixture.profileDir, 'cordis.patch.yml');
  const original = await readFile(controlPath, 'utf8');
  await writeFile(controlPath, `${original}# later local edit\n`);
  assert.notEqual(await restarted.localDigest(), receipt.rawAfterDigest);

  // Another device publishes the next revision, so the head is superseded.
  const remote = await w.readRemoteItems();
  const body = Buffer.from('server instruction v2\n');
  const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const value = { root: 'agents-home', path: 'AGENTS.md', contentDigest: digest, mode: 0o644 };
  const instruction = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value, fingerprint: itemFingerprint('file', value), ref: `blob:${digest}` };
  const remoteBlobs = new Map(remote.snapshot?.blobs ?? []);
  remoteBlobs.set(digest, body);
  await w.publishDirect({ items: [...remote.items.filter((entry) => entry.key !== instruction.key), instruction], blobs: remoteBlobs });

  const fresh = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: w.states[B], desktop: portFor(restarted), deviceId: B, vaultId: w.vaultId, dshVersion: version, passphraseProvider: async () => w.passphrase, now: w.clock });
  const recovered = await fresh.recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.ok((await w.states[B].read()).operation, 'an unverified receipt must keep the pending operation');
});

test('a superseded head with a genuine trusted receipt completes the recovery', async (t) => {
  const { fixture, transaction, port, portFor } = await fixtureWithRow(t);
  const w = await setupWorld(t, { desktopB: port });
  const local = await port.capture();
  const items = [
    ...local.items.filter((entry) => !entry.key.startsWith(`plugin-row:${rowId}`) && !entry.key.startsWith(`plugin-config:${rowId}`) && !entry.key.startsWith(`plugin:${portable}`)),
    ...await portableItems(fixture),
  ];
  await w.publishDirect({ items, blobs: local.blobs });
  const preview = await w.engines[B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'pending', JSON.stringify(applied));
  const pending = (await transaction.status()).transaction;

  const nextHost = makeLiveHost(fixture);
  nextHost.bootId = 'boot-after-receipt';
  nextHost.entries.push({ options: { id: rowId, name: portable, config: {} }, entryId: `entry:${rowId}`, fiber: {} });
  const inventory = nextHost.inventory.bind(nextHost);
  nextHost.inventory = async () => {
    const result = await inventory();
    const entry = nextHost.entries.find((candidate) => candidate.options.id === rowId);
    if (!result.rows.some((candidate) => candidate.id === rowId)) result.rows.push({ id: rowId, entryId: entry.entryId, slot: portable, name: entry.options.name, disabled: false, config: structuredClone(entry.options.config) });
    if (!result.rowOrder.includes(rowId)) result.rowOrder.push(rowId);
    return result;
  };
  const restarted = await createTransaction(fixture, { host: nextHost });
  const outcome = await restarted.recover({ expectedTransaction: pending });
  assert.equal(outcome.status, 'committed', JSON.stringify(outcome));

  // Another device publishes the next revision, so the head is superseded.
  const remote = await w.readRemoteItems();
  const body = Buffer.from('server instruction v2\n');
  const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const value = { root: 'agents-home', path: 'AGENTS.md', contentDigest: digest, mode: 0o644 };
  const instruction = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value, fingerprint: itemFingerprint('file', value), ref: `blob:${digest}` };
  const remoteBlobs = new Map(remote.snapshot?.blobs ?? []);
  remoteBlobs.set(digest, body);
  await w.publishDirect({ items: [...remote.items.filter((entry) => entry.key !== instruction.key), instruction], blobs: remoteBlobs });

  const restartPort = portFor(restarted, nextHost);
  const fresh = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: w.states[B], desktop: restartPort, deviceId: B, vaultId: w.vaultId, dshVersion: version, passphraseProvider: async () => w.passphrase, now: w.clock });
  const recovered = await fresh.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-receipt-verified');
  assert.equal((await w.states[B].read()).operation, null);
});

test('an unreadable desktop journal is unknown, not an absent journal', async (t) => {
  const { fixture, port } = await fixtureWithRow(t);
  const w = await setupWorld(t, { desktopB: port });
  const local = await port.capture();
  const items = [
    ...local.items.filter((entry) => !entry.key.startsWith(`plugin-row:${rowId}`) && !entry.key.startsWith(`plugin-config:${rowId}`) && !entry.key.startsWith(`plugin:${portable}`)),
    ...await portableItems(fixture),
  ];
  await w.publishDirect({ items, blobs: local.blobs });
  const preview = await w.engines[B].preview({});
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'pending', JSON.stringify(applied));

  // Another device publishes the next revision, so the head is superseded.
  const remote = await w.readRemoteItems();
  const body = Buffer.from('server instruction v2\n');
  const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const value = { root: 'agents-home', path: 'AGENTS.md', contentDigest: digest, mode: 0o644 };
  const instruction = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value, fingerprint: itemFingerprint('file', value), ref: `blob:${digest}` };
  const remoteBlobs = new Map(remote.snapshot?.blobs ?? []);
  remoteBlobs.set(digest, body);
  await w.publishDirect({ items: [...remote.items.filter((entry) => entry.key !== instruction.key), instruction], blobs: remoteBlobs });

  const unreadable = {
    ...port,
    status: async () => ({ transaction: null, invalidJournal: true }),
  };
  const fresh = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: w.states[B], desktop: unreadable, deviceId: B, vaultId: w.vaultId, dshVersion: version, passphraseProvider: async () => w.passphrase, now: w.clock });
  const recovered = await fresh.recover();
  assert.notEqual(recovered.status, 'stale-preview', JSON.stringify(recovered));
  assert.ok((await w.states[B].read()).operation, 'an unreadable journal must keep the pending operation');
});
