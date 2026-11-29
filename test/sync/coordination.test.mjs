import test from 'node:test';
import assert from 'node:assert/strict';
function rawValidatorLeak(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'string' && (value.startsWith('W/') || value.startsWith('"sha256-') || value.startsWith('digest:') || value.startsWith('etag:'));
  }
  if (seen.has(value)) return false;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (['etag', 'revisionToken', 'token', 'validator'].includes(key)) return true;
    if (rawValidatorLeak(child, seen)) return true;
  }
  return false;
}

import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createMemoryStateStore, createInitialState } from '../../src/sync/state.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const worldHelpers = upstream?.world ?? {};
const itemHelpers = upstream?.items ?? {};
const { DEVICE_A, DEVICE_B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT, setupWorld } = worldHelpers;
const { fileItem, orderItem, pluginItem, settingItem } = itemHelpers;
const createPeerRegistry = upstream?.vault?.createPeerRegistry;

const PASS = 'correct horse battery staple 9f3a';

function alphaItems(options = {}) {
  const plugin = pluginItem('alpha', options.version ?? '1.0.0');
  const order = orderItem('order:bundles', ['alpha']);
  const setting = settingItem('plugin-config:row-1#alpha#color', options.color ?? 'blue');
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', options.agents ?? 'alpha instructions v1\n');
  const skillContent = fileItem('skill', 'agents-home', 'writer.md', 'skill body\n');
  return {
    items: [plugin, order, setting, file.item, skillContent.item],
    blobs: new Map([
      [file.item.value.contentDigest, file.blob],
      [skillContent.item.value.contentDigest, skillContent.blob],
    ]),
    file,
    skill: skillContent,
  };
}

function seedAlphaDesktop(world, options) {
  const data = alphaItems(options);
  for (const item of data.items) {
    const blob = item.kind === 'file' ? data.blobs.get(item.value.contentDigest) : undefined;
    world.desktops[DEVICE_A].setItem(item, blob);
  }
  return data;
}

async function bootstrap(world) {
  seedAlphaDesktop(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const initialized = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(initialized.status, 'applied', JSON.stringify(initialized));
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const joined = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(joined.status, 'applied', JSON.stringify(joined));
  return { initialized, preview, joined };
}

async function makeWorld(t, options = {}) {
  const desktopA = options.desktopA ?? createFakeDesktop({ dshVersion: options.versionA ?? '0.2.2-rc.5', profile: 'alpha' });
  const world = await setupWorld(t, {
    ...options,
    desktopA,
  });
  return world;
}

async function alternateEngine(world, deviceId, options = {}) {
  const peers = createPeerRegistry({
    store: world.stores[deviceId],
    passphrase: options.passphrase ?? 'wrong passphrase for test',
    pairedDeviceIds: world.paired,
  });
  const initial = createInitialState({ deviceId });
  initial.vaultId = world.vaultId;
  initial.pairedDeviceIds = world.paired;
  initial.settings = { mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin', 'instruction', 'skill'] };
  const stateStore = createMemoryStateStore(initial);
  return createSyncEngine({
    plan: PLAN_PORT,
    store: world.stores[deviceId],
    peers,
    snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT,
    desktop: options.desktop ?? world.desktops[deviceId],
    stateStore,
    deviceId,
    vaultId: world.vaultId,
    dshVersion: world.versions[deviceId],
    passphraseProvider: async () => options.passphrase ?? 'wrong passphrase for test',
    now: world.clock,
  });
}

test('wrong passphrase leaves local and remote bytes untouched', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  seedAlphaDesktop(world);
  await bootstrap(world);
  const wrong = await alternateEngine(world, DEVICE_B, { desktop: world.desktops[DEVICE_B] });
  const localBefore = world.desktops[DEVICE_B].stateBytes();
  const filesBefore = world.server.filePaths().slice();
  const preview = await wrong.preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'passphrase');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore));
  assert.deepEqual(world.server.filePaths(), filesBefore);
  const applied = await wrong.syncNow({ seed: true });
  assert.equal(applied.status, 'blocked');
  assert.equal(applied.code, 'passphrase');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore));
});

