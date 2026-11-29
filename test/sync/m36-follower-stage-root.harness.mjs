// A follower installs the exact registry version of a third-party bundle
// that the leader added. The install stages into the dedicated stage parent
// the sync layer hands the Desktop transaction; in production that parent's
// own directory does not exist yet, and the follower must still complete the
// install instead of failing with an untyped filesystem error.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as snapshot from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createFileStateStore } from '../../src/sync/state.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { fileItem, orderItem } from './helpers/items.mjs';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const ARCHIFY = '@tt-a1i/archify-dsh';
const ARCHIFY_VERSION = '1.1.0';

/**
 * The follower runs against the real Desktop transaction and the real M4
 * projection, with a dedicated stage parent that does not exist yet.
 */
async function followerFixture(t, options = {}) {
  const fixture = await makeFixture({
    packages: { [ARCHIFY]: { name: ARCHIFY, version: ARCHIFY_VERSION, bundle: true } },
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const host = makeLiveHost(fixture);
  // The follower's profile starts empty, so the join that precedes the
  // follow carries no package effect of its own.
  const manifest = JSON.parse(await fixture.file('package.json'));
  manifest.dependencies = {};
  manifest.dsh.profile.bundles = [...fixture.builtins];
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
  await fixture.runner.materialize(fixture.profileDir, []);
  await fixture.runner.writeLockfile(fixture.profileDir, []);
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const stateDir = join(fixture.root, 'home', 'state');
  await mkdir(stateDir, { recursive: true });
  fixture.stageRoot = join(stateDir, 'stage');
  if (options.stageRootMode !== undefined) {
    // An existing stage parent that cannot hold the throwaway copy.
    await mkdir(fixture.stageRoot, { recursive: true });
    await chmod(fixture.stageRoot, options.stageRootMode);
    t.after(() => chmod(fixture.stageRoot, 0o700).catch(() => undefined));
  }
  const captureSnapshot = snapshot.captureSnapshot;
  const captureFor = async () => {
    const inventory = await host.inventory();
    return captureSnapshot({
      profileDir: fixture.profileDir,
      dshHome: roots['dsh-home'],
      agentsHome: roots['agents-home'],
      dshVersion: version,
      inventory: { ...inventory, bundleOrder: [], rowOrder: [] },
      pluginConfigs: [],
    });
  };
  const transaction = await createTransaction(fixture, { host });
  const port = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: captureFor,
    projectSnapshot: snapshot.projectSnapshot,
    transaction,
    target: async () => ({
      roots,
      installed: (await host.inventory()).plugins,
      rows: [],
      localMappings: [],
      bundleOrder: [],
    }),
  });
  return { fixture, host, port, transaction, roots };
}

