import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import { createZip, readZip } from '../../src/vault/zip.mjs';
import {
  CANARY,
  jsonText,
  makeProfile,
  settingItem,
  snapshotWith,
  writeText,
} from './helpers.mjs';

const FULL = `sha256:${'5'.repeat(64)}`;
const CANONICAL = '@acme/canonical';
const PRIVATE_SLOT = 'private-one';
const SIBLING_SLOT = 'sibling';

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

async function capture(profile, extra = {}) {
  return api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    ...extra,
  });
}

function zipText(entries) {
  return entries
    .map((entry) => Buffer.from(entry.data).toString('utf8'))
    .join('\u0000');
}

/* Compatibility: the active Profile control identity was already refused at
 * the reviewed tip. Keep this case separate from the behaviour RED cases. */

test('an active Profile control hard link is refused by identity while ordinary skill files survive', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  const skill = join(library, 'alpha');
  await writeText(join(skill, 'SKILL.md'), 'ordinary marker\n');
  await writeText(join(skill, 'notes.txt'), 'ordinary resource\n');
  const backing = join(library, 'backing-control.yml');
  await writeText(backing, CANARY.apiKey);
  await symlink(backing, join(profile.profileDir, 'cordis.patch.yml'));
  await link(backing, join(skill, 'hard-active.txt'));
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await capture(profile, { approvedSourceRoots: [library] });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/notes.txt'), true);
  assert.equal(snapshot.items.some((item) => item.key.includes('hard-active')), false);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'alpha/hard-active.txt' && omission.reason === 'private-profile'
  )));
  assert.equal(zipText(api.snapshotEntries(snapshot)).includes(CANARY.apiKey), false);
});

/* Behaviour RED at 0e1b579: a single invariant over every bounded private
 * source the reviewer named, plus an ambiguous multiply linked non-private
 * file. The reviewed tip admitted all of these. */

test('bounded private sources and unverified hard links stay out of the raw snapshot and the M2 ZIP', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  const skill = join(library, 'alpha');
  await writeText(join(skill, 'SKILL.md'), 'ordinary marker\n');
  await writeText(join(skill, 'notes.txt'), 'ordinary resource\n');

  const activeBacking = join(library, 'backing-control.yml');
  await writeText(activeBacking, CANARY.apiKey);
  await symlink(activeBacking, join(profile.profileDir, 'cordis.patch.yml'));
  await link(activeBacking, join(skill, 'hard-active.txt'));

  const backupPath = join(profile.profileDir, 'cordis.patch.yml.bak-1764300000000-1');
  await writeText(backupPath, CANARY.diagnostic);
  await link(backupPath, join(skill, 'hard-backup.txt'));

  await writeText(join(profile.dshHome, '.env'), CANARY.credentialFile);
  await link(join(profile.dshHome, '.env'), join(skill, 'hard-env.txt'));

  const customStore = join(library, 'custom-store', 'credentials.json');
  await writeText(customStore, CANARY.devicePath);
  await link(customStore, join(skill, 'hard-custom.txt'));

  const unrelated = join(library, 'ordinary-unrelated.txt');
  await writeText(unrelated, 'ordinary unrelated backing\n');
  await link(unrelated, join(skill, 'hard-unverified.txt'));

  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await capture(profile, {
    approvedSourceRoots: [library],
    pluginConfigs: [{
      id: 'row-custom',
      slot: '@deepseek-ai/dsh-credentials-local',
      name: '@deepseek-ai/dsh-credentials-local',
      config: { path: customStore },
    }],
  });

  for (const marker of ['SKILL.md', 'notes.txt']) {
    assert.equal(
      snapshot.items.some((item) => item.key === `file:skill/dsh-home/alpha/${marker}`),
      true,
      `ordinary ${marker} must survive`,
    );
  }

  const reasons = new Map(snapshot.omissions.map((omission) => [omission.path, omission.reason]));
  assert.equal(reasons.get('alpha/hard-active.txt'), 'private-profile');
  assert.equal(reasons.get('alpha/hard-backup.txt'), 'private-profile');
  assert.equal(reasons.get('alpha/hard-env.txt'), 'private-profile');
  assert.equal(reasons.get('alpha/hard-custom.txt'), 'private-profile');
  assert.equal(reasons.get('alpha/hard-unverified.txt'), 'hardlink-unverified');
  for (const name of ['hard-active', 'hard-backup', 'hard-env', 'hard-custom', 'hard-unverified']) {
    assert.equal(snapshot.items.some((item) => item.key.includes(name)), false, `${name} must not be captured`);
  }

  const canaries = [CANARY.apiKey, CANARY.diagnostic, CANARY.credentialFile, CANARY.devicePath];
  const blobText = [...snapshot.blobs.values()].map((bytes) => bytes.toString('utf8')).join('\u0000');
  for (const canary of canaries) {
    assert.equal(blobText.includes(canary), false, 'private canary must not reach blobs');
    assert.equal(zipText(api.snapshotEntries(snapshot)).includes(canary), false, 'canary must not reach M2 entries');
  }
  const decoded = await api.snapshotFromEntries(readZip(createZip(api.snapshotEntries(snapshot))));
  const decodedText = [...decoded.blobs.values()].map((bytes) => bytes.toString('utf8')).join('\u0000');
  for (const canary of canaries) {
    assert.equal(decodedText.includes(canary), false, 'canary must not reach decoded ZIP blobs');
    assert.equal(jsonText(decoded.items).includes(canary), false);
  }

  const omissionText = JSON.stringify(snapshot.omissions);
  for (const secretPath of [profile.profileDir, profile.dshHome, library, customStore]) {
    assert.equal(omissionText.includes(secretPath), false, 'omissions must not name absolute private paths');
  }
  for (const canary of canaries) assert.equal(omissionText.includes(canary), false);
});

