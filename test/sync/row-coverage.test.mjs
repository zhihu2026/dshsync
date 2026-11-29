import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';
import { buildDesktopPort, createDesktopPort } from '../../src/sync/desktop-port.mjs';
import { normalizeOmissions } from '../../src/sync/omissions.mjs';
import { FIELD_PORTABILITY, createPortablePolicy, itemFingerprint, sha256Digest } from '../../src/snapshot/index.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const worldHelpers = upstream?.world ?? {};
const itemHelpers = upstream?.items ?? {};
const { DEVICE_A, DEVICE_B, DOCUMENTS_PORT, SNAPSHOT_PORT, setupWorld } = worldHelpers;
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
    { category: 'plugin', subject: 'row', scope: ARCHIFY, slot: ARCHIFY, reason: 'row-id-unresolved' },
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
    { category: 'plugin', subject: 'package', scope: ARCHIFY, slot: ARCHIFY, reason: 'content-fingerprint-mismatch' },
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
  assert.equal(rowOmissions[0].name, ARCHIFY);
  assert.equal(captured.omissions.some((entry) => entry.entryId !== undefined), false, JSON.stringify(captured.omissions));
  assert.equal(JSON.stringify(captured.omissions).includes('entry:archify'), false, JSON.stringify(captured.omissions));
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
    { category: 'plugin', subject: 'row', scope: '@fixture/conflicting-name', path: ROW_ID, reason: 'slot-conflict' },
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
    { category: 'plugin', subject: 'row', scope: '@fixture/conflicting-name', path: ROW_ID, reason: 'slot-conflict' },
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
  assert.deepEqual(preview.keys, ['order:bundles', 'plugin:archify-registry-alias'].sort());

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
  follower.setOmissions([{ category: 'plugin', subject: 'config', scope: ARCHIFY, path: 'color', reason: 'invalid-value' }]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('the desktop port keeps distinct field identities and the global sentinel', { skip: SKIP }, async () => {
  const port = portWithOmissions([
    { category: 'plugin', subject: 'config', scope: ARCHIFY, path: 'color', reason: 'invalid-value' },
    { category: 'plugin', subject: 'config', scope: ARCHIFY, path: 'size', reason: 'invalid-value' },
    { category: 'plugin', subject: 'row', scope: ARCHIFY, reason: 'row-id-unresolved' },
    { category: 'global', scope: ARCHIFY, reason: 'row-id-unresolved' },
  ]);
  const captured = await port.capture();
  const fields = captured.omissions.filter((entry) => entry.reason === 'invalid-value');
  assert.equal(fields.length, 2, JSON.stringify(captured.omissions));
  assert.deepEqual(fields.map((entry) => entry.field).sort(), ['color', 'size']);
  assert.equal(captured.omissions.some((entry) => entry.subject === 'global'), true);
  assert.equal(captured.omissions.filter((entry) => entry.reason === 'row-id-unresolved').length, 2);
});

test('the desktop port prefers the explicit row classification over a legacy duplicate', { skip: SKIP }, async () => {
  const port = portWithOmissions([
    { category: 'plugin', scope: ARCHIFY, path: 'entry:archify', reason: 'row-id-unresolved', scopeKind: 'row' },
    { category: 'plugin', subject: 'row', scope: ARCHIFY, reason: 'row-id-unresolved' },
  ]);
  const captured = await port.capture();
  assert.equal(captured.omissions.length, 1, JSON.stringify(captured.omissions));
  assert.equal(captured.omissions[0].subject, 'row');
  assert.equal(captured.omissions[0].name, ARCHIFY);
  assert.equal(JSON.stringify(captured.omissions).includes('entry:archify'), false, JSON.stringify(captured.omissions));
});

test('the desktop port classifies a legacy omission by its reason and drops the Host identifiers', { skip: SKIP }, async () => {
  const port = portWithOmissions([
    { category: 'plugin', scope: ARCHIFY, path: 'entry:archify', reason: 'row-id-unresolved' },
  ]);
  const captured = await port.capture();
  assert.equal(captured.omissions.length, 1, JSON.stringify(captured.omissions));
  assert.equal(captured.omissions[0].subject, 'row');
  assert.equal(captured.omissions[0].name, ARCHIFY);
  assert.equal(captured.omissions[0].rowId, null);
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
  assert.equal(omission.name, ARCHIFY);
  assert.equal(omission.entryId, undefined);
  assert.equal(JSON.stringify(captured.omissions).includes('entry:archify'), false, JSON.stringify(captured.omissions));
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
      scope: 'file:///synthetic-home/private/profile/contribution.mjs',
      path: 'file:///synthetic-home/private/profile/contribution.mjs',
      reason: 'row-id-unresolved',
    },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(JSON.stringify(preview).includes('synthetic-home'), false, JSON.stringify(preview));
});

/* ------------------------------------------------------------------ *
 * Reviewer round 2: the capture states the trusted identity, and the
 * sync must use it instead of reconstructing it from strings.
 * ------------------------------------------------------------------ */

async function makeCaptureProfile(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dshsync-row-coverage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dshHome = join(home, 'dsh');
  const agentsHome = join(home, 'agents');
  const profileDir = join(dshHome, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  await mkdir(agentsHome, { recursive: true });
  for (const pkg of options.packages ?? []) {
    const dir = join(profileDir, 'node_modules', ...pkg.name.split('/'));
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      `${JSON.stringify({ name: pkg.manifestName ?? pkg.name, version: pkg.version ?? '1.0.0' }, null, 2)}\n`,
    );
  }
  await writeFile(
    join(profileDir, 'package.json'),
    `${JSON.stringify({
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: options.dependencies ?? {},
      dsh: { profile: { bundles: options.bundles ?? [] } },
    }, null, 2)}\n`,
  );
  return { dshHome, agentsHome, profileDir };
}

