import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { startManagedHttpsOrigin } from '../../scripts/acceptance/lib/managed-fixture.mjs';
import { emptyReplica, materializeReplica } from '../../src/plan/replica.mjs';
import { captureSnapshot } from '../../src/snapshot/index.mjs';
import { captureReplicaEdits, replicaPlan } from '../../src/sync/replica-coordinator.mjs';
import { makeProfile } from '../snapshot/helpers.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';
import { PLAN_PORT } from './helpers/world.mjs';

const exec = promisify(execFile);
const cli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const version = '0.2.2-rc.5';
const bundle = 'fixture-removable-bundle';
const protectedBundle = 'dshsync-retained-fixture';
const profileName = 'sync-empty-plugin';
const driver = `
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDesktopHostAdapter, createDesktopTransaction } from ${JSON.stringify(new URL('../../src/desktop/index.mjs', import.meta.url).href)};
import { captureReplica, emptyReplica, materializeReplica } from ${JSON.stringify(new URL('../../src/plan/replica.mjs', import.meta.url).href)};
import { captureSnapshot, projectSnapshot } from ${JSON.stringify(new URL('../../src/snapshot/index.mjs', import.meta.url).href)};
import { createDesktopPort } from ${JSON.stringify(new URL('../../src/sync/desktop-port.mjs', import.meta.url).href)};
import { publicationInspector } from ${JSON.stringify(new URL('../../src/sync/defaults.mjs', import.meta.url).href)};
import { createSyncEngine } from ${JSON.stringify(new URL('../../src/sync/engine.mjs', import.meta.url).href)};
import { createInitialState, createMemoryStateStore } from ${JSON.stringify(new URL('../../src/sync/state.mjs', import.meta.url).href)};
import { createVaultStore, createWebDavTransport } from ${JSON.stringify(new URL('../../src/vault/index.mjs', import.meta.url).href)};
import { DOCUMENTS_PORT, PLAN_PORT, SNAPSHOT_PORT } from ${JSON.stringify(new URL('./helpers/world.mjs', import.meta.url).href)};

const dshVersion = ${JSON.stringify(version)};
const bundle = ${JSON.stringify(bundle)};
const protectedBundle = ${JSON.stringify(protectedBundle)};
const vaultId = 'empty-plugin-fixture';
const deviceId = 'device-desktop';
const categories = ['plugin'];
const passphrase = 'isolated empty plugin fixture passphrase';
const firstImport = process.env.FIXTURE_SCENARIO === 'first-import';

function makeStore(id, publisher = false) {
  const transport = createWebDavTransport({ baseUrl: process.env.FIXTURE_DAV, fetchImpl(url, options) {
    const headers = new Headers(options.headers);
    if (publisher) headers.set('X-Fixture-Writer', 'publisher');
    return fetch(url, { ...options, headers });
  } });
  const inspectPublication = publicationInspector({ documents: DOCUMENTS_PORT, snapshots: SNAPSHOT_PORT, passphraseProvider: async () => passphrase });
  return createVaultStore({ transport, vaultId, deviceId: id, formatVersion: 2, inspectPublication });
}

async function publish(store, replica) {
  const { items } = materializeReplica(replica);
  const source = { kind: 'dsh-desktop', dshVersion, os: 'darwin', profile: 'publisher' };
  const { head, token } = await store.readHead();
  const publication = { vaultId, deviceId: store.deviceId, parentRevision: head?.revision ?? null };
  const entries = await DOCUMENTS_PORT.encode({ items, source, categories, replica, publication });
  const result = await store.publish({ sealedBytes: await SNAPSHOT_PORT.pack(entries, passphrase), expectedEtag: token });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  return result.revisionId;
}

async function approveFirstImport(engine) {
  const preview = await engine.preview();
  assert.equal(preview.confirmation?.requiredInput, 'confirmFirstPull', JSON.stringify(preview));
  return engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

async function run(ctx) {
  const profileContext = ctx.get('profileContext');
  const roots = { 'dsh-home': profileContext.home, 'agents-home': process.env.DSH_AGENTS_HOME };
  const adapter = createDesktopHostAdapter({
    services: Object.fromEntries(['pluginManager', 'configEditor', 'pluginInventory', 'loader', 'pluginPackages'].map(key => [key, ctx.get(key)])),
    profileContext, roots, hmr: true, dshVersion, hostProtocolVersion: 4, bootId: 'empty-plugin-fixture',
  });
  const desktop = createDesktopPort({ hostAdapter: adapter, createDesktopTransaction, captureSnapshot, projectSnapshot, roots,
    stageRoot: join(roots['dsh-home'], 'stage') });
  const store = makeStore(deviceId);
  const publisher = makeStore('device-publisher', true);
  const stateStore = createMemoryStateStore({ ...createInitialState({ deviceId }), vaultId,
    settings: { mode: firstImport ? 'bidirectional' : 'follow-server', categories } });
  const engine = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, desktop,
    store, stateStore, deviceId, vaultId, dshVersion, passphraseProvider: async () => passphrase });
  const manifest = async () => JSON.parse(await readFile(join(profileContext.dir, 'package.json'), 'utf8'));
  const patch = () => readFile(join(profileContext.dir, 'cordis.patch.yml'), 'utf8');
  const moduleManifest = name => join(profileContext.dir, 'node_modules', name, 'package.json');
  const preservedRows = () => [...ctx.get('loader').entries()]
    .map(entry => entry.options?.id).filter(id => id === 'protected-layer' || id === 'unmanaged-row');
  const rowsBefore = preservedRows();
  assert.deepEqual([...rowsBefore].sort(), ['protected-layer', 'unmanaged-row']);
  const initialManifest = await manifest();
  assert.deepEqual(initialManifest.dsh.profile.bundles, [protectedBundle, bundle]);
  const before = await desktop.capture();
  const pluginItems = before.items.filter(item => item.category === 'plugin');
  assert.deepEqual(pluginItems.map(item => item.key), [
    'order:bundles', 'order:rows', 'plugin-row:owned-row#' + bundle, 'plugin-row:removable-row#' + bundle, 'plugin:' + bundle,
  ]);
  assert.deepEqual(pluginItems[1].value, ['removable-row', 'owned-row']);
  if (!firstImport) {
    const initial = await publish(publisher, captureReplica({ items: pluginItems, deviceId: 'device-publisher', categories }));
    const joined = await approveFirstImport(engine);
    assert.equal(joined.status, 'noop', JSON.stringify(joined));
    assert.equal(joined.syncProgress.appliedRevision, initial);
  }

  const revision = await publish(publisher, emptyReplica());
  const applied = firstImport ? await approveFirstImport(engine) : await engine.followOnce();
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.deepEqual(applied.syncProgress, { phase: 'synced', remoteRevision: revision, appliedRevision: revision });
  assert.equal(applied.changed.remote, 0);
  assert.ok(applied.undoRevision);
  assert.equal((await manifest()).dependencies?.[bundle], undefined);
  assert.deepEqual((await manifest()).dsh.profile.bundles, [protectedBundle]);
  assert.equal((await patch()).includes('owned-row'), false);
  await assert.rejects(readFile(moduleManifest(bundle)), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(moduleManifest(protectedBundle), 'utf8')).name, protectedBundle);
  assert.deepEqual(preservedRows(), rowsBefore);
  assert.deepEqual((await desktop.capture()).items.filter(item => item.category === 'plugin').map(item => [item.key, item.value]),
    [['order:bundles', []], ['order:rows', []]]);
  assert.equal(await readFile(join(roots['agents-home'], 'AGENTS.md'), 'utf8'), 'local instructions\\n');
  assert.deepEqual(stateStore.snapshot().replicaSync.bases[revision], emptyReplica());

  const followed = await engine.followOnce();
  assert.equal(followed.status, 'noop', JSON.stringify(followed));
  assert.equal(followed.syncProgress.appliedRevision, revision);
  await engine.configure({ mode: 'bidirectional' });
  const synced = await engine.syncNow();
  assert.equal(synced.status, 'noop', JSON.stringify(synced));
  assert.equal(synced.syncProgress.appliedRevision, revision);
  assert.deepEqual(stateStore.snapshot().replicaSync.pending, {});
  const undone = await engine.undo({ revision: applied.undoRevision });
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  assert.deepEqual((await desktop.capture()).items, before.items);
  assert.deepEqual((await manifest()).dsh.profile.bundles, initialManifest.dsh.profile.bundles);
  assert.equal((await patch()).includes('owned-row'), true);
  assert.deepEqual(preservedRows(), rowsBefore);
  assert.equal(JSON.parse(await readFile(moduleManifest(bundle), 'utf8')).version, '1.0.0');
  const { head } = await store.readHead();
  assert.equal(head.revision, revision);
  const { bytes } = await store.readRevision(revision);
  const { snapshot } = await DOCUMENTS_PORT.decode(await SNAPSHOT_PORT.unpack(bytes, passphrase));
  assert.deepEqual(snapshot.items, []);
  assert.deepEqual(snapshot.categories, categories);
  assert.deepEqual(snapshot.replica, emptyReplica());
}

export const inject = ['profileContext', 'loader', 'pluginManager', 'configEditor', 'pluginInventory', 'pluginPackages', 'hmr', 'appReady', 'appExit'];
export function apply(ctx) {
  ctx.get('appReady').onReady(() => {
    void run(ctx).then(() => { console.log('EMPTY_PLUGIN_PROOF'); ctx.get('appExit')(0); }, error => {
      console.error(error); ctx.get('appExit')(1);
    });
  });
}
`;

