import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as api from '../../src/snapshot/index.mjs';
import { createZip, readZip } from '../../src/vault/zip.mjs';
import {
  CANARY,
  byKey,
  configItem,
  fileItem,
  makeProfile,
  makeTemp,
  settingItem,
  snapshotWith,
  writeText,
} from './helpers.mjs';

const GIT_COMMIT = 'e1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const FULL = `sha256:${'8'.repeat(64)}`;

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

/* P1.1 exact macOS aliases / approved ancestor links for both homes */

test('an arbitrary linked home ancestor is refused unless canonically aliased or approved; both homes are covered', async (t) => {
  const profile = await makeProfile(t);
  const realParent = await makeTemp(t, 'real-parent');
  await writeText(join(realParent, 'project', '.dsh', 'AGENTS.md'), CANARY.credentialFile);
  await writeText(join(realParent, 'project', '.dsh', 'skills', 'beta.md'), 'flat project skill\n');
  await writeText(join(realParent, 'project', '.agents', 'AGENTS.md'), CANARY.credentialFile);
  await writeText(join(realParent, 'project', '.agents', 'skills', 'beta.md'), 'flat project skill\n');
  const linkParent = join(await makeTemp(t, 'link-parent'), 'parent');
  await symlink(realParent, linkParent);

  for (const which of ['dsh-home', 'agents-home']) {
    const homePath = join(linkParent, 'project', which === 'dsh-home' ? '.dsh' : '.agents');
    const denied = await api.captureSnapshot({
      profileDir: profile.profileDir,
      dshHome: which === 'dsh-home' ? homePath : profile.dshHome,
      agentsHome: which === 'agents-home' ? homePath : profile.agentsHome,
      dshVersion: '0.2.2-rc.5',
    });
    assert.equal(denied.items.some((item) => item.key === `file:instruction/${which}/AGENTS.md`), false);
    assert.equal(denied.items.some((item) => item.category === 'skill' && item.key.includes('beta.md')), false);
    assert.ok(denied.omissions.some((omission) => omission.reason === 'home-outside-approved'));
    const entries = api.snapshotEntries(denied);
    assert.equal(entries.some((entry) => Buffer.from(entry.data).toString('utf8').includes(CANARY.credentialFile)), false);

    const approved = await api.captureSnapshot({
      profileDir: profile.profileDir,
      dshHome: which === 'dsh-home' ? homePath : profile.dshHome,
      agentsHome: which === 'agents-home' ? homePath : profile.agentsHome,
      dshVersion: '0.2.2-rc.5',
      approvedSourceRoots: [realParent],
    });
    assert.equal(approved.items.some((item) => item.key === `file:instruction/${which}/AGENTS.md`), true);
    assert.equal(approved.items.some((item) => item.key.includes('beta.md')), true);
  }
});

test('a known macOS /tmp alias remains an ordinary trusted home', async (t) => {
  const temp = await mkdtemp('/tmp/m4-known-alias-');
  t.after(() => chmod(temp, 0o700).catch(() => {}));
  await writeText(join(temp, 'AGENTS.md'), 'known alias rule\n');
  const profile = await makeProfile(t);
  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: temp,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
  });
  assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/dsh-home/AGENTS.md'), true);
});

/* P1.2 slot conflicts and separate global/slot exclusions */

test('conflicting row/config slot facts are rejected before config and enablement capture', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-conflict';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@acme/core', { patchId: 'row-good', source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: '@acme/good' } })],
    bundleOrder: ['@acme/good'],
    rowOrder: [rowId],
    rows: [{
      id: rowId,
      entryId: 'loader-conflict',
      slot: '@acme/bad',
      name: '@acme/core',
      managed: true,
      disabled: false,
    }],
  });
  const snapshot = await capture(profile, {
    inventory,
    excludePackages: ['@acme/bad'],
    pluginConfigs: [{ id: rowId, slot: '@acme/good', name: '@acme/core', config: { maxBytes: 0 } }],
  });
  assert.equal(snapshot.items.some((item) => item.key.startsWith(`plugin-config:${rowId}`)), false);
  assert.equal(snapshot.items.some((item) => item.key === `plugin-row:${rowId}#@acme/core`), false);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, []);
  assert.ok(snapshot.omissions.some((omission) => omission.path === rowId && omission.reason === 'slot-conflict'));
});

