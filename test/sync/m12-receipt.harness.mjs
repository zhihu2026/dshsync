import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createTransaction, digestFile, installAction, makeFixture, makeLiveHost, requestWith } from '../desktop/helpers.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { captureSnapshot } from '../../src/snapshot/index.mjs';
import { createMemoryStateStore } from '../../src/sync/state.mjs';
import { settingItem } from './helpers/items.mjs';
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
      planRevision: op.planRevision,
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
