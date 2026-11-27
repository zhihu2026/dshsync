import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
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

const GIT_COMMIT = 'c1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const FULL = `sha256:${'f'.repeat(64)}`;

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

/* P1.1 canonical source admission for every read */

test('a protected SKILL.md reached through an approved skill link is refused and never enters the M2 ZIP', async (t) => {
  const home = await makeProfile(t);
  const safe = await makeTemp(t, 'safe-root');
  const skill = join(safe, 'foo');
  await writeText(join(safe, 'credentials.json', 'SKILL.md'), CANARY.credentialFile);
  await mkdir(skill, { recursive: true });
  await symlink(join(safe, 'credentials.json', 'SKILL.md'), join(skill, 'SKILL.md'));
  await writeText(join(skill, 'resource.txt'), 'ordinary resource\n');
  await mkdir(home.dshHome, { recursive: true });
  await symlink(safe, join(home.dshHome, 'skills'));

  const snapshot = await capture(home, { approvedSourceRoots: [safe] });
  assert.equal(snapshot.items.some((item) => item.key.startsWith('file:skill/dsh-home/foo/')), false);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'credential-ancestry'));

  const entries = api.snapshotEntries(snapshot);
  const restored = await api.snapshotFromEntries(readZip(createZip(entries)));
  const leaked = [...entries, ...readZip(createZip(entries))].some((entry) => (
    Buffer.from(entry.data).toString('utf8').includes(CANARY.credentialFile)
    || restored.blobs.size > 0 && [...restored.blobs.values()].some((bytes) => bytes.toString('utf8').includes(CANARY.credentialFile))
  ));
  assert.equal(leaked, false);
});

test('nested approval cannot hide a protected ancestor and legitimate neighbors remain capturable', async (t) => {
  const home = await makeProfile(t);
  const safe = await makeTemp(t, 'safe-root');
  const nested = join(safe, 'credentials.json', 'library');
  await writeText(join(nested, 'beta.md'), 'flat body\n');
  await writeText(join(safe, 'normal.md'), 'normal flat\n');
  await mkdir(home.dshHome, { recursive: true });
  await symlink(safe, join(home.dshHome, 'skills'));
  const link = join(home.dshHome, 'skills', 'nested.md');
  await symlink(join(nested, 'beta.md'), link);

  const snapshot = await capture(home, { approvedSourceRoots: [nested, safe] });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/nested.md'), false);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/normal.md'), true);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'credential-ancestry'));
});

test('both instruction homes apply the canonical boundary and a protected home symlink is refused', async (t) => {
  for (const which of ['dsh-home', 'agents-home']) {
    const profile = await makeProfile(t);
    const protectedHome = await makeTemp(t, 'protected-home');
    const protectedDir = join(protectedHome, 'credentials.json');
    await writeText(join(protectedDir, 'AGENTS.md'), CANARY.credentialFile);
    const link = join(await makeTemp(t, 'home-link'), 'home');
    await symlink(protectedDir, link);

    const snapshot = await api.captureSnapshot({
      profileDir: profile.profileDir,
      dshHome: which === 'dsh-home' ? link : profile.dshHome,
      agentsHome: which === 'agents-home' ? link : profile.agentsHome,
      dshVersion: '0.2.2-rc.5',
    });
    assert.equal(snapshot.items.some((item) => item.key === `file:instruction/${which}/AGENTS.md`), false);
    assert.ok(snapshot.omissions.some((omission) => omission.reason === 'credential-ancestry'
      || omission.reason === 'home-credential'));
  }
});

/* P1.2 raw conditional rows and target expressions */

test('raw conditional enablement is never serialized as a portable boolean or order entry', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-conditional';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-agent-instructions', { patchId: rowId })],
    bundleOrder: ['@deepseek-ai/dsh-agent-instructions'],
    rowOrder: [rowId],
    rows: [{ id: rowId, entryId: 'loader-conditional', name: '@deepseek-ai/dsh-agent-instructions', disabled: false }],
  });
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [{
      id: rowId,
      name: '@deepseek-ai/dsh-agent-instructions',
      disabled: { __jsExpr: 'profileCondition' },
      config: { maxBytes: 0 },
    }],
  });

  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-row:')), false);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, []);
  assert.equal(configItem(snapshot, '@deepseek-ai/dsh-agent-instructions', 'maxBytes', rowId).value, 0);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'conditional-enablement'));
});