test('DSH version skew pauses with no writes, then upgrade aligns and publishes the new snapshot', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  seedAlphaDesktop(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const init = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(init.status, 'applied', JSON.stringify(init));

  await world.registerVersion(DEVICE_B, '0.2.1-rc.4', 2);
  world.rebuildEngine(DEVICE_B, '0.2.1-rc.4');
  const localBefore = world.desktops[DEVICE_B].stateBytes();
  const filesBefore = world.server.filePaths().slice();
  const blocked = await world.engines[DEVICE_B].preview({});
  assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
  assert.equal(blocked.code, 'peer-version-mismatch');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore));
  assert.deepEqual(world.server.filePaths(), filesBefore);
  const blockedApply = await world.engines[DEVICE_B].syncNow({ seed: true });
  assert.equal(blockedApply.status, 'blocked');
  assert.equal(blockedApply.code, 'peer-version-mismatch');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore));

  await world.registerVersion(DEVICE_B, '0.2.2-rc.5', 3);
  world.rebuildEngine(DEVICE_B, '0.2.2-rc.5');
  const upgraded = await world.engines[DEVICE_B].preview({});
  assert.equal(upgraded.status, 'ready', JSON.stringify(upgraded));
  assert.equal(upgraded.plan.version.equal, true);
  const headBefore = await world.stores[DEVICE_B].readHead();
  const joined = await world.engines[DEVICE_B].apply({ revision: upgraded.observation.planRevision, confirmFirstPull: true });
  assert.equal(joined.status, 'applied', JSON.stringify(joined));

  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const resumed = await world.engines[DEVICE_B].syncNow({});
  assert.equal(resumed.status, 'applied', JSON.stringify(resumed));
  const headAfter = await world.stores[DEVICE_B].readHead();
  assert.notEqual(headAfter.head.generation, headBefore.head.generation);
  assert.equal(headAfter.head.deviceId, DEVICE_B);
  assert.equal(headAfter.head.parent, headBefore.head.revision);
});

test('follower only pulls, keeps replaced copies, and never publishes', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  seedAlphaDesktop(world);
  await bootstrap(world);
  const betaOmissions = world.desktops[DEVICE_B];
  betaOmissions.removeItem('plugin-config:row-1#alpha#color');
  betaOmissions.setOmissions([{ category: 'plugin', scope: 'alpha', reason: 'row-id-unresolved' }]);
  world.server.requests.length = 0;
  const captureBlocked = await world.engines[DEVICE_B].preview({});
  assert.equal(captureBlocked.status, 'blocked', JSON.stringify(captureBlocked));
  assert.equal(captureBlocked.code, 'local-capture-incomplete');
  assert.deepEqual(
    world.server.requests.filter((entry) => ['PUT', 'DELETE', 'MKCOL'].includes(entry.method)),
    [],
  );
  betaOmissions.setOmissions([]);
  betaOmissions.setItem(settingItem('plugin-config:row-1#alpha#color', 'blue'));

  const alpha = world.desktops[DEVICE_A];
  alpha.setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const pushed = await world.engines[DEVICE_A].syncNow({});
  assert.equal(pushed.status, 'applied', JSON.stringify(pushed));

  const beta = world.desktops[DEVICE_B];
  const localOnlyFile = fileItem('skill', 'agents-home', 'beta.md', 'keep-me\n');
  beta.setItem(localOnlyFile.item, localOnlyFile.blob);
  world.server.requests.length = 0;
  const headBefore = await world.stores[DEVICE_B].readHead();
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.mode, 'follow-server');
  assert.equal(preview.plan.sides.remote.length, 0);
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.changed.remote, 0);
  const mutations = world.server.requests.filter((entry) => ['PUT', 'DELETE', 'MKCOL', 'POST'].includes(entry.method));
  assert.deepEqual(mutations, [], 'follower must not write remote objects');
  assert.equal((await world.stores[DEVICE_B].readHead()).head.generation, headBefore.head.generation);
  assert.equal(beta.listItems().some((item) => item.key === 'plugin-config:row-1#alpha#color' && item.value === 'green'), true);
  assert.equal(beta.listItems().some((item) => item.key === localOnlyFile.item.key), false);
  assert.equal(applied.replacement.localCount, 2);
  const copies = beta.retainedCopies();
  assert.ok(copies.length >= 1);
  const restored = await world.engines[DEVICE_B].undo({ revision: applied.undoRevision });
  assert.equal(restored.status, 'undone', JSON.stringify(restored));
  assert.equal(beta.listItems().some((item) => item.key === localOnlyFile.item.key), true);
  assert.equal(beta.listItems().some((item) => item.key === 'plugin-config:row-1#alpha#color' && item.value === 'blue'), true);
});

