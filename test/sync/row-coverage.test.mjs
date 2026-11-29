import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';
import { buildDesktopPort, createDesktopPort } from '../../src/sync/desktop-port.mjs';
import { itemFingerprint, sha256Digest } from '../../src/snapshot/index.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const worldHelpers = upstream?.world ?? {};
const itemHelpers = upstream?.items ?? {};
const { DEVICE_A, DEVICE_B, setupWorld } = worldHelpers;
const { fileItem, orderItem, pluginItem, settingItem } = itemHelpers;

const snapshotApi = await import('../../src/snapshot/index.mjs').catch(() => null);

const ARCHIFY = '@tt-a1i/archify-dsh';

/**
 * The row uncertainty a Host reports when a contribution row has no id it can
 * resolve: the raw record the Host adapter emits, and the scoped omission the
 * capture turns it into. Both describe the same row.
 */
function duplicateRowUncertainty() {
  return [
    { entryId: 'entry:archify', slot: ARCHIFY, name: ARCHIFY, reason: 'row-id-unresolved' },
    { category: 'plugin', scope: ARCHIFY, path: 'entry:archify', reason: 'row-id-unresolved' },
  ];
}

function archifyPackage() {
  return pluginItem(ARCHIFY, '1.1.0');
}

/** A package installed under an alias slot: the key carries the slot, the value the canonical name. */
function aliasPluginItem(slot, name, version) {
  const value = {
    name,
    slot,
    version,
    source: { kind: 'registry', name, version, alias: slot },
    contentFingerprint: sha256Digest(`${name}@${version}`),
  };
  return {
    key: `plugin:${slot}`,
    kind: 'plugin',
    category: 'plugin',
    value,
    fingerprint: itemFingerprint('plugin', value),
  };
}

/** Leader seeds, follower joins: both devices then share the same base revision. */
async function joinAsFollower(world) {
  world.desktops[DEVICE_A].setItem(archifyPackage());
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const joined = await world.engines[DEVICE_B].apply({
    revision: preview.observation.planRevision,
    confirmFirstPull: true,
  });
  assert.equal(joined.status, 'applied', JSON.stringify(joined));
}

async function makeWorld(t, options = {}) {
  const desktopA = options.desktopA ?? createFakeDesktop({ dshVersion: '0.2.2-rc.5', profile: 'alpha' });
  return setupWorld(t, { ...options, desktopA });
}

async function seedLeader(world) {
  const instruction = fileItem('instruction', 'agents-home', 'AGENTS.md', 'archify instructions\n');
  world.desktops[DEVICE_A].setItem(archifyPackage());
  world.desktops[DEVICE_A].setItem(instruction.item, instruction.blob);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  return instruction;
}

test('a fully observed package with a duplicate row uncertainty does not fence the preview', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await seedLeader(world);
  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions(duplicateRowUncertainty());

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('a row that cannot be verified still fails closed on the row it hides', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  const row = settingItem(`plugin-row:row-1#${ARCHIFY}`, { name: ARCHIFY, disabled: false });
  world.desktops[DEVICE_A].setItem(archifyPackage());
  world.desktops[DEVICE_A].setItem(row);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions(duplicateRowUncertainty());

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, [`plugin-row:row-1#${ARCHIFY}`]);
});

test('a config field the row uncertainty hides still fails closed', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  const config = settingItem(`plugin-config:row-1#${ARCHIFY}#color`, 'blue');
  world.desktops[DEVICE_A].setItem(archifyPackage());
  world.desktops[DEVICE_A].setItem(config);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions(duplicateRowUncertainty());

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, [`plugin-config:row-1#${ARCHIFY}#color`]);
});

test('a package the capture could not observe still fails closed', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await seedLeader(world);
  const follower = world.desktops[DEVICE_B];
  follower.setOmissions([
    { category: 'plugin', scope: ARCHIFY, reason: 'content-fingerprint-mismatch' },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, [`plugin:${ARCHIFY}`]);
});

test('an unknown global omission still fences every key', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await seedLeader(world);
  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions([{ category: 'global', reason: 'omissions-truncated' }]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, ['file:instruction/agents-home/AGENTS.md', `plugin:${ARCHIFY}`]);
});