test('projection preserves target row conditions and refuses updates through a config-root expression', () => {
  const rowId = 'row-conditioned';
  const target = {
    rows: [
      { id: rowId, name: '@acme/plugin-a', disabled: { __jsExpr: 'ctx.check()' }, config: { maxBytes: 0 } },
      { id: 'row-root-expr', name: '@acme/plugin-a', disabled: false, config: { __jsExpr: 'ctx.root()' } },
    ],
  };
  const policy = api.createPortablePolicy({
    pluginSchemas: { '@acme/plugin-a': { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } } },
  });
  const items = [
    { key: `plugin-row:${rowId}#@acme/plugin-a`, kind: 'setting', category: 'plugin', value: false },
    settingItem('row-root-expr', '@acme/plugin-a', 'maxBytes', 1),
  ];
  const result = api.projectPluginRows({ items, policy, target });
  assert.deepEqual(result.rows.find((row) => row.id === rowId).disabled, { __jsExpr: 'ctx.check()' });
  assert.deepEqual(result.rows.find((row) => row.id === 'row-root-expr').config, { __jsExpr: 'ctx.root()' });
  assert.deepEqual(result.refused.map((entry) => entry.reason).sort(), [
    'config-root-expression',
    'target-expression',
  ]);
});

/* P1.3 managed disabled rows and projection-side self/protected exclusion */

test('managed disabled rows keep their portable config even when absent from rowOrder', async (t) => {
  const profile = await makeProfile(t);
  const first = 'row-first';
  const second = 'row-second';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-agent-instructions', { patchId: first })],
    bundleOrder: ['@deepseek-ai/dsh-agent-instructions'],
    rowOrder: [first],
    rows: [
      { id: first, entryId: 'loader-first', name: '@deepseek-ai/dsh-agent-instructions', disabled: false },
      { id: second, entryId: 'loader-second', name: '@deepseek-ai/dsh-agent-instructions', disabled: true },
    ],
  });
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [{
      id: second,
      name: '@deepseek-ai/dsh-agent-instructions',
      disabled: true,
      config: { maxBytes: 0 },
    }],
  });

  assert.equal(configItem(snapshot, '@deepseek-ai/dsh-agent-instructions', 'maxBytes', second).value, 0);
  assert.deepEqual(byKey(snapshot.items, 'plugin-row:row-second#@deepseek-ai/dsh-agent-instructions').value, {
    name: '@deepseek-ai/dsh-agent-instructions',
    disabled: true,
  });
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-first']);
  assert.equal(snapshot.omissions.some((omission) => omission.reason === 'row-not-managed'), false);
});

test('projection refuses DSHSYNC itself and target-protected rows', () => {
  const selfItem = {
    key: 'plugin:@dshsync/plugin',
    kind: 'plugin',
    category: 'plugin',
    value: {
      name: '@dshsync/plugin',
      slot: '@dshsync/plugin',
      version: '1.0.0',
      source: { kind: 'registry', name: '@dshsync/plugin', version: '1.0.0' },
      contentFingerprint: FULL,
    },
  };
  const packages = api.projectPluginPackages({ items: [selfItem], target: { installed: [], localMappings: [] } });
  assert.equal(packages.actions.some((action) => action.action === 'install'), false);
  assert.equal(packages.actions[0].reason, 'self-package');
  assert.equal(packages.blocked, true);

  const rows = api.projectPluginRows({
    items: [
      { key: 'plugin-row:@dshsync/plugin#@dshsync/plugin', kind: 'setting', category: 'plugin', value: { name: '@dshsync/plugin', disabled: false } },
      settingItem('row-protected', '@acme/plugin-a', 'maxBytes', 1),
    ],
    policy: api.createPortablePolicy({
      pluginSchemas: { '@acme/plugin-a': { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } } },
    }),
    target: {
      rows: [{ id: 'row-protected', name: '@acme/plugin-a', disabled: false, config: { maxBytes: 7 } }],
      protectedRowIds: ['row-protected'],
    },
  });
  assert.equal(rows.rows.length, 1);
  assert.deepEqual(rows.rows[0].config, { maxBytes: 7 });
  assert.equal(rows.changes.every((change) => change.changed === false), true);
  assert.deepEqual(rows.refused.map((entry) => entry.reason).sort(), [
    'protected-row',
    'self-package',
  ]);
});