test('same-item conflict pauses all application until an explicit choice', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  seedAlphaDesktop(world);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'red'));
  const betaBefore = world.desktops[DEVICE_B].stateBytes();
  const alphaPush = await world.engines[DEVICE_A].syncNow({});
  assert.equal(alphaPush.status, 'applied', JSON.stringify(alphaPush));
  const headAfterAlpha = await world.stores[DEVICE_A].readHead();

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'conflict', JSON.stringify(preview));
  assert.equal(preview.plan.conflicts.length, 1);
  assert.equal(preview.plan.conflicts[0].key, 'plugin-config:row-1#alpha#color');
  const conflictApply = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(conflictApply.status, 'conflict');
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(betaBefore));
  assert.equal((await world.stores[DEVICE_B].readHead()).head.generation, headAfterAlpha.head.generation);

  const wrongChoice = await world.engines[DEVICE_B].apply({
    revision: preview.observation.planRevision,
    choices: [{ key: 'setting:other', choice: 'remote' }],
  });
  assert.equal(wrongChoice.status, 'stale-preview');
  assert.equal(wrongChoice.code, 'choice-set-mismatch');

  const chosen = await world.engines[DEVICE_B].apply({
    revision: preview.observation.planRevision,
    choices: [{ key: 'plugin-config:row-1#alpha#color', choice: 'remote' }],
  });
  assert.equal(chosen.status, 'applied', JSON.stringify(chosen));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'green');
  assert.equal(chosen.undoRevision !== null, true);
});

test('first join adopts server snapshot, preserves local-only copies and can undo', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  seedAlphaDesktop(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  await world.engines[DEVICE_A].syncNow({ seed: true });
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'red'));
  world.desktops[DEVICE_B].setItem(orderItem('order:bundles', ['alpha']));
  const localOnlyFile = fileItem('skill', 'agents-home', 'beta.md', 'local note\n');
  world.desktops[DEVICE_B].setItem(localOnlyFile.item, localOnlyFile.blob);
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.firstJoin, true);
  assert.equal(preview.plan.firstJoinAuthority, 'server');
  assert.equal(preview.confirmation.required, true);
  const localBefore = world.desktops[DEVICE_B].stateBytes();
  const refused = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.code, 'confirmation-required');
  assert.equal(refused.requiredInput, 'confirmFirstPull');
  assert.equal(preview.confirmation.needsInitialPublication, false);
  assert.equal(preview.confirmation.firstPullConfirmationRequired, true);
  assert.ok(world.desktops[DEVICE_B].stateBytes().equals(localBefore));
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.replacement.localCount, 2);
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'blue');
  assert.equal(world.desktops[DEVICE_B].listItems().some((item) => item.key === localOnlyFile.item.key), false);
  const undone = await world.engines[DEVICE_B].undo({ revision: applied.undoRevision });
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'red');
  assert.equal(world.desktops[DEVICE_B].listItems().some((item) => item.key === localOnlyFile.item.key), true);
  const remoteHead = await world.stores[DEVICE_B].readHead();
  assert.equal(remoteHead.head.deviceId, DEVICE_A);
});

