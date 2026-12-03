import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createSyncCoordinator } from '../../src/sync/index.mjs';
import { createInitialState, createMemoryStateStore, createFileStateStore } from '../../src/sync/state.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';

const upstream = await loadUpstream();
/**
 * The identity the Desktop journal carries for one writer call: the approved
 * preview plan revision plus the attempt id the coordinator persisted before
 * the write.
 */
function attemptPlanRevision(op) {
  const attempt = typeof op?.desktopAttemptId === 'string' && op.desktopAttemptId.length > 0 ? op.desktopAttemptId : null;
  if (attempt === null) return op?.planRevision ?? null;
  return `${op.planRevision}#${attempt}`;
}

const SKIP = upstream ? false : upstreamSkipReason;
const { pluginItem, orderItem, settingItem, fileItem } = upstream?.items ?? {};
const {
  DEVICE_A, DEVICE_B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT, setupWorld,
} = upstream?.world ?? {};
const { createPeerRegistry } = upstream?.vault ?? {};

function seed(world, options = {}) {
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', options.agents ?? 'v1\n');
  for (const item of [pluginItem('alpha', options.version ?? '1.0.0'), orderItem('order:bundles', ['alpha']), settingItem('plugin-config:row-1#alpha#color', options.color ?? 'blue'), file.item]) {
    world.desktops[DEVICE_A].setItem(item, item.kind === 'file' ? file.blob : undefined);
  }
  return { file };
}

async function bootstrap(world) {
  seed(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const init = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(init.status, 'applied', JSON.stringify(init));
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const joined = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(joined.status, 'applied', JSON.stringify(joined));
  return { init, preview, joined };
}

async function assertRejectCode(promise, code) {
  let error;
  try { await promise; } catch (caught) { error = caught; }
  assert.ok(error, `expected rejection ${code}`);
  assert.equal(error.code ?? error.message, code);
}

function engineFor(world, deviceId, options = {}) {
  const initial = createInitialState({ deviceId });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = world.paired;
  initial.settings = { mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin', 'instruction', 'skill'] };
  return createSyncEngine({
    plan: PLAN_PORT,
    store: options.store ?? world.stores[deviceId],
    peers: options.peers ?? world.peerRegistries[deviceId],
    snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT,
    desktop: options.desktop ?? world.desktops[deviceId],
    stateStore: options.stateStore ?? createMemoryStateStore(options.state ?? initial),
    deviceId,
    vaultId: world.vaultId,
    dshVersion: options.dshVersion ?? world.versions[deviceId],
    passphraseProvider: async () => options.passphrase ?? world.passphrase,
    now: world.clock,
  });
}

test('repair rejects wrong passphrase, missing peers and version mismatch before writing', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const invalid = Buffer.from('{broken-head', 'utf8');
  world.server.seedFile(`/dshsync/v1/${world.vaultId}/snapshots/head.json`, invalid);
  const status = await world.engines[DEVICE_A].status();
  assert.equal(status.remote.valid, false);

  const wrongPass = engineFor(world, DEVICE_A, {
    passphrase: 'wrong passphrase',
    peers: createPeerRegistry({ store: world.stores[DEVICE_A], passphrase: 'wrong passphrase', pairedDeviceIds: world.paired }),
    state: world.states[DEVICE_A].snapshot(),
  });
  const wrong = await wrongPass.repairRemote({
    expectedHeadGeneration: status.remote.headGeneration,
    confirmationTag: status.remote.invalid.confirmationTag,
  });
  assert.equal(wrong.status, 'blocked');
  assert.equal(wrong.code, 'passphrase');
  assert.deepEqual(world.server.read(`/dshsync/v1/${world.vaultId}/snapshots/head.json`), invalid);

  const snapshot = world.states[DEVICE_A].snapshot();
  snapshot.pairedDeviceIds = world.paired;
  const missingPeer = engineFor(world, DEVICE_A, { state: snapshot });
  await world.removePeerRecord(DEVICE_B);
  const missing = await missingPeer.repairRemote({
    expectedHeadGeneration: status.remote.headGeneration,
    confirmationTag: status.remote.invalid.confirmationTag,
  });
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.code, 'peer-version-missing');

  await world.registerVersion(DEVICE_B, '0.2.4-rc.1', 5);
  const mismatch = await world.engines[DEVICE_A].repairRemote({
    expectedHeadGeneration: status.remote.headGeneration,
    confirmationTag: status.remote.invalid.confirmationTag,
  });
  assert.equal(mismatch.status, 'blocked');
  assert.equal(mismatch.code, 'peer-version-mismatch');
  assert.deepEqual(world.server.read(`/dshsync/v1/${world.vaultId}/snapshots/head.json`), invalid);
});

test('capture omissions preserve remote items instead of deleting them', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_B].removeItem('file:instruction/agents-home/AGENTS.md');
  world.desktops[DEVICE_B].setOmissions([{ category: 'instruction', scope: 'agents-home', path: 'AGENTS.md', reason: 'file-too-large' }]);
  const remoteBefore = await world.readRemoteItems(DEVICE_A);
  const filesBefore = world.server.filePaths().slice();
  const localBefore = world.desktops[DEVICE_B].stateBytes();
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.ok(preview.keys.includes('file:instruction/agents-home/AGENTS.md'));
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore));
  assert.deepEqual(world.server.filePaths(), filesBefore);
  assert.equal((await world.readRemoteItems(DEVICE_A)).items.some((item) => item.key === 'file:instruction/agents-home/AGENTS.md'), true);
});

test('field overrides persist across unrelated apply and released fields force a server pull', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const beta = world.desktops[DEVICE_B];
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const pull = await world.engines[DEVICE_B].preview({});
  assert.equal((await world.engines[DEVICE_B].apply({ revision: pull.observation.planRevision })).status, 'applied');
  beta.setItem(settingItem(key, 'blue'));
  const override = await world.engines[DEVICE_B].preview({});
  assert.equal(override.localOnly.some((row) => row.key === key && row.reason === 'local-override'), true);

  world.desktops[DEVICE_A].setItem(pluginItem('alpha', '1.1.0'));
  const pluginPush = await world.engines[DEVICE_A].syncNow({});
  assert.equal(pluginPush.status, 'applied');
  const mixed = await world.engines[DEVICE_B].preview({});
  assert.equal(mixed.plan.items.some((entry) => entry.key === key), false, 'override stays protected');
  assert.equal((await world.engines[DEVICE_B].apply({ revision: mixed.observation.planRevision })).status, 'applied');
  const still = await world.engines[DEVICE_B].preview({});
  assert.equal(still.localOnly.some((row) => row.key === key && row.reason === 'local-override'), true, 'ledger survives unrelated apply');
  assert.equal(beta.listItems().find((item) => item.key === key).value, 'blue');

  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  const released = await world.engines[DEVICE_B].resumeFollow({ key });
  assert.equal(released.status, 'noop');
  const follow = await world.engines[DEVICE_B].preview({});
  assert.equal(follow.status, 'ready', JSON.stringify(follow));
  const action = follow.plan.items.find((entry) => entry.key === key);
  assert.equal(action.action, 'pull');
  assert.equal((await world.engines[DEVICE_B].apply({ revision: follow.observation.planRevision })).status, 'applied');
  assert.equal(beta.listItems().find((item) => item.key === key).value, 'green');
  assert.equal((await world.stateOf(DEVICE_B)).fieldOverrides.some((entry) => entry.key === key), false);
});

