import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTransaction, digestFile, installAction, makeFixture, makeLiveHost, requestWith } from '../desktop/helpers.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { captureSnapshot, itemFingerprint } from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { createMemoryStateStore } from '../../src/sync/state.mjs';
import { fileItem, settingItem } from './helpers/items.mjs';
import { setupWorld, DEVICE_A as A, DEVICE_B as B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT } from './helpers/world.mjs';

test('M6 consumes a genuine M5 deferred receipt after a lost response without replay', async (t) => {
  const w = await setupWorld(t);
  const key = 'plugin-config:row-1#alpha#color';
  w.desktops[A].setItem(settingItem(key, 'blue'));
  await w.engines[A].configure({ mode: 'bidirectional' });
  assert.equal((await w.engines[A].syncNow({ seed: true })).status, 'applied');
  let preview = await w.engines[B].preview();
  assert.equal((await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true })).status, 'applied');
  w.desktops[A].setItem(settingItem(key, 'green'));
  assert.equal((await w.engines[A].syncNow()).status, 'applied');
  preview = await w.engines[B].preview();
  w.desktops[B].failNextApply({ status: 'unknown', mutate: false });
  assert.equal((await w.engines[B].apply({ revision: preview.observation.planRevision })).status, 'unknown');
  const coordinatorState = await w.states[B].read();
  const op = coordinatorState.operation;

  const portableName = '@deepseek-ai/dsh-skill-filesystem';
  const portableVersion = '0.2.2-rc.5';
  const fixture = await makeFixture({ packages: { [portableName]: { name: portableName, version: portableVersion, bundle: true } } });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const firstHost = makeLiveHost(fixture);
  const tx = await createTransaction(fixture, { host: firstHost });
  const data = '# receipt fixture\n';
  const applied = await tx.apply({
    ...requestWith({
      planRevision: `${op.planRevision}#${op.desktopAttemptId}`,
      packages: [installAction(portableName, portableVersion, { kind: 'registry', name: portableName, version: portableVersion }, { contentFingerprint: await fixture.packageFingerprint(portableName, portableVersion) })],
      rows: [{ row: { id: 'receipt-row', name: portableName, config: { watch: true } }, change: { id: 'receipt-row', name: portableName, changed: true, patch: 'create' } }],
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
    }),
    semanticIdentity: { approvedSnapshotDigest: op.approvedSnapshotDigest, approvedLocalDigest: op.approvedLocalDigest, expectedAfterSnapshotDigest: op.expectedAfterSnapshotDigest },
  });
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied));
  const pending = (await tx.status()).transaction;
  assert.equal(pending.reason, 'row-not-yet-addressable');
  assert.equal(pending.rawAfterDigest, null);
  Object.assign(op, { desktopTransactionId: pending.id, localDshVersion: pending.dshVersion, desktopJournalState: pending.state, desktopStartedAt: pending.startedAt, desktopEnvelopeDigest: pending.envelopeDigest, desktopIdentityVersion: pending.identityVersion, desktopRawBeforeDigest: pending.rawBeforeDigest, desktopRawAfterDigest: null, desktopTransactionMode: pending.mode, desktopTransactionReason: pending.reason });
  const stateStore = createMemoryStateStore(coordinatorState);

  const secondHost = makeLiveHost(fixture);
  secondHost.bootId = 'boot-after-restart';
  secondHost.entries.push({ options: { id: 'receipt-row', name: portableName, config: {} }, entryId: 'entry:receipt-row', fiber: {} });
  const inventory = secondHost.inventory.bind(secondHost);
  secondHost.inventory = async () => {
    const result = await inventory();
    const entry = secondHost.entries.find((candidate) => candidate.options.id === 'receipt-row');
    if (!result.rows.some((candidate) => candidate.id === 'receipt-row')) result.rows.push({ id: 'receipt-row', entryId: entry.entryId, slot: portableName, name: entry.options.name, disabled: false, config: structuredClone(entry.options.config) });
    if (!result.rowOrder.includes('receipt-row')) result.rowOrder.push('receipt-row');
    return result;
  };
  const restarted = await createTransaction(fixture, { host: secondHost });
  const actual = await restarted.recover({ expectedTransaction: pending });
  assert.equal(actual.status, 'committed', JSON.stringify(actual));
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data);
  const captured = await captureSnapshot({ profileDir: fixture.profileDir, dshHome: fixture.dshHome, agentsHome: fixture.agentsHome, dshVersion: portableVersion, inventory: await secondHost.inventory(), pluginConfigs: secondHost.entries.map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })) });
  assert.equal(captured.items.find((entry) => entry.key === `plugin-config:receipt-row#${portableName}#watch`)?.value, true);
  const committed = await restarted.status();
  assert.equal(committed.lastCommitted.receipt?.id, pending.id);
  assert.equal(committed.lastCommitted.receipt?.rawAfterDigest, await restarted.localDigest());
  const controlPath = join(fixture.profileDir, 'cordis.patch.yml');
  const controlMode = (await stat(controlPath)).mode & 0o777;
  await chmod(controlPath, controlMode === 0o600 ? 0o644 : 0o600);
  assert.equal(await restarted.localDigest(), committed.lastCommitted.receipt.rawAfterDigest);
  assert.deepEqual((await restarted.status()).lastCommitted.receipt, committed.lastCommitted.receipt);
  await chmod(controlPath, controlMode);

  w.desktops[B].setItem(settingItem(key, 'green'));
  let repeated = false;
  const desktop = { ...w.desktops[B], status: () => restarted.status(), localDigest: () => restarted.localDigest(), async apply() { repeated = true; throw new Error('unexpected reapply'); }, async recover() { repeated = true; throw new Error('unexpected recovery'); } };
  const fresh = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore, desktop, deviceId: B, vaultId: w.vaultId, dshVersion: w.versions[B], passphraseProvider: async () => w.passphrase, now: w.clock });
  const originalPatch = await fixture.file('cordis.patch.yml');
  await fixture.write('cordis.patch.yml', `${originalPatch}# later local edit\n`);
  const changed = await fresh.recover();
  assert.equal(changed.code, 'desktop-after-image-unverified', JSON.stringify(changed));
  assert.ok((await stateStore.read()).operation);
  assert.equal(await fixture.file('cordis.patch.yml'), `${originalPatch}# later local edit\n`);
  assert.equal(repeated, false);
  await fixture.write('cordis.patch.yml', originalPatch);
  const writesBefore = w.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE']);
  const result = await fresh.recover();
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.code, 'desktop-receipt-verified');
  const completedState = await stateStore.read();
  assert.equal(completedState.operation, null);
  assert.equal(completedState.baseRevisionId, op.remoteBefore.revision);
  assert.equal(w.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE']), writesBefore);
  assert.equal(repeated, false);
  assert.equal(JSON.stringify(result).includes(committed.lastCommitted.receipt.rawAfterDigest), false);
});