/** The leader publishes a harmless seed and the follower joins it. */
async function joinAsFollower(world) {
  const seed = fileItem('instruction', 'agents-home', 'AGENTS.md', 'seed\n');
  world.desktops[A].setItem(seed.item, seed.blob);
  world.desktops[A].setItem(orderItem('order:bundles', []));
  world.desktops[A].setItem(orderItem('order:rows', []));
  await world.engines[A].configure({ mode: 'bidirectional' });
  const seeded = await world.engines[A].syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const preview = await world.engines[B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const joined = await world.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(joined.status, 'applied', JSON.stringify(joined));
}

/** The leader adds the exact registry package and publishes it. */
async function publishArchify(world, fixture) {
  const fingerprint = await fixture.packageFingerprint(ARCHIFY, ARCHIFY_VERSION);
  // The published image carries exactly the value the local capture
  // produces for the installed package, so the follower's post-apply image
  // is comparable with the approved one.
  const value = {
    name: ARCHIFY,
    slot: ARCHIFY,
    version: ARCHIFY_VERSION,
    source: { kind: 'registry', name: ARCHIFY, version: ARCHIFY_VERSION },
    contentFingerprint: fingerprint,
  };
  world.desktops[A].setItem({
    key: `plugin:${ARCHIFY}`,
    kind: 'plugin',
    category: 'plugin',
    value,
    fingerprint: snapshot.itemFingerprint('plugin', value),
  });
  const published = await world.engines[A].syncNow();
  assert.equal(published.status, 'applied', JSON.stringify(published));
}

test('a follower installs the exact registry package into a stage parent that does not exist yet', async (t) => {
  const { fixture, port } = await followerFixture(t);
  const world = await setupWorld(t, { desktopB: port });
  await joinAsFollower(world);
  await publishArchify(world, fixture);
  // The follower applies the server's image: the exact registry install.
  const followed = await world.engines[B].followOnce();
  assert.notEqual(followed.code, 'unexpected', JSON.stringify(followed));
  assert.equal(followed.status, 'applied', JSON.stringify(followed));
  const installed = JSON.parse(await readFile(join(fixture.profileDir, 'node_modules', ARCHIFY, 'package.json'), 'utf8'));
  assert.equal(installed.name, ARCHIFY);
  assert.equal(installed.version, ARCHIFY_VERSION);
  // The dedicated stage parent was created privately and left empty.
  const info = await stat(fixture.stageRoot);
  assert.equal(info.mode & 0o777, 0o700);
  assert.deepEqual(await readdir(fixture.stageRoot), []);
});

test('a verified registry-install rollback resumes the original follower plan', async (t) => {
  const { fixture, host, port } = await followerFixture(t);
  const world = await setupWorld(t, { desktopB: port });
  await joinAsFollower(world);
  const stateStore = await createFileStateStore({ directory: join(fixture.root, 'coordinator') });
  await stateStore.write(await world.states[B].read());
  await publishArchify(world, fixture);
  const makeEngine = () => createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store: world.stores[B], peers: world.peerRegistries[B], stateStore, desktop: port,
    deviceId: B, vaultId: world.vaultId, dshVersion: version, passphraseProvider: async () => world.passphrase, now: world.clock,
  });
  const controls = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml'];
  const beforeControls = await Promise.all(controls.map((name) => readFile(join(fixture.profileDir, name))));
  const before = await stateStore.read();
  const headPath = `/dshsync/v1/${world.vaultId}/snapshots/head.json`;
  const rawHead = world.server.read(headPath);
  const writes = world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']);
  host.state.failVerify = true;
  const coordinator = makeEngine();
  const preview = await coordinator.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const first = await coordinator.apply({ revision: preview.observation.planRevision });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  assert.equal(existsSync(join(fixture.profileDir, 'node_modules', ARCHIFY)), false);
  assert.deepEqual(await Promise.all(controls.map((name) => readFile(join(fixture.profileDir, name)))), beforeControls);
  const pending = await stateStore.read();
  assert.ok(pending.operation);
  assert.equal(pending.baseRevisionId, before.baseRevisionId);
  assert.deepEqual(pending.undo, before.undo);
  const attempt = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'sync-attempt.json'), 'utf8'));
  const rollback = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-rollback.json'), 'utf8'));
  assert.equal(attempt.state, 'rolled-back');
  assert.equal(rollback.state, 'rolled-back');
  assert.equal(rollback.verification.ok, true);
  assert.equal(rollback.planRevision, `${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`);
  assert.equal(rollback.syncAttemptExecutionId, attempt.executionId);
  assert.ok(host.calls.some((call) => call.method === 'installBundle'));
  assert.ok(host.calls.some((call) => call.method === 'removeBundle'));
  host.state.failVerify = false;

  const recovered = await makeEngine().recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const installed = JSON.parse(await readFile(join(fixture.profileDir, 'node_modules', ARCHIFY, 'package.json'), 'utf8'));
  assert.equal(installed.name, ARCHIFY);
  assert.equal(installed.version, ARCHIFY_VERSION);
  const after = await stateStore.read();
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, (await world.stores[B].readHead()).head.revision);
  assert.deepEqual(world.server.read(headPath), rawHead);
  assert.equal(world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']), writes);
});

test('a follower reports a typed refusal when the stage parent cannot hold the copy', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return t.skip('a root ignores the directory mode; the refusal needs an ordinary user');
  }
  const { fixture, port } = await followerFixture(t, { stageRootMode: 0o500 });
  const world = await setupWorld(t, { desktopB: port });
  await joinAsFollower(world);
  await publishArchify(world, fixture);
  const followed = await world.engines[B].followOnce();
  // The refusal is typed: the staging failure reaches the follower as the
  // Desktop's own code, never as an untyped filesystem error.
  assert.notEqual(followed.code, 'unexpected', JSON.stringify(followed));
  assert.equal(followed.pending?.reason, 'install-failed', JSON.stringify(followed));
  assert.equal(followed.transaction?.reason, 'install-failed', JSON.stringify(followed));
  // The profile is untouched: the package was never installed.
  assert.equal(existsSync(join(fixture.profileDir, 'node_modules', ARCHIFY)), false);
  // The existing parent keeps its own mode and holds no leftover copy.
  assert.equal((await stat(fixture.stageRoot)).mode & 0o777, 0o500);
  assert.deepEqual(await readdir(fixture.stageRoot), []);
});