test('reopening a disabled category runs an approved server-authoritative first join for that category', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const beta = world.desktops[DEVICE_B];
  await world.engines[DEVICE_B].configure({ categories: ['plugin', 'skill'] });
  const localFile = fileItem('instruction', 'agents-home', 'AGENTS.md', 'local-only v2\n');
  beta.setItem(localFile.item, localFile.blob);
  assert.equal(beta.listItems().find((item) => item.key.startsWith('file:instruction')).value.contentDigest, localFile.item.value.contentDigest);
  const reopened = await world.engines[DEVICE_B].configure({ categories: ['plugin', 'instruction', 'skill'] });
  assert.equal(reopened.settings.categories.includes('instruction'), true);
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.confirmation.kind, 'category-rejoin');
  const action = preview.plan.items.find((entry) => entry.key.startsWith('file:instruction'));
  assert.equal(action.action, 'pull');
  assert.equal((await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true })).status, 'applied');
  assert.equal(beta.listItems().find((item) => item.key.startsWith('file:instruction')).value.contentDigest,
    world.desktops[DEVICE_A].listItems().find((item) => item.key.startsWith('file:instruction')).value.contentDigest);
  const undone = await world.engines[DEVICE_B].undo({ revision: (await world.stateOf(DEVICE_B)).undo.revision });
  assert.equal(undone.status, 'undone');
  assert.equal(beta.listItems().find((item) => item.key.startsWith('file:instruction')).value.contentDigest, localFile.item.value.contentDigest);
});

test('upgraded peers migrate the snapshot source only after explicit confirmation', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  for (const deviceId of [DEVICE_A, DEVICE_B]) {
    await world.registerVersion(deviceId, '0.2.3-rc.6', 4);
    world.rebuildEngine(deviceId, '0.2.3-rc.6');
  }
  const followerPreview = await world.engines[DEVICE_B].preview({});
  assert.equal(followerPreview.status, 'noop', 'follower must not advertise a publishable migration');
  assert.equal(followerPreview.confirmation.required, false);
  const followerHead = await world.stores[DEVICE_B].readHead();
  const followerApply = await world.engines[DEVICE_B].apply({ revision: followerPreview.observation.planRevision });
  assert.equal(followerApply.status, 'noop');
  assert.equal((await world.stores[DEVICE_B].readHead()).head.generation, followerHead.head.generation);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.status, 'noop');
  assert.equal(preview.migration.from, '0.2.2-rc.5');
  assert.equal(preview.confirmation.kind, 'snapshot-source-migration');
  const refused = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.code, 'confirmation-required');
  const headBefore = await world.stores[DEVICE_B].readHead();
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.migration, true);
  const headAfter = await world.stores[DEVICE_B].readHead();
  assert.notEqual(headAfter.head.generation, headBefore.head.generation);
  const remote = await world.readRemoteItems(DEVICE_B);
  assert.equal(remote.snapshot.source.dshVersion, '0.2.3-rc.6');
});

test('a pull-only migration publishes the approved new source instead of recording the old head', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  for (const deviceId of [DEVICE_A, DEVICE_B]) {
    await world.registerVersion(deviceId, '0.2.3-rc.6', 4);
    world.rebuildEngine(deviceId, '0.2.3-rc.6');
  }
  const remote = await world.readRemoteItems(DEVICE_A);
  const key = 'plugin-config:row-1#alpha#color';
  const items = remote.items.map((entry) => (entry.key === key ? settingItem(key, 'green') : entry));
  await world.publishDirect({ items, blobs: remote.snapshot?.blobs ?? new Map(), source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'test', profile: 'alpha' } });
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.status, 'ready');
  assert.equal(preview.migration.from, '0.2.2-rc.5');
  assert.equal(preview.plan.items.find((entry) => entry.key === key).action, 'pull');
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.migration, true);
  const after = await world.readRemoteItems(DEVICE_B);
  assert.equal(after.snapshot.source.dshVersion, '0.2.3-rc.6');
  assert.notEqual(after.head.generation, remote.head.generation);
});

test('a pending M5 journal without trusted identity stays unverified and is not recovered', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  assert.equal((await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision })).status, 'unknown');
  const stateStore = createMemoryStateStore(await world.states[DEVICE_B].read());
  let recovered = false;
  const desktop = {
    ...world.desktops[DEVICE_B],
    async status() { return { transaction: { state: 'applying', direction: 'apply' } }; },
    async recover() { recovered = true; return { status: 'rolled-back' }; },
  };
  const fresh = engineFor(world, DEVICE_B, { desktop, stateStore });
  const result = await fresh.recover();
  assert.deepEqual({ status: result.status, code: result.code ?? null, recovered, pending: Boolean((await stateStore.read()).operation) }, { status: 'unknown', code: 'desktop-transaction-unverified', recovered: false, pending: true });
  const noStatus = { ...desktop, status: undefined };
  const withoutStatus = await engineFor(world, DEVICE_B, { desktop: noStatus, stateStore }).recover();
  assert.equal(withoutStatus.code, 'desktop-transaction-unverified', JSON.stringify(withoutStatus));
  assert.equal(recovered, false);
  assert.ok((await stateStore.read()).operation);
});

test('recovery binds the exact M5 journal identity and passes expectedTransaction to the writer', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  assert.equal((await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision })).status, 'unknown');
  const stateStore = createMemoryStateStore(await world.states[DEVICE_B].read());
  const pending = await stateStore.read();
  pending.operation.desktopTransactionId = 'tx-bound';
  pending.operation.localDshVersion = world.versions[DEVICE_B];
  pending.operation.desktopJournalState = 'applying';
  pending.operation.desktopStartedAt = '2026-01-01T00:00:00.000Z';
  pending.operation.desktopEnvelopeDigest = 'env-bound';
  pending.operation.desktopRawBeforeDigest = 'raw-before';
  pending.operation.desktopRawAfterDigest = 'raw-after';
  pending.operation.desktopTransactionMode = 'offline';
  pending.operation.desktopTransactionReason = 'test-reason';
  await stateStore.write(pending);
  const op = (await stateStore.read()).operation;
  let recoverOptions = null;
  const desktop = {
    ...world.desktops[DEVICE_B],
    async status() {
      return { transaction: { state: 'applying', direction: 'apply', id: 'tx-bound', planRevision: attemptPlanRevision(op), dshVersion: op.localDshVersion, mode: op.desktopTransactionMode, reason: op.desktopTransactionReason, startedAt: op.desktopStartedAt, envelopeDigest: op.desktopEnvelopeDigest, rawBeforeDigest: op.desktopRawBeforeDigest, rawAfterDigest: op.desktopRawAfterDigest, approvedSnapshotDigest: op.approvedSnapshotDigest, approvedLocalDigest: op.approvedLocalDigest, expectedAfterSnapshotDigest: op.expectedAfterSnapshotDigest } };
    },
    async recover(options) { recoverOptions = options; return { status: 'committed', transactionId: 'tx-bound' }; },
  };
  const fresh = engineFor(world, DEVICE_B, { desktop, stateStore });
  const result = await fresh.recover();
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(recoverOptions.expectedTransaction.id, 'tx-bound');
  assert.equal(recoverOptions.expectedTransaction.planRevision, attemptPlanRevision(op));
  assert.equal(recoverOptions.expectedTransaction.direction, 'apply');
});