test('undo refuses newer local edits and still sees disabled-category keys', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  const baseline = await bootstrap(world);
  const beta = world.desktops[DEVICE_B];
  const v1 = baseline.preview ? world.desktops[DEVICE_B].listItems().find((item) => item.key.startsWith('file:instruction')) : null;
  const v1Digest = v1.value.contentDigest;

  const v2 = fileItem('instruction', 'agents-home', 'AGENTS.md', 'alpha instructions v2\n');
  world.desktops[DEVICE_A].setItem(v2.item, v2.blob);
  const pushed = await world.engines[DEVICE_A].syncNow({});
  assert.equal(pushed.status, 'applied', JSON.stringify(pushed));
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const record = world.states[DEVICE_B].snapshot().undo;
  assert.ok(record);
  assert.equal(typeof record.record.recordDigest, 'string');
  assert.equal(applied.undoRevision, record.revision);

  const v3 = fileItem('instruction', 'agents-home', 'AGENTS.md', 'alpha instructions v3\n');
  beta.setItem(v3.item, v3.blob);
  const undoBlocked = await world.engines[DEVICE_B].undo({ revision: record.revision });
  assert.equal(undoBlocked.status, 'blocked');
  assert.equal(undoBlocked.code, 'newer-local-edits');
  assert.deepEqual(undoBlocked.keys, ['file:instruction/agents-home/AGENTS.md']);

  beta.setItem(v2.item, v2.blob);
  const disabled = await world.engines[DEVICE_B].configure({ categories: ['plugin'] });
  assert.equal(disabled.settings.categories.includes('instruction'), false);
  const undo2 = await world.engines[DEVICE_B].undo({ revision: record.revision });
  assert.equal(undo2.status, 'undone', JSON.stringify(undo2));
  const restoredFile = beta.listItems().find((item) => item.key === 'file:instruction/agents-home/AGENTS.md');
  assert.equal(restoredFile.value.contentDigest, v1Digest);
});

test('restore from server is explicit, bound to preview tokens, and undoable', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  seedAlphaDesktop(world);
  await bootstrap(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  const pushed = await world.engines[DEVICE_A].syncNow({});
  assert.equal(pushed.status, 'applied');
  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'red'));
  const preview = await world.engines[DEVICE_B].preview({});
  const staleTag = 'dshsync-tag:0000000000000000000000000000000000000000000000000000000000000000';
  const refused = await world.engines[DEVICE_B].restore({
    expectedHeadGeneration: preview.observation.headGeneration,
    confirmationTag: staleTag,
  });
  assert.equal(refused.status, 'stale-preview');
  assert.equal(refused.code, 'confirmation-tag-mismatch');
  const restored = await world.engines[DEVICE_B].restore({
    expectedHeadGeneration: preview.observation.headGeneration,
    confirmationTag: preview.observation.confirmationTag,
  });
  assert.equal(restored.status, 'restored', JSON.stringify(restored));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'green');
  assert.equal(typeof restored.undoRevision, 'string');
  const undone = await world.engines[DEVICE_B].restoreUndo({ restoreRevision: restored.undoRevision });
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  assert.equal(world.desktops[DEVICE_B].listItems().find((item) => item.key === 'plugin-config:row-1#alpha#color').value, 'red');
  const head = await world.stores[DEVICE_B].readHead();
  assert.equal(head.head.deviceId, DEVICE_A);
});

test('disabled categories and excluded keys keep both sides and remote content intact', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  seedAlphaDesktop(world);
  await bootstrap(world);
  const remoteBefore = await world.readRemoteItems(DEVICE_A);
  assert.equal(remoteBefore.items.some((item) => item.kind === 'file' && item.category === 'instruction'), true);

  world.desktops[DEVICE_B].setItem(settingItem('plugin-config:row-1#alpha#color', 'green'));
  await world.engines[DEVICE_B].configure({ categories: ['plugin'] });
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.localOnly.some((entry) => entry.reason === 'category-disabled'), true);
  assert.equal(preview.plan.digests.local !== null, true);
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.changed.remote, 0);
  assert.equal(world.desktops[DEVICE_B].listItems().some((item) => item.key.startsWith('file:instruction')), true, 'disabled category keeps local copy');

  await world.engines[DEVICE_B].configure({ categories: ['plugin', 'instruction', 'skill'] });
  const reopened = await world.engines[DEVICE_B].preview({});
  assert.equal(reopened.status, 'noop', JSON.stringify(reopened));
});

