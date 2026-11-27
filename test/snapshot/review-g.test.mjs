import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import { createZip, readZip } from '../../src/vault/zip.mjs';
import {
  CANARY,
  byKey,
  makeProfile,
  makeTemp,
  settingItem,
  snapshotWith,
  writeText,
} from './helpers.mjs';

const FULL = `sha256:${'6'.repeat(64)}`;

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

function rowIdentity(id, name, disabled = false) {
  const value = { name, disabled };
  return {
    key: `plugin-row:${id}#${name}`,
    kind: 'setting',
    category: 'plugin',
    value,
    fingerprint: api.itemFingerprint('setting', value),
  };
}

function orderItem(key, value) {
  return {
    key,
    kind: 'order',
    category: 'plugin',
    value,
    fingerprint: api.itemFingerprint('order', value),
  };
}

/* P1.1 known Profile control backing files and precedence */

test('a Profile control symlink is private through its backing target and before approved containment', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  const skill = join(library, 'alpha');
  await writeText(join(skill, 'SKILL.md'), 'ordinary marker\n');
  await writeText(join(skill, 'notes.txt'), 'ordinary resource\n');
  const backing = join(library, 'backing-control.yml');
  await writeText(backing, CANARY.apiKey);
  await symlink(backing, join(profile.profileDir, 'cordis.patch.yml'));
  await symlink(join(profile.profileDir, 'cordis.patch.yml'), join(skill, 'profile-chain.txt'));
  await mkdir(profile.dshHome, { recursive: true });
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await capture(profile, { approvedSourceRoots: [library] });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/notes.txt'), true);
  assert.equal(snapshot.items.some((item) => item.key.includes('profile-chain')), false);
  assert.equal(snapshot.items.some((item) => item.key.includes('backing-control')), false);
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'alpha/profile-chain.txt' && omission.reason === 'private-profile'));
  const entries = api.snapshotEntries(snapshot);
  assert.equal(entries.some((entry) => Buffer.from(entry.data).toString('utf8').includes(CANARY.apiKey)), false);
  const decoded = await api.snapshotFromEntries(readZip(createZip(entries)));
  assert.equal([...decoded.blobs.values()].some((bytes) => bytes.toString('utf8').includes(CANARY.apiKey)), false);

  const normalProfileFile = join(profile.profileDir, 'package.json');
  await writeText(normalProfileFile, '{"dependencies":{}}');
  await symlink(normalProfileFile, join(skill, 'normal-profile-link.txt'));
  const narrow = await capture(profile, { approvedSourceRoots: [library] });
  assert.equal(narrow.items.some((item) => item.key.includes('normal-profile-link')), false);
  assert.ok(narrow.omissions.some((omission) => omission.path === 'alpha/normal-profile-link.txt' && omission.reason === 'private-profile'));
});

/* P1.2 target-installed self aliases and conditional rows */

test('order projection preserves installed DSHSYNC aliases and condition-bearing target rows', () => {
  const selfAlias = '@acme/ordinary-alias';
  const conditionRow = 'row-condition';
  const managedRow = 'row-managed';
  const items = [
    rowIdentity('row-new', '@acme/a'),
    orderItem('order:bundles', [selfAlias, 'managed-new']),
    orderItem('order:rows', ['row-new']),
  ];
  const target = {
    bundleOrder: [selfAlias, 'managed-old'],
    installed: [{
      slot: selfAlias,
      name: '@dshsync/plugin',
      version: '0.1.0',
      contentFingerprint: FULL,
      source: { kind: 'registry', name: '@dshsync/plugin', version: '0.1.0', alias: selfAlias },
    }],
    rowOrder: [conditionRow, managedRow],
    rows: [
      { id: conditionRow, name: '@acme/a', disabled: false, disabledRaw: { __jsExpr: 'ctx.check()' } },
      { id: managedRow, name: '@acme/a', disabled: false },
    ],
  };
  const orders = api.projectOrders({ items, target });
  assert.deepEqual(orders.bundles.preserved, [selfAlias]);
  assert.deepEqual(orders.bundles.requested, ['managed-new']);
  assert.deepEqual(orders.bundles.effective, [selfAlias, 'managed-new']);
  assert.equal(orders.bundles.removed.includes(selfAlias), false);
  assert.deepEqual(orders.rows.preserved, [conditionRow]);
  assert.deepEqual(orders.rows.effective, [conditionRow, 'row-new']);
  assert.equal(orders.rows.removed.includes(conditionRow), false);
});