test('M4 projection through M6 produces and recovers one genuine M5 deferred transaction', async (t) => {
  const name = '@deepseek-ai/dsh-skill-filesystem';
  const version = '0.2.2-rc.5';
  const id = 'portable-skill-row';
  const fixture = await makeFixture({ packages: { [name]: { name, version, bundle: true } } });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome };
  let host = makeLiveHost(fixture);
  const firstHost = host;
  const filteredInventory = async () => {
    const current = await host.inventory();
    const rows = current.rows.filter((entry) => entry.id === id).map((entry) => ({ ...entry, managed: true }));
    const plugins = current.plugins.filter((entry) => entry.slot === name).map((entry) => ({ ...entry, ...(rows.length ? { patchId: id } : {}) }));
    return { ...current, plugins, rows, bundleOrder: [], rowOrder: [] };
  };
  const capture = async () => captureSnapshot({ profileDir: fixture.profileDir, dshHome: fixture.dshHome, agentsHome: fixture.agentsHome, dshVersion: version, inventory: await filteredInventory(), pluginConfigs: host.entries.filter((entry) => entry.options.id === id).map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })) });
  const target = async () => ({ roots, installed: (await host.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] });
  let tx = await createTransaction(fixture, { host });
  const m4 = await import('../../src/snapshot/index.mjs');
  const portFor = (transaction) => buildDesktopPort({ profileDir: fixture.profileDir, dshVersion: version, captureSnapshot: capture, projectSnapshot: m4.projectSnapshot, transaction, target });
  let port = portFor(tx);
  const w = await setupWorld(t, { desktopB: port });
  const local = await port.capture();
  const value = { name, slot: name, version, source: { kind: 'registry', name, version }, contentFingerprint: await fixture.packageFingerprint(name, version) };
  const item = (key, kind, entryValue) => ({ key, kind, category: 'plugin', value: entryValue, fingerprint: itemFingerprint(kind, entryValue) });
  const wanted = [
    item(`plugin:${name}`, 'plugin', value),
    item(`plugin-row:${id}#${name}`, 'setting', { name, disabled: false }),
    item(`plugin-config:${id}#${name}#watch`, 'setting', true),
  ];
  await w.publishDirect({ items: [...local.items, ...wanted], blobs: local.blobs });
  const preview = await w.engines[B].preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const result = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(result.status, 'pending', JSON.stringify(result));
  const operation = (await w.states[B].read()).operation;
  const pending = (await tx.status()).transaction;
  assert.equal(pending.reason, 'row-not-yet-addressable');
  assert.equal(pending.state, 'restart-pending');
  assert.equal(pending.rawAfterDigest, null);
  assert.equal(pending.id, operation.desktopTransactionId);
  assert.equal(pending.approvedSnapshotDigest, operation.approvedSnapshotDigest);
  assert.equal(pending.approvedLocalDigest, operation.approvedLocalDigest);
  assert.equal(pending.expectedAfterSnapshotDigest, operation.expectedAfterSnapshotDigest);
  host = makeLiveHost(fixture);
  host.bootId = 'boot-portable-next';
  host.entries.push({ options: { id, name, config: {} }, entryId: `entry:${id}`, fiber: {} });
  const inventory = host.inventory.bind(host);
  host.inventory = async () => {
    const result = await inventory();
    const entry = host.entries.find((candidate) => candidate.options.id === id);
    if (!result.rows.some((candidate) => candidate.id === id)) result.rows.push({ id, entryId: entry.entryId, slot: name, name, disabled: false, config: structuredClone(entry.options.config) });
    if (!result.rowOrder.includes(id)) result.rowOrder.push(id);
    return result;
  };
  tx = await createTransaction(fixture, { host });
  const lostReplyTx = { ...tx, async recover(options) {
    const outcome = await tx.recover(options);
    if (outcome.status === 'committed') throw new Error('simulated lost reply');
    return outcome;
  } };
  port = portFor(lostReplyTx);
  const fresh = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: w.states[B], desktop: port, deviceId: B, vaultId: w.vaultId, dshVersion: version, passphraseProvider: async () => w.passphrase, now: w.clock });
  const writesBefore = w.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE']);
  const lost = await fresh.recover();
  assert.equal(lost.status, 'unknown', JSON.stringify(lost));
  assert.equal(lost.code, 'desktop-recovery-failed');
  assert.ok((await w.states[B].read()).operation);
  assert.equal((await tx.status()).transaction, null);
  assert.equal((await tx.status()).lastCommitted.receipt?.id, pending.id);
  port = portFor(tx);
  const afterRestart = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: w.states[B], desktop: port, deviceId: B, vaultId: w.vaultId, dshVersion: version, passphraseProvider: async () => w.passphrase, now: w.clock });
  const recovered = await afterRestart.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-receipt-verified');
  assert.equal((await w.states[B].read()).operation, null);
  const finalLocal = await port.capture();
  assert.equal(finalLocal.items.find((entry) => entry.key === `plugin-config:${id}#${name}#watch`)?.value, true);
  const finalRemote = await w.readRemoteItems();
  assert.equal(finalRemote.items.find((entry) => entry.key === `plugin-config:${id}#${name}#watch`)?.value, true);
  assert.equal(firstHost.calls.filter((call) => call.method === 'installBundle').length, 1);
  assert.equal(host.calls.filter((call) => call.method === 'installBundle').length, 0);
  assert.equal(w.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE']), writesBefore);
});