test('a bound deferred live journal with no verified after image remains pending through recovery', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  assert.equal((await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision })).status, 'unknown');
  const stateStore = createMemoryStateStore(await world.states[DEVICE_B].read());
  const state = await stateStore.read();
  Object.assign(state.operation, { desktopTransactionId: 'tx-deferred', localDshVersion: world.versions[DEVICE_B], desktopJournalState: 'restart-pending', desktopStartedAt: '2026-01-01T00:00:00.000Z', desktopEnvelopeDigest: 'sha256:sha256:bound', desktopRawBeforeDigest: 'sha256:before', desktopRawAfterDigest: null, desktopTransactionMode: 'live', desktopTransactionReason: 'row-not-yet-addressable' });
  await stateStore.write(state);
  const op = state.operation;
  let expected;
  const desktop = { ...world.desktops[DEVICE_B], async status() { return { transaction: { identityVersion: 1, id: op.desktopTransactionId, direction: 'apply', state: op.desktopJournalState, planRevision: attemptPlanRevision(op), dshVersion: op.localDshVersion, mode: 'live', reason: 'row-not-yet-addressable', startedAt: op.desktopStartedAt, envelopeDigest: 'sha256:bound', rawBeforeDigest: op.desktopRawBeforeDigest, rawAfterDigest: null, approvedSnapshotDigest: op.approvedSnapshotDigest, approvedLocalDigest: op.approvedLocalDigest, expectedAfterSnapshotDigest: op.expectedAfterSnapshotDigest } }; }, async recover(options) { expected = options.expectedTransaction; return { status: 'restart-pending', code: 'row-not-yet-addressable' }; } };
  const result = await engineFor(world, DEVICE_B, { desktop, stateStore }).recover();
  assert.equal(result.status, 'pending', JSON.stringify(result));
  assert.equal(expected.rawAfterDigest, null);
  assert.equal(expected.envelopeDigest, 'sha256:bound');
  assert.ok((await stateStore.read()).operation);
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === key).value, 'blue');
  const noVerifiedImage = { ...desktop, async recover() { return { status: 'committed' }; } };
  const unverified = await engineFor(world, DEVICE_B, { desktop: noVerifiedImage, stateStore }).recover();
  assert.equal(unverified.code, 'desktop-after-image-unverified', JSON.stringify(unverified));
  assert.ok((await stateStore.read()).operation);
  let repeated = false;
  const lostReply = { ...desktop, async status() { return { transaction: null, lastCommitted: { transactionId: op.desktopTransactionId } }; }, async recover() { repeated = true; return { status: 'nothing' }; }, async apply() { repeated = true; return { status: 'committed' }; } };
  const lost = await engineFor(world, DEVICE_B, { desktop: lostReply, stateStore }).recover();
  assert.equal(lost.code, 'desktop-after-image-unverified', JSON.stringify(lost));
  assert.equal(repeated, false);
  assert.ok((await stateStore.read()).operation);
  expected = undefined;
  const ordinary = { ...desktop, async status() { const status = await desktop.status(); status.transaction.reason = 'packaged-no-restart'; return status; } };
  const refused = await engineFor(world, DEVICE_B, { desktop: ordinary, stateStore }).recover();
  assert.equal(refused.code, 'desktop-transaction-unverified', JSON.stringify(refused));
  assert.equal(expected, undefined);
  assert.ok((await stateStore.read()).operation);

  const receipt = { identityVersion: 1, id: op.desktopTransactionId, direction: 'apply', planRevision: attemptPlanRevision(op), dshVersion: op.localDshVersion, approvedSnapshotDigest: op.approvedSnapshotDigest, approvedLocalDigest: op.approvedLocalDigest, expectedAfterSnapshotDigest: op.expectedAfterSnapshotDigest, rawAfterDigest: `sha256:${'a'.repeat(64)}`, verificationState: 'verified' };
  let controlDigest = receipt.rawAfterDigest;
  let currentReceipt = receipt;
  let mutatorCalled = false;
  const completedDesktop = { ...world.desktops[DEVICE_B], async status() { return { transaction: null, lastCommitted: { state: 'committed', transactionId: op.desktopTransactionId, receipt: currentReceipt } }; }, async localDigest() { return controlDigest; }, async recover() { mutatorCalled = true; throw new Error('must not replay'); }, async apply() { mutatorCalled = true; throw new Error('must not reapply'); } };
  const receiptStore = createMemoryStateStore(state);
  let completed = await engineFor(world, DEVICE_B, { desktop: completedDesktop, stateStore: receiptStore }).recover();
  assert.equal(completed.code, 'desktop-after-image-unverified', JSON.stringify(completed));
  assert.equal(mutatorCalled, false);
  assert.ok((await receiptStore.read()).operation);
  world.desktops[DEVICE_B].setItem(settingItem(key, 'green'));
  controlDigest = `sha256:${'b'.repeat(64)}`;
  completed = await engineFor(world, DEVICE_B, { desktop: completedDesktop, stateStore: receiptStore }).recover();
  assert.equal(completed.code, 'desktop-after-image-unverified', JSON.stringify(completed));
  controlDigest = receipt.rawAfterDigest;
  currentReceipt = { ...receipt, id: 'other-transaction' };
  completed = await engineFor(world, DEVICE_B, { desktop: completedDesktop, stateStore: receiptStore }).recover();
  assert.equal(completed.code, 'desktop-after-image-unverified', JSON.stringify(completed));
  currentReceipt = receipt;
  const unavailableStore = { ...world.stores[DEVICE_B], async readRevision() { throw new Error('revision unavailable'); } };
  completed = await engineFor(world, DEVICE_B, { desktop: completedDesktop, stateStore: receiptStore, store: unavailableStore }).recover();
  assert.equal(completed.code, 'recovery-snapshot-unverified', JSON.stringify(completed));
  assert.equal(mutatorCalled, false);
  assert.ok((await receiptStore.read()).operation);
  const remoteWrites = world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE']);
  completed = await engineFor(world, DEVICE_B, { desktop: completedDesktop, stateStore: receiptStore, passphrase: 'incorrect passphrase' }).recover();
  assert.equal(completed.code, 'recovery-snapshot-unverified', JSON.stringify(completed));
  assert.equal(mutatorCalled, false);
  assert.equal(world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE']), remoteWrites);
  assert.ok((await receiptStore.read()).operation);
  completed = await engineFor(world, DEVICE_B, { desktop: completedDesktop, stateStore: receiptStore }).recover();
  assert.equal(completed.status, 'applied', JSON.stringify(completed));
  assert.equal((await receiptStore.read()).operation, null);
  assert.equal(mutatorCalled, false);
  assert.equal(JSON.stringify(completed).includes(receipt.rawAfterDigest), false);
});

test('a replayed pure pull records the verified remote revision as its base', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  const attempted = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(attempted.status, 'unknown', JSON.stringify(attempted));
  const stateStore = createMemoryStateStore(await world.states[DEVICE_B].read());
  const fresh = engineFor(world, DEVICE_B, { stateStore });
  const recovered = await fresh.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === key).value, 'green');
  const head = await world.stores[DEVICE_A].readHead();
  assert.equal((await stateStore.read()).baseRevisionId, head.head.revision);
});

test('a blocked automatic tick preserves the foreground choice preview for a later apply', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  world.desktops[DEVICE_B].setItem(settingItem(key, 'red'));
  const foreground = await world.engines[DEVICE_B].preview({});
  assert.equal(foreground.status, 'conflict', JSON.stringify(foreground));
  const tick = await world.engines[DEVICE_B].automaticTick();
  assert.equal(['blocked', 'conflict', 'stale-preview'].includes(tick.status), true, JSON.stringify(tick));
  const applied = await world.engines[DEVICE_B].apply({ revision: foreground.observation.planRevision, choices: [{ key, choice: 'remote' }] });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === key).value, 'green');
});