/* P1.4 exact source agreement and syntax */

test('source validation rejects name/alias inconsistencies and non-canonical versions or short commits', () => {
  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'registry', name: '@acme/other', version: '1.0.0' },
    contentFingerprint: FULL,
    alias: '@acme/p',
  }).reason, 'source-name-mismatch');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'registry', name: '@acme/p', version: '1.0.0', alias: '@acme/wrong' },
    contentFingerprint: FULL,
    alias: '@acme/plugin-alias',
  }).reason, 'source-alias-mismatch');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '01.2.3-01',
    source: { kind: 'registry', name: '@acme/p', version: '01.2.3-01' },
    contentFingerprint: FULL,
  }).reason, 'mutable-version');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'https://forge.example.com/a/p.git', commit: 'a'.repeat(41) },
    contentFingerprint: FULL,
  }).reason, 'mutable-source');
});

test('package projection requires exact source agreement and a verified local mapping', () => {
  const gitItem = {
    key: 'plugin:@acme/p',
    kind: 'plugin',
    category: 'plugin',
    value: {
      name: '@acme/p',
      slot: '@acme/p',
      version: '1.0.0',
      source: { kind: 'git', url: 'https://forge.example.com/a/p.git', commit: GIT_COMMIT },
      contentFingerprint: FULL,
    },
  };
  const registryInstalled = {
    name: '@acme/p',
    slot: '@acme/p',
    version: '1.0.0',
    contentFingerprint: FULL,
    source: { kind: 'registry', name: '@acme/p', version: '1.0.0' },
  };
  const gitProjection = api.projectPluginPackages({
    items: [gitItem],
    target: { installed: [registryInstalled], localMappings: [] },
  });
  assert.equal(gitProjection.actions[0].action, 'install');

  const localItem = {
    key: 'plugin:@acme/local',
    kind: 'plugin',
    category: 'plugin',
    value: {
      name: '@acme/local',
      slot: '@acme/local',
      version: '1.0.0',
      source: { kind: 'local' },
      contentFingerprint: FULL,
    },
  };
  const localProjection = api.projectPluginPackages({
    items: [localItem],
    target: {
      installed: [{ name: '@acme/local', slot: '@acme/local', version: '1.0.0', contentFingerprint: FULL }],
      localMappings: [],
    },
  });
  assert.equal(localProjection.actions[0].action, 'blocked');
  assert.equal(localProjection.actions[0].reason, 'local-mapping-missing');
});

/* P2.1 decoded classification, provider dictionary semantics */

test('projection classifies decoded segments and applies dictionary provider routes including numeric keys', () => {
  const literalEncoded = api.createPortablePolicy({
    pluginSchemas: {
      '@acme/plugin-a': {
        fields: { providers: { 'team%2Ecloud': { displayName: { portability: 'portable', type: 'string' } } } },
      },
    },
  });
  const encodedItem = {
    key: 'plugin-config:row-a#@acme/plugin-a#providers.team%2Ecloud.displayName',
    kind: 'setting',
    category: 'plugin',
    value: 'x',
  };
  const target = {
    rows: [{ id: 'row-a', name: '@acme/plugin-a', config: { providers: { 'team.cloud': { displayName: 'old' }, 123: { displayName: 'old numeric' } } } }],
  };
  const literalResult = api.projectPluginRows({ items: [encodedItem], policy: literalEncoded, target });
  assert.deepEqual(literalResult.rows[0].config.providers['team.cloud'], { displayName: 'old' });
  assert.equal(literalResult.refused[0].reason, 'nonportable-field');

  const decodedPolicy = api.createPortablePolicy({
    pluginSchemas: {
      '@acme/plugin-a': {
        fields: { providers: { 'team.cloud': { displayName: { portability: 'portable', type: 'string' } } } },
      },
    },
  });
  const decodedResult = api.projectPluginRows({ items: [encodedItem], policy: decodedPolicy, target });
  assert.equal(decodedResult.rows[0].config.providers['team.cloud'].displayName, 'x');

  const numericItem = {
    key: 'plugin-config:row-a#@acme/plugin-a#providers.123.displayName',
    kind: 'setting',
    category: 'plugin',
    value: 'numeric',
  };
  const numericPolicy = api.createPortablePolicy({
    pluginSchemas: {
      '@acme/plugin-a': {
        fields: { providers: { '*': { displayName: { portability: 'portable', type: 'string', minLength: 1 } } } },
      },
    },
  });
  const numericResult = api.projectPluginRows({ items: [numericItem], policy: numericPolicy, target });
  assert.equal(numericResult.rows[0].config.providers['123'].displayName, 'numeric');
  assert.equal(Array.isArray(numericResult.rows[0].config.providers), false);
});