test('the desktop port carries the row coverage once and never the raw host record', { skip: snapshotApi ? SKIP : 'requires the M4 snapshot module' }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dshsync-row-coverage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dshHome = join(home, 'dsh');
  const agentsHome = join(home, 'agents');
  const profileDir = join(dshHome, 'profiles', 'desktop');
  const packageDir = join(profileDir, 'node_modules', '@tt-a1i', 'archify-dsh');
  await mkdir(packageDir, { recursive: true });
  await writeFile(
    join(packageDir, 'package.json'),
    `${JSON.stringify({ name: ARCHIFY, version: '1.1.0' }, null, 2)}\n`,
  );
  await mkdir(agentsHome, { recursive: true });
  await writeFile(
    join(profileDir, 'package.json'),
    `${JSON.stringify({
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: { [ARCHIFY]: `npm:${ARCHIFY}@1.1.0` },
      dsh: { profile: { bundles: [ARCHIFY] } },
    }, null, 2)}\n`,
  );

  const inventory = {
    dshVersion: '0.2.2-rc.5',
    plugins: [{
      slot: ARCHIFY,
      name: ARCHIFY,
      version: '1.1.0',
      source: { kind: 'registry', name: ARCHIFY, version: '1.1.0' },
      enabled: true,
      active: true,
      entryId: 'entry:archify',
      patchId: undefined,
    }],
    bundleOrder: [ARCHIFY],
    rowOrder: [],
    rows: [],
    rowOmissions: [{ entryId: 'entry:archify', slot: ARCHIFY, name: ARCHIFY, reason: 'row-id-unresolved' }],
  };
  const hostAdapter = {
    dshVersion: '0.2.2-rc.5',
    readInventory: async () => inventory,
    pluginConfigs: async () => [],
    transactionOptions: () => ({
      profileDir,
      stageRoot: join(home, 'stage'),
      runner: { run: async () => ({ exitCode: 0 }) },
      release: { expected: { version: '0.2.2-rc.5' } },
    }),
  };
  const port = createDesktopPort({
    hostAdapter,
    captureSnapshot: snapshotApi.captureSnapshot,
    projectSnapshot: snapshotApi.projectSnapshot,
    transaction: {
      apply: async () => ({ status: 'committed', transactionId: 'tx-row-coverage' }),
      localDigest: async () => 'sha256:row-coverage',
    },
    roots: { 'dsh-home': dshHome, 'agents-home': agentsHome },
    stageRoot: join(home, 'stage'),
    runner: { run: async () => ({ exitCode: 0 }) },
    release: { expected: { version: '0.2.2-rc.5' } },
    approvals: { builds: [ARCHIFY] },
  });

  const captured = await port.capture();
  assert.equal(captured.items.some((item) => item.key === `plugin:${ARCHIFY}`), true);
  const rowOmissions = captured.omissions.filter((entry) => entry.reason === 'row-id-unresolved');
  assert.equal(rowOmissions.length, 1, JSON.stringify(captured.omissions));
  assert.equal(rowOmissions[0].category, 'plugin');
  assert.equal(rowOmissions[0].scope, ARCHIFY);
  assert.equal(
    captured.omissions.some((entry) => entry.entryId !== undefined || entry.slot !== undefined),
    false,
    JSON.stringify(captured.omissions),
  );
});

/* ------------------------------------------------------------------ *
 * Reviewer round 1: stable row conflicts, package observation loss and
 * the boundary contract for the diagnostics the preview exposes.
 * ------------------------------------------------------------------ */

const ROW_ID = 'row#shared';
const ROW_KEY = `plugin-row:${encodeURIComponent(ROW_ID)}#${ARCHIFY}`;
const CONFIG_KEY = `plugin-config:${encodeURIComponent(ROW_ID)}#${ARCHIFY}#color`;

function portWithOmissions(omissions) {
  return buildDesktopPort({
    profileDir: '/tmp/profile',
    dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => ({
      items: [],
      omissions: structuredClone(omissions),
      blobs: new Map(),
      source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'test', profile: 'test' },
    }),
    projectSnapshot: () => ({
      files: { writes: [] },
      plugins: { actions: [] },
      configs: { rows: [], changes: [], applied: [], blocked: false },
      blocked: false,
    }),
    transaction: { apply: async () => ({ status: 'committed', transactionId: 'tx-omissions' }) },
  });
}

test('a stable row conflict fences the row, its configuration and the enabled order', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem(ROW_KEY, { name: ARCHIFY, disabled: false }));
  world.desktops[DEVICE_A].setItem(settingItem(CONFIG_KEY, 'blue'));
  world.desktops[DEVICE_A].setItem(orderItem('order:rows', [ROW_ID]));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_B].setItem(orderItem('order:rows', []));
  world.desktops[DEVICE_B].setOmissions([
    { category: 'plugin', scope: '@fixture/conflicting-name', path: ROW_ID, reason: 'slot-conflict' },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, ['order:rows', CONFIG_KEY, ROW_KEY].sort());
});

test('a stable row conflict leaves the published row, configuration and order untouched', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem(ROW_KEY, { name: ARCHIFY, disabled: false }));
  world.desktops[DEVICE_A].setItem(settingItem(CONFIG_KEY, 'blue'));
  world.desktops[DEVICE_A].setItem(orderItem('order:rows', [ROW_ID]));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_B].setItem(orderItem('order:rows', []));
  world.desktops[DEVICE_B].setOmissions([
    { category: 'plugin', scope: '@fixture/conflicting-name', path: ROW_ID, reason: 'slot-conflict' },
  ]);
  const headBefore = await world.stores[DEVICE_A].readHead();
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));

  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation?.planRevision ?? 'no-plan' });
  assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
  assert.deepEqual((await world.stores[DEVICE_A].readHead()).head, headBefore.head);
  const remote = await world.readRemoteItems(DEVICE_A);
  assert.equal(remote.items.some((item) => item.key === ROW_KEY), true);
  assert.equal(remote.items.some((item) => item.key === CONFIG_KEY), true);
  assert.deepEqual(remote.items.find((item) => item.key === 'order:rows').value, [ROW_ID]);
});

