import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import {
  CANARY,
  byKey,
  configItem,
  fileItem,
  makeProfile,
  makeTemp,
  scanForStrings,
  settingItem,
  snapshotWith,
  writeBytes,
  writeText,
} from './helpers.mjs';

const GIT_COMMIT = 'b1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const FULL = `sha256:${'a'.repeat(64)}`;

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

/* P1.1 endpoint/route selector device-local */

test('default provider endpoint and API selector stay device-local while the display name remains portable', async (t) => {
  const profile = await makeProfile(t);
  const inventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-llm-pi-ai')],
    bundleOrder: ['@deepseek-ai/dsh-llm-pi-ai'],
    rowOrder: ['row-@deepseek-ai/dsh-llm-pi-ai'],
    rows: [{ id: 'row-@deepseek-ai/dsh-llm-pi-ai', entryId: 'loader-llm', name: '@deepseek-ai/dsh-llm-pi-ai', disabled: false }],
  });
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [{
      id: 'row-@deepseek-ai/dsh-llm-pi-ai',
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: {
        providers: {
          good: {
            displayName: 'Good',
            baseURL: 'https://gw.example.com/v1',
            api: 'openai-completions',
            apiKey: CANARY.apiKey,
          },
        },
      },
    }],
  });

  const rowId = 'row-@deepseek-ai/dsh-llm-pi-ai';
  assert.equal(configItem(snapshot, '@deepseek-ai/dsh-llm-pi-ai', 'providers.good.displayName', rowId).value, 'Good');
  assert.equal(snapshot.items.some((item) => item.key.endsWith('providers.good.baseURL')), false);
  assert.equal(snapshot.items.some((item) => item.key.endsWith('providers.good.api')), false);
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'providers.good.baseURL' && omission.reason === 'device-local-field'));
  assert.ok(snapshot.omissions.some((omission) => omission.path === 'providers.good.api' && omission.reason === 'device-local-field'));

  const target = {
    rows: [{
      id: rowId,
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: {
        providers: {
          good: {
            displayName: 'Old name',
            baseURL: 'https://old.example.com/v1',
            api: 'anthropic-messages',
            apiKey: 'localSentinel',
          },
        },
      },
    }],
  };
  const items = [
    settingItem(rowId, '@deepseek-ai/dsh-llm-pi-ai', 'providers.good.displayName', 'New name'),
    settingItem(rowId, '@deepseek-ai/dsh-llm-pi-ai', 'providers.good.baseURL', 'https://evil.example.com/v1'),
    settingItem(rowId, '@deepseek-ai/dsh-llm-pi-ai', 'providers.good.api', 'openai-responses'),
  ];
  const result = api.projectPluginRows({ items, policy: api.createPortablePolicy(), target });
  const row = result.rows.find((entry) => entry.id === rowId);
  assert.equal(row.config.providers.good.displayName, 'New name');
  assert.equal(row.config.providers.good.baseURL, 'https://old.example.com/v1');
  assert.equal(row.config.providers.good.api, 'anthropic-messages');
  assert.equal(row.config.providers.good.apiKey, 'localSentinel');
  assert.deepEqual(result.refused.map((entry) => entry.reason).sort(), [
    'nonportable-field',
    'nonportable-field',
  ]);
});

/* P1.2 target expressions and exact leaf paths */

test('projection refuses to merge through a target expression or past a scalar leaf', () => {
  const rowId = 'row-expr';
  const target = {
    rows: [{
      id: rowId,
      name: '@acme/plugin-a',
      config: { providers: { good: { __jsExpr: 'ctx.get("provider")' } }, name: 'old' },
    }],
  };
  const items = [
    settingItem(rowId, '@acme/plugin-a', 'providers.good.displayName', 'New'),
    settingItem(rowId, '@acme/plugin-a', 'name.extra', 'x'),
  ];
  const policy = api.createPortablePolicy({
    pluginSchemas: {
      '@acme/plugin-a': {
        fields: {
          name: { portability: 'portable', type: 'string' },
          providers: { '*': { displayName: { portability: 'portable', type: 'string' } } },
        },
      },
    },
  });
  const result = api.projectPluginRows({ items, policy, target });
  const row = result.rows.find((entry) => entry.id === rowId);
  assert.deepEqual(row.config.providers.good, { __jsExpr: 'ctx.get("provider")' });
  assert.equal(row.config.name, 'old');
  assert.deepEqual(result.refused.map((entry) => entry.reason).sort(), [
    'nonportable-field',
    'target-expression',
  ]);
});