test('a settled no-op automatic tick preserves the foreground preview for the owner apply', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const foreground = await world.engines[DEVICE_B].preview({});
  assert.equal(foreground.status, 'noop', JSON.stringify(foreground));
  const tick = await world.engines[DEVICE_B].automaticTick();
  assert.equal(tick.status, 'noop', JSON.stringify(tick));
  const applied = await world.engines[DEVICE_B].apply({ revision: foreground.observation.planRevision });
  assert.deepEqual({ status: applied.status, code: applied.code ?? null }, { status: 'noop', code: null });
});

test('a partial-category no-op does not advance the global common base', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const baseBefore = (await world.stateOf(DEVICE_B)).baseRevisionId;
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'server instruction v2\n');
  world.desktops[DEVICE_A].setItem(file.item, file.blob);
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const partial = await world.engines[DEVICE_B].preview({ categories: ['plugin'] });
  assert.equal(partial.status, 'noop', JSON.stringify(partial));
  const applied = await world.engines[DEVICE_B].apply({ revision: partial.observation.planRevision });
  assert.equal(applied.status, 'noop', JSON.stringify(applied));
  assert.equal((await world.stateOf(DEVICE_B)).baseRevisionId, baseBefore);
  const full = await world.engines[DEVICE_B].preview({});
  assert.equal(full.plan.items.find((entry) => entry.key.startsWith('file:instruction')).action, 'pull');
});

test('a persisted category subset applies normally without advancing the global base, and rejoin pulls the unselected change', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const baseBefore = (await world.stateOf(DEVICE_B)).baseRevisionId;
  const key = 'plugin-config:row-1#alpha#color';
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'server instruction v2\n');
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  world.desktops[DEVICE_A].setItem(file.item, file.blob);
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  await world.engines[DEVICE_B].configure({ categories: ['plugin', 'skill'] });
  const subset = await world.engines[DEVICE_B].preview({});
  assert.equal(subset.status, 'ready', JSON.stringify(subset));
  const applied = await world.engines[DEVICE_B].apply({ revision: subset.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal((await world.stateOf(DEVICE_B)).baseRevisionId, baseBefore);
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === key).value, 'green');
  await world.engines[DEVICE_B].configure({ categories: ['plugin', 'instruction', 'skill'] });
  const rejoin = await world.engines[DEVICE_B].preview({});
  assert.equal(rejoin.status, 'ready', JSON.stringify(rejoin));
  const instruction = rejoin.plan.items.find((entry) => entry.key.startsWith('file:instruction'));
  assert.equal(instruction.action, 'pull');
  assert.equal((await world.engines[DEVICE_B].apply({ revision: rejoin.observation.planRevision, confirmFirstPull: true })).status, 'applied');
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key.startsWith('file:instruction')).value.contentDigest, file.item.value.contentDigest);
});

test('a partial-category apply records only the processed category as common history', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const baseBefore = (await world.stateOf(DEVICE_B)).baseRevisionId;
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const partial = await world.engines[DEVICE_B].preview({ categories: ['plugin'] });
  assert.equal(partial.status, 'ready', JSON.stringify(partial));
  const applied = await world.engines[DEVICE_B].apply({ revision: partial.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'green');
  const state = await world.stateOf(DEVICE_B);
  assert.equal(state.categoryBases.plugin, (await world.stores[DEVICE_A].readHead()).head.revision);
  assert.equal(state.categoryBases.instruction, baseBefore);
  assert.equal(state.baseRevisionId, baseBefore, 'a scoped apply keeps the last full common base');
});

test('a full follow pull advances the common base to the applied server revision', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const head = (await world.stores[DEVICE_A].readHead()).head.revision;
  const followed = await world.engines[DEVICE_B].followOnce();
  assert.equal(followed.status, 'applied', JSON.stringify(followed));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'green');
  assert.equal((await world.stateOf(DEVICE_B)).baseRevisionId, head);
});

test('a scoped follow does not record an unpulled category as common history', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'server instruction\n');
  world.desktops[DEVICE_A].setItem(file.item, file.blob);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const scoped = await world.engines[DEVICE_B].followOnce({ categories: ['plugin'] });
  assert.ok(['applied', 'noop'].includes(scoped.status), JSON.stringify(scoped));
  const state = await world.stateOf(DEVICE_B);
  const head = (await world.stores[DEVICE_A].readHead()).head.revision;
  assert.notEqual(state.categoryBases.instruction, head, 'an unpulled category must not adopt the newer server revision');
  assert.equal(state.categoryBases.plugin, head);
  const full = await world.engines[DEVICE_B].preview({});
  const instruction = full.plan.items.find((entry) => entry.key.startsWith('file:instruction'));
  assert.equal(instruction?.action, 'pull', JSON.stringify(full.plan.summary));
});

test('preview and apply let Desktop validate a row deleted by its bundle uninstall', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  const row = settingItem('plugin-row:row-1#alpha', { name: 'alpha', disabled: false });
  world.desktops[DEVICE_A].setItem(row);
  world.desktops[DEVICE_A].setItem(orderItem('order:rows', ['row-1']));
  await bootstrap(world);
  const source = world.desktops[DEVICE_A];
  source.removeItem('plugin:alpha');
  source.removeItem(row.key);
  source.removeItem('plugin-config:row-1#alpha#color');
  source.setItem(orderItem('order:rows', []));
  source.setItem(orderItem('order:bundles', []));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const destination = world.engines[DEVICE_B];
  const head = (await world.stores[DEVICE_A].readHead()).head.revision;
  assert.equal((await destination.preview()).effect?.reason, 'row-removal-unsupported');
  let allow = false;
  world.desktops[DEVICE_B].preflight = async ({ actions }) => {
    assert.deepEqual(actions.filter((action) => action.action === 'delete').map((action) => action.key).sort(),
      ['plugin-config:row-1#alpha#color', 'plugin-row:row-1#alpha', 'plugin:alpha']);
    return allow ? { status: 'ready' } : { status: 'rejected', code: 'uninstall-unavailable' };
  };
  const blocked = await destination.preview();
  assert.equal(blocked.code, 'uninstall-unavailable', JSON.stringify(blocked));
  assert.ok(world.desktops[DEVICE_B].listItems().some((item) => item.key === row.key));
  allow = true;
  const preview = await destination.preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await destination.apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.deepEqual(applied.changed, { local: 5, remote: 0 });
  assert.deepEqual(world.desktops[DEVICE_B].listItems(), source.listItems());
  assert.equal((await world.stores[DEVICE_A].readHead()).head.revision, head);
});

test('a mixed plan with an unsupported row reorder is refused before publishing', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  const remote = fileItem('instruction', 'agents-home', 'AGENTS.md', 'remote instruction\n');
  world.desktops[DEVICE_A].setItem(remote.item, remote.blob);
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  world.desktops[DEVICE_B].setItem(orderItem('order:rows', ['row-1', 'row-2']));
  world.desktops[DEVICE_B].preflight = async () => ({ status: 'rejected', code: 'unsupported-effect' });
  const headBefore = (await world.stores[DEVICE_A].readHead()).head.revision;
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.code, 'unsupported-effect', JSON.stringify(applied));
  assert.equal((await world.stores[DEVICE_A].readHead()).head.revision, headBefore, 'a refused local effect must not publish');
});