async function packageTarball(root, name, rowId) {
  const directory = join(root, name, 'package');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module',
    main: './index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
  await writeFile(join(directory, 'index.mjs'), 'export function apply() {}\n');
  await writeFile(join(directory, 'cordis.patch.yml'), `- insert:\n    - id: ${rowId}\n      name: ${name}\n`);
  const archive = join(root, `${name}.tgz`);
  execFileSync('/usr/bin/tar', ['--no-mac-metadata', '-czf', archive, '-C', join(root, name), 'package'], { cwd: root });
  return { path: `/${name}.tgz`, tarball: archive };
}

test('a built-in bundle stays in the projected order and does not create a replica event', async (t) => {
  const profile = await makeProfile(t, { plugins: [{ name: bundle, spec: '1.0.0' }] });
  const builtIns = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
  const builtInRecords = builtIns.map(name => ({ name, source: { kind: 'built-in' } }));
  const managed = { name: bundle, version: '1.0.0', source: { kind: 'registry', name: bundle, version: '1.0.0' } };
  const capture = async (plugins, bundleOrder) => ({ dshVersion: version,
    ...await captureSnapshot({ ...profile, dshVersion: version, inventory: { plugins, bundleOrder } }) });
  const before = await capture([...builtInRecords, managed], [builtIns[0], bundle, builtIns[1]]);
  const after = await capture(builtInRecords, builtIns);
  const categories = ['plugin'];
  const ledger = emptyReplica();
  const target = materializeReplica(ledger);
  const remote = { dshVersion: version, items: [], snapshot: { categories } };
  const input = { plan: PLAN_PORT, mode: 'follow-server', local: before, remote, target, ledger, categories,
    publicationCategories: categories, firstJoin: true, categorySeed: false, rejoin: [], publish: false };
  const planned = replicaPlan(input);
  assert.deepEqual(planned.sides.local.map(({ key, action, to }) => [key, action, to?.value]), [
    ['order:bundles', 'pull', builtIns], [`plugin:${bundle}`, 'delete-local', undefined],
  ]);
  assert.equal(replicaPlan({ ...input, local: after, firstJoin: false }).status, 'noop');
  assert.deepEqual(replicaPlan({ ...input, remote: { ...remote, snapshot: { categories: ['instruction'] } },
    categories: ['instruction'] }).sides.local, []);

  const sync = { deviceId: 'fixture-desktop', adopted: { plugin: 'empty' }, bases: { empty: ledger }, pending: {} };
  assert.equal(captureReplicaEdits(sync, { local: after, categories }), false);
  assert.deepEqual(sync.pending, {});
  assert.equal(captureReplicaEdits(sync, { local: before, categories }), true);
  assert.ok(materializeReplica(sync.pending.plugin).items.some(item => item.key === `plugin:${bundle}`));
});

