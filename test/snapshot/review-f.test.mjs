import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import { createZip, readZip } from '../../src/vault/zip.mjs';
import {
  CANARY,
  byKey,
  fileItem,
  makeProfile,
  makeTemp,
  pluginItem,
  settingItem,
  snapshotWith,
  writeText,
} from './helpers.mjs';

const FULL = `sha256:${'7'.repeat(64)}`;

function trustedInventory(overrides = {}) {
  return {
    dshVersion: '0.2.2-rc.5',
    plugins: [],
    bundleOrder: [],
    rowOrder: [],
    rows: [],
    ...overrides,
  };
}

function pluginRecord(name, options = {}) {
  return {
    name,
    version: options.version ?? '1.0.0',
    source: options.source ?? { kind: 'registry', name, version: options.version ?? '1.0.0' },
    enabled: options.enabled ?? true,
    entryId: options.entryId ?? `loader-${name}-${options.patchId ?? ''}`,
    patchId: options.patchId ?? `row-${name}`,
    contentFingerprint: options.contentFingerprint ?? FULL,
    ...options.extra,
  };
}

async function capture(profile, extra = {}) {
  return api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    ...extra,
  });
}

/* P1.1 device-private profile boundary */

test('profile control files and home overlays are refused even under a broad approved ancestor', async (t) => {
  const profile = await makeProfile(t);
  await writeText(join(profile.profileDir, 'cordis.patch.yml'), CANARY.apiKey);
  await writeText(join(profile.dshHome, 'cordis.patch.yml'), CANARY.cookie);
  const library = join(profile.home, 'library');
  const skill = join(library, 'alpha');
  await writeText(join(skill, 'SKILL.md'), 'ordinary skill\n');
  await writeText(join(skill, 'notes.txt'), 'ordinary resource\n');
  await symlink(join(profile.profileDir, 'cordis.patch.yml'), join(skill, 'profile-resource.txt'));
  await symlink(join(profile.dshHome, 'cordis.patch.yml'), join(skill, 'home-overlay.txt'));
  await mkdir(profile.dshHome, { recursive: true });
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await capture(profile, { approvedSourceRoots: [profile.home] });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/notes.txt'), true);
  assert.equal(snapshot.items.some((item) => item.key.includes('profile-resource')), false);
  assert.equal(snapshot.items.some((item) => item.key.includes('home-overlay')), false);
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'alpha/profile-resource.txt' && omission.reason === 'private-profile'));
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'alpha/home-overlay.txt' && omission.reason === 'private-profile'));
  const entries = api.snapshotEntries(snapshot);
  assert.equal(entries.some((entry) => Buffer.from(entry.data).toString('utf8').includes(CANARY.apiKey)), false);
  assert.equal(entries.some((entry) => Buffer.from(entry.data).toString('utf8').includes(CANARY.cookie)), false);
});

/* P1.2 canonical-name self exclusion suppresses every alias */

test('a self package under an ordinary alias cannot survive in bundle order', async (t) => {
  const profile = await makeProfile(t);
  const alias = '@acme/ordinary-alias';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@dshsync/plugin', {
      patchId: 'row-self',
      source: { kind: 'registry', name: '@dshsync/plugin', version: '0.1.0', alias },
    })],
    bundleOrder: [alias, '@acme/plugin-a'],
    rowOrder: ['row-self'],
    rows: [{ id: 'row-self', entryId: 'loader-self', name: '@dshsync/plugin', disabled: false }],
  });
  const snapshot = await capture(profile, { inventory });
  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, ['@acme/plugin-a']);
  assert.equal(snapshot.items.some((item) => item.key === `plugin:${alias}`), false);
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-row:')), false);
});

/* P1.3 order validation and target-aware projection */

function orderItem(key, value) {
  return {
    key,
    kind: 'order',
    category: 'plugin',
    value,
    fingerprint: api.itemFingerprint('order', value),
  };
}

