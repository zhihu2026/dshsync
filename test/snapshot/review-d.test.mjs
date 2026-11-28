import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import { buildPlan } from '../../src/plan/index.mjs';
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
  writeBytes,
  writeText,
} from './helpers.mjs';

const GIT_COMMIT = 'd1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const FULL = `sha256:${'9'.repeat(64)}`;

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
    entryId: options.entryId ?? `loader-${name}`,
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

async function zipRoundtrip(snapshotOrEntries) {
  const entries = Array.isArray(snapshotOrEntries) ? snapshotOrEntries : api.snapshotEntries(snapshotOrEntries);
  return readZip(createZip(entries));
}

/* P1.1 whole-home trust and case-insensitive protected directories */

test('whole-home links require an approved boundary for both homes, and an ordinary ancestor alias still works', async (t) => {
  const profile = await makeProfile(t);
  const external = await makeTemp(t, 'external-project');
  await writeText(join(external, 'AGENTS.md'), CANARY.credentialFile);
  await writeText(join(external, 'skills', 'beta.md'), 'flat from external\n');
  for (const which of ['dsh-home', 'agents-home']) {
    const link = join(await makeTemp(t, 'home-link'), 'home');
    await symlink(external, link);
    const denied = await api.captureSnapshot({
      profileDir: profile.profileDir,
      dshHome: which === 'dsh-home' ? link : profile.dshHome,
      agentsHome: which === 'agents-home' ? link : profile.agentsHome,
      dshVersion: '0.2.2-rc.5',
    });
    assert.equal(denied.items.some((item) => item.key === `file:instruction/${which}/AGENTS.md`), false);
    assert.equal(denied.items.some((item) => item.category === 'skill' && item.key.includes('beta.md')), false);
    assert.ok(denied.omissions.some((omission) => omission.reason === 'home-outside-approved'));
    const entries = api.snapshotEntries(denied);
    assert.equal(entries.some((entry) => Buffer.from(entry.data).toString('utf8').includes(CANARY.credentialFile)), false);

    const allowed = await api.captureSnapshot({
      profileDir: profile.profileDir,
      dshHome: which === 'dsh-home' ? link : profile.dshHome,
      agentsHome: which === 'agents-home' ? link : profile.agentsHome,
      dshVersion: '0.2.2-rc.5',
      approvedSourceRoots: [external],
    });
    assert.equal(allowed.items.some((item) => item.key === `file:instruction/${which}/AGENTS.md`), true);
    assert.equal(allowed.items.some((item) => item.key === `file:skill/${which}/beta.md`), true);
  }

  const realParent = await makeTemp(t, 'real-parent');
  await mkdir(join(realParent, 'home'), { recursive: true });
  await writeText(join(realParent, 'home', 'AGENTS.md'), 'volume alias rule\n');
  const linkParent = join(await makeTemp(t, 'link-parent'), 'parent');
  await symlink(realParent, linkParent);
  const denied = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: join(linkParent, 'home'),
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
  });
  assert.equal(denied.items.some((item) => item.key === 'file:instruction/dsh-home/AGENTS.md'), false);
  assert.ok(denied.omissions.some((omission) => omission.reason === 'home-outside-approved'));

  const approved = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: join(linkParent, 'home'),
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [realParent],
  });
  assert.equal(approved.items.some((item) => item.key === 'file:instruction/dsh-home/AGENTS.md'), true);
});

test('case-variant protected directories are refused even through approved links, including the M2 ZIP', async (t) => {
  const home = await makeProfile(t);
  const library = await makeTemp(t, 'library');
  const skill = join(library, 'alpha');
  await writeText(join(skill, 'SKILL.md'), 'ordinary\n');
  await writeBytes(join(skill, '.SSH', 'resource.bin'), Buffer.from(CANARY.credentialFile));
  await mkdir(home.dshHome, { recursive: true });
  await symlink(library, join(home.dshHome, 'skills'));

  const snapshot = await capture(home, { approvedSourceRoots: [library] });
  assert.equal(snapshot.items.some((item) => item.key.includes('.SSH')), false);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'credential-ancestry'));
  const entries = await zipRoundtrip(snapshot);
  assert.equal(entries.some((entry) => Buffer.from(entry.data).toString('utf8').includes(CANARY.credentialFile)), false);
});