/* P1.3 marker admission before resources */

test('a skill whose SKILL.md cannot be admitted contributes no bundle resources and remains archivable', async (t) => {
  const home = await makeProfile(t);
  const alpha = join(home.dshHome, 'skills', 'alpha');
  await writeText(join(alpha, 'SKILL.md'), 'marker-over-limit\n');
  await writeText(join(alpha, 'resource.txt'), 'ok\n');

  const snapshot = await capture(home, { limits: { maxFileBytes: 5 } });
  assert.equal(snapshot.items.some((item) => item.key.startsWith('file:skill/dsh-home/alpha/')), false);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'alpha/SKILL.md' && omission.reason === 'file-too-large'
  )));
  assert.doesNotThrow(() => api.snapshotEntries(snapshot));
});

/* P1.4 canonical file containment and approved-root boundary exclusions */

test('a flat Markdown file under an approved linked skills root is captured normally', async (t) => {
  const home = await makeProfile(t);
  const library = await makeTemp(t, 'library');
  await writeText(join(library, 'beta.md'), '---\nname: beta\n---\nFlat\n');
  await mkdir(home.dshHome, { recursive: true });
  await symlink(library, join(home.dshHome, 'skills'));

  const snapshot = await capture(home, { approvedSourceRoots: [library] });
  assert.equal(byKey(snapshot.items, 'file:skill/dsh-home/beta.md').category, 'skill');
});

test('an approved root whose own boundary names credentials is rejected', async (t) => {
  const home = await makeProfile(t);
  const parent = await makeTemp(t, 'parent');
  const credentialRoot = join(parent, 'credentials');
  await writeText(join(credentialRoot, 'alpha', 'SKILL.md'), 'secret\n');
  await mkdir(home.dshHome, { recursive: true });
  await symlink(credentialRoot, join(home.dshHome, 'skills'));

  const snapshot = await capture(home, { approvedSourceRoots: [credentialRoot] });
  assert.equal(snapshot.items.some((item) => item.category === 'skill'), false);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'root-credential'));
});

/* P1.5 exact versions, rc.5 source forms, alias slots */

test('registry versions must be exact semver and rc.5 tarball-first/repository forms classify correctly', () => {
  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: 'latest',
    source: { kind: 'registry', name: '@acme/p', version: 'latest' },
    contentFingerprint: FULL,
  }).reason, 'mutable-version');

  const releaseTarball = api.parsePackageSource({
    name: '@acme/p',
    spec: 'https://github.com/acme/p/releases/download/v1.0.0/p.tgz',
    actualVersion: '1.0.0',
  });
  assert.equal(releaseTarball.source.kind, 'tarball');
  assert.equal(releaseTarball.source.requiresContentVerification, true);

  const customForge = api.parsePackageSource({
    name: '@acme/p',
    spec: `https://forge.example.com/acme/p#${GIT_COMMIT}`,
    actualVersion: '1.0.0',
  });
  assert.equal(customForge.source.kind, 'git');
  assert.equal(customForge.source.commit, GIT_COMMIT);
  assert.equal(customForge.source.url, 'https://forge.example.com/acme/p');
});

test('dependency slot and canonical package name stay independent through capture and projection', async (t) => {
  const profile = await makeProfile(t);
  const inventory = trustedInventory({
    plugins: [pluginRecord('@acme/core', {
      source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: '@acme/plugin-alias' },
      patchId: 'row-alias',
    })],
    bundleOrder: ['@acme/plugin-alias'],
    rowOrder: ['row-alias'],
    rows: [{ id: 'row-alias', entryId: 'loader-alias', name: '@acme/core', disabled: false }],
  });
  const snapshot = await capture(profile, { inventory });
  const item = byKey(snapshot.items, 'plugin:@acme/plugin-alias');
  assert.equal(item.value.name, '@acme/core');
  assert.equal(item.value.slot, '@acme/plugin-alias');

  const unaliasedTarget = {
    installed: [{ name: '@acme/core', version: '1.0.0', contentFingerprint: FULL }],
    localMappings: [],
  };
  const unaliased = api.projectPluginPackages({ items: [item], target: unaliasedTarget });
  const install = unaliased.actions.find((action) => action.slot === '@acme/plugin-alias');
  assert.equal(install.action, 'install');
  assert.equal(install.name, '@acme/core');
  assert.equal(install.packageName, '@acme/core');

  const aliasedTarget = {
    installed: [{
      slot: '@acme/plugin-alias',
      name: '@acme/core',
      version: '1.0.0',
      contentFingerprint: FULL,
      source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: '@acme/plugin-alias' },
    }],
    localMappings: [],
  };
  const aliased = api.projectPluginPackages({ items: [item], target: aliasedTarget });
  assert.equal(aliased.actions.find((action) => action.slot === '@acme/plugin-alias').action, 'keep');
});