test('order arrays, identities and duplicates are validated before archive/projection', async () => {
  const malformed = snapshotWith([orderItem('order:bundles', ['@acme/a', '@acme/a'])], new Map());
  assert.throws(
    () => api.snapshotEntries(malformed),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_ORDER',
  );

  const objectMember = snapshotWith([orderItem('order:bundles', [{ package: '@acme/a' }])], new Map());
  assert.throws(
    () => api.snapshotEntries(objectMember),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_ORDER',
  );

  const unknownRow = snapshotWith([orderItem('order:rows', ['row-unknown'])], new Map());
  assert.throws(
    () => api.snapshotEntries(unknownRow),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_ORDER',
  );

  const rowValue = { name: '@acme/a', disabled: false };
  const validRow = {
    key: 'plugin-row:row-a#@acme/a',
    kind: 'setting',
    category: 'plugin',
    value: rowValue,
    fingerprint: api.itemFingerprint('setting', rowValue),
  };
  const duplicateRow = snapshotWith([
    validRow,
    orderItem('order:rows', ['row-a', 'row-a']),
  ], new Map());
  assert.throws(
    () => api.snapshotEntries(duplicateRow),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_ORDER',
  );

  const zipEntries = [{ path: 'snapshot.json', data: Buffer.from(JSON.stringify({
    schema: 'dshsync/snapshot@1',
    source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'darwin', profile: 'desktop' },
    items: [{ ...objectMember.items[0], fingerprint: api.itemFingerprint('order', objectMember.items[0].value) }],
    omissions: [],
  })), mode: 0o644 }];
  await assert.rejects(
    () => api.snapshotFromEntries(readZip(createZip(zipEntries))),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_ORDER',
  );
});

test('projected order preserves target protected/built-in/local entries and filters self', () => {
  const bundleOrderItems = [orderItem('order:bundles', ['managed-new', 'managed-old', 'protected-local', '@dshsync/plugin'])];
  const rowAValue = { name: '@acme/a', disabled: false };
  const rowItemA = {
    key: 'plugin-row:row-new#@acme/a', kind: 'setting', category: 'plugin', value: rowAValue,
    fingerprint: api.itemFingerprint('setting', rowAValue),
  };
  const rowItemOld = {
    key: 'plugin-row:row-old#@acme/a', kind: 'setting', category: 'plugin', value: rowAValue,
    fingerprint: api.itemFingerprint('setting', rowAValue),
  };
  const rowOrderItems = [rowItemA, rowItemOld, orderItem('order:rows', ['row-new', 'row-old'])];
  const target = {
    bundleOrder: ['target-builtin', 'target-local', 'target-protected', 'managed-old'],
    builtinPackages: ['target-builtin'],
    localPackages: ['target-local'],
    protectedPackages: ['target-protected', 'protected-local'],
    rowOrder: ['row-local', 'row-protected', 'row-old'],
    protectedRowIds: ['row-protected'],
    rows: [
      { id: 'row-local', name: '@acme/a', local: true },
      { id: 'row-protected', name: '@acme/a', protected: true },
      { id: 'row-old', name: '@acme/a' },
    ],
  };
  const orders = api.projectOrders({ items: [...bundleOrderItems, ...rowOrderItems], target });
  assert.deepEqual(orders.bundles.preserved, ['target-builtin', 'target-local', 'target-protected']);
  assert.deepEqual(orders.bundles.requested, ['managed-new', 'managed-old']);
  assert.deepEqual(orders.bundles.effective, [
    'target-builtin',
    'target-local',
    'target-protected',
    'managed-new',
    'managed-old',
  ]);
  assert.deepEqual(orders.rows.preserved, ['row-local', 'row-protected']);
  assert.deepEqual(orders.rows.requested, ['row-new', 'row-old']);
  assert.deepEqual(orders.rows.effective, ['row-local', 'row-protected', 'row-new', 'row-old']);
  assert.equal(orders.bundles.effective.includes('@dshsync/plugin'), false);
});

/* P2.1 unlistable directories are logical omissions */

test('a searchable-but-unlistable skill resource directory yields an omission and keeps the marker', async (t) => {
  const home = await makeProfile(t);
  const alpha = join(home.dshHome, 'skills', 'alpha');
  await writeText(join(alpha, 'SKILL.md'), 'marker\n');
  const locked = join(alpha, 'locked');
  await mkdir(locked, { recursive: true });
  await writeText(join(locked, 'resource.txt'), 'resource\n');
  await chmod(locked, 0o111);
  t.after(() => chmod(locked, 0o700).catch(() => {}));
  const snapshot = await capture(home);
  await chmod(locked, 0o700);
  assert.equal(byKey(snapshot.items, 'file:skill/dsh-home/alpha/SKILL.md') !== undefined, true);
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'alpha/locked' && omission.reason === 'directory-unreadable'));
});

/* P2.2 M5 exact source admission */

test('single-segment pinned Git and whitespace tarballs are refused like M5 preflight', () => {
  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'https://forge.example.com/acme.git', commit: 'f'.repeat(40) },
    contentFingerprint: FULL,
  }).reason, 'invalid-source');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'tarball', url: 'https://cdn.example.com/acme/p.tgz ', requiresContentVerification: true },
    contentFingerprint: FULL,
  }).reason, 'invalid-source');
});