/* P1.2 slot-aware negative membership */

test('managed:false rows cannot be reseeded by a package patch id or rowOrder', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-local';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-agent-instructions', { patchId: rowId })],
    bundleOrder: ['@deepseek-ai/dsh-agent-instructions'],
    rowOrder: [rowId],
    rows: [{ id: rowId, entryId: 'loader-local', name: '@deepseek-ai/dsh-agent-instructions', disabled: false, managed: false }],
  });
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [{ id: rowId, name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 0 } }],
  });

  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-row:')), false);
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-config:')), false);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, []);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'row-not-managed'
    || omission.reason === 'row-excluded'));
});

test('excluding one alias removes that slot row, config and order without touching its sibling slot', async (t) => {
  const profile = await makeProfile(t);
  const goodSlot = '@acme/plugin-good';
  const badSlot = '@acme/plugin-bad';
  const inventory = trustedInventory({
    plugins: [
      pluginRecord('@acme/core', { patchId: 'row-good', source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: goodSlot } }),
      pluginRecord('@acme/core', { patchId: 'row-bad', source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: badSlot } }),
    ],
    bundleOrder: [goodSlot, badSlot],
    rowOrder: ['row-good', 'row-bad'],
    rows: [
      { id: 'row-good', entryId: 'loader-good', name: '@acme/core', disabled: false },
      { id: 'row-bad', entryId: 'loader-bad', name: '@acme/core', disabled: false },
    ],
  });
  const snapshot = await capture(profile, {
    inventory,
    excludePackages: [badSlot],
    pluginConfigs: [
      { id: 'row-good', slot: goodSlot, name: '@acme/core', config: { maxBytes: 1 } },
      { id: 'row-bad', slot: badSlot, name: '@acme/core', config: { maxBytes: 1 } },
    ],
  });

  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, [goodSlot]);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-good']);
  assert.equal(snapshot.items.some((item) => item.key === 'plugin:@acme/plugin-bad'), false);
  assert.equal(snapshot.items.some((item) => item.key === 'plugin-row:row-bad#@acme/core'), false);
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-config:row-bad')), false);
  assert.equal(snapshot.items.some((item) => item.key === 'plugin:@acme/plugin-good'), true);
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'row-bad' && omission.reason === 'row-excluded'));
});

/* P1.3 conditional omissions in both directions */

test('a package-record-only condition still reports conditional-enablement', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-package-condition';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-agent-instructions', {
      patchId: rowId,
      extra: { disabledRaw: { __jsExpr: 'ctx.condition()' } },
    })],
    bundleOrder: ['@deepseek-ai/dsh-agent-instructions'],
    rowOrder: [rowId],
    rows: [{ id: rowId, entryId: 'loader-condition', name: '@deepseek-ai/dsh-agent-instructions', disabled: false }],
  });
  const snapshot = await capture(profile, { inventory });
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-row:')), false);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, []);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'conditional-enablement'));
});

test('projection refuses an evaluated boolean backed by a raw target condition', () => {
  const rowId = 'row-target-condition';
  const target = {
    rows: [{
      id: rowId,
      name: '@acme/plugin-a',
      disabled: false,
      disabledRaw: { __jsExpr: 'ctx.targetCondition()' },
      config: { maxBytes: 0 },
    }],
  };
  const policy = api.createPortablePolicy({
    pluginSchemas: { '@acme/plugin-a': { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } } },
  });
  const result = api.projectPluginRows({
    items: [{ key: `plugin-row:${rowId}#@acme/plugin-a`, kind: 'setting', category: 'plugin', value: true }],
    policy,
    target,
  });
  assert.deepEqual(result.rows[0].disabled, false);
  assert.deepEqual(result.rows[0].disabledRaw, { __jsExpr: 'ctx.targetCondition()' });
  assert.equal(result.refused[0].reason, 'target-expression');
});

/* P1.4 protected/unverified target occupants */