function portFor(options = {}) {
  return createDesktopPort({
    hostAdapter: {
      dshVersion: '0.2.2-rc.5',
      readInventory: async () => options.inventory,
      pluginConfigs: async () => options.pluginConfigs ?? [],
      transactionOptions: () => ({
        profileDir: options.profileDir,
        stageRoot: '/tmp/stage',
        runner: { run: async () => ({ exitCode: 0 }) },
        release: { expected: { version: '0.2.2-rc.5' } },
      }),
    },
    captureSnapshot: snapshotApi.captureSnapshot,
    projectSnapshot: snapshotApi.projectSnapshot,
    roots: { 'dsh-home': options.dshHome, 'agents-home': options.agentsHome },
    stageRoot: '/tmp/stage',
    runner: { run: async () => ({ exitCode: 0 }) },
    release: { expected: { version: '0.2.2-rc.5' } },
    approvals: { builds: [] },
    policy: options.policy,
    capture: options.capture,
    transaction: {
      apply: async () => ({ status: 'committed', transactionId: 'tx-row-coverage' }),
      localDigest: async () => 'sha256:row-coverage',
    },
  });
}

/** The follower captures locally and publishes nothing: the leader holds the data. */
async function followerWithCapture(world, captured) {
  const follower = world.desktops[DEVICE_B];
  for (const item of captured.items) follower.setItem(item);
  follower.setOmissions(captured.omissions);
  return follower;
}

test('a package whose installed name disagrees with the declared source keeps its trusted identity', { skip: SKIP }, async (t) => {
  const profile = await makeCaptureProfile(t, {
    packages: [{ name: 'archify-registry-alias', manifestName: '@fixture/conflicting-name', version: '1.1.0' }],
    dependencies: { 'archify-registry-alias': 'npm:@tt-a1i/archify-dsh@1.1.0' },
    bundles: ['archify-registry-alias'],
  });
  const inventory = {
    dshVersion: '0.2.2-rc.5',
    plugins: [{
      slot: 'archify-registry-alias',
      name: '@fixture/conflicting-name',
      version: '1.1.0',
      source: { kind: 'registry', name: '@tt-a1i/archify-dsh', version: '1.1.0', alias: 'archify-registry-alias' },
      enabled: true,
      active: true,
      entryId: 'entry:archify',
    }],
    bundleOrder: ['archify-registry-alias'],
    rowOrder: [],
    rows: [],
    rowOmissions: [],
  };
  const port = portFor({ ...profile, inventory });
  const captured = await port.capture();
  const mismatch = captured.omissions.find((entry) => entry.reason === 'installed-metadata-mismatch');
  assert.ok(mismatch, JSON.stringify(captured.omissions));
  assert.equal(mismatch.subject, 'package');
  assert.equal(mismatch.name, '@tt-a1i/archify-dsh');
  assert.equal(mismatch.slot, 'archify-registry-alias');
  assert.equal(JSON.stringify(captured.omissions).includes('@fixture/conflicting-name'), false, JSON.stringify(captured.omissions));
});

test('the alias package and its bundle order survive a package observation failure', { skip: SKIP }, async (t) => {
  const profile = await makeCaptureProfile(t, {
    packages: [{ name: 'archify-registry-alias', manifestName: '@fixture/conflicting-name', version: '1.1.0' }],
    dependencies: { 'archify-registry-alias': 'npm:@tt-a1i/archify-dsh@1.1.0' },
    bundles: ['archify-registry-alias'],
  });
  const inventory = {
    dshVersion: '0.2.2-rc.5',
    plugins: [{
      slot: 'archify-registry-alias',
      name: '@fixture/conflicting-name',
      version: '1.1.0',
      source: { kind: 'registry', name: '@tt-a1i/archify-dsh', version: '1.1.0', alias: 'archify-registry-alias' },
      enabled: true,
      active: true,
      entryId: 'entry:archify',
    }],
    bundleOrder: ['archify-registry-alias'],
    rowOrder: [],
    rows: [],
    rowOmissions: [],
  };
  const port = portFor({ ...profile, inventory });
  const captured = await port.capture();

  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(aliasPluginItem('archify-registry-alias', ARCHIFY, '1.1.0'));
  world.desktops[DEVICE_A].setItem(orderItem('order:bundles', ['archify-registry-alias']));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  await followerWithCapture(world, captured);
  const headBefore = await world.stores[DEVICE_A].readHead();
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, ['order:bundles', 'plugin:archify-registry-alias'].sort());

  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation?.planRevision ?? 'no-plan' });
  assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
  assert.deepEqual((await world.stores[DEVICE_A].readHead()).head, headBefore.head);
  const remote = await world.readRemoteItems(DEVICE_A);
  assert.equal(remote.items.some((item) => item.key === 'plugin:archify-registry-alias'), true);
  assert.deepEqual(remote.items.find((item) => item.key === 'order:bundles').value, ['archify-registry-alias']);
});