test('excluding a slot does not remove a valid sibling whose slot is the canonical name', async (t) => {
  const profile = await makeProfile(t);
  const inventory = trustedInventory({
    plugins: [
      pluginRecord('@acme/core', { patchId: 'row-valid', source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: '@acme/core' } }),
      pluginRecord('@acme/core', { patchId: 'row-bad', source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: '@acme/plugin-bad' } }),
    ],
    bundleOrder: ['@acme/core', '@acme/plugin-bad'],
    rowOrder: ['row-valid', 'row-bad'],
    rows: [
      { id: 'row-valid', entryId: 'loader-valid', name: '@acme/core', disabled: false },
      { id: 'row-bad', entryId: 'loader-bad', name: '@acme/core', disabled: false },
    ],
  });
  const snapshot = await capture(profile, {
    inventory,
    excludePackages: ['@acme/plugin-bad'],
  });
  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, ['@acme/core']);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-valid']);
  assert.equal(snapshot.items.some((item) => item.key === 'plugin:@acme/plugin-bad'), false);
  assert.equal(snapshot.items.some((item) => item.key === 'plugin-row:row-bad#@acme/core'), false);
});

/* P1.3 target local rows and built-in occupants */

test('projection leaves explicitly local/device-local target rows unchanged and refuses built-in occupants', () => {
  const items = [
    settingItem('row-local', '@acme/plugin-a', 'maxBytes', 1),
    settingItem('row-device', '@acme/plugin-a', 'maxBytes', 2),
    { key: 'plugin-row:row-local#@acme/plugin-a', kind: 'setting', category: 'plugin', value: true },
  ];
  const policy = api.createPortablePolicy({
    pluginSchemas: { '@acme/plugin-a': { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } } },
  });
  const rows = api.projectPluginRows({
    items,
    policy,
    target: {
      rows: [
        { id: 'row-local', name: '@acme/plugin-a', local: true, disabled: false, config: { maxBytes: 7 } },
        { id: 'row-device', name: '@acme/plugin-a', deviceLocal: true, disabled: false, config: { maxBytes: 7 } },
      ],
    },
  });
  assert.deepEqual(rows.rows[0].config, { maxBytes: 7 });
  assert.deepEqual(rows.rows[1].config, { maxBytes: 7 });
  assert.equal(rows.rows[0].disabled, false);
  assert.deepEqual(rows.changes.filter((change) => change.changed), []);
  assert.ok(rows.refused.some((entry) => entry.reason === 'local-row'));
  assert.ok(rows.refused.some((entry) => entry.reason === 'device-local-row'));

  const incoming = {
    key: 'plugin:@acme/p',
    kind: 'plugin',
    category: 'plugin',
    value: {
      name: '@acme/p',
      slot: '@acme/p',
      version: '1.0.0',
      source: { kind: 'registry', name: '@acme/p', version: '1.0.0' },
      contentFingerprint: FULL,
    },
  };
  const packages = api.projectPluginPackages({
    items: [incoming],
    target: {
      installed: [{
        slot: '@acme/p',
        name: '@deepseek-ai/dsh-base',
        version: '0.2.2-rc.5',
        contentFingerprint: FULL,
        source: { kind: 'built-in' },
      }],
      localMappings: [],
    },
  });
  assert.equal(packages.actions[0].action, 'blocked');
  assert.equal(packages.actions[0].reason, 'built-in-occupant');
});

/* P1.4 condition syntax across paths and list expressions */

test('inventory string conditions and target condition objects are preserved consistently', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-string-condition';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-agent-instructions', { patchId: rowId })],
    bundleOrder: ['@deepseek-ai/dsh-agent-instructions'],
    rowOrder: [rowId],
    rows: [{
      id: rowId,
      entryId: 'loader-string-condition',
      name: '@deepseek-ai/dsh-agent-instructions',
      disabled: '!!js false',
    }],
  });
  const snapshot = await capture(profile, { inventory });
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-row:')), false);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, []);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'conditional-enablement'));

  const targetRow = api.projectPluginRows({
    items: [{ key: `plugin-row:${rowId}#@deepseek-ai/dsh-agent-instructions`, kind: 'setting', category: 'plugin', value: true }],
    policy: api.createPortablePolicy(),
    target: {
      rows: [{
        id: rowId,
        name: '@deepseek-ai/dsh-agent-instructions',
        disabled: false,
        condition: { __jsExpr: 'false' },
        config: {},
      }],
    },
  });
  assert.equal(targetRow.rows[0].disabled, false);
  assert.deepEqual(targetRow.rows[0].condition, { __jsExpr: 'false' });
  assert.equal(targetRow.refused[0].reason, 'target-expression');
});