test('target slot occupants that are protected or unverified local are never replaced', () => {
  const incoming = {
    key: 'plugin:@acme/alias',
    kind: 'plugin',
    category: 'plugin',
    value: {
      name: '@acme/p',
      slot: '@acme/alias',
      version: '1.0.0',
      source: { kind: 'registry', name: '@acme/p', version: '1.0.0', alias: '@acme/alias' },
      contentFingerprint: FULL,
    },
  };
  const protectedOccupant = {
    key: 'plugin:@acme/alias',
    kind: 'plugin',
    category: 'plugin',
    value: incoming.value,
  };
  const result = api.projectPluginPackages({
    items: [protectedOccupant],
    target: {
      installed: [{
        slot: '@acme/alias',
        name: '@local/dshsync',
        version: '1.0.0',
        contentFingerprint: FULL,
        source: { kind: 'registry', name: '@local/dshsync', version: '1.0.0' },
      }],
      localMappings: [],
      protectedPackages: ['@local/dshsync'],
    },
  });
  assert.equal(result.actions[0].action, 'blocked');
  assert.equal(result.actions[0].reason, 'protected-occupant');

  const localOccupant = api.projectPluginPackages({
    items: [incoming],
    target: {
      installed: [{
        slot: '@acme/alias',
        name: '@acme/p',
        version: '1.0.0',
        contentFingerprint: FULL,
        source: { kind: 'local' },
      }],
      localMappings: [],
    },
  });
  assert.equal(localOccupant.actions[0].action, 'blocked');
  assert.equal(localOccupant.actions[0].reason, 'unverified-local-occupant');

  const mapped = api.projectPluginPackages({
    items: [incoming],
    target: {
      installed: [],
      localMappings: [{
        slot: '@acme/alias',
        name: '@acme/p',
        version: '1.0.0',
        contentFingerprint: FULL,
      }],
    },
  });
  assert.equal(mapped.actions[0].action, 'keep-local');
});

/* P1.5 exact canonical syntax on both sides */

test('source syntax rejects empty build identifiers, invalid aliases, Git subdirectory delimiters and noncanonical URLs', () => {
  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.2.3+foo..bar',
    source: { kind: 'registry', name: '@acme/p', version: '1.2.3+foo..bar' },
    contentFingerprint: FULL,
  }).reason, 'mutable-version');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'registry', name: '@acme/p', version: '1.0.0', alias: 'Bad Alias' },
    contentFingerprint: FULL,
    alias: '@acme/plugin-alias',
  }).reason, 'invalid-alias');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'https://forge.example.com/acme/p', commit: GIT_COMMIT, subdirectory: 'p&x' },
    contentFingerprint: FULL,
  }).reason, 'invalid-source');

  const trailing = api.parsePackageSource({
    name: '@acme/p',
    spec: `https://forge.example.com/acme/p/#${GIT_COMMIT}`,
    actualVersion: '1.0.0',
  });
  assert.notEqual(trailing.source?.kind, 'git');

  const diskTar = api.parsePackageSource({
    name: '@acme/p',
    spec: 'https://cdn.example.com/acme/p.tar',
    actualVersion: '1.0.0',
  });
  assert.notEqual(diskTar.source?.kind, 'tarball');
});

test('invalid or incomplete target provenance is a controlled non-match, not a throw', () => {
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
  const result = api.projectPluginPackages({
    items: [incoming],
    target: {
      installed: [{
        slot: '@acme/p',
        name: '@acme/p',
        version: '1.0.0',
        contentFingerprint: FULL,
        source: { kind: 'registry', version: '1.0.0', alias: 42 },
      }],
      localMappings: [],
    },
  });
  assert.equal(result.actions[0].action, 'install');
});

/* P1.6 category ownership */