/* Behaviour RED at 0e1b579: trusted exclusions/protections supplied per slot
 * were closed over the canonical name, so a sibling slot inherited them and
 * the result depended on the installed-record order. */

const configPolicy = api.createPortablePolicy({
  pluginSchemas: {
    [CANONICAL]: { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } },
  },
});

function packageSnapshotItem(slot) {
  const value = {
    name: CANONICAL,
    slot,
    version: '1.0.0',
    source: { kind: 'registry', name: CANONICAL, version: '1.0.0', alias: slot },
    contentFingerprint: FULL,
  };
  return {
    key: `plugin:${slot}`,
    kind: 'plugin',
    category: 'plugin',
    value,
    fingerprint: api.itemFingerprint('plugin', value),
  };
}

function rowSnapshotItem(rowId) {
  const value = { name: CANONICAL, disabled: false };
  return {
    key: `plugin-row:${rowId}#${CANONICAL}`,
    kind: 'setting',
    category: 'plugin',
    value,
    fingerprint: api.itemFingerprint('setting', value),
  };
}

function configSnapshotItem(rowId, rowPlugin = CANONICAL) {
  const item = settingItem(rowId, rowPlugin, 'maxBytes', 9);
  return { ...item, fingerprint: api.itemFingerprint('setting', item.value) };
}

function orderSnapshotItem(key, value) {
  return {
    key,
    kind: 'order',
    category: 'plugin',
    value,
    fingerprint: api.itemFingerprint('order', value),
  };
}

const aliasItems = [
  packageSnapshotItem(PRIVATE_SLOT),
  packageSnapshotItem(SIBLING_SLOT),
  rowSnapshotItem('row-private'),
  rowSnapshotItem('row-sibling'),
  configSnapshotItem('row-private'),
  configSnapshotItem('row-sibling'),
  orderSnapshotItem('order:bundles', []),
  orderSnapshotItem('order:rows', []),
];

function installedRecord(slot) {
  return {
    slot,
    name: CANONICAL,
    version: '1.0.0',
    contentFingerprint: FULL,
    source: { kind: 'registry', name: CANONICAL, version: '1.0.0', alias: slot },
  };
}

function aliasTarget(facts, permutation) {
  const records = [installedRecord(PRIVATE_SLOT), installedRecord(SIBLING_SLOT)];
  const installed = permutation === 'sibling-first' ? [...records].reverse() : records;
  return {
    ...facts,
    installed,
    bundleOrder: [PRIVATE_SLOT, SIBLING_SLOT],
    rowOrder: ['row-private', 'row-sibling'],
    rows: [
      { id: 'row-private', name: CANONICAL, slot: PRIVATE_SLOT, disabled: false, config: { maxBytes: 5 } },
      { id: 'row-sibling', name: CANONICAL, slot: SIBLING_SLOT, disabled: false, config: { maxBytes: 5 } },
    ],
  };
}