test('a package observation failure fences the alias package and its bundle order', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(aliasPluginItem('archify-registry-alias', ARCHIFY, '1.1.0'));
  world.desktops[DEVICE_A].setItem(orderItem('order:bundles', ['archify-registry-alias']));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_B].setOmissions([
    { category: 'plugin', scope: ARCHIFY, reason: 'content-fingerprint-mismatch' },
  ]);

  const headBefore = await world.stores[DEVICE_A].readHead();
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, ['order:bundles', `plugin:${ARCHIFY}`, 'plugin:archify-registry-alias'].sort());

  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation?.planRevision ?? 'no-plan' });
  assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
  assert.deepEqual((await world.stores[DEVICE_A].readHead()).head, headBefore.head);
  const remote = await world.readRemoteItems(DEVICE_A);
  assert.equal(remote.items.some((item) => item.key === 'plugin:archify-registry-alias'), true);
  assert.deepEqual(remote.items.find((item) => item.key === 'order:bundles').value, ['archify-registry-alias']);
});

test('a fully observed alias package is not fenced by a row uncertainty', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(aliasPluginItem('archify-registry-alias', ARCHIFY, '1.1.0'));
  world.desktops[DEVICE_A].setItem(orderItem('order:bundles', ['archify-registry-alias']));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(aliasPluginItem('archify-registry-alias', ARCHIFY, '1.1.0'));
  follower.setOmissions(duplicateRowUncertainty());

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('an unresolved package identity does not fence a different package name', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-row:row-2#@tt-a1i/archify-dsh-extra', {
    name: '@tt-a1i/archify-dsh-extra',
    disabled: false,
  }));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions(duplicateRowUncertainty());

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('a configuration field uncertainty does not fence the enablement row', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem(ROW_KEY, { name: ARCHIFY, disabled: false }));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions([{ category: 'plugin', scope: ARCHIFY, path: 'color', reason: 'invalid-value' }]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('the desktop port keeps distinct field identities and the global sentinel', { skip: SKIP }, async () => {
  const port = portWithOmissions([
    { category: 'plugin', scope: ARCHIFY, path: 'color', reason: 'invalid-value' },
    { category: 'plugin', scope: ARCHIFY, path: 'size', reason: 'invalid-value' },
    { category: 'plugin', scope: ARCHIFY, reason: 'row-id-unresolved' },
    { category: 'global', scope: ARCHIFY, reason: 'row-id-unresolved' },
  ]);
  const captured = await port.capture();
  const fields = captured.omissions.filter((entry) => entry.reason === 'invalid-value');
  assert.equal(fields.length, 2, JSON.stringify(captured.omissions));
  assert.deepEqual(fields.map((entry) => entry.field).sort(), ['color', 'size']);
  assert.equal(captured.omissions.some((entry) => entry.category === 'global'), true);
  assert.equal(captured.omissions.filter((entry) => entry.reason === 'row-id-unresolved').length, 2);
});

test('the desktop port prefers the explicit row classification over a legacy duplicate', { skip: SKIP }, async () => {
  const port = portWithOmissions([
    { category: 'plugin', scope: ARCHIFY, path: 'entry:archify', reason: 'row-id-unresolved' },
    { category: 'plugin', scope: ARCHIFY, path: 'entry:archify', reason: 'row-id-unresolved', scopeKind: 'row' },
  ]);
  const captured = await port.capture();
  assert.equal(captured.omissions.length, 1, JSON.stringify(captured.omissions));
  assert.equal(captured.omissions[0].subject, 'row');
  assert.equal(JSON.stringify(captured.omissions).includes('entry:archify'), false, JSON.stringify(captured.omissions));
});

test('the desktop port normalizes raw Host records supplied directly', { skip: SKIP }, async () => {
  const port = portWithOmissions([
    { entryId: 'entry:archify', slot: ARCHIFY, name: ARCHIFY, reason: 'row-id-unresolved' },
  ]);
  const captured = await port.capture();
  assert.equal(captured.omissions.length, 1, JSON.stringify(captured.omissions));
  const omission = captured.omissions[0];
  assert.equal(omission.subject, 'row');
  assert.equal(omission.scope, ARCHIFY);
  assert.equal(omission.entryId, undefined);
  assert.equal(omission.slot, undefined);
  assert.equal(omission.name, undefined);
});

test('the public preview diagnostics keep raw Host identifiers out', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await seedLeader(world);
  world.desktops[DEVICE_A].setItem(settingItem(ROW_KEY, { name: ARCHIFY, disabled: false }));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));
  world.desktops[DEVICE_B].setItem(archifyPackage());
  world.desktops[DEVICE_B].setOmissions([
    {
      category: 'plugin',
      scope: ARCHIFY,
      path: 'file:///synthetic-home/private/profile/contribution.mjs',
      reason: 'row-id-unresolved',
    },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(JSON.stringify(preview).includes('synthetic-home'), false, JSON.stringify(preview));
});
