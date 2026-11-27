import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, symlink } from 'node:fs/promises';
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

const FULL = `sha256:${'5'.repeat(64)}`;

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
    source: options.source === undefined
      ? { kind: 'registry', name, version: options.version ?? '1.0.0' }
      : options.source,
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

/* P1.1 hard-link identity against known private controls */

test('a hard link to a Profile control backing file is refused by filesystem identity and stays out of the M2 ZIP', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  const skill = join(library, 'alpha');
  await writeText(join(skill, 'SKILL.md'), 'ordinary marker\n');
  await writeText(join(skill, 'notes.txt'), 'ordinary resource\n');
  const backing = join(library, 'backing-control.yml');
  await writeText(backing, CANARY.apiKey);
  await symlink(backing, join(profile.profileDir, 'cordis.patch.yml'));
  await link(backing, join(skill, 'hard-profile.txt'));
  await mkdir(profile.dshHome, { recursive: true });
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await capture(profile, { approvedSourceRoots: [library] });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/notes.txt'), true);
  assert.equal(snapshot.items.some((item) => item.key.includes('hard-profile')), false);
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'alpha/hard-profile.txt' && omission.reason === 'private-profile'));
  const entries = api.snapshotEntries(snapshot);
  assert.equal(entries.some((entry) => Buffer.from(entry.data).toString('utf8').includes(CANARY.apiKey)), false);
  const decoded = await api.snapshotFromEntries(readZip(createZip(entries)));
  assert.equal([...decoded.blobs.values()].some((bytes) => bytes.toString('utf8').includes(CANARY.apiKey)), false);
});

/* P1.2 source null fails closed without discarding siblings */

test('source:null is omitted/refused without aborting capture or projection, and its slot leaves order', async (t) => {
  const profile = await makeProfile(t);
  const badSlot = '@acme/broken-source';
  const goodSlot = '@acme/good';
  const inventory = trustedInventory({
    plugins: [
      pluginRecord('@acme/broken', { patchId: 'row-broken', source: null, extra: { slot: badSlot } }),
      pluginRecord('@acme/good', { patchId: 'row-good', extra: { slot: goodSlot } }),
    ],
    bundleOrder: [badSlot, goodSlot],
    rowOrder: ['row-good'],
    rows: [{ id: 'row-good', entryId: 'loader-good', name: '@acme/good', disabled: false }],
  });
  const snapshot = await capture(profile, { inventory });
  assert.equal(snapshot.items.some((item) => item.key === `plugin:${badSlot}`), false);
  assert.equal(snapshot.items.some((item) => item.key === `plugin:${goodSlot}`), true);
  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, [goodSlot]);
  assert.ok(snapshot.omissions.some((omission) => omission.scope === '@acme/broken' && omission.reason === 'unsupported-source'));

  const direct = api.projectPluginPackages({
    items: [{
      key: `plugin:${badSlot}`,
      kind: 'plugin',
      category: 'plugin',
      value: {
        name: '@acme/broken',
        slot: badSlot,
        version: '1.0.0',
        source: null,
        contentFingerprint: FULL,
      },
    }],
    target: { installed: [], localMappings: [] },
  });
  assert.equal(direct.actions[0].action, 'blocked');
  assert.equal(direct.actions[0].reason, 'unsupported-source');
  assert.equal(direct.blocked, true);
});

/* P1.3 installed-slot alias protection across package/row/order */

test('protected canonical names and DSHSYNC installed slots protect aliases in order and row projection', () => {
  const ordinary = 'ordinary';
  const bundleItems = [{ key: 'order:bundles', kind: 'order', category: 'plugin', value: [], fingerprint: api.itemFingerprint('order', []) }];
  const orders = api.projectOrders({
    items: bundleItems,
    target: {
      bundleOrder: [ordinary, 'managed'],
      installed: [{
        slot: ordinary,
        name: '@acme/canonical',
        version: '1.0.0',
        contentFingerprint: FULL,
        source: { kind: 'registry', name: '@acme/canonical', version: '1.0.0', alias: ordinary },
      }],
      protectedPackages: ['@acme/canonical'],
    },
  });
  assert.deepEqual(orders.bundles.preserved, [ordinary]);
  assert.deepEqual(orders.bundles.effective, [ordinary]);
  assert.deepEqual(orders.bundles.removed, ['managed']);

  const rowValue = { name: '@acme/a', disabled: false };
  const rowItem = {
    key: 'plugin-row:row-a#@acme/a',
    kind: 'setting',
    category: 'plugin',
    value: rowValue,
    fingerprint: api.itemFingerprint('setting', rowValue),
  };
  const rowOrders = api.projectOrders({
    items: [rowItem, { key: 'order:rows', kind: 'order', category: 'plugin', value: ['row-a'], fingerprint: api.itemFingerprint('order', ['row-a']) }],
    target: {
      rowOrder: ['row-a'],
      rows: [{ id: 'row-a', name: '@acme/a', slot: ordinary, disabled: false }],
      installed: [{
        slot: ordinary,
        name: '@dshsync/plugin',
        version: '0.1.0',
        contentFingerprint: FULL,
        source: { kind: 'registry', name: '@dshsync/plugin', version: '0.1.0', alias: ordinary },
      }],
    },
  });
  assert.deepEqual(rowOrders.rows.preserved, ['row-a']);
  assert.deepEqual(rowOrders.rows.requested, []);
  assert.deepEqual(rowOrders.rows.effective, ['row-a']);

  const rows = api.projectPluginRows({
    items: [settingItem('row-a', '@acme/a', 'maxBytes', 1)],
    policy: api.createPortablePolicy({
      pluginSchemas: { '@acme/a': { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } } },
    }),
    target: {
      rows: [{ id: 'row-a', name: '@acme/a', slot: ordinary, disabled: false, config: { maxBytes: 7 } }],
      installed: [{
        slot: ordinary,
        name: '@dshsync/plugin',
        version: '0.1.0',
        contentFingerprint: FULL,
        source: { kind: 'registry', name: '@dshsync/plugin', version: '0.1.0', alias: ordinary },
      }],
    },
  });
  assert.deepEqual(rows.rows[0].config, { maxBytes: 7 });
  assert.equal(rows.rows[0].disabled, false);
  assert.equal(rows.refused[0].reason, 'self-package');
});

/* P2.1 raw HTTPS whitespace/control */

test('raw whitespace and control characters are refused before parsing an HTTPS descriptor', () => {
  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'tarball', url: 'https://cdn.example/acme/foo.tg\nz', requiresContentVerification: true },
    contentFingerprint: FULL,
  }).reason, 'invalid-source');

  const projected = api.projectPluginPackages({
    items: [{
      key: 'plugin:@acme/p',
      kind: 'plugin',
      category: 'plugin',
      value: {
        name: '@acme/p',
        slot: '@acme/p',
        version: '1.0.0',
        source: { kind: 'tarball', url: 'https://cdn.example/acme/foo.tg\nz', requiresContentVerification: true },
        contentFingerprint: FULL,
      },
    }],
    target: { installed: [], localMappings: [] },
  });
  assert.equal(projected.actions[0].action, 'blocked');
  assert.equal(projected.actions[0].reason, 'invalid-source');
});