test('package effects cannot escape the plugin category through archive or direct projection', async () => {
  const value = {
    name: '@acme/p',
    slot: '@acme/p',
    version: '1.0.0',
    source: { kind: 'registry', name: '@acme/p', version: '1.0.0' },
    contentFingerprint: FULL,
  };
  const fraudulent = {
    key: 'plugin:@acme/p',
    kind: 'plugin',
    category: 'skill',
    value,
    fingerprint: api.itemFingerprint('plugin', value),
  };
  assert.throws(
    () => api.snapshotEntries(snapshotWith([fraudulent], new Map())),
    (error) => error instanceof api.SnapshotError && error.code === 'CATEGORY_MISMATCH',
  );

  const manifest = {
    schema: 'dshsync/snapshot@1',
    source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'darwin', profile: 'desktop' },
    items: [fraudulent],
    omissions: [],
  };
  const entries = [{ path: 'snapshot.json', data: Buffer.from(JSON.stringify(manifest)), mode: 0o644 }];
  await assert.rejects(
    () => api.snapshotFromEntries(readZip(createZip(entries))),
    (error) => error instanceof api.SnapshotError && error.code === 'CATEGORY_MISMATCH',
  );

  const direct = api.projectPluginPackages({ items: [fraudulent], target: { installed: [], localMappings: [] } });
  assert.equal(direct.actions.length, 0);

  const local = [
    { ...fraudulent, category: 'plugin', key: 'plugin:@acme/p' },
    fileItem({
      category: 'skill',
      root: 'dsh-home',
      path: 'alpha/SKILL.md',
      mode: 0o644,
      contentDigest: api.sha256Digest(Buffer.from('body\n')),
      fingerprint: api.sha256Digest(Buffer.from('body\n')),
    }),
  ];
  const skillPlan = buildPlan({
    local,
    remote: [],
    versions: { local: '0.2.2-rc.5', remote: '0.2.2-rc.5' },
    categories: ['skill'],
  });
  assert.equal(skillPlan.items.some((entry) => entry.key === 'plugin:@acme/p'), false);
  assert.equal(skillPlan.items.some((entry) => entry.key.startsWith('file:skill/')), true);
});

/* P2.1 rejected marker omissions */

test('rejected existing SKILL.md markers each produce a value-free omission', async (t) => {
  const home = await makeProfile(t);
  const root = join(home.dshHome, 'skills');
  await writeText(join(root, 'outside', 'resource.txt'), 'outside marker resource\n');
  const outsideMarker = await makeTemp(t, 'outside-marker');
  await writeText(join(outsideMarker, 'SKILL.md'), 'outside marker\n');
  await symlink(join(outsideMarker, 'SKILL.md'), join(root, 'outside', 'SKILL.md'));
  await writeText(join(root, 'broken', 'resource.txt'), 'broken marker resource\n');
  await symlink(join(root, 'broken', 'missing-target'), join(root, 'broken', 'SKILL.md'));
  await writeText(join(root, 'case', 'Skill.md'), 'case marker\n');
  await writeText(join(root, 'case', 'resource.txt'), 'case resource\n');

  const snapshot = await capture(home);
  assert.equal(snapshot.items.some((item) => item.category === 'skill'), false);
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'outside/SKILL.md' && omission.reason === 'symlink-outside-approved'));
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'broken/SKILL.md' && omission.reason === 'broken-symlink'));
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'case/SKILL.md' && omission.reason === 'invalid-marker'));
});

/* P2.2 own-property provider route */

test('a recognized provider route named like an inherited property applies as an own key', () => {
  const rowId = 'row-proto';
  const target = {
    rows: [{ id: rowId, name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: {} } }],
    providerRoutes: ['toString'],
  };
  const result = api.projectPluginRows({
    items: [settingItem(rowId, '@deepseek-ai/dsh-llm-pi-ai', 'providers.toString.displayName', 'Prototype-safe label')],
    policy: api.createPortablePolicy(),
    target,
  });
  const providers = result.rows[0].config.providers;
  assert.equal(Object.hasOwn(providers, 'toString'), true);
  assert.equal(providers.toString.displayName, 'Prototype-safe label');
});

test('an inventory row slot is enough to apply negative membership without a package record', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-slot-only';
  const inventory = trustedInventory({
    plugins: [],
    bundleOrder: [],
    rowOrder: [rowId],
    rows: [{
      id: rowId,
      entryId: 'loader-slot-only',
      slot: '@acme/bad-slot',
      name: '@acme/core',
      managed: true,
      disabled: false,
    }],
  });
  const snapshot = await capture(profile, {
    inventory,
    excludePackages: ['@acme/bad-slot'],
    pluginConfigs: [{ id: rowId, slot: '@acme/bad-slot', name: '@acme/core', config: { maxBytes: 0 } }],
  });
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-row:')), false);
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-config:')), false);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, []);
  assert.ok(snapshot.omissions.some((omission) => omission.path === rowId && omission.reason === 'row-excluded'));
});