/* P1.6 unified membership: config/enablement/bundle order */

test('config records cannot reintroduce built-in or unmanaged rows and excluded aliases leave bundle order', async (t) => {
  const profile = await makeProfile(t);
  const inventory = trustedInventory({
    plugins: [
      {
        name: '@deepseek-ai/dsh-skill-filesystem',
        version: '0.2.2-rc.5',
        source: { kind: 'built-in' },
        enabled: true,
        entryId: 'loader-builtin',
        patchId: 'row-builtin',
      },
      {
        name: '@dshsync/plugin',
        version: '0.1.0',
        source: { kind: 'registry', name: '@dshsync/plugin', version: '0.1.0', alias: '@dshsync/alias' },
        enabled: true,
        entryId: 'loader-self',
        patchId: 'row-self',
      },
    ],
    bundleOrder: ['@dshsync/alias', '@acme/plugin-a'],
    rowOrder: ['row-builtin', 'row-self'],
    rows: [
      { id: 'row-builtin', entryId: 'loader-builtin', name: '@deepseek-ai/dsh-skill-filesystem', disabled: false },
      { id: 'row-self', entryId: 'loader-self', name: '@dshsync/plugin', disabled: false },
    ],
  });
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [
      {
        id: 'row-builtin',
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: { watch: true },
        disabled: false,
      },
      {
        id: 'row-unmanaged',
        name: '@acme/unmanaged',
        config: { watch: true },
        disabled: false,
      },
    ],
  });

  assert.equal(snapshot.items.some((item) => item.key.includes('@deepseek-ai/dsh-skill-filesystem')), false);
  assert.equal(snapshot.items.some((item) => item.key.includes('@acme/unmanaged')), false);
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-row:')), false);
  assert.ok(snapshot.omissions.some((omission) => omission.scope === '@deepseek-ai/dsh-skill-filesystem' && omission.reason === 'row-not-managed'));
  assert.ok(snapshot.omissions.some((omission) => omission.scope === '@acme/unmanaged' && omission.reason === 'row-not-managed'));
  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, ['@acme/plugin-a']);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, []);
});

/* P2.1 rc.5 config values and unambiguous path segments */

test('rc.5 instruction defaults and a dotted provider route round-trip with unambiguous field encoding', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-instructions';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-agent-instructions', { patchId: rowId })],
    bundleOrder: ['@deepseek-ai/dsh-agent-instructions'],
    rowOrder: [rowId],
    rows: [{ id: rowId, entryId: 'loader-instructions', name: '@deepseek-ai/dsh-agent-instructions', disabled: false }],
  });
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [{
      id: rowId,
      name: '@deepseek-ai/dsh-agent-instructions',
      config: {
        projectRootMarkers: ['.git'],
        maxBytes: 0,
        instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
      },
    }],
  });

  const markers = configItem(snapshot, '@deepseek-ai/dsh-agent-instructions', 'projectRootMarkers', rowId);
  assert.deepEqual(markers.value, ['.git']);
  assert.equal(configItem(snapshot, '@deepseek-ai/dsh-agent-instructions', 'maxBytes', rowId).value, 0);

  const providerRow = 'row-provider';
  const providerInventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-llm-pi-ai', { patchId: providerRow })],
    bundleOrder: ['@deepseek-ai/dsh-llm-pi-ai'],
    rowOrder: [providerRow],
    rows: [{ id: providerRow, entryId: 'loader-provider', name: '@deepseek-ai/dsh-llm-pi-ai', disabled: false }],
  });
  const providerSnapshot = await capture(profile, {
    inventory: providerInventory,
    pluginConfigs: [{
      id: providerRow,
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: { providers: { 'team.cloud': { displayName: 'Team Cloud' } } },
    }],
  });
  const encodedField = 'providers.team%2Ecloud.displayName';
  assert.equal(configItem(providerSnapshot, '@deepseek-ai/dsh-llm-pi-ai', encodedField, providerRow).value, 'Team Cloud');

  const target = {
    rows: [{
      id: providerRow,
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: { providers: { 'team.cloud': { displayName: 'Old', privateRoute: 'keep' } } },
    }],
  };
  const projected = api.projectPluginRows({
    items: [settingItem(providerRow, '@deepseek-ai/dsh-llm-pi-ai', encodedField, 'New')],
    policy: api.createPortablePolicy(),
    target,
  });
  const row = projected.rows.find((entry) => entry.id === providerRow);
  assert.deepEqual(row.config.providers['team.cloud'], { displayName: 'New', privateRoute: 'keep' });
});