test('a portable field containing # is fenced when its capture fails', { skip: SKIP }, async (t) => {
  const policy = createPortablePolicy({
    pluginSchemas: {
      '@fixture/hash-config': {
        fields: { 'a#b': { portability: FIELD_PORTABILITY.PORTABLE, type: 'string' } },
      },
    },
  });
  const profile = await makeCaptureProfile(t, {
    packages: [{ name: '@fixture/hash-config', version: '1.0.0' }],
    dependencies: { '@fixture/hash-config': 'npm:@fixture/hash-config@1.0.0' },
    bundles: ['@fixture/hash-config'],
  });
  const inventory = {
    dshVersion: '0.2.2-rc.5',
    plugins: [{
      slot: '@fixture/hash-config',
      name: '@fixture/hash-config',
      version: '1.0.0',
      source: { kind: 'registry', name: '@fixture/hash-config', version: '1.0.0' },
      enabled: true,
      active: true,
      entryId: 'entry:hash',
      patchId: 'row-hash',
    }],
    bundleOrder: ['@fixture/hash-config'],
    rowOrder: ['row-hash'],
    rows: [{ id: 'row-hash', entryId: 'entry:hash', name: '@fixture/hash-config', disabled: false }],
    rowOmissions: [],
  };
  const port = portFor({
    ...profile,
    inventory,
    policy,
    pluginConfigs: [{ id: 'row-hash', name: '@fixture/hash-config', config: { 'a#b': 42 } }],
  });
  const captured = await port.capture();
  const invalid = captured.omissions.find((entry) => entry.reason === 'invalid-value');
  assert.ok(invalid, JSON.stringify(captured.omissions));
  assert.equal(invalid.subject, 'config');
  assert.equal(invalid.name, '@fixture/hash-config');
  assert.equal(invalid.field, 'a#b');

  const world = await makeWorld(t);
  await joinAsFollower(world);
  const config = settingItem('plugin-config:row-hash#@fixture/hash-config#a#b', 'text');
  world.desktops[DEVICE_A].setItem(config);
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  await followerWithCapture(world, captured);
  const headBefore = await world.stores[DEVICE_A].readHead();
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, ['plugin-config:row-hash#@fixture/hash-config#a#b']);

  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation?.planRevision ?? 'no-plan' });
  assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
  assert.deepEqual((await world.stores[DEVICE_A].readHead()).head, headBefore.head);
  const remote = await world.readRemoteItems(DEVICE_A);
  assert.equal(remote.items.some((item) => item.key === 'plugin-config:row-hash#@fixture/hash-config#a#b'), true);
});

test('a legacy stable row id matches that row exclusively', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-row:row-other#@tt-a1i/archify-dsh', {
    name: ARCHIFY,
    disabled: false,
  }));
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-other#@tt-a1i/archify-dsh#color', 'blue'));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions([
    { category: 'plugin', scope: ARCHIFY, path: 'conflicting', reason: 'slot-conflict' },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('a known stable row id matches that row exclusively', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-row:row-other#@tt-a1i/archify-dsh', {
    name: ARCHIFY,
    disabled: false,
  }));
  world.desktops[DEVICE_A].setItem(settingItem('plugin-config:row-other#@tt-a1i/archify-dsh#color', 'blue'));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions([
    { category: 'plugin', subject: 'row', scope: ARCHIFY, path: 'conflicting', reason: 'slot-conflict' },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('a row without an id covers its own rows and their enabled order membership', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-row:row-other#@tt-a1i/archify-dsh', {
    name: ARCHIFY,
    disabled: false,
  }));
  world.desktops[DEVICE_A].setItem(orderItem('order:rows', ['row-other']));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions([
    { category: 'plugin', subject: 'row', scope: ARCHIFY, reason: 'row-id-unresolved' },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, ['order:rows', 'plugin-row:row-other#@tt-a1i/archify-dsh'].sort());
});

test('a row without an id leaves the rows of other plugins alone', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem('plugin-row:row-elsewhere#@other/plugin', {
    name: '@other/plugin',
    disabled: false,
  }));
  world.desktops[DEVICE_A].setItem(orderItem('order:rows', ['row-elsewhere']));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions([
    { category: 'plugin', subject: 'row', scope: ARCHIFY, reason: 'row-id-unresolved' },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('a global sentinel and an unknown classification both fail closed', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await seedLeader(world);
  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions([
    { category: 'global', reason: 'omissions-truncated', subject: 'row', scope: ARCHIFY },
  ]);
  const global = await world.engines[DEVICE_B].preview({});
  assert.equal(global.status, 'blocked', JSON.stringify(global));
  assert.equal(global.code, 'local-capture-incomplete');
  assert.deepEqual(global.keys, ['file:instruction/agents-home/AGENTS.md', `plugin:${ARCHIFY}`]);

  follower.setOmissions([
    { category: 'plugin', subject: 'future-kind', reason: 'future-reason', scope: ARCHIFY },
  ]);
  const unknown = await world.engines[DEVICE_B].preview({});
  assert.equal(unknown.status, 'blocked', JSON.stringify(unknown));
  assert.equal(unknown.code, 'local-capture-incomplete');
});

test('the nested capture copy keeps no Host identifier', { skip: SKIP }, async (t) => {
  const profile = await makeCaptureProfile(t, {
    packages: [{ name: ARCHIFY, version: '1.1.0' }],
    dependencies: { [ARCHIFY]: `npm:${ARCHIFY}@1.1.0` },
    bundles: [ARCHIFY],
  });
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
    }],
    bundleOrder: [ARCHIFY],
    rowOrder: [],
    rows: [],
    rowOmissions: [{ entryId: 'entry:archify', slot: ARCHIFY, name: ARCHIFY, reason: 'row-id-unresolved' }],
  };
  const port = portFor({ ...profile, inventory });
  const captured = await port.capture();
  assert.equal(JSON.stringify(captured.omissions).includes('entry:archify'), false, JSON.stringify(captured.omissions));
  assert.equal(
    JSON.stringify(captured.snapshot?.omissions ?? []).includes('entry:archify'),
    false,
    JSON.stringify(captured.snapshot?.omissions),
  );
});