test('M4 projection and M6 port preserve managed order for a real M5 non-last package replacement', async (t) => {
  const name = 'dsh-old-bundle';
  const fixture = await makeFixture({
    initialDependencies: { [name]: '1.0.0', 'dsh-other-bundle': '1.0.0' },
    packages: { [name]: { name, version: '1.0.0', bundle: true, versions: { '1.0.1': { version: '1.0.1', bundle: true } } } },
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const manifest = JSON.parse(await fixture.file('package.json'));
  manifest.dsh.profile.bundles.push('dsh-other-bundle');
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
  const beforeOrder = [...manifest.dsh.profile.bundles];
  const host = makeLiveHost(fixture, { bundleReorder: true });
  const tx = await createTransaction(fixture, { host });
  const roots = { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome };
  const m4 = await import('../../src/snapshot/index.mjs');
  const snapshotCapture = async () => {
    const inventory = await host.inventory();
    const portable = inventory.plugins.filter((entry) => [name, 'dsh-other-bundle'].includes(entry.slot));
    inventory.plugins = portable.map((entry) => ({ ...entry, patchId: entry.slot === name ? 'old-plugin' : 'other-plugin' }));
    inventory.rows = inventory.plugins.map((entry) => ({ id: entry.patchId, name: entry.name, slot: entry.slot, managed: true, disabled: false }));
    inventory.rowOrder = inventory.rows.map((entry) => entry.id);
    return captureSnapshot({ profileDir: fixture.profileDir, dshHome: fixture.dshHome, agentsHome: fixture.agentsHome, dshVersion: '0.2.2-rc.5', inventory, pluginConfigs: [] });
  };
  const target = async () => {
    const inventory = await host.inventory();
    return { roots, installed: inventory.plugins, rows: inventory.rows, localMappings: [], bundleOrder: inventory.bundleOrder };
  };
  const port = buildDesktopPort({ profileDir: fixture.profileDir, dshVersion: '0.2.2-rc.5', captureSnapshot: snapshotCapture, projectSnapshot: m4.projectSnapshot, transaction: tx, target });
  const current = await port.capture();
  const before = current.items.find((entry) => entry.key === `plugin:${name}`);
  assert.ok(before, JSON.stringify(current.omissions));
  const desiredValue = { ...before.value, version: '1.0.1', source: { kind: 'registry', name, version: '1.0.1' }, contentFingerprint: await fixture.packageFingerprint(name, '1.0.1') };
  const desired = { ...before, value: desiredValue, fingerprint: itemFingerprint('plugin', desiredValue) };
  let capturedRequest = null;
  const capturingTx = { ...tx, async apply(request) { capturedRequest = request; return tx.apply(request); } };
  const capturingPort = buildDesktopPort({ profileDir: fixture.profileDir, dshVersion: '0.2.2-rc.5', captureSnapshot: snapshotCapture, projectSnapshot: m4.projectSnapshot, transaction: capturingTx, target });
  const result = await capturingPort.apply({ planRevision: 'non-last-replacement', expectedLocalDigest: await capturingPort.localDigest(), actions: [{ key: before.key, kind: 'plugin', action: 'restore', item: desired }], affected: [{ key: before.key, kind: 'plugin', beforeFingerprint: before.fingerprint, afterFingerprint: desired.fingerprint, action: 'restore' }] });
  assert.ok(['committed', 'activation-deferred'].includes(result.status), JSON.stringify(result));
  assert.ok(capturedRequest, 'the port must reach M5 with a request');
  assert.deepEqual(capturedRequest.order.bundles, beforeOrder);
  assert.ok(capturedRequest.order.managedSlots.includes(name), JSON.stringify(capturedRequest.order));
  assert.deepEqual(capturedRequest.packages.actions.filter((entry) => entry.slot === name).map((entry) => entry.action), ['install']);
  assert.notEqual(result.code, 'bundle-order-unrecoverable');
  const replayFixture = await makeFixture({
    initialDependencies: { [name]: '1.0.0', 'dsh-other-bundle': '1.0.0' },
    packages: { [name]: { name, version: '1.0.0', bundle: true, versions: { '1.0.1': { version: '1.0.1', bundle: true } } } },
  });
  t.after(() => rm(replayFixture.root, { recursive: true, force: true }));
  const replayManifest = JSON.parse(await replayFixture.file('package.json'));
  replayManifest.dsh.profile.bundles.push('dsh-other-bundle');
  await replayFixture.write('package.json', `${JSON.stringify(replayManifest, null, 2)}\n`);
  const replayHost = makeLiveHost(replayFixture, { bundleReorder: true });
  const replayTx = await createTransaction(replayFixture, { host: replayHost });
  const replay = await replayTx.apply(capturedRequest);
  assert.notEqual(replay.code, 'bundle-order-unrecoverable', JSON.stringify(replay));
  assert.ok(replay.ok === true || replay.status === 'activation-deferred', JSON.stringify(replay));
  const replayOrder = JSON.parse(await replayFixture.file('package.json')).dsh.profile.bundles;
  assert.deepEqual(replayOrder.filter((entry) => [name, 'dsh-other-bundle'].includes(entry)).sort(), ['dsh-old-bundle', 'dsh-other-bundle']);
});

test('restore with a real M5 pending transaction can roll back after quit', async (t) => {
  const name = '@deepseek-ai/dsh-skill-filesystem';
  const version = '0.2.2-rc.5';
  const fixture = await makeFixture({ packages: { [name]: { name, version, bundle: true } } });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const file = join(fixture.agentsHome, 'AGENTS.md');
  await writeFile(file, 'before restore\n');
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const host = makeLiveHost(fixture);
  const capture = async () => {
    const inventory = await host.inventory();
    return captureSnapshot({ profileDir: fixture.profileDir, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'], dshVersion: version, inventory: { ...inventory, plugins: [], rows: [], bundleOrder: [], rowOrder: [] }, pluginConfigs: [] });
  };
  const target = async () => ({ roots, installed: (await host.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] });
  const tx = await createTransaction(fixture);
  const m4 = await import('../../src/snapshot/index.mjs');
  const port = buildDesktopPort({ profileDir: fixture.profileDir, dshVersion: version, captureSnapshot: capture, projectSnapshot: m4.projectSnapshot, transaction: tx, target });
  const w = await setupWorld(t, { desktopB: port });
  const local = await port.capture();
  const value = { name, slot: name, version, source: { kind: 'registry', name, version }, contentFingerprint: await fixture.packageFingerprint(name, version) };
  const plugin = { key: `plugin:${name}`, kind: 'plugin', category: 'plugin', value, fingerprint: itemFingerprint('plugin', value) };
  const remoteFile = fileItem('instruction', 'agents-home', 'AGENTS.md', 'server content\n');
  const blobs = new Map(local.blobs);
  blobs.set(remoteFile.item.value.contentDigest, remoteFile.blob);
  await w.publishDirect({ items: [...local.items.filter((item) => item.key !== remoteFile.item.key), plugin, remoteFile.item], blobs });
  const preview = await w.engines[B].preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const result = await w.engines[B].restore({ expectedHeadGeneration: preview.observation.headGeneration, confirmationTag: preview.observation.confirmationTag });
  assert.equal(result.status, 'pending', JSON.stringify(result));
  const op = (await w.states[B].read()).operation;
  const journal = (await tx.status()).transaction;
  assert.equal(journal.state, 'restart-pending');
  assert.equal(op.desktopTransactionId, journal.id);
  const fresh = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: w.states[B], desktop: port, deviceId: B, vaultId: w.vaultId, dshVersion: version, passphraseProvider: async () => w.passphrase, now: w.clock });
  const recovered = await fresh.recover({ rollbackAfterQuit: true });
  assert.equal(recovered.code, 'desktop-rolled-back', JSON.stringify(recovered));
  assert.equal((await w.states[B].read()).operation, null);
  assert.equal(await readFile(file, 'utf8'), 'before restore\n');
});