test('a superseded legacy operation without retirement proof keeps its WAL', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const preview = await world.engines[DEVICE_B].preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  assert.equal((await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision })).status, 'unknown');
  world.desktops[DEVICE_A].setItem(settingItem(key, 'amber'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const stateStore = createMemoryStateStore(await world.states[DEVICE_B].read());
  const before = await stateStore.read();
  const recovered = await engineFor(world, DEVICE_B, { stateStore }).recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'recovery-head-changed');
  assert.equal((await stateStore.read()).operation.id, before.operation.id);
});

test('a first join that re-enabled a category seeds instead of refusing a scoped base', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  await world.engines[DEVICE_A].configure({ categories: ['plugin', 'skill'] });
  await world.engines[DEVICE_A].configure({ categories: ['plugin', 'instruction', 'skill'] });
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'blue'));
  const preview = await world.engines[DEVICE_A].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const seeded = await world.engines[DEVICE_A].apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  assert.ok((await world.stores[DEVICE_A].readHead()).head);
});

test('a subset first adoption does not demand first-join confirmation again on the next tick', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'blue'));
  assert.equal((await world.engines[DEVICE_A].syncNow({ seed: true })).status, 'applied');
  await world.engines[DEVICE_B].configure({ categories: ['plugin'] });
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const adopted = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(adopted.status, 'applied', JSON.stringify(adopted));
  const tick = await world.engines[DEVICE_B].automaticTick();
  assert.notEqual(tick.code, 'confirmation-required', JSON.stringify(tick));
});

test('a refused connection keeps a legacy unbound record byte-identical', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const initial = createInitialState({ deviceId: DEVICE_B });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = [DEVICE_A, DEVICE_B];
  initial.baseRevisionId = (await world.stores[DEVICE_B].readHead()).head.revision;
  initial.connectionId = null;
  const stateStore = createMemoryStateStore(initial);
  const before = JSON.stringify(stateStore.snapshot());
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets: { passphrase: async () => 'incorrect passphrase', webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }) },
    ports: { state: stateStore },
  });
  const preview = await coordinator.preview({});
  assert.equal(preview.code, 'passphrase', JSON.stringify(preview));
  assert.equal(JSON.stringify(stateStore.snapshot()), before);
  const synced = await coordinator.syncNow({});
  assert.equal(synced.code, 'passphrase', JSON.stringify(synced));
  assert.equal(JSON.stringify(stateStore.snapshot()), before);
});

test('a refused apply restores the connection record and local base after an unbound rebind', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  const base = world.server.url;
  const endpoint = (() => { const url = new URL(base); return `${url.origin}${url.pathname.replace(/\/+$/, '')}`; })();
  const initial = createInitialState({ deviceId: DEVICE_A });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = [DEVICE_A, DEVICE_B];
  initial.connectionId = createHash('sha256').update(`${endpoint}\u0000u\u0000${world.vaultId}`).digest('hex');
  initial.baseRevisionId = 'base-before-refusal';
  const stateStore = createMemoryStateStore(initial);
  const before = JSON.stringify(stateStore.snapshot());
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_A], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: base, username: 'u', password: 'p', vaultId: 'other-vault' }) },
    ports: { state: stateStore },
  });
  const result = await coordinator.apply({ revision: 'sha256:unapproved' });
  assert.deepEqual({ status: result.status, code: result.code }, { status: 'blocked', code: 'connection-changed' });
  assert.equal(JSON.stringify(stateStore.snapshot()), before, 'a refused apply must retain the previous connection/base record');
});

test('the real facade preserves a preview across an unchanged settings mirror and forwards runningHost', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  seed(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  assert.equal((await world.engines[DEVICE_A].syncNow({ seed: true })).status, 'applied');
  const stateStore = createMemoryStateStore(createInitialState({ deviceId: DEVICE_B }));
  const ports = {
    plan: PLAN_PORT,
    store: world.stores[DEVICE_B],
    peers: world.peerRegistries[DEVICE_B],
    snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT,
    desktop: world.desktops[DEVICE_B],
    state: stateStore,
  };
  let mirrored = null;
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin', 'instruction', 'skill'] }), update: async (patch) => { mirrored = patch; } },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }) },
    ports,
  });
  const initial = createInitialState({ deviceId: DEVICE_B });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = [DEVICE_A, DEVICE_B];
  initial.settings.mode = 'follow-server';
  await stateStore.write(initial);
  const preview = await coordinator.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  await coordinator.updateSettings({ mode: 'follow-server', follow: true, intervalMinutes: 15, categories: ['plugin', 'instruction', 'skill'] });
  assert.ok(mirrored);
  const tick = await coordinator.automaticTick();
  assert.equal(['blocked', 'stale-preview', 'conflict'].includes(tick.status), true, JSON.stringify(tick));
  const applied = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));

  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const pull = await coordinator.preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  assert.equal((await coordinator.apply({ revision: pull.observation.planRevision })).status, 'unknown');
  const pending = await stateStore.read();
  pending.operation.desktopTransactionId = 'tx-facade';
  pending.operation.desktopJournalState = 'applying';
  pending.operation.desktopStartedAt = '2026-01-01T00:00:00.000Z';
  pending.operation.desktopEnvelopeDigest = 'env-facade';
  pending.operation.desktopRawBeforeDigest = 'raw-before-facade';
  pending.operation.desktopRawAfterDigest = 'raw-after-facade';
  pending.operation.desktopTransactionMode = 'offline';
  pending.operation.desktopTransactionReason = 'facade-reason';
  pending.operation.localDshVersion = world.versions[DEVICE_B];
  await stateStore.write(pending);
  const op = (await stateStore.read()).operation;
  let recoverInput = null;
  world.desktops[DEVICE_B].status = async () => ({ transaction: { state: 'applying', direction: 'apply', id: 'tx-facade', planRevision: attemptPlanRevision(op), dshVersion: op.localDshVersion, mode: 'offline', reason: 'facade-reason', startedAt: '2026-01-01T00:00:00.000Z', envelopeDigest: 'env-facade', rawBeforeDigest: 'raw-before-facade', rawAfterDigest: 'raw-after-facade', approvedSnapshotDigest: op.approvedSnapshotDigest, approvedLocalDigest: op.approvedLocalDigest, expectedAfterSnapshotDigest: op.expectedAfterSnapshotDigest } });
  world.desktops[DEVICE_B].recover = async (options) => { recoverInput = options; return { status: 'committed', transactionId: 'tx-facade' }; };
  const recovered = await coordinator.recover({ runningHost: { pid: 4242, bootId: 'boot-test', inventory: { dshVersion: world.versions[DEVICE_B] } } });
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recoverInput.expectedTransaction.id, 'tx-facade');
  assert.equal(recoverInput.expectedTransaction.state, 'applying');
  assert.equal(recoverInput.expectedTransaction.startedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(recoverInput.expectedTransaction.envelopeDigest, 'env-facade');
  assert.equal(recoverInput.runningHost.pid, 4242);
  const replacement = await coordinator.preview({});
  await coordinator.updateSettings({ categories: ['plugin', 'skill'] });
  const stale = await coordinator.apply({ revision: replacement.observation.planRevision });
  assert.equal(stale.status, 'stale-preview', JSON.stringify(stale));
});