test('a published snapshot never carries the internal omission identity or a private path', { skip: SKIP }, async () => {
  const entries = await DOCUMENTS_PORT.encode({
    items: [],
    previous: {
      omissions: [
        { category: 'plugin', subject: 'row', scope: ARCHIFY, slot: ARCHIFY, reason: 'row-id-unresolved' },
        { category: 'skill', scope: 'agents-home', path: '/Users/private/thing.md', reason: 'file-too-large' },
      ],
    },
    source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'test', profile: 'desktop' },
    readBlob: async () => {
      throw new Error('no blobs expected');
    },
  });
  const manifest = JSON.parse(
    Buffer.from(entries.find((entry) => entry.path === 'snapshot.json').data).toString('utf8'),
  );
  const text = JSON.stringify(manifest.omissions);
  assert.equal(text.includes('"subject"'), false, text);
  assert.equal(text.includes('"slot"'), false, text);
  assert.equal(text.includes('/Users/private'), false, text);
  assert.equal(text.includes(ARCHIFY), true, text);
});

/* ------------------------------------------------------------------ *
 * Reviewer round 4: uncertainty is a predicate on the observed local
 * inventory, not a fence on every same-name key.
 * ------------------------------------------------------------------ */

function archifyRowInventory(options = {}) {
  return {
    dshVersion: '0.2.2-rc.5',
    plugins: [{
      slot: ARCHIFY,
      name: ARCHIFY,
      version: '1.1.0',
      source: { kind: 'registry', name: ARCHIFY, version: '1.1.0' },
      enabled: true,
      active: true,
      entryId: 'entry:archify',
      patchId: 'archify-observed',
    }],
    bundleOrder: [ARCHIFY],
    rowOrder: ['archify-observed'],
    rows: [{ id: 'archify-observed', entryId: 'entry:archify', name: ARCHIFY, disabled: false }],
    rowOmissions: options.rowOmissions ?? [
      { entryId: 'entry:archify', slot: ARCHIFY, name: ARCHIFY, reason: 'row-id-unresolved' },
    ],
  };
}

test('an observed row and its membership keep the publisher previewable next to an unresolved sibling', { skip: SKIP }, async (t) => {
  const profile = await makeCaptureProfile(t, {
    packages: [{ name: '@tt-a1i/archify-dsh', version: '1.1.0' }],
    dependencies: { [ARCHIFY]: `npm:${ARCHIFY}@1.1.0` },
    bundles: [ARCHIFY],
  });
  const port = portFor({ ...profile, inventory: archifyRowInventory() });
  const captured = await port.capture();
  assert.equal(captured.items.some((item) => item.key === `plugin-row:archify-observed#${ARCHIFY}`), true);
  assert.ok(captured.omissions.some((entry) => entry.subject === 'row' && entry.rowId === null));

  // The head is seeded with exactly the items this device captures.
  const world = await makeWorld(t);
  const publisher = world.desktops[DEVICE_A];
  for (const item of captured.items) publisher.setItem(item);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));

  // An instruction-only edit; the captured row and order stay identical.
  const instruction = fileItem('instruction', 'agents-home', 'AGENTS.md', 'archify instructions\n');
  publisher.setItem(instruction.item, instruction.blob);
  publisher.setOmissions(captured.omissions);
  const preview = await world.engines[DEVICE_A].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
});

test('a row the capture could not observe is still fenced', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem(`plugin-row:row-other#${ARCHIFY}`, { name: ARCHIFY, disabled: false }));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setOmissions([
    { category: 'plugin', subject: 'row', scope: ARCHIFY, reason: 'row-id-unresolved' },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, [`plugin-row:row-other#${ARCHIFY}`]);
});

test('an order member the local capture lost is still fenced', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  await joinAsFollower(world);
  world.desktops[DEVICE_A].setItem(settingItem(`plugin-row:row-other#${ARCHIFY}`, { name: ARCHIFY, disabled: false }));
  world.desktops[DEVICE_A].setItem(orderItem('order:rows', ['row-other']));
  const published = await world.engines[DEVICE_A].syncNow({});
  assert.equal(published.status, 'applied', JSON.stringify(published));

  const follower = world.desktops[DEVICE_B];
  follower.setItem(archifyPackage());
  follower.setItem(settingItem(`plugin-row:row-other#${ARCHIFY}`, { name: ARCHIFY, disabled: false }));
  follower.setItem(orderItem('order:rows', []));
  follower.setOmissions([
    { category: 'plugin', subject: 'row', scope: ARCHIFY, reason: 'row-id-unresolved' },
  ]);

  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.deepEqual(preview.keys, ['order:rows']);
});

test('a named unknown classification can never publish a deletion', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  const instruction = fileItem('instruction', 'agents-home', 'AGENTS.md', 'shared instructions\n');
  world.desktops[DEVICE_A].setItem(archifyPackage());
  world.desktops[DEVICE_A].setItem(instruction.item, instruction.blob);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const joined = await world.engines[DEVICE_B].preview({});
  assert.equal(joined.status, 'ready', JSON.stringify(joined));
  const applied = await world.engines[DEVICE_B].apply({
    revision: joined.observation.planRevision,
    confirmFirstPull: true,
  });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));

  await world.engines[DEVICE_B].configure({ mode: 'bidirectional' });
  world.desktops[DEVICE_B].removeItem(instruction.item.key);
  world.desktops[DEVICE_B].setOmissions([
    { category: 'plugin', subject: 'future-kind', name: ARCHIFY, reason: 'future-reason' },
  ]);

  const headBefore = await world.stores[DEVICE_A].readHead();
  const preview = await world.engines[DEVICE_B].preview({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');

  const forced = await world.engines[DEVICE_B].apply({ revision: preview.observation?.planRevision ?? 'no-plan' });
  assert.notEqual(forced.status, 'applied', JSON.stringify(forced));
  assert.deepEqual((await world.stores[DEVICE_A].readHead()).head, headBefore.head);
  const remote = await world.readRemoteItems(DEVICE_A);
  assert.equal(remote.items.some((item) => item.key === instruction.item.key), true);
});