test('a target expression inside a portable list field is preserved rather than replaced', () => {
  const rowId = 'row-list-expression';
  const target = {
    rows: [{
      id: rowId,
      name: '@deepseek-ai/dsh-agent-instructions',
      config: { projectRootMarkers: ['.git', { __jsExpr: 'ctx.marker()' }] },
    }],
  };
  const result = api.projectPluginRows({
    items: [settingItem(rowId, '@deepseek-ai/dsh-agent-instructions', 'projectRootMarkers', ['.git'])],
    policy: api.createPortablePolicy(),
    target,
  });
  assert.deepEqual(result.rows[0].config.projectRootMarkers, ['.git', { __jsExpr: 'ctx.marker()' }]);
  assert.equal(result.refused[0].reason, 'target-expression');
});

/* P1.5 source grammar and own-property kinds */

test('pinned multi-segment Git and source schema limits match rc.5/M5', () => {
  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'https://forge.example.com/a/b/c.git', commit: GIT_COMMIT },
    contentFingerprint: FULL,
  }).ok, true);

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'https://forge.example.com/a/b.git', commit: GIT_COMMIT, subdirectory: 'a/../b' },
    contentFingerprint: FULL,
  }).reason, 'invalid-source');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'tarball', url: 'https://cdn.example.com/acme/p.tgz?', requiresContentVerification: true },
    contentFingerprint: FULL,
  }).reason, 'invalid-source');

  const longName = '@acme/' + 'a'.repeat(210);
  assert.equal(api.validatePackageSource({
    name: longName,
    version: '1.0.0',
    source: { kind: 'registry', name: longName, version: '1.0.0' },
    contentFingerprint: FULL,
  }).reason, 'missing-source-name');

  const result = api.projectPluginPackages({
    items: [{
      key: 'plugin:@acme/p',
      kind: 'plugin',
      category: 'plugin',
      value: {
        name: '@acme/p',
        slot: '@acme/p',
        version: '1.0.0',
        source: { kind: 'registry', name: '@acme/p', version: '1.0.0' },
        contentFingerprint: FULL,
      },
    }],
    target: {
      installed: [{
        slot: '@acme/p',
        name: '@acme/p',
        version: '1.0.0',
        contentFingerprint: FULL,
        source: { kind: 'toString', name: '@acme/p', version: '1.0.0' },
      }],
      localMappings: [],
    },
  });
  assert.equal(result.actions[0].action, 'install');
});

/* P2.1 unreadable marker vs absence */

test('an unreadable existing SKILL.md yields an omission instead of being treated as absent', async (t) => {
  const home = await makeProfile(t);
  const bundle = join(home.dshHome, 'skills', 'locked');
  await mkdir(bundle, { recursive: true });
  await writeText(join(bundle, 'SKILL.md'), 'locked marker\n');
  await chmod(bundle, 0o000);
  t.after(() => chmod(bundle, 0o700).catch(() => {}));
  const snapshot = await capture(home);
  await chmod(bundle, 0o700);
  assert.equal(snapshot.items.some((item) => item.category === 'skill'), false);
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'locked/SKILL.md' && omission.reason === 'marker-unreadable'));
});

/* P2.2 direct combined projection validates order items */

test('combined projection validates the whole item set, including order categories', () => {
  const snapshot = {
    schema: 'dshsync/snapshot@1',
    source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'darwin', profile: 'desktop' },
    items: [{
      key: 'order:rows',
      kind: 'order',
      category: 'skill',
      value: [],
      fingerprint: api.itemFingerprint('order', []),
    }],
    omissions: [],
    blobs: new Map(),
  };
  assert.throws(
    () => api.projectSnapshot({ snapshot, target: { roots: {} } }),
    (error) => error instanceof api.SnapshotError && error.code === 'CATEGORY_MISMATCH',
  );
});