test('a pending write fences automatic ticks and recovery does not duplicate the publish', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  seed(world);
  let calls = 0;
  const store = {
    ...world.stores[DEVICE_A],
    async publish(options) {
      calls += 1;
      if (calls === 1) return { status: 'unknown', revisionId: createHash('sha256').update(options.sealedBytes).digest('hex') };
      return world.stores[DEVICE_A].publish(options);
    },
  };
  const engine = engineFor(world, DEVICE_A, { store, desktop: world.desktops[DEVICE_A], stateStore: world.states[DEVICE_A] });
  await engine.configure({ mode: 'bidirectional' });
  const first = await engine.syncNow({ seed: true });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  assert.equal((await world.stateOf(DEVICE_A)).operation?.phase ?? null, 'remote-pending');
  const tick = await engine.automaticTick();
  assert.equal(tick.status, 'blocked', JSON.stringify(tick));
  assert.equal(tick.code, 'operation-pending');
  assert.equal(calls, 1, 'no second publish while pending');
  const recovered = await engine.recover();
  assert.equal(recovered.status, 'noop');
  assert.equal(recovered.code, 'write-not-applied');
  const preview = await engine.preview({});
  const retried = await engine.apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(retried.status, 'applied', JSON.stringify(retried));
  assert.equal(calls, 2);
});

test('restart after a committed remote write resumes one local apply and keeps undo', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_B].setItem(pluginItem('alpha', '1.1.0'));
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready');
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'unknown', JSON.stringify(applied));
  assert.equal((await world.stateOf(DEVICE_B)).operation.phase !== 'completed', true);
  const restarted = engineFor(world, DEVICE_B, { stateStore: world.states[DEVICE_B] });
  const recovered = await restarted.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.recovered, true);
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'green');
  assert.equal((await world.stateOf(DEVICE_B)).operation, null);
  assert.equal((await world.engines[DEVICE_B].undo({ revision: recovered.undoRevision })).status, 'undone');
});

test('approval binding rejects missing revisions and carries first-adoption input through syncNow', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  seed(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  await world.engines[DEVICE_A].syncNow({ seed: true });
  const localOnlyFile = fileItem('skill', 'agents-home', 'beta.md', 'local\n');
  world.desktops[DEVICE_B].setItem(localOnlyFile.item, localOnlyFile.blob);
  const preview = await world.engines[DEVICE_B].preview({});
  const withoutRevision = await world.engines[DEVICE_B].apply({});
  assert.equal(withoutRevision.status, 'stale-preview');
  assert.equal(withoutRevision.code, 'revision-missing');
  const viaSync = await world.engines[DEVICE_B].syncNow({ confirmFirstPull: true });
  assert.equal(viaSync.status, 'applied', JSON.stringify(viaSync));
});

test('uncertain writes and conflicts never expose raw values or validators', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'red'));
  const conflict = await world.engines[DEVICE_B].preview({});
  assert.equal(conflict.status, 'conflict');
  const refused = await world.engines[DEVICE_B].apply({ revision: conflict.observation.planRevision });
  const text = JSON.stringify(refused);
  assert.equal(text.includes('"green"'), false);
  assert.equal(text.includes('"red"'), false);

  let calls = 0;
  const store = { ...world.stores[DEVICE_A], async publish(options) { calls += 1; return { status: 'unknown', revisionId: createHash('sha256').update(options.sealedBytes).digest('hex') }; } };
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'violet'));
  const engine = engineFor(world, DEVICE_A, { store, stateStore: world.states[DEVICE_A] });
  const preview = await engine.preview({});
  const unknown = await engine.apply({ revision: preview.observation.planRevision });
  assert.equal(unknown.status, 'unknown');
  const pendingText = JSON.stringify(unknown);
  assert.equal(pendingText.includes('validator'), false);
  assert.equal(pendingText.includes('etag'), false);
  assert.equal(pendingText.includes(world.passphrase), false);
});

test('M7 facade rejects a mismatched expected generation and clears its preview', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  let stateStore = createMemoryStateStore(world.states[DEVICE_B].snapshot());
  const ports = { plan: PLAN_PORT, store: world.stores[DEVICE_B], peers: world.peerRegistries[DEVICE_B], snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, desktop: world.desktops[DEVICE_B], state: stateStore };
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_B], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: 'http://127.0.0.1:1/', vaultId: world.vaultId }) },
    ports,
  });
  const stale = await coordinator.preview({ expectedHeadGeneration: 'wrong-generation' });
  assert.equal(stale.status, 'stale-preview');
  const applied = await coordinator.apply({ revision: 'sha256:none' });
  assert.equal(applied.status, 'stale-preview');
});

test('opaque M10 token is used for effect and unmatched weak ETags fail closed', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const real = world.stores[DEVICE_A];
  const realHead = await real.readHead();
  const token = 'digest:opaque-head-token';
  let expected;
  let publishedOnce = false;
  const store = {
    ...real,
    async readHead(options) {
      const head = await real.readHead(options);
      return { ...head, token: publishedOnce && typeof head.token === 'string' ? head.token : token };
    },
    async publish(options) {
      expected = options.expectedEtag;
      publishedOnce = true;
      return real.publish({ ...options, expectedEtag: realHead.etag });
    },
  };
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const engine = engineFor(world, DEVICE_A, { store, stateStore: world.states[DEVICE_A] });
  await engine.configure({ mode: 'bidirectional' });
  const preview = await engine.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await engine.apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(expected, token);

  const weakStore = {
    ...real,
    async readHead() {
      const head = await real.readHead();
      return { head: head.head, etag: 'W/"weak-etag"', token: null, invalid: null };
    },
  };
  const weakEngine = engineFor(world, DEVICE_A, { store: weakStore, stateStore: createMemoryStateStore(createInitialState({ deviceId: DEVICE_A })) });
  const weak = await weakEngine.preview({});
  assert.equal(weak.status, 'blocked');
  assert.equal(weak.code, 'weak-etag');
  assert.equal(JSON.stringify(weak).includes('W/'), false, 'raw weak ETag must not leak into DTO');
});

test('undo restores file bytes from the durable undo record after restart', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  const fileA = fileItem('instruction', 'agents-home', 'AGENTS.md', 'v1\n');
  for (const item of [pluginItem('alpha', '1.0.0'), orderItem('order:bundles', ['alpha']), fileA.item]) {
    world.desktops[DEVICE_A].setItem(item, item.kind === 'file' ? fileA.blob : undefined);
  }
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  await world.engines[DEVICE_A].syncNow({ seed: true });
  const joinPreview = await world.engines[DEVICE_B].preview({});
  await world.engines[DEVICE_B].apply({ revision: joinPreview.observation.planRevision, confirmFirstPull: true });

  const fileV2 = fileItem('instruction', 'agents-home', 'AGENTS.md', 'v2\n');
  world.desktops[DEVICE_A].setItem(fileV2.item, fileV2.blob);
  await world.engines[DEVICE_A].syncNow({});
  const preview = await world.engines[DEVICE_B].preview({});
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied');
  const state = world.states[DEVICE_B].snapshot();
  assert.equal(Object.keys(state.undo.blobs ?? {}).length >= 1, true, 'undo record keeps replaced file bytes');

  const desktopNoArchive = createFakeDesktop({ dshVersion: '0.2.2-rc.5', profile: 'beta' });
  for (const item of world.desktops[DEVICE_B].listItems()) {
    const digest = item.kind === 'file' ? item.value.contentDigest : null;
    const bytes = digest ? new Map(world.desktops[DEVICE_B].capture().blobs).get(digest) : undefined;
    desktopNoArchive.setItem(item, bytes);
  }
  const restarted = engineFor(world, DEVICE_B, { stateStore: world.states[DEVICE_B], desktop: desktopNoArchive });
  const undone = await restarted.undo({ revision: state.undo.revision });
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  assert.equal(desktopNoArchive.listItems().find((item) => item.kind === 'file').value.contentDigest, fileA.item.value.contentDigest);
});