test('a forged identity never survives the boundary or the nested snapshot', { skip: SKIP }, async () => {
  const forged = {
    category: 'plugin',
    subject: 'row',
    name: 'file:///synthetic-home/private/contribution.mjs',
    slot: 'file:///synthetic-home/private/contribution.mjs',
    reason: 'row-id-unresolved',
  };
  const port = portWithOmissions([forged]);
  const captured = await port.capture();
  assert.equal(JSON.stringify(captured.omissions).includes('synthetic-home'), false, JSON.stringify(captured.omissions));
  assert.equal(
    JSON.stringify(captured.snapshot?.omissions ?? []).includes('synthetic-home'),
    false,
    JSON.stringify(captured.snapshot?.omissions),
  );
  assert.equal(captured.omissions[0].name, null);
  assert.equal(captured.omissions[0].slot, null);
});

test('a legacy head never republishes a Host URI or an absolute path', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  const instruction = fileItem('instruction', 'agents-home', 'AGENTS.md', 'shared instructions\n');
  const seeded = {
    kind: 'dsh-desktop',
    dshVersion: '0.2.2-rc.5',
    os: 'test',
    profile: 'seed',
  };
  const entries = await DOCUMENTS_PORT.encode({
    items: [archifyPackage(), instruction.item],
    previous: {
      omissions: [
        { category: 'plugin', scope: 'file:///synthetic-home/private/contribution.mjs', path: 'file:///synthetic-home/private/contribution.mjs', reason: 'row-id-unresolved' },
        { category: 'skill', scope: 'agents-home', path: 'C:\\Users\\synthetic\\private.md', reason: 'file-too-large' },
        { category: 'skill', scope: 'agents-home', path: 'alpha/SKILL.md', reason: 'file-too-large' },
      ],
    },
    source: seeded,
    readBlob: async (ref) => {
      const digest = typeof ref === 'string' && ref.startsWith('blob:') ? ref.slice(5) : ref;
      if (digest === instruction.item.value.contentDigest) return instruction.blob;
      throw new Error('missing blob');
    },
  });
  const sealed = SNAPSHOT_PORT.pack(entries, world.passphrase);
  await world.stores[DEVICE_A].publish({ sealedBytes: sealed, deviceId: DEVICE_A });

  const published = await world.readRemoteItems(DEVICE_A);
  const publishedText = JSON.stringify(published.snapshot?.omissions ?? []);
  assert.equal(publishedText.includes('synthetic-home'), false, publishedText);
  assert.equal(publishedText.includes('C:'), false, publishedText);
  assert.equal(publishedText.includes('alpha/SKILL.md'), true, publishedText);
});

for (const [name, classification] of [
  ['global', { subject: 'global' }],
  ['unknown subject', { subject: 'future-kind' }],
  ['non-string subject', { subject: 5 }],
  ['null subject', { subject: null }],
  ['unknown scopeKind alongside known subject', { subject: 'row', scopeKind: 'future-kind' }],
  ['conflicting known classifications', { subject: 'row', scopeKind: 'package' }],
  ['global scopeKind alongside none', { subject: 'none', scopeKind: 'global' }],
  ['row conflicting with an exclusion reason', { subject: 'row' }],
  ['none conflicting with a missing row reason', { subject: 'none', reason: 'row-id-unresolved' }],
  ['row conflicting with a skill category', { subject: 'row', category: 'skill', reason: 'file-too-large' }],
  ['file conflicting with a plugin category', { subject: 'file', category: 'plugin', reason: 'file-too-large' }],
  ['row conflicting with a config reason', { subject: 'row', reason: 'invalid-value' }],
  ['config conflicting with a row reason', { subject: 'config', reason: 'slot-conflict' }],
  ['unknown category with an explicit exclusion', { subject: 'none', category: 'future-category' }],
  ['unknown legacy category with an exclusion', { category: 'future-category' }],
  ['null category with an explicit exclusion', { subject: 'none', category: null }],
  ['missing legacy category with an exclusion', { category: undefined }],
  ['skill category with a plugin exclusion', { subject: 'none', category: 'skill' }],
  ['instruction category with a legacy plugin exclusion', { category: 'instruction' }],
  ['legacy skill category conflicting with a row reason', { category: 'skill', reason: 'row-id-unresolved' }],
  ['legacy instruction category conflicting with a config reason', { category: 'instruction', reason: 'invalid-value' }],
]) {
  test(`round 5: ${name} cannot publish deletion`, { skip: SKIP }, async (t) => {
    const world = await makeWorld(t);
    const instruction = await seedLeader(world);
    const before = await world.stores[DEVICE_A].readHead();
    const state = await world.stateOf(DEVICE_A);
    assert.equal(state.baseRevisionId, before.head.revision);
    const beforeCiphertext = (await world.stores[DEVICE_A].readRevision(before.head.revision)).bytes;
    const beforeRemote = await world.readRemoteItems();
    assert.ok(beforeRemote.items.some((item) => item.key === instruction.item.key));
    world.desktops[DEVICE_A].removeItem(instruction.item.key);
    world.desktops[DEVICE_A].setOmissions([
      { category: 'plugin', scope: ARCHIFY, reason: 'secret-field', ...classification },
    ]);

    const preview = await world.engines[DEVICE_A].preview({});
    const result = await world.engines[DEVICE_A].syncNow({});
    const after = await world.stores[DEVICE_A].readHead();
    const afterCiphertext = (await world.stores[DEVICE_A].readRevision(after.head.revision)).bytes;
    const afterRemote = await world.readRemoteItems();
    assert.deepEqual(after.head, before.head, JSON.stringify({
      preview: preview.status,
      actions: preview.plan?.items?.map(({ key, action }) => ({ key, action })),
      result: result.status,
    }));
    assert.deepEqual(afterCiphertext, beforeCiphertext);
    assert.deepEqual(afterRemote.items, beforeRemote.items);
    assert.equal(preview.status, 'blocked', JSON.stringify(preview));
    assert.equal(preview.code, 'local-capture-incomplete');
    assert.equal(result.status, 'blocked', JSON.stringify(result));
  });
}

