import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { captureReplica, materializeReplica } from '../../src/plan/replica.mjs';
import * as PLAN_PORT from '../../src/plan/index.mjs';
import { captureSnapshot, itemFingerprint, projectSnapshot, snapshotEntries, snapshotFromEntries, SNAPSHOT_SCHEMA } from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { createSnapshotDocumentCodec } from '../../src/sync/documents.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createFileImport } from '../../src/sync/import-file.mjs';
import { initialReplica } from '../../src/sync/replica-coordinator.mjs';
import { createInitialState, createMemoryStateStore } from '../../src/sync/state.mjs';
import { packSnapshot, unpackSnapshot } from '../../src/vault/snapshot.mjs';
import { createTransaction, makeFixture, RELEASE } from '../desktop/helpers.mjs';
import { startLoopbackDav } from '../sync/helpers/loopback-dav.mjs';

const SNAPSHOT_PORT = { pack: packSnapshot, unpack: unpackSnapshot };
const DOCUMENTS_PORT = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema: SNAPSHOT_SCHEMA });

const exec = promisify(execFile);
const name = 'dsh-migration-shared';
const alias = 'dsh-migration-alias';
const unreported = 'dsh-migration-unreported';
const unreportedRow = `plugin-row:local-only#${unreported}`;
const ordinaryRow = `plugin-row:ordinary#${name}`;
const aliasRow = `plugin-row:alias#${name}`;
const categories = ['plugin'];
const dshVersion = RELEASE.version;
const passphrase = 'isolated legacy fixture sealing passphrase';
const itemAt = (items, key) => items.find((item) => item.key === key);