test('first adoption of an identical server snapshot still requires confirmation before base mutation', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  seed(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  await world.engines[DEVICE_A].syncNow({ seed: true });
  for (const item of world.desktops[DEVICE_A].listItems()) {
    const digest = item.kind === 'file' ? item.value.contentDigest : null;
    world.desktops[DEVICE_B].setItem(item, digest ? world.desktops[DEVICE_A].capture().blobs.get(digest) : undefined);
  }
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'noop', JSON.stringify(preview));
  assert.equal(preview.confirmation.required, true);
  const refused = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.code, 'confirmation-required');
  assert.equal((await world.stateOf(DEVICE_B)).baseRevisionId, null);
  const accepted = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(accepted.status, 'noop');
  assert.notEqual((await world.stateOf(DEVICE_B)).baseRevisionId, null);
});

test('established automatic noop advances its base so later edits do not conflict', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const auto = await world.engines[DEVICE_B].automaticTick();
  assert.equal(auto.status, 'noop', JSON.stringify(auto));
  const head = await world.stores[DEVICE_B].readHead();
  assert.equal((await world.stateOf(DEVICE_B)).baseRevisionId, head.head.revision);

  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'red'));
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.items.find((entry) => entry.key === 'plugin-config:row-1#alpha#color').action, 'push');
});

test('portable setting deletion is applied through the adapter unset contract', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].removeItem('plugin-config:row-1#alpha#color');
  const preview = await world.engines[DEVICE_A].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.items.find((entry) => entry.key === 'plugin-config:row-1#alpha#color').action, 'delete-remote');
  const headBefore = await world.stores[DEVICE_A].readHead();
  const applied = await world.engines[DEVICE_A].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.notEqual((await world.stores[DEVICE_A].readHead()).head.generation, headBefore.head.generation);
  assert.equal((await world.readRemoteItems(DEVICE_A)).items.some((item) => item.key === 'plugin-config:row-1#alpha#color'), false);
});

test('global capture truncation blocks all remote effects', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_B].setOmissions([{ category: 'global', scope: '$', reason: 'work-limit' }]);
  const filesBefore = world.server.filePaths().slice();
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(world.server.filePaths(), filesBefore);
});

test('resumeFollow refuses a field whose category is disabled', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const pull = await world.engines[DEVICE_B].preview({});
  await world.engines[DEVICE_B].apply({ revision: pull.observation.planRevision });
  world.desktops[DEVICE_B].setItem(settingItem(key, 'blue'));
  await world.engines[DEVICE_B].configure({ categories: ['instruction', 'skill'] });
  const released = await world.engines[DEVICE_B].resumeFollow({ key });
  assert.equal(released.status, 'blocked');
  assert.equal(released.code, 'override-category-disabled');
});

test('repair binds the running version and reconciles a landed repair once', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const invalid = Buffer.from('{broken', 'utf8');
  world.server.seedFile(`/dshsync/v1/${world.vaultId}/snapshots/head.json`, invalid);
  const status = await world.engines[DEVICE_A].status();
  for (const deviceId of [DEVICE_A, DEVICE_B]) await world.registerVersion(deviceId, '0.2.3-rc.6', 5);
  const mismatched = await world.engines[DEVICE_A].repairRemote({
    expectedHeadGeneration: status.remote.headGeneration,
    confirmationTag: status.remote.invalid.confirmationTag,
  });
  assert.equal(mismatched.status, 'blocked');
  assert.equal(mismatched.code, 'running-version-mismatch');

  await world.registerVersion(DEVICE_A, '0.2.2-rc.5', 6);
  await world.registerVersion(DEVICE_B, '0.2.2-rc.5', 6);
  const real = world.engines[DEVICE_A];
  const base = await real.status();
  const realStore = {
    ...world.stores[DEVICE_A],
    async repairHead(options) {
      const result = await world.stores[DEVICE_A].repairHead(options);
      const error = new Error('dropped repair reply');
      error.code = 'WRITE_OUTCOME_UNKNOWN';
      throw error;
    },
  };
  const engine = engineFor(world, DEVICE_A, { store: realStore, stateStore: world.states[DEVICE_A] });
  const unknown = await engine.repairRemote({
    expectedHeadGeneration: base.remote.headGeneration,
    confirmationTag: base.remote.invalid.confirmationTag,
  });
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  const unreadable = engineFor(world, DEVICE_A, { store: { ...world.stores[DEVICE_A], async readRevision() { throw new Error('revision unavailable'); } }, stateStore: world.states[DEVICE_A] });
  const unverified = await unreadable.recover();
  assert.equal(unverified.code, 'repair-target-unverified', JSON.stringify(unverified));
  assert.ok((await world.states[DEVICE_A].read()).operation);
  const recovered = await engine.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const head = await world.stores[DEVICE_A].readHead();
  assert.ok(head.head);
  assert.equal(head.head.revision, (await world.stateOf(DEVICE_A)).baseRevisionId);
});

test('recovery refuses a replay after peer or head changed', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const preview = await world.engines[DEVICE_B].preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'unknown');
  await world.registerVersion(DEVICE_B, '0.2.3-rc.6', 7);
  world.rebuildEngine(DEVICE_B, '0.2.3-rc.6');
  const restarted = engineFor(world, DEVICE_B, { stateStore: world.states[DEVICE_B], dshVersion: '0.2.3-rc.6' });
  const recovered = await restarted.recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code.startsWith('recovery-peer-'), true, recovered.code);
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'blue');
});

test('an unknown restore reply is recovered once and exposes restore undo', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const preview = await world.engines[DEVICE_B].preview({});
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  const restored = await world.engines[DEVICE_B].restore({
    expectedHeadGeneration: preview.observation.headGeneration,
    confirmationTag: preview.observation.confirmationTag,
  });
  assert.equal(restored.status, 'unknown', JSON.stringify(restored));
  assert.equal((await world.stateOf(DEVICE_B)).operation.kind, 'restore');
  const recovered = await world.engines[DEVICE_B].recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'green');
  assert.equal((await world.stateOf(DEVICE_B)).restoreUndo !== null, true);
});

test('an unknown undo reply is recovered once and consumes the undo record', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const preview = await world.engines[DEVICE_B].preview({});
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied');
  const record = (await world.stateOf(DEVICE_B)).undo;
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: false });
  const undone = await world.engines[DEVICE_B].undo({ revision: record.revision });
  assert.equal(undone.status, 'unknown', JSON.stringify(undone));
  const recovered = await world.engines[DEVICE_B].recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === key).value, 'blue');
  assert.equal((await world.stateOf(DEVICE_B)).undo, null);
});

test('a landed local-only undo recovered after a lost reply keeps its previous base and ignores a newer head', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const pull = await world.engines[DEVICE_B].preview({});
  assert.equal((await world.engines[DEVICE_B].apply({ revision: pull.observation.planRevision })).status, 'applied');
  const baseBefore = (await world.stateOf(DEVICE_B)).baseRevisionId;
  world.desktops[DEVICE_A].setItem(settingItem(key, 'red'));
  assert.equal((await world.engines[DEVICE_A].syncNow()).status, 'applied');
  const record = (await world.stateOf(DEVICE_B)).undo;
  assert.ok(record);
  world.desktops[DEVICE_B].failNextApply({ status: 'unknown', mutate: true });
  const attempted = await world.engines[DEVICE_B].undo({ revision: record.revision });
  assert.equal(attempted.status, 'unknown', JSON.stringify(attempted));
  const stateStore = createMemoryStateStore(await world.states[DEVICE_B].read());
  const fresh = engineFor(world, DEVICE_B, { stateStore });
  const recovered = await fresh.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === key).value, 'blue');
  assert.equal((await stateStore.read()).baseRevisionId, baseBefore, 'a local-only undo must not adopt the unrelated newer head');
  assert.equal((await stateStore.read()).operation, null);
});