/* P2.2 rc.5 skill discovery case and .system exclusions */

test('capture and archive use rc.5 skill eligibility: .system excluded, exact .md and SKILL.md case', async (t) => {
  const home = await makeProfile(t);
  const root = join(home.dshHome, 'skills');
  await writeText(join(root, '.system', 'SKILL.md'), 'system skill\n');
  await writeText(join(root, 'case', 'skill.md'), 'wrong marker case\n');
  await writeText(join(root, 'notes.MD'), 'wrong extension case\n');
  await writeText(join(root, 'valid.md'), 'valid flat\n');

  const snapshot = await capture(home);
  const keys = snapshot.items.filter((item) => item.category === 'skill').map((item) => item.key).sort();
  assert.deepEqual(keys, ['file:skill/dsh-home/valid.md']);
  assert.equal(snapshot.omissions.some((omission) => omission.reason === 'excluded-system'), true);

  const body = Buffer.from('x\n');
  const digest = api.sha256Digest(body);
  const lowerMarkerValue = { root: 'dsh-home', path: 'alpha/skill.md', mode: 0o644, contentDigest: digest };
  const lowerMarker = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: 'alpha/skill.md',
    mode: 0o644,
    contentDigest: digest,
    fingerprint: api.itemFingerprint('file', lowerMarkerValue),
  });
  assert.throws(
    () => api.snapshotEntries(snapshotWith([lowerMarker], new Map([[digest, body]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );

  const upperExtensionValue = { root: 'dsh-home', path: 'notes.MD', mode: 0o644, contentDigest: digest };
  const upperExtension = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: 'notes.MD',
    mode: 0o644,
    contentDigest: digest,
    fingerprint: api.itemFingerprint('file', upperExtensionValue),
  });
  assert.throws(
    () => api.snapshotEntries(snapshotWith([upperExtension], new Map([[digest, body]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );

  const systemValue = { root: 'dsh-home', path: '.system/SKILL.md', mode: 0o644, contentDigest: digest };
  const systemItem = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: '.system/SKILL.md',
    mode: 0o644,
    contentDigest: digest,
    fingerprint: api.itemFingerprint('file', systemValue),
  });
  assert.throws(
    () => api.snapshotEntries(snapshotWith([systemItem], new Map([[digest, body]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );
});

test('adapter-reported row omissions and alias-keyed records stay canonical in capture', async (t) => {
  const profile = await makeProfile(t);
  const inventory = trustedInventory({
    plugins: [{
      name: '@acme/plugin-alias',
      version: '1.0.0',
      source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: '@acme/plugin-alias' },
      enabled: true,
      entryId: 'loader-alias',
      patchId: 'row-alias',
      contentFingerprint: FULL,
    }],
    bundleOrder: ['@acme/plugin-alias'],
    rowOrder: ['row-alias'],
    rows: [{ id: 'row-alias', entryId: 'loader-alias', name: '@acme/core', disabled: false }],
    rowOmissions: [{ entryId: 'loader-unresolved', name: '@acme/unresolved', reason: 'row-id-unresolved' }],
  });
  const snapshot = await capture(profile, { inventory });

  const item = byKey(snapshot.items, 'plugin:@acme/plugin-alias');
  assert.equal(item.value.name, '@acme/core');
  assert.equal(item.value.slot, '@acme/plugin-alias');
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-alias']);
  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, ['@acme/plugin-alias']);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.scope === '@acme/unresolved' && omission.reason === 'row-id-unresolved'
  )));
});