/* P1.3 absent vs explicit empty order */

test('an absent order has no effect while an explicit empty order deliberately clears managed entries', () => {
  const before = { bundleOrder: ['managed-a', 'managed-b'], rowOrder: ['row-a', 'row-b'], rows: [] };
  const absent = api.projectOrders({ items: [], target: before });
  assert.equal(absent.bundles.present, false);
  assert.deepEqual(absent.bundles.effective, ['managed-a', 'managed-b']);
  assert.deepEqual(absent.bundles.removed, []);
  assert.equal(absent.rows.present, false);
  assert.deepEqual(absent.rows.effective, ['row-a', 'row-b']);
  assert.deepEqual(absent.rows.removed, []);

  const empty = api.projectOrders({
    items: [orderItem('order:bundles', []), orderItem('order:rows', [])],
    target: before,
  });
  assert.equal(empty.bundles.present, true);
  assert.deepEqual(empty.bundles.effective, []);
  assert.deepEqual(empty.bundles.removed, ['managed-a', 'managed-b']);
  assert.equal(empty.rows.present, true);
  assert.deepEqual(empty.rows.removed, ['row-a', 'row-b']);
});

/* P1.4 tagged/M5 Git alias, single-segment, WHATWG tarball, refused dependency order */

test('source grammar matches tagged/M5 single-segment Git, alias descriptors and rejects WHATWG spellings', () => {
  const commit = 'a'.repeat(40);
  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'https://forge.example.com/p.git', commit },
    contentFingerprint: FULL,
  }).ok, true);

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'https://forge.example.com/p.git', commit, alias: '@acme/plugin-alias' },
    contentFingerprint: FULL,
    alias: '@acme/plugin-alias',
  }).ok, true);

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'tarball', url: 'https:cdn.example.com/acme/p.tgz', requiresContentVerification: true },
    contentFingerprint: FULL,
  }).reason, 'invalid-source');
});

test('a refused dependency slot is not requested by bundle order', async (t) => {
  const profile = await makeProfile(t);
  const slot = '@acme/unsupported-slot';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@acme/unsupported', {
      patchId: 'row-unsupported',
      source: { kind: 'git', url: 'https://forge.example.com/p.git', commit: 'b'.repeat(40), unexpected: true },
      extra: { slot: '@acme/unsupported-slot' },
    })],
    bundleOrder: [slot, '@acme/plugin-a'],
    rowOrder: [],
    rows: [],
  });
  const snapshot = await capture(profile, { inventory });
  assert.equal(snapshot.items.some((item) => item.key === `plugin:${slot}`), false);
  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, ['@acme/plugin-a']);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'unexpected-source-field'));
});

/* P2.1 structured row identity/enabled consistency and duplicate order keys */

test('order validation rejects empty row identities, disabled rows and duplicate order keys', async () => {
  const emptyRowValue = { name: '', disabled: false };
  const emptyRow = {
    key: 'plugin-row:implied#',
    kind: 'setting',
    category: 'plugin',
    value: emptyRowValue,
    fingerprint: api.itemFingerprint('setting', emptyRowValue),
  };
  assert.throws(
    () => api.snapshotEntries(snapshotWith([
      emptyRow,
      orderItem('order:rows', ['implied']),
    ], new Map())),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_ORDER',
  );

  const disabledRow = rowIdentity('row-disabled', '@acme/a', true);
  assert.throws(
    () => api.snapshotEntries(snapshotWith([
      disabledRow,
      orderItem('order:rows', ['row-disabled']),
    ], new Map())),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_ORDER',
  );

  assert.throws(
    () => api.projectOrders({
      items: [orderItem('order:rows', []), orderItem('order:rows', [])],
      target: {},
    }),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_ORDER',
  );
});