test('default provider labels are nonempty, require a known route, and protected keys are refused at capture', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-provider';
  const inventory = trustedInventory({
    plugins: [pluginRecord('@deepseek-ai/dsh-llm-pi-ai', { patchId: rowId })],
    bundleOrder: ['@deepseek-ai/dsh-llm-pi-ai'],
    rowOrder: [rowId],
    rows: [{ id: rowId, entryId: 'loader-provider', name: '@deepseek-ai/dsh-llm-pi-ai', disabled: false }],
  });
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [{
      id: rowId,
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: {
        providers: {
          good: { displayName: '' },
          constructor: { displayName: 'bad' },
        },
      },
    }],
  });
  assert.equal(snapshot.items.some((item) => item.key.includes('providers.good.displayName')), false);
  assert.equal(snapshot.items.some((item) => item.key.includes('constructor')), false);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'invalid-value'));
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'protected-field'));

  const unknownRoute = api.projectPluginRows({
    items: [settingItem(rowId, '@deepseek-ai/dsh-llm-pi-ai', 'providers.newroute.displayName', 'Label')],
    policy: api.createPortablePolicy(),
    target: { rows: [{ id: rowId, name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: {} } }] },
  });
  assert.equal(unknownRoute.refused[0].reason, 'unknown-provider-route');
  assert.deepEqual(unknownRoute.rows[0].config.providers, {});

  const recognized = api.projectPluginRows({
    items: [settingItem(rowId, '@deepseek-ai/dsh-llm-pi-ai', 'providers.newroute.displayName', 'Label')],
    policy: api.createPortablePolicy(),
    target: {
      rows: [{ id: rowId, name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: {} } }],
      providerRoutes: ['newroute'],
    },
  });
  assert.equal(recognized.rows[0].config.providers.newroute.displayName, 'Label');
});

/* P2.2 archive directory prefixes, manifest mode, sort */

test('archive rejects case-equivalent directory spellings and a non-0644 manifest', async (t) => {
  const body = Buffer.from('x\n');
  const digest = api.sha256Digest(body);
  const mk = (path) => {
    const value = { root: 'dsh-home', path, mode: 0o644, contentDigest: digest };
    return fileItem({
      category: 'skill',
      root: 'dsh-home',
      path,
      mode: 0o644,
      contentDigest: digest,
      fingerprint: api.itemFingerprint('file', value),
    });
  };
  const items = [mk('Bundle/SKILL.md'), mk('Bundle/Guide/a.md'), mk('Bundle/guide/b.md')];
  assert.throws(
    () => api.snapshotEntries(snapshotWith(items, new Map([[digest, body]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'PATH_COLLISION',
  );

  const valid = mk('Bundle/SKILL.md');
  const entries = api.snapshotEntries(snapshotWith([valid], new Map([[digest, body]])));
  const executableManifest = entries.map((entry) => (
    entry.path === 'snapshot.json' ? { ...entry, mode: 0o755 } : entry
  ));
  await assert.rejects(
    () => api.snapshotFromEntries(executableManifest),
    (error) => error instanceof api.SnapshotError && error.code === 'MODE_MISMATCH',
  );
  assert.deepEqual(entries.map((entry) => entry.path), [
    'snapshot.json',
    'files/skill/dsh-home/Bundle/SKILL.md',
  ]);
});