test('round 5: a real Desktop capture permits an edited sibling of an oversized file', { skip: SKIP }, async (t) => {
  const profile = await makeCaptureProfile(t);
  const alphaDir = join(profile.agentsHome, 'skills', 'alpha');
  const betaDir = join(profile.agentsHome, 'skills', 'beta');
  await mkdir(alphaDir, { recursive: true });
  await mkdir(betaDir, { recursive: true });
  await writeFile(join(alphaDir, 'SKILL.md'), 'a'.repeat(300));
  await writeFile(join(betaDir, 'SKILL.md'), 'beta original\n');
  const inventory = { plugins: [], bundleOrder: [], rowOrder: [], rows: [], rowOmissions: [] };
  const port = portFor({ ...profile, inventory, capture: { limits: { maxFileBytes: 128 } } });
  const world = await makeWorld(t, { desktopA: port });
  const first = await port.capture();
  assert.ok(first.omissions.some((omission) => omission.reason === 'file-too-large' && omission.filePath === 'alpha/SKILL.md'));
  assert.ok(first.items.some((item) => item.key === 'file:skill/agents-home/beta/SKILL.md'));
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const head = await world.stores[DEVICE_A].readHead();
  assert.equal((await world.stateOf(DEVICE_A)).baseRevisionId, head.head.revision);

  await writeFile(join(betaDir, 'SKILL.md'), 'beta independently edited\n');
  const preview = await world.engines[DEVICE_A].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.plan.items.find((entry) => entry.key === 'file:skill/agents-home/beta/SKILL.md')?.action, 'push');
  const result = await world.engines[DEVICE_A].syncNow({});
  assert.equal(result.status, 'applied', JSON.stringify(result));
  const remote = await world.readRemoteItems();
  const beta = remote.items.find((item) => item.key === 'file:skill/agents-home/beta/SKILL.md');
  assert.equal(remote.snapshot.blobs.get(beta.value.contentDigest).toString(), 'beta independently edited\n');
});

test('round 5: a real Desktop capture fences an unavailable whole skill root', { skip: SKIP }, async (t) => {
  const profile = await makeCaptureProfile(t);
  const skills = join(profile.agentsHome, 'skills');
  await mkdir(join(skills, 'beta'), { recursive: true });
  await writeFile(join(skills, 'beta', 'SKILL.md'), 'beta original\n');
  const inventory = { plugins: [], bundleOrder: [], rowOrder: [], rows: [], rowOmissions: [] };
  const port = portFor({ ...profile, inventory });
  const world = await makeWorld(t, { desktopA: port });
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const before = await world.stores[DEVICE_A].readHead();
  assert.equal((await world.stateOf(DEVICE_A)).baseRevisionId, before.head.revision);
  await rename(skills, join(profile.agentsHome, 'previous-skills'));
  const outside = join(profile.dshHome, 'outside-skills');
  await mkdir(outside);
  await symlink(outside, skills);
  const captured = await snapshotApi.captureSnapshot({ ...profile, dshVersion: '0.2.2-rc.5', inventory });
  assert.ok(captured.omissions.some((omission) => omission.scope === 'agents-home' && omission.path === '$'), JSON.stringify(captured.omissions));
  const preview = await world.engines[DEVICE_A].preview({});
  const result = await world.engines[DEVICE_A].syncNow({});
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.equal(result.status, 'blocked', JSON.stringify(result));
  assert.deepEqual((await world.stores[DEVICE_A].readHead()).head, before.head);
  assert.ok((await world.readRemoteItems()).items.some((item) => item.key === 'file:skill/agents-home/beta/SKILL.md'));
});

test('round 5: a pre-existing encrypted legacy head is redacted when republished', { skip: SKIP }, async (t) => {
  const world = await makeWorld(t);
  const instruction = fileItem('instruction', 'agents-home', 'AGENTS.md', 'original\n');
  const publisher = world.desktops[DEVICE_A];
  publisher.setItem(instruction.item, instruction.blob);
  const captured = await publisher.capture();
  const unsafe = [
    'file:/synthetic_PRIVATE_PATH/file.md',
    '~/.synthetic_profile/file.md',
    'file:///synthetic_PRIVATE_PATH/file.md',
    'C:\\Users\\synthetic_PRIVATE_PATH\\file.md',
    '\\\\synthetic_PRIVATE_PATH\\file.md',
    'folder/bad:name.md',
    'folder/trailing. ',
  ];
  const omissions = [...unsafe, 'alpha/SKILL.md'].map((path) => ({
    category: 'skill', scope: 'agents-home', path, reason: 'file-too-large',
  }));
  const legacySnapshot = {
    schema: 'dshsync/snapshot@1', source: captured.source, items: captured.items,
    omissions, blobs: captured.blobs,
  };
  const legacyBytes = SNAPSHOT_PORT.pack(snapshotApi.snapshotEntries(legacySnapshot), world.passphrase);
  await world.stores[DEVICE_A].publish({ sealedBytes: legacyBytes, deviceId: DEVICE_A });
  const legacyHead = await world.stores[DEVICE_A].readHead();
  const legacyRead = await world.readRemoteItems();
  assert.deepEqual(legacyRead.snapshot.omissions, omissions);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const joined = await world.engines[DEVICE_A].syncNow({ confirmFirstPull: true });
  assert.ok(['applied', 'noop'].includes(joined.status), JSON.stringify(joined));
  assert.equal((await world.stateOf(DEVICE_A)).baseRevisionId, legacyHead.head.revision);

  const edited = fileItem('instruction', 'agents-home', 'AGENTS.md', 'edited after legacy revision\n');
  publisher.setItem(edited.item, edited.blob);
  const result = await world.engines[DEVICE_A].syncNow({});
  assert.equal(result.status, 'applied', JSON.stringify(result));
  const remote = await world.readRemoteItems();
  assert.notEqual(remote.head.revision, legacyHead.head.revision);
  const paths = remote.snapshot.omissions.map((omission) => omission.path).filter(Boolean);
  assert.deepEqual(paths, ['alpha/SKILL.md']);
  assert.equal(remote.snapshot.blobs.get(edited.item.value.contentDigest).toString(), 'edited after legacy revision\n');
});