function aliasSummary({ snapshot, target }) {
  const projection = api.projectSnapshot({ snapshot, target, policy: configPolicy });
  return {
    plugins: projection.plugins.actions.map((action) => [action.slot, action.action, action.reason ?? null]),
    configs: projection.configs.rows.map((row) => [row.id, row.config.maxBytes]),
    refused: projection.configs.refused
      .filter((entry) => typeof entry.key === 'string' && entry.key.startsWith('plugin-config:'))
      .map((entry) => [entry.rowId ?? null, entry.reason]),
    bundles: {
      preserved: projection.orders.bundles.preserved,
      removed: projection.orders.bundles.removed,
      effective: projection.orders.bundles.effective,
    },
    rows: {
      preserved: projection.orders.rows.preserved,
      removed: projection.orders.rows.removed,
      effective: projection.orders.rows.effective,
    },
  };
}

async function roundTripAliasSnapshot() {
  const entries = api.snapshotEntries(snapshotWith(aliasItems, new Map()));
  return api.snapshotFromEntries(readZip(createZip(entries)));
}

const aliasCases = [
  {
    name: 'slot-only exclusion must not protect the independent sibling',
    facts: { excludePackages: [PRIVATE_SLOT] },
    expected: {
      plugins: [
        [PRIVATE_SLOT, 'blocked', 'protected-occupant'],
        [SIBLING_SLOT, 'keep', 'installed-content-match'],
      ],
      configs: [['row-private', 5], ['row-sibling', 9]],
      refused: [['row-private', 'self-package']],
      bundles: { preserved: [PRIVATE_SLOT], removed: [SIBLING_SLOT], effective: [PRIVATE_SLOT] },
      rows: { preserved: ['row-private'], removed: ['row-sibling'], effective: ['row-private'] },
    },
  },
  {
    name: 'slot-only protection must stay on that slot',
    facts: { protectedPackages: [PRIVATE_SLOT] },
    expected: {
      plugins: [
        [PRIVATE_SLOT, 'blocked', 'protected-occupant'],
        [SIBLING_SLOT, 'keep', 'installed-content-match'],
      ],
      configs: [['row-private', 5], ['row-sibling', 9]],
      refused: [['row-private', 'self-package']],
      bundles: { preserved: [PRIVATE_SLOT], removed: [SIBLING_SLOT], effective: [PRIVATE_SLOT] },
      rows: { preserved: ['row-private'], removed: ['row-sibling'], effective: ['row-private'] },
    },
  },
  {
    name: 'canonical protection covers every alias slot',
    facts: { protectedPackages: [CANONICAL] },
    expected: {
      plugins: [
        [PRIVATE_SLOT, 'blocked', 'protected-occupant'],
        [SIBLING_SLOT, 'blocked', 'protected-occupant'],
      ],
      configs: [['row-private', 5], ['row-sibling', 5]],
      refused: [['row-private', 'self-package'], ['row-sibling', 'self-package']],
      bundles: {
        preserved: [PRIVATE_SLOT, SIBLING_SLOT],
        removed: [],
        effective: [PRIVATE_SLOT, SIBLING_SLOT],
      },
      rows: {
        preserved: ['row-private', 'row-sibling'],
        removed: [],
        effective: ['row-private', 'row-sibling'],
      },
    },
  },
];

test('canonical and slot membership stay distinct through the M2 ZIP pipeline for every installed order', async (t) => {
  const restored = await roundTripAliasSnapshot();
  for (const { name, facts, expected } of aliasCases) {
    const snapshots = [];
    for (const permutation of ['private-first', 'sibling-first']) {
      const direct = aliasSummary({ snapshot: snapshotWith(aliasItems, new Map()), target: aliasTarget(facts, permutation) });
      const decoded = aliasSummary({ snapshot: restored, target: aliasTarget(facts, permutation) });
      assert.deepEqual(decoded, direct, `${name}: ZIP round-trip must not change ${permutation}`);
      assert.deepEqual(direct, expected, `${name}: ${permutation}`);
      snapshots.push(direct);
    }
    assert.deepEqual(snapshots[0], snapshots[1], `${name}: installed-record order must not matter`);
  }
});