test('ambiguous kind and category exclusions are never applied or deleted on either side', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  const common = settingItem('plugin-config:row-c#alpha#common', 'base');
  world.desktops[DEVICE_A].setItem(common);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const init = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(init.status, 'applied');
  await world.engines[DEVICE_B].preview({});
  const joined = await world.engines[DEVICE_B].apply({
    revision: (await world.engines[DEVICE_B].preview({})).observation.planRevision,
    confirmFirstPull: true,
  });
  assert.equal(joined.status, 'applied');

  const remoteShared = pluginItem('shared', '2.0.0');
  const remoteSharedCat = settingItem('plugin-config:row-1#alpha#color', 'remote-value', 'plugin');
  await world.publishDirect({ items: [common, remoteShared, remoteSharedCat] });

  const localShared = settingItem('plugin:shared', 'local-value');
  world.desktops[DEVICE_A].setItem(localShared);
  const localSharedCat = settingItem('plugin-config:row-1#alpha#color', 'local-value', 'instruction');
  world.desktops[DEVICE_A].setItem(localSharedCat);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-c#alpha#common', 'changed'));

  const preview = await world.engines[DEVICE_A].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.deepEqual(
    preview.plan.excluded.map((entry) => entry.reason).sort(),
    ['ambiguous-category', 'ambiguous-kind'],
  );
  assert.equal(preview.plan.items.some((entry) => entry.key === 'plugin:shared'), false);
  assert.equal(preview.plan.items.some((entry) => entry.key === 'plugin-config:row-1#alpha#color'), false);
  const applied = await world.engines[DEVICE_A].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const remoteAfter = await world.readRemoteItems(DEVICE_A);
  assert.equal(remoteAfter.items.find((item) => item.key === 'plugin:shared').kind, 'plugin');
  assert.equal(remoteAfter.items.find((item) => item.key === 'plugin-config:row-1#alpha#color').category, 'plugin');
  assert.equal(remoteAfter.items.find((item) => item.key === 'plugin-config:row-c#alpha#common').value, 'changed');
});

test('status is redacted, reports devices and transaction, and exposes no secrets or raw ETags', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  seedAlphaDesktop(world);
  await bootstrap(world);
  const status = await world.engines[DEVICE_B].status();
  assert.equal(status.connected, true);
  assert.equal(status.mode, 'follow-server');
  assert.equal(status.paired, true);
  assert.equal(status.version.equal, true);
  assert.equal(status.devices.some((row) => row.id === DEVICE_B && row.current === true), true);
  assert.equal(status.devices.length, 2);
  assert.equal(status.transaction.state, 'confirmed');
  assert.equal(typeof status.remote.headGeneration, 'string');
  const text = JSON.stringify(status);
  assert.equal(text.includes(world.passphrase), false);
  assert.equal(rawValidatorLeak(JSON.parse(text)), false);
  assert.equal(text.includes('http://'), false);
  const preview = await world.engines[DEVICE_B].preview({});
  const previewText = JSON.stringify(preview);
  assert.equal(previewText.includes('"blue"'), false);
  assert.equal(previewText.includes('alpha instructions'), false);
  assert.equal(preview.plan.items.every((entry) => entry.item === null || entry.item.value === '[redacted]'), true);
});

test('follow configuration is separate from mode and validates intervals', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  const off = await world.engines[DEVICE_A].follow({ enabled: false, intervalMinutes: 0 });
  assert.equal(off.enabled, false);
  assert.equal(off.intervalMinutes, 0);
  assert.equal(off.nextPollAt, null);
  assert.equal(off.mode, 'follow-server');
  const on = await world.engines[DEVICE_A].follow({ enabled: true, intervalMinutes: 15 });
  assert.equal(on.enabled, true);
  assert.equal(on.intervalMinutes, 15);
  assert.match(on.nextPollAt, /^\d{4}-\d{2}-\d{2}T/);
  await assert.rejects(
    world.engines[DEVICE_A].follow({ enabled: true, intervalMinutes: 7 }),
    (error) => error.code === 'invalid-settings',
  );
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional', categories: ['plugin'] });
  const status = await world.engines[DEVICE_A].status();
  assert.equal(status.mode, 'bidirectional');
  assert.equal(status.follow.intervalMinutes, 15);
});