for (const [name, omission] of [
  ['legacy', { category: 'plugin', scope: ARCHIFY, reason: 'secret-field' }],
  ['typed', { category: 'plugin', subject: 'none', scope: ARCHIFY, reason: 'secret-field' }],
]) {
  test(`round 5: a valid ${name} secret exclusion does not fence an unrelated change`, { skip: SKIP }, async (t) => {
    const world = await makeWorld(t);
    await seedLeader(world);
    world.desktops[DEVICE_A].setOmissions([omission]);
    const edited = fileItem('instruction', 'agents-home', 'AGENTS.md', 'independent instruction edit\n');
    world.desktops[DEVICE_A].setItem(edited.item, edited.blob);
    const preview = await world.engines[DEVICE_A].preview({});
    assert.equal(preview.status, 'ready', JSON.stringify(preview));
    const result = await world.engines[DEVICE_A].syncNow({});
    assert.equal(result.status, 'applied', JSON.stringify(result));
    const remote = await world.readRemoteItems();
    assert.equal(remote.snapshot.blobs.get(edited.item.value.contentDigest).toString(), 'independent instruction edit\n');
  });
}

for (const [name, details] of [
  ['invalid relative file path', { path: '../private' }],
  ['contradictory file paths', { path: 'alpha/SKILL.md', filePath: 'beta/SKILL.md' }],
]) {
  test(`round 5: ${name} cannot narrow a file omission to miss remote data`, { skip: SKIP }, async (t) => {
    const world = await makeWorld(t);
    const skill = fileItem('skill', 'agents-home', 'gamma/SKILL.md', 'shared skill\n');
    world.desktops[DEVICE_A].setItem(skill.item, skill.blob);
    await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
    const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
    assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
    const before = await world.stores[DEVICE_A].readHead();
    assert.equal((await world.stateOf(DEVICE_A)).baseRevisionId, before.head.revision);
    world.desktops[DEVICE_A].removeItem(skill.item.key);
    world.desktops[DEVICE_A].setOmissions([
      { category: 'skill', subject: 'file', scope: 'agents-home', reason: 'file-too-large', ...details },
    ]);
    const result = await world.engines[DEVICE_A].syncNow({});
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.code, 'local-capture-incomplete');
    assert.deepEqual((await world.stores[DEVICE_A].readHead()).head, before.head);
    assert.ok((await world.readRemoteItems()).items.some((item) => item.key === skill.item.key));
  });
}


test('round 5: an unavailable skill root does not fence an observed instruction edit', { skip: SKIP }, async (t) => {
  const profile = await makeCaptureProfile(t);
  const instruction = join(profile.agentsHome, 'AGENTS.md');
  await writeFile(instruction, 'original instruction\n');
  const inventory = { plugins: [], bundleOrder: [], rowOrder: [], rows: [], rowOmissions: [] };
  const port = portFor({ ...profile, inventory });
  const world = await makeWorld(t, { desktopA: port });
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const before = await world.stores[DEVICE_A].readHead();
  assert.equal((await world.stateOf(DEVICE_A)).baseRevisionId, before.head.revision);
  const outside = join(profile.dshHome, 'outside-skills');
  await mkdir(outside);
  await symlink(outside, join(profile.agentsHome, 'skills'));
  await writeFile(instruction, 'edited instruction\n');
  const captured = await snapshotApi.captureSnapshot({ ...profile, dshVersion: '0.2.2-rc.5', inventory });
  assert.ok(captured.omissions.some((omission) => omission.category === 'skill'
    && omission.scope === 'agents-home' && omission.path === '$'));
  const preview = await world.engines[DEVICE_A].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const result = await world.engines[DEVICE_A].syncNow({});
  assert.equal(result.status, 'applied', JSON.stringify(result));
  const remote = await world.readRemoteItems();
  const item = remote.items.find((entry) => entry.key === 'file:instruction/agents-home/AGENTS.md');
  assert.equal(remote.snapshot.blobs.get(item.value.contentDigest).toString(), 'edited instruction\n');
});