async function fixture(t, disabled = false, { localOnly = false } = {}) {
  const ownership = new Map([['ordinary', name], ['alias', alias]]);
  const value = await makeFixture({
    initialDependencies: { [name]: '1.0.0', [alias]: `npm:${name}@1.0.0`, ...(localOnly ? { [unreported]: '1.0.0' } : {}) },
    packages: { [name]: { name, version: '1.0.0', bundle: true },
      ...(localOnly ? { [unreported]: { name: unreported, version: '1.0.0', bundle: true } } : {}) },
    patch: ['- id: ordinary', `  name: ${name}`, `  disabled: ${disabled}`,
      '- id: alias', `  name: ${name}`, `  disabled: ${disabled}`,
      ...(localOnly ? ['- id: local-only', `  name: ${unreported}`, '  disabled: false'] : []), ''].join('\n'),
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const manifest = JSON.parse(await value.file('package.json'));
  manifest.dsh.profile.bundles = [...value.builtins, name, ...(localOnly ? [unreported] : []), alias];
  await value.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
  if (localOnly) ownership.set('local-only', unreported);
  const rowForSlot = new Map([...ownership].map(([id, slot]) => [slot, id]));
  const rawInventory = value.inventory;
  value.inventory = async () => {
    const inventory = await rawInventory();
    return { ...inventory,
      plugins: inventory.plugins.map((plugin) => rowForSlot.has(plugin.slot)
        ? { ...plugin, patchId: rowForSlot.get(plugin.slot) } : plugin),
      rows: inventory.rows.map((row) => ({ ...row, slot: ownership.get(row.id), managed: true })),
    };
  };
  const roots = { 'dsh-home': value.dshHome, 'agents-home': value.agentsHome };
  const capture = async () => {
    const inventory = await value.inventory();
    return { roots, dshVersion, profileDir: value.profileDir, dshHome: value.dshHome,
      agentsHome: value.agentsHome, inventory };
  };
  const read = () => capture().then(captureSnapshot);
  const open = async () => buildDesktopPort({
    captureSnapshot, projectSnapshot, capture, profileDir: value.profileDir, dshVersion,
    transaction: await createTransaction(value, { verifyNow: value.inventory }),
    target: async () => {
      const { plugins, rows, bundleOrder, rowOrder } = await value.inventory();
      return { roots, installed: plugins, rows, bundleOrder, rowOrder };
    },
  });
  return { value, capture, open, read };
}

async function legacyArchive(t) {
  const publisher = await fixture(t, true);
  const packaged = fileURLToPath(new URL('../../dshsync-0.1.3.tgz', import.meta.url));
  let snapshot;
  let bytes;
  try {
    await access(packaged);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Release tarballs are ignored in git. Keep the exact v1 row shape in fresh checkouts.
    const source = await publisher.read();
    snapshot = { ...source, items: source.items.map((item) => {
      if (!item.key.startsWith('plugin-row:')) return item;
      const value = { name: item.value.name, disabled: item.value.disabled };
      return { ...item, value, fingerprint: itemFingerprint('setting', value) };
    }) };
    bytes = await SNAPSHOT_PORT.pack(await DOCUMENTS_PORT.encode({ ...snapshot, readBlob: () => undefined }), passphrase);
  }
  if (bytes === undefined) {
    const directory = join(publisher.value.root, 'released-package');
    await mkdir(directory);
    await exec('/usr/bin/tar', ['-xf', packaged, '-C', directory]);
    const legacyPackage = join(directory, 'package');
    assert.equal(JSON.parse(await readFile(join(legacyPackage, 'package.json'), 'utf8')).version, '0.1.3');
    const module = (path) => import(pathToFileURL(join(legacyPackage, path)).href);
    const v1 = await module('src/snapshot/index.mjs');
    const vault = await module('src/vault/index.mjs');
    snapshot = await v1.captureSnapshot(await publisher.capture());
    bytes = vault.packSnapshot(v1.snapshotEntries(snapshot), passphrase);
  }
  assert.deepEqual(snapshot.omissions, []);
  for (const key of [ordinaryRow, aliasRow]) assert.deepEqual(itemAt(snapshot.items, key).value, { name, disabled: true });
  return { snapshot, bytes };
}

function assertDisabled(items, expected) {
  for (const key of [ordinaryRow, aliasRow]) assert.equal(itemAt(items, key)?.value.disabled, expected, key);
}

test('v2 keeps the ordinary v1 fingerprint and still binds proven same-name rows to distinct slots', async (t) => {
  const local = await fixture(t, true);
  const fresh = await local.read();
  const { snapshot: legacy } = await legacyArchive(t);
  assert.equal(itemAt(fresh.items, ordinaryRow).fingerprint, itemAt(legacy.items, ordinaryRow).fingerprint);
  assert.equal(itemAt(fresh.items, aliasRow).value.slot, alias);
  const legacyBase = initialReplica({ ...legacy, deviceId: 'fixture-v1', categories });
  const noEdit = captureReplica({ ...fresh, base: legacyBase, deviceId: 'fixture-v2', categories });
  assert.deepEqual(noEdit, legacyBase);
  const base = initialReplica({ ...fresh, deviceId: 'fixture-v2', categories });
  const explicitValue = { name, disabled: true, slot: name };
  const olderItems = fresh.items.map((item) => item.key === ordinaryRow
    ? { ...item, value: explicitValue, fingerprint: itemFingerprint('setting', explicitValue) } : item);
  const older = initialReplica({ ...fresh, items: olderItems, deviceId: 'fixture-early-v2', categories });
  assert.deepEqual(captureReplica({ ...fresh, base: older, deviceId: 'fixture-v2', categories }), older);
  const adapted = (slot) => fresh.items.map((item) => {
    if (item.key !== 'order:bundles') return item;
    const value = item.value.filter((member) => member !== slot);
    return { ...item, value, fingerprint: itemFingerprint('order', value) };
  }).filter((item) => item.key !== `plugin:${slot}`);
  for (const [slot, removed, kept] of [[name, ordinaryRow, aliasRow], [alias, aliasRow, ordinaryRow]]) {
    const edits = captureReplica({ base, items: adapted(slot), deviceId: 'fixture-delete', categories });
    const materialized = materializeReplica(edits).items;
    assert.equal(itemAt(materialized, removed), undefined);
    assert.equal(itemAt(materialized, kept)?.value.disabled, true);
  }
});

test('v1 rows without ownership evidence stay independent even with a matching package name', async (t) => {
  const { snapshot } = await legacyArchive(t);
  const items = snapshot.items.filter((item) => item.key !== `plugin:${alias}`);
  const base = initialReplica({ ...snapshot, items, deviceId: 'fixture-legacy', categories });
  const observed = items.filter((item) => item.key !== `plugin:${name}`);
  const edits = captureReplica({ base, items: observed, deviceId: 'fixture-delete', categories });
  assertDisabled(materializeReplica(edits).items, true);
});

test('a v1 source with an ordinary and alias instance imports through the real M5 writer and undo', async (t) => {
  const local = await fixture(t);
  const desktop = await local.open();
  const { bytes } = await legacyArchive(t);
  const path = join(local.value.root, 'v1-download.dshbackup');
  await writeFile(path, bytes, { mode: 0o600 });
  const importer = createFileImport({ desktop, stateDir: join(local.value.root, 'state'), dshVersion,
    selectedCategories: () => categories });
  const preview = await importer.preview({ path, passphrase, format: 'backup' });
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await importer.apply(preview.confirmationTag);
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const after = (await desktop.capture()).items;
  assertDisabled(after, true);
  assert.deepEqual(itemAt(after, 'order:rows').value, []);
  assert.equal((await importer.undo(applied.undoTag)).status, 'undone');
  const restored = (await desktop.capture()).items;
  assertDisabled(restored, false);
  assert.deepEqual(itemAt(restored, 'order:rows').value, ['ordinary', 'alias']);
});

test('a v1 import keeps an unreported package and enabled instance while applying reported disables', async (t) => {
  const local = await fixture(t, false, { localOnly: true });
  const desktop = await local.open();
  const { bytes } = await legacyArchive(t);
  const entries = unpackSnapshot(bytes, passphrase);
  const manifest = JSON.parse(entries.find((entry) => entry.path === 'snapshot.json').data.toString());
  assert.equal(Object.hasOwn(manifest, 'backupCoverage'), false);
  assert.equal(itemAt(manifest.items, unreportedRow), undefined);
  assert.equal(itemAt(manifest.items, `plugin:${unreported}`), undefined);
  const path = join(local.value.root, 'v1-mixed-coverage.dshbackup');
  await writeFile(path, bytes, { mode: 0o600 });
  const importer = createFileImport({ desktop, stateDir: join(local.value.root, 'state'), dshVersion,
    selectedCategories: () => categories });
  const before = await local.value.inventory();
  assert.deepEqual(before.rowOrder, ['ordinary', 'alias', 'local-only']);
  const preview = await importer.preview({ path, passphrase });
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.summary.removed, 0);
  assert.ok(preview.summary.skipped >= 2);
  const applied = await importer.apply(preview.confirmationTag);
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const after = await local.value.inventory();
  assert.deepEqual(after.bundleOrder, before.bundleOrder);
  assert.deepEqual(after.rowOrder, ['local-only']);
  const items = (await desktop.capture()).items;
  assertDisabled(items, true);
  assert.equal(itemAt(items, unreportedRow).value.disabled, false);
  assert.ok(itemAt(items, `plugin:${unreported}`));
  const undone = await importer.undo(applied.undoTag);
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  const restored = await local.value.inventory();
  assert.deepEqual(restored.rowOrder, before.rowOrder);
  assert.deepEqual(restored.bundleOrder, before.bundleOrder);
});

test('adopting and migrating a v1 server with two slots creates zero user edits on an unchanged rescan', async (t) => {
  const { createVaultStore, createWebDavTransport } = await import('../../src/vault/webdav.mjs');
  const local = await fixture(t);
  const desktop = await local.open();
  const { bytes, snapshot: legacy } = await legacyArchive(t);
  const server = await startLoopbackDav();
  t.after(() => server.close());
  const transport = createWebDavTransport({ baseUrl: server.url });
  const vaultId = 'migration-fixture';
  const deviceId = 'device-migration';
  const store = createVaultStore({ transport, vaultId, deviceId, formatVersion: 2, writeStrategy: 'etag',
    async inspectPublication(bytes) {
      const { snapshot } = await DOCUMENTS_PORT.decode(await SNAPSHOT_PORT.unpack(bytes, passphrase));
      assert.ok(snapshot.replica);
      assert.ok(snapshot.publication);
      return snapshot.publication;
    } });
  const legacyStore = createVaultStore({ transport, vaultId, deviceId, formatVersion: 1, writeStrategy: 'etag' });
  store.legacyStore = legacyStore;
  const legacyHead = await legacyStore.publish({ sealedBytes: bytes });
  const stateStore = createMemoryStateStore({ ...createInitialState({ deviceId }), vaultId,
    settings: { mode: 'bidirectional', categories } });
  const engine = createSyncEngine({ plan: PLAN_PORT, store, desktop, stateStore, snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT, deviceId, vaultId, dshVersion, passphraseProvider: async () => passphrase });
  server.requests.length = 0;
  const preview = await engine.preview();
  assert.equal(preview.confirmation?.requiredInput, 'confirmFirstPull', JSON.stringify(preview));
  const adopted = await engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(adopted.status, 'applied', JSON.stringify(adopted));
  assertDisabled((await desktop.capture()).items, true);
  assert.deepEqual(server.requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method)), []);
  const migrated = await engine.syncNow();
  assert.equal(migrated.status, 'applied', JSON.stringify(migrated));
  assert.equal(migrated.migration, true);
  const { head } = await store.readHead();
  const { bytes: migratedBytes } = await store.readRevision(head.revision);
  const { snapshot } = await DOCUMENTS_PORT.decode(await SNAPSHOT_PORT.unpack(migratedBytes, passphrase));
  const migrationDevice = `legacy-${legacyHead.revisionId}`;
  assert.deepEqual(snapshot.replica, initialReplica({ ...legacy, deviceId: migrationDevice }));
  for (const key of [ordinaryRow, aliasRow]) {
    assert.equal(itemAt(snapshot.items, key).fingerprint, itemAt(legacy.items, key).fingerprint);
  }
  assert.equal(itemAt((await desktop.capture()).items, aliasRow).value.slot, alias);
  server.requests.length = 0;
  assert.equal((await engine.syncNow()).status, 'noop');
  assert.deepEqual(server.requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method)), []);
  assert.equal((await store.readHead()).head.revision, head.revision);
  assert.equal((await legacyStore.readHead()).head.revision, legacyHead.revisionId);
  assert.deepEqual(stateStore.snapshot().replicaSync.pending, {});
});