test('an approval source-root change invalidates the preview proof even when bytes match', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_B].setCoverage('roots-a');
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(['ready', 'noop'].includes(preview.status), true, JSON.stringify(preview));
  world.desktops[DEVICE_B].setCoverage('roots-b');
  const stale = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(stale.status, 'stale-preview', JSON.stringify(stale));
  assert.equal(stale.code, 'coverage-changed');
});

test('connect observes an empty fixed v2 backup without writing WebDAV', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const port = world.server.port;
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const stateDir = await mkdtemp(join(tmpdir(), 'm6-f0-'));
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir,
    desktop: { version: world.versions[DEVICE_A], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: `http://127.0.0.1:${port}/`, username: 'u', password: 'p', vaultId: 'default' }) },
  });
  const before = world.server.requests.length;
  const result = await coordinator.connect();
  assert.equal(result.vaultId, 'default');
  assert.equal(result.formatVersion, 2);
  assert.equal(result.namespace, 'dshsync.seal');
  const requests = world.server.requests.slice(before);
  assert.ok(requests.some(({ method, path }) => method === 'GET' && path === '/dshsync.seal'));
  assert.ok(requests.every(({ method }) => ['GET', 'OPTIONS', 'PROPFIND'].includes(method)));
  const nullGeneration = await coordinator.preview({ expectedHeadGeneration: null });
  assert.deepEqual({ status: nullGeneration.status, code: nullGeneration.code }, { status: 'blocked', code: 'invalid-request' });
});

test('a pending connection rebind is refused before connect side effects', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  const base = world.server.url;
  const endpoint = (() => { const url = new URL(base); return `${url.origin}${url.pathname.replace(/\/+$/, '')}`; })();
  const initial = createInitialState({ deviceId: DEVICE_A });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = [DEVICE_A, DEVICE_B];
  initial.connectionId = createHash('sha256').update(`${endpoint}\u0000u\u0000${world.vaultId}`).digest('hex');
  initial.operation = {
    id: 'op-pending-rebind', kind: 'apply', phase: 'remote-pending',
    vaultId: world.vaultId, deviceId: DEVICE_A, startedAt: '2026-01-01T00:00:00.000Z',
    target: { revisionId: 'pending-revision' },
    remoteBefore: { revision: null, generation: null, validator: null, peerFingerprint: null },
  };
  const stateStore = createMemoryStateStore(initial);
  const before = world.server.requests.length;
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_A], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: base, username: 'u', password: 'p', vaultId: 'other-vault' }) },
    ports: { state: stateStore },
  });
  await assertRejectCode(coordinator.connect({ pairWith: [DEVICE_A] }), 'connection-changed');
  assert.equal(world.server.requests.length, before, 'connect must refuse before namespace/register effects');
  assert.equal((await stateStore.read()).operation.id, 'op-pending-rebind');
});

test('status and preview inspect a changed connection without writing state', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  const base = world.server.url;
  const endpoint = (() => { const url = new URL(base); return `${url.origin}${url.pathname.replace(/\/+$/, '')}`; })();
  const initial = createInitialState({ deviceId: DEVICE_A });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = [DEVICE_A, DEVICE_B];
  initial.connectionId = createHash('sha256').update(`${endpoint}\u0000u\u0000${world.vaultId}`).digest('hex');
  initial.baseRevisionId = 'base-before-rebind';
  const stateStore = createMemoryStateStore(initial);
  const before = JSON.stringify(stateStore.snapshot());
  const coordinator = await createSyncCoordinator({
    profileDir: '/tmp/profile', stateDir: '/tmp/state',
    desktop: { version: world.versions[DEVICE_A], hostProtocolVersion: 1 },
    settings: { get: async () => ({ mode: 'follow-server', follow: true, intervalMinutes: 3 }), update: async () => {} },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: base, username: 'u', password: 'p', vaultId: 'other-vault' }) },
    ports: { state: stateStore },
  });
  const status = await coordinator.status();
  assert.equal(status.code, 'connection-changed');
  assert.equal(status.baseRevisionId, 'base-before-rebind');
  const preview = await coordinator.preview({});
  assert.deepEqual({ status: preview.status, code: preview.code, changed: preview.connectionChanged }, { status: 'blocked', code: 'connection-changed', changed: true });
  assert.equal(JSON.stringify(stateStore.snapshot()), before, 'read-only inspection must not reset the connection record');
});

test('a landed uncertain initial publish is reconciled by a fresh engine instead of fenced', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  seed(world);
  const real = world.stores[DEVICE_A];
  const store = {
    ...real,
    async publish(options) {
      const result = await real.publish(options);
      const error = new Error('lost reply');
      error.code = 'WRITE_OUTCOME_UNKNOWN';
      throw error;
    },
  };
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const stateStore = await createFileStateStore({ directory: await mkdtemp(join(tmpdir(), 'm6-landed-')) });
  await stateStore.write(await world.states[DEVICE_A].read());
  const engine = engineFor(world, DEVICE_A, { store, stateStore });
  await engine.configure({ mode: 'bidirectional' });
  const first = await engine.syncNow({ seed: true });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const head = await real.readHead();
  assert.ok(head.head);
  const fresh = engineFor(world, DEVICE_A, { store: real, stateStore });
  const recovered = await fresh.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal((await stateStore.read()).baseRevisionId, head.head.revision);
});

test('an uncertain publish superseded by another device ends in a cleared superseded state', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  const key = 'plugin-config:row-1#alpha#color';
  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  const real = world.stores[DEVICE_A];
  const store = {
    ...real,
    async publish() {
      throw Object.assign(new Error('lost reply'), { code: 'WRITE_OUTCOME_UNKNOWN' });
    },
  };
  const stateStore = createMemoryStateStore(await world.states[DEVICE_A].read());
  const engine = engineFor(world, DEVICE_A, { store, stateStore });
  const attempted = await engine.syncNow();
  assert.equal(attempted.status, 'unknown', JSON.stringify(attempted));
  world.desktops[DEVICE_B].setItem(settingItem(key, 'red'));
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  assert.equal((await world.engines[DEVICE_B].syncNow()).status, 'applied');
  const fresh = engineFor(world, DEVICE_A, { store: real, stateStore });
  const recovered = await fresh.recover();
  assert.deepEqual({ status: recovered.status, code: recovered.code ?? null, operation: (await stateStore.read()).operation }, { status: 'stale-preview', code: 'remote-superseded', operation: null });
});

test('a landed uncertain established publish is reconciled by a fresh engine instead of fenced', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const real = world.stores[DEVICE_A];
  const store = {
    ...real,
    async publish(options) {
      const result = await real.publish(options);
      const error = new Error('lost reply');
      error.code = 'WRITE_OUTCOME_UNKNOWN';
      throw error;
    },
  };
  const stateStore = createMemoryStateStore(await world.states[DEVICE_A].read());
  const engine = engineFor(world, DEVICE_A, { store, stateStore });
  const attempted = await engine.syncNow();
  assert.equal(attempted.status, 'unknown', JSON.stringify(attempted));
  const head = await real.readHead();
  assert.ok(head.head);
  const fresh = engineFor(world, DEVICE_A, { store: real, stateStore });
  const recovered = await fresh.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal((await stateStore.read()).baseRevisionId, head.head.revision);
});