for (const scenario of ['first-import', 'follow-server']) {
  test(`rc.5 ${scenario} adopts a covered empty plugin scope without writing WebDAV`, { timeout: 60_000 }, async (t) => {
    try { await access(cli); } catch { t.skip('packaged Desktop CLI is unavailable'); return; }
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dshsync-empty-plugin-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const paths = { HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh'), DSH_AGENTS_HOME: join(root, 'agents'), TMPDIR: join(root, 'tmp') };
    const profile = join(paths.DSH_HOME, 'profiles', profileName);
    await Promise.all([...Object.values(paths), profile].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
    const env = { ...paths, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', DSH_TELEMETRY_DISABLED: '1' };
    const detected = await exec(cli, ['--version'], { cwd: root, env, timeout: 10_000 });
    if (detected.stdout.trim() !== version) { t.skip('packaged Desktop CLI is not rc.5'); return; }
    const files = [await packageTarball(root, protectedBundle, 'protected-layer'), await packageTarball(root, bundle, 'removable-row')];
    const origin = await startManagedHttpsOrigin({ run: { root }, files });
    t.after(() => origin.stop());
    const server = await startLoopbackDav();
    t.after(() => server.close());
    await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'isolated-empty-plugin-profile', private: true, dsh: { profile: { bundles: [] } } }));
    await writeFile(join(profile, 'driver.mjs'), driver);
    await writeFile(join(profile, 'unmanaged.mjs'), 'export function apply() {}\n');
    await writeFile(join(paths.DSH_AGENTS_HOME, 'AGENTS.md'), 'local instructions\n');
    await writeFile(join(profile, 'cordis.patch.yml'), `- insert:
    - id: manager
      name: '@deepseek-ai/dsh-plugin-manager'
    - id: inventory
      name: '@deepseek-ai/dsh-host-plugin-inventory'
    - id: editor
      name: '@deepseek-ai/dsh-config-editor'
    - id: timer
      name: '@deepseek-ai/cordis-plugin-timer'
    - id: hmr
      name: '@deepseek-ai/dsh-hmr'
      config: { root: [] }
    - id: unmanaged-row
      name: ./unmanaged.mjs
    - id: owned-row
      name: ${bundle}
    - id: driver
      name: ./driver.mjs
`);
    const runCli = async args => {
      try {
        return await exec(cli, args, { cwd: root, env: { ...env, NODE_EXTRA_CA_CERTS: origin.certPath,
          FIXTURE_SCENARIO: scenario, FIXTURE_DAV: server.url }, timeout: 30_000 });
      } catch (error) {
        assert.fail(`${args.join(' ')}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`);
      }
    };
    for (const file of files) await runCli(['plugin', '--profile', profileName, 'add', origin.urlFor(file.path)]);
    const run = await runCli(['--profile', profileName]);
    assert.match(run.stdout, /EMPTY_PLUGIN_PROOF/, `${run.stdout}\n${run.stderr}`);
    assert.ok(server.requests.some(({ method, headers }) => method === 'PUT' && headers['x-fixture-writer'] === 'publisher'));
    assert.deepEqual(server.requests.filter(({ method, headers }) => headers['x-fixture-writer'] === undefined
      && ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK', 'MOVE', 'COPY', 'PROPPATCH'].includes(method)), []);
  });
}
