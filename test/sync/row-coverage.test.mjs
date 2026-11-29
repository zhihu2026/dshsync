import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';
import { createDesktopPort } from '../../src/sync/desktop-port.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const worldHelpers = upstream?.world ?? {};
const itemHelpers = upstream?.items ?? {};
const { DEVICE_A, DEVICE_B, setupWorld } = worldHelpers;
const { fileItem, pluginItem, settingItem } = itemHelpers;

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