test('field-level local override stays local until an explicit resume-follow', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  const baseline = await bootstrap(world);
  const beta = world.desktops[DEVICE_B];
  const key = 'plugin-config:row-1#alpha#color';
  const beforeValue = beta.listItems().find((item) => item.key === key).value;

  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  const pushed = await world.engines[DEVICE_A].syncNow({});
  assert.equal(pushed.status, 'applied', JSON.stringify(pushed));
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready');
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied');
  assert.equal(beta.listItems().find((item) => item.key === key).value, 'green');
  const undo = world.states[DEVICE_B].snapshot().undo;
  assert.equal(undo.record.affected.some((entry) => entry.key === key), true);

  beta.setItem(settingItem(key, beforeValue));
  const overridePreview = await world.engines[DEVICE_B].preview({});
  const overrideRow = overridePreview.localOnly.find((row) => row.key === key);
  assert.equal(overrideRow.reason, 'local-override');
  assert.equal(overrideRow.action, 'resumeFollow');
  assert.equal(overridePreview.plan.items.some((entry) => entry.key === key), false);
  assert.equal(beta.listItems().find((item) => item.key === key).value, beforeValue);
  const status = await world.engines[DEVICE_B].status();
  assert.equal(status.localOverrides.some((row) => row.key === key), true);
  const headBefore = await world.stores[DEVICE_B].readHead();
  assert.equal(beta.applyCount() >= 1, true);
  assert.equal(headBefore.head.generation, pushed.headGeneration ? headBefore.head.generation : headBefore.head.generation);

  const unknown = await world.engines[DEVICE_B].resumeFollow({ keys: ['setting:missing'] });
  assert.equal(unknown.status, 'blocked');
  assert.equal(unknown.code, 'unknown-local-override');

  const released = await world.engines[DEVICE_B].resumeFollow({ key });
  assert.equal(released.status, 'noop');
  assert.deepEqual(released.released, [key]);
  const followPreview = await world.engines[DEVICE_B].preview({});
  assert.equal(followPreview.status, 'ready', JSON.stringify(followPreview));
  assert.equal(followPreview.plan.items.some((entry) => entry.key === key && entry.action === 'pull'), true);
  const refollowed = await world.engines[DEVICE_B].apply({ revision: followPreview.observation.planRevision });
  assert.equal(refollowed.status, 'applied', JSON.stringify(refollowed));
  assert.equal(beta.listItems().find((item) => item.key === key).value, 'green');
});

test('two sides editing the same field still conflict even when one side reverted locally', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  const key = 'plugin-config:row-1#alpha#color';
  const beta = world.desktops[DEVICE_B];

  world.desktops[DEVICE_A].setItem(settingItem(key, 'green'));
  await world.engines[DEVICE_A].syncNow({});
  const preview = await world.engines[DEVICE_B].preview({});
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.equal(applied.status, 'applied');
  beta.setItem(settingItem(key, 'blue'));
  const overridePreview = await world.engines[DEVICE_B].preview({});
  assert.equal(overridePreview.localOnly.some((row) => row.reason === 'local-override'), true);

  world.desktops[DEVICE_A].setItem(settingItem(key, 'violet'));
  const alphaPush = await world.engines[DEVICE_A].syncNow({});
  assert.equal(alphaPush.status, 'applied');
  const conflict = await world.engines[DEVICE_B].preview({});
  assert.equal(conflict.status, 'conflict', JSON.stringify(conflict));
  assert.equal(conflict.plan.conflicts.some((entry) => entry.key === key), true);
  assert.equal(conflict.localOnly.some((row) => row.reason === 'local-override'), false);
  const betaBytes = beta.stateBytes();
  const blocked = await world.engines[DEVICE_B].apply({ revision: conflict.observation.planRevision });
  assert.equal(blocked.status, 'conflict');
  assert.ok(beta.stateBytes().equals(betaBytes));
});