test('round 6: real Desktop capture keeps instruction and skill omissions with the same logical path', { skip: SKIP }, async (t) => {
  const profile = await makeCaptureProfile(t);
  const skillDir = join(profile.agentsHome, 'skills');
  const skillPath = join(skillDir, 'AGENTS.md');
  const instructionPath = join(profile.agentsHome, 'AGENTS.md');
  const skillKey = 'file:skill/agents-home/AGENTS.md';
  const initialBytes = Buffer.from('shared flat skill\n');
  await mkdir(skillDir, { recursive: true });
  await writeFile(skillPath, initialBytes);
  const inventory = { plugins: [], bundleOrder: [], rowOrder: [], rows: [], rowOmissions: [] };
  const limits = { maxFileBytes: 128 };
  const port = portFor({ ...profile, inventory, capture: { limits } });
  const world = await makeWorld(t, { desktopA: port });
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const before = await world.stores[DEVICE_A].readHead();
  assert.equal((await world.stateOf(DEVICE_A)).baseRevisionId, before.head.revision);
  const headPath = `/dshsync/v1/${world.vaultId}/snapshots/head.json`;
  const rawHeadBefore = Buffer.from(world.server.read(headPath));
  const ciphertextBefore = Buffer.from((await world.stores[DEVICE_A].readRevision(before.head.revision)).bytes);
  const remoteBefore = await world.readRemoteItems();
  const skillBefore = remoteBefore.items.find((item) => item.key === skillKey);
  assert.ok(skillBefore);
  assert.deepEqual(remoteBefore.snapshot.blobs.get(skillBefore.value.contentDigest), initialBytes);

  await writeFile(instructionPath, 'i'.repeat(300));
  await writeFile(skillPath, 's'.repeat(300));
  const rawCapture = await snapshotApi.captureSnapshot({ ...profile, inventory, limits, dshVersion: '0.2.2-rc.5' });
  const rawOmissions = rawCapture.omissions.filter((entry) => entry.scope === 'agents-home'
    && entry.path === 'AGENTS.md' && entry.reason === 'file-too-large');
  assert.deepEqual(rawOmissions.map((entry) => entry.category).sort(), ['instruction', 'skill']);
  const desktopCapture = await port.capture();
  const preview = await world.engines[DEVICE_A].preview({});
  const result = await world.engines[DEVICE_A].syncNow({});
  const after = await world.stores[DEVICE_A].readHead();
  const rawHeadAfter = Buffer.from(world.server.read(headPath));
  const ciphertextAfter = Buffer.from((await world.stores[DEVICE_A].readRevision(after.head.revision)).bytes);
  const remoteAfter = await world.readRemoteItems();
  const evidence = JSON.stringify({
    preview: preview.status,
    actions: preview.plan?.items?.map(({ key, action }) => ({ key, action })),
    result: result.status,
    categories: desktopCapture.omissions.map((entry) => entry.category),
  });
  assert.deepEqual(rawHeadAfter, rawHeadBefore, evidence);
  assert.deepEqual(after.head, before.head);
  assert.deepEqual(ciphertextAfter, ciphertextBefore);
  assert.deepEqual(remoteAfter.items, remoteBefore.items);
  const skillAfter = remoteAfter.items.find((item) => item.key === skillKey);
  assert.ok(skillAfter);
  assert.deepEqual(remoteAfter.snapshot.blobs.get(skillAfter.value.contentDigest), initialBytes);
  assert.deepEqual(desktopCapture.omissions
    .filter((entry) => entry.scope === 'agents-home' && entry.filePath === 'AGENTS.md')
    .map((entry) => entry.category).sort(), ['instruction', 'skill']);
  assert.equal(preview.status, 'blocked', JSON.stringify(preview));
  assert.equal(preview.code, 'local-capture-incomplete');
  assert.deepEqual(preview.keys, [skillKey]);
  assert.equal(result.status, 'blocked', JSON.stringify(result));
});

test('round 6: file omission deduplication preserves category union in either order', () => {
  const legacy = (category) => ({ category, scope: 'agents-home', path: 'AGENTS.md', reason: 'file-too-large' });
  const explicit = (category) => ({ ...legacy(category), subject: 'file' });
  const records = [legacy('instruction'), explicit('instruction'), legacy('skill'), explicit('skill'), explicit(null)];
  for (const input of [records, [...records].reverse()]) {
    const normalized = normalizeOmissions(input);
    assert.equal(normalized.length, 3, JSON.stringify(normalized));
    assert.deepEqual(normalized.map((entry) => entry.category).sort((left, right) => String(left).localeCompare(String(right))),
      ['instruction', null, 'skill']);
    assert.ok(normalized.every((entry) => entry.subject === 'file' && entry.explicit));
    assert.deepEqual(normalizeOmissions(normalized), normalized);
  }
});

for (const knownFirst of [true, false]) {
  test(`round 6: a category-free file omission still fences a lost skill with known category ${knownFirst ? 'first' : 'second'}`, { skip: SKIP }, async (t) => {
    const profile = await makeCaptureProfile(t);
    const skillDir = join(profile.agentsHome, 'skills');
    const skillPath = join(skillDir, 'AGENTS.md');
    const skillKey = 'file:skill/agents-home/AGENTS.md';
    await mkdir(skillDir, { recursive: true });
    await writeFile(skillPath, 'shared flat skill\n');
    const inventory = { plugins: [], bundleOrder: [], rowOrder: [], rows: [], rowOmissions: [] };
    const common = { subject: 'file', scope: 'agents-home', path: 'AGENTS.md', reason: 'file-too-large' };
    const known = { ...common, category: 'instruction' };
    const broad = { ...common, category: null };
    const port = portFor({ ...profile, inventory, capture: { omissions: knownFirst ? [known, broad] : [broad, known] } });
    const world = await makeWorld(t, { desktopA: port });
    await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
    const seeded = await world.engines[DEVICE_A].syncNow({ seed: true });
    assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
    const before = await world.stores[DEVICE_A].readHead();
    assert.equal((await world.stateOf(DEVICE_A)).baseRevisionId, before.head.revision);
    await rm(skillPath);
    const preview = await world.engines[DEVICE_A].preview({});
    const result = await world.engines[DEVICE_A].syncNow({});
    assert.equal(preview.status, 'blocked', JSON.stringify({ preview, result }));
    assert.equal(preview.code, 'local-capture-incomplete');
    assert.deepEqual(preview.keys, [skillKey]);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.deepEqual((await world.stores[DEVICE_A].readHead()).head, before.head);
    assert.ok((await world.readRemoteItems()).items.some((item) => item.key === skillKey));
  });
}
