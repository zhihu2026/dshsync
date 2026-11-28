import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createPortablePolicy,
  itemFingerprint,
  SnapshotError,
  planSnapshotFiles,
  projectPluginConfigs,
  projectPluginPackages,
  projectPluginRows,
  sha256Digest,
} from '../../src/snapshot/index.mjs';
import {
  CANARY,
  fileItem,
  jsonText,
  makeProfile,
  makeTemp,
  pluginItem,
  rowItem,
  settingItem,
  writeBytes,
  writeText,
} from './helpers.mjs';

function fullDigest(label) {
  return `sha256:${Buffer.from(label).toString('hex').padEnd(64, '0').slice(0, 64)}`;
}

const CONFIG_POLICY = createPortablePolicy({
  pluginSchemas: {
    '@acme/plugin-a': {
      fields: {
        mode: { portability: 'portable', type: 'string' },
        endpoint: { portability: 'portable', type: 'url' },
        featureFlags: { '*': { portability: 'portable', type: 'boolean' } },
      },
    },
  },
});

test('target-side config merge keeps unrelated fields and rows untouched', () => {
  const items = [
    settingItem('row-a', '@acme/plugin-a', 'mode', 'fast'),
    settingItem('row-a', '@acme/plugin-a', 'endpoint', 'https://new.example.com/v1'),
    settingItem('row-a', '@acme/plugin-a', 'featureFlags.gamma', true),
  ];
  const target = {
    rows: [
      {
        id: 'row-a',
        name: '@acme/plugin-a',
        disabled: false,
        privateRow: 'keep-row',
        config: {
          mode: 'old',
          endpoint: 'https://old.example.com/v1',
          localOnly: 'keep-me',
          apiKey: CANARY.apiKey,
          requestHeaders: { Cookie: CANARY.header },
          featureFlags: { alpha: true },
        },
      },
      {
        id: 'row-other',
        name: '@other/plugin',
        disabled: true,
        privateRow: 'other-private',
        config: { localOnly: 'untouched' },
      },
    ],
  };

  const result = projectPluginRows({ items, policy: CONFIG_POLICY, target });
  const merged = result.rows.find((row) => row.id === 'row-a');
  assert.deepEqual(merged.config, {
    mode: 'fast',
    endpoint: 'https://new.example.com/v1',
    localOnly: 'keep-me',
    apiKey: CANARY.apiKey,
    requestHeaders: { Cookie: CANARY.header },
    featureFlags: { alpha: true, gamma: true },
  });
  assert.equal(merged.privateRow, 'keep-row');
  assert.equal(merged.disabled, false);
  assert.deepEqual(result.changes.find((change) => change.id === 'row-a'), {
    id: 'row-a', changed: true, patch: 'update',
  });

  const other = result.rows.find((row) => row.id === 'row-other');
  assert.deepEqual(other, {
    id: 'row-other',
    name: '@other/plugin',
    disabled: true,
    privateRow: 'other-private',
    config: { localOnly: 'untouched' },
  });
  assert.deepEqual(result.changes.find((change) => change.id === 'row-other'), {
    id: 'row-other', changed: false, patch: 'keep',
  });

  assert.equal(result.blocked, false);
  assert.equal(result.applied.length, 3);
  assert.equal(result.applied.find((entry) => entry.field === 'mode').previous, 'old');
});

test('two instances of one plugin stay independent through row ids', () => {
  const target = {
    rows: [
      { id: 'row-one', name: '@acme/plugin-a', disabled: false, config: { mode: 'one', private: 'first' } },
      { id: 'row-two', name: '@acme/plugin-a', disabled: false, config: { mode: 'two', private: 'second' } },
    ],
  };
  const items = [settingItem('row-two', '@acme/plugin-a', 'mode', 'changed')];
  const result = projectPluginRows({ items, policy: CONFIG_POLICY, target });

  assert.deepEqual(result.rows[0].config, { mode: 'one', private: 'first' });
  assert.equal(result.rows[1].config.mode, 'changed');
  assert.equal(result.rows[1].config.private, 'second');
  assert.equal(result.applied[0].rowId, 'row-two');
});

test('portable row enablement updates disabled without touching private row fields', () => {
  const target = {
    rows: [
      { id: 'row-a', name: '@acme/plugin-a', disabled: false, privateRow: 'keep', config: { mode: 'fast' } },
      { id: 'row-other', name: '@other/plugin', disabled: true, privateRow: 'other', config: {} },
    ],
  };
  const items = [rowItem('row-a', '@acme/plugin-a', true), rowItem('row-other', '@other/plugin', false)];
  const result = projectPluginRows({ items, policy: CONFIG_POLICY, target });

  const rowA = result.rows.find((row) => row.id === 'row-a');
  assert.equal(rowA.disabled, true);
  assert.equal(rowA.privateRow, 'keep');
  assert.deepEqual(rowA.config, { mode: 'fast' });
  const other = result.rows.find((row) => row.id === 'row-other');
  assert.equal(other.disabled, false);
  assert.equal(other.privateRow, 'other');
  assert.equal(result.blocked, false);
  assert.equal(result.applied.length, 2);
});

test('projection refuses non-portable fields from a corrupted snapshot and leaves target values intact', () => {
  const items = [
    settingItem('row-a', '@acme/plugin-a', 'apiKey', CANARY.apiKey),
    settingItem('row-a', '@acme/plugin-a', 'unknownField', 'evil'),
    settingItem('row-a', '@acme/plugin-a', 'mode', { __jsExpr: 'process.env.EVIL' }),
    rowItem('row-a', '@acme/plugin-a', 'not-a-boolean'),
  ];
  const target = {
    rows: [{ id: 'row-a', name: '@acme/plugin-a', disabled: false, config: { apiKey: 'target-local-key', mode: 'safe' } }],
  };

  const result = projectPluginConfigs({ items, policy: CONFIG_POLICY, target });
  assert.equal(result.blocked, true);
  assert.equal(result.refused.length, 4);
  assert.deepEqual(result.refused.map((entry) => entry.reason).sort(), [
    'dynamic-value',
    'invalid-enablement',
    'nonportable-field',
    'nonportable-field',
  ]);
  const row = result.rows.find((entry) => entry.id === 'row-a');
  assert.deepEqual(row.config, { apiKey: 'target-local-key', mode: 'safe' });
  assert.equal(row.disabled, false);
  assert.deepEqual(result.changes.find((change) => change.id === 'row-a'), {
    id: 'row-a', changed: false, patch: 'keep',
  });
  assert.equal(jsonText(result).includes(CANARY.apiKey), false);
});

test('creates a new target row only from portable fields', () => {
  const items = [
    settingItem('row-new', '@acme/plugin-a', 'mode', 'fast'),
    settingItem('row-new', '@acme/plugin-a', 'featureFlags.alpha', false),
    rowItem('row-new', '@acme/plugin-a', false),
  ];
  const result = projectPluginRows({ items, policy: CONFIG_POLICY, target: { rows: [] } });
  assert.equal(result.blocked, false);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].id, 'row-new');
  assert.equal(result.rows[0].name, '@acme/plugin-a');
  assert.deepEqual(result.rows[0].config, { mode: 'fast', featureFlags: { alpha: false } });
  assert.equal(result.rows[0].disabled, false);
  assert.deepEqual(result.changes, [{ id: 'row-new', changed: true, patch: 'create' }]);
});

test('plugin package projection keeps matching local mappings and blocks mismatches', () => {
  const registry = pluginItem('@acme/registry', {
    name: '@acme/registry',
    version: '1.2.3',
    source: { kind: 'registry', name: '@acme/registry', version: '1.2.3' },
    contentFingerprint: fullDigest('registry-content'),
  });
  const local = pluginItem('@acme/local', {
    name: '@acme/local',
    version: '2.0.0',
    source: { kind: 'local' },
    contentFingerprint: fullDigest('local-content'),
  });
  const mismatch = pluginItem('@acme/mismatch', {
    name: '@acme/mismatch',
    version: '3.0.0',
    source: { kind: 'registry', name: '@acme/mismatch', version: '3.0.0' },
    contentFingerprint: fullDigest('expected'),
  });
  const mutable = pluginItem('@acme/mutable', {
    name: '@acme/mutable',
    version: '1.0.0',
    source: { kind: 'local' },
    contentFingerprint: fullDigest('mutable'),
  });

  const target = {
    installed: [
      {
        name: '@acme/registry',
        version: '1.2.3',
        contentFingerprint: fullDigest('registry-content'),
        source: { kind: 'registry', name: '@acme/registry', version: '1.2.3' },
      },
      { name: '@acme/mutable', version: '1.0.0', contentFingerprint: fullDigest('other') },
    ],
    localMappings: [
      { name: '@acme/local', version: '2.0.0', contentFingerprint: fullDigest('local-content') },
      { name: '@acme/mismatch', version: '3.0.0', contentFingerprint: fullDigest('different-local') },
    ],
  };

  const result = projectPluginPackages({ items: [registry, local, mismatch, mutable], target });
  assert.deepEqual(result.actions.map((entry) => [entry.name, entry.action]), [
    ['@acme/local', 'keep-local'],
    ['@acme/mismatch', 'blocked'],
    ['@acme/mutable', 'blocked'],
    ['@acme/registry', 'keep'],
  ]);
  assert.equal(result.actions.find((entry) => entry.name === '@acme/mismatch').reason, 'local-mapping-mismatch');
  assert.equal(result.actions.find((entry) => entry.name === '@acme/mutable').reason, 'local-mapping-missing');
  assert.equal(result.blocked, true);
});

test('installs exact registry and pinned sources with staged content verification', () => {
  const items = [
    pluginItem('@acme/registry', {
      name: '@acme/registry',
      version: '4.5.6',
      source: { kind: 'registry', name: '@acme/registry', version: '4.5.6' },
      contentFingerprint: fullDigest('r'),
    }),
    pluginItem('@acme/git', {
      name: '@acme/git',
      version: '1.0.0',
      source: { kind: 'git', url: 'https://example.com/acme/git.git', commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' },
      contentFingerprint: fullDigest('g'),
    }),
    pluginItem('@acme/tarball', {
      name: '@acme/tarball',
      version: '2.0.0',
      source: {
        kind: 'tarball',
        url: 'https://registry.example.com/tarball.tgz',
        requiresContentVerification: true,
      },
      contentFingerprint: fullDigest('t'),
    }),
    pluginItem('@acme/tarball-unverified', {
      name: '@acme/tarball-unverified',
      version: '1.0.0',
      source: { kind: 'tarball', url: 'https://registry.example.com/unverified.tgz' },
      contentFingerprint: fullDigest('u'),
    }),
    pluginItem('@acme/local', {
      name: '@acme/local',
      version: '2.0.0',
      source: { kind: 'local' },
      contentFingerprint: fullDigest('l'),
    }),
  ];
  const result = projectPluginPackages({ items, target: { installed: [], localMappings: [] } });

  const registry = result.actions.find((entry) => entry.name === '@acme/registry');
  assert.equal(registry.action, 'install');
  assert.equal(registry.version, '4.5.6');
  assert.equal(registry.verifyStagedContent, true);
  assert.equal(registry.contentFingerprint, fullDigest('r'));
  assert.deepEqual(registry.source, { kind: 'registry', name: '@acme/registry', version: '4.5.6' });
  const git = result.actions.find((entry) => entry.name === '@acme/git');
  assert.equal(git.action, 'install');
  assert.equal(git.source.kind, 'git');
  const tarball = result.actions.find((entry) => entry.name === '@acme/tarball');
  assert.equal(tarball.action, 'install');
  assert.equal(tarball.verifyStagedContent, true);
  const unverified = result.actions.find((entry) => entry.name === '@acme/tarball-unverified');
  assert.equal(unverified.action, 'blocked');
  assert.equal(unverified.reason, 'unverified-source');
  const local = result.actions.find((entry) => entry.name === '@acme/local');
  assert.equal(local.action, 'blocked');
  assert.equal(local.reason, 'local-mapping-missing');
  assert.equal(jsonText(result).includes('file:../'), false);
});

test('file projection writes only inside approved roots, preserves modes and leaves unrelated files', async (t) => {
  const home = await makeProfile(t);
  const outside = await makeTemp(t, 'outside');
  await writeText(join(outside, 'SKILL.md'), CANARY.outsideLink);
  const blobs = new Map();
  const items = [];

  function add(category, root, path, bytes, mode) {
    const buffer = Buffer.from(bytes);
    const contentDigest = sha256Digest(buffer);
    const value = { root, path, mode, contentDigest };
    const fingerprint = itemFingerprint('file', value);
    blobs.set(contentDigest, buffer);
    items.push(fileItem({ category, root, path, fingerprint, contentDigest, mode }));
    return fingerprint;
  }

  add('instruction', 'dsh-home', 'AGENTS.md', 'new dsh rule\n', 0o644);
  add('skill', 'dsh-home', 'alpha/SKILL.md', 'new skill body\n', 0o644);
  add('skill', 'dsh-home', 'alpha/run.sh', '#!/bin/sh\necho new\n', 0o755);
  add('skill', 'agents-home', 'beta/SKILL.md', 'must not overwrite a link\n', 0o644);
  add('skill', 'dsh-home', 'gamma/SKILL.md', 'gamma skill\n', 0o644);
  add('skill', 'dsh-home', 'gamma/new.txt', 'blocked by parent link\n', 0o644);
  add('skill', 'dsh-home', 'foo.md', 'first\n', 0o644);

  await writeText(join(home.dshHome, 'AGENTS.md'), 'old root rule\n');
  await writeText(join(home.dshHome, 'skills', 'alpha', 'notes.txt'), 'unrelated\n');
  await writeText(join(home.dshHome, 'skills', 'alpha', 'SKILL.md'), 'old skill\n');
  await mkdir(join(home.agentsHome, 'skills', 'beta'), { recursive: true });
  await symlink(join(outside, 'SKILL.md'), join(home.agentsHome, 'skills', 'beta', 'SKILL.md'));
  await symlink(outside, join(home.dshHome, 'skills', 'gamma'));

  const snapshot = {
    items,
    blobs,
    source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'darwin', profile: 'desktop' },
  };
  const roots = { 'dsh-home': home.dshHome, 'agents-home': home.agentsHome };
  const policy = createPortablePolicy();

  const plan = planSnapshotFiles({ snapshot, roots, policy });
  assert.equal(plan.writes.length, 4);
  assert.equal(plan.writes.find((write) => write.path === 'alpha/run.sh').mode, 0o755);
  assert.deepEqual(plan.omissions.map((omission) => omission.reason).sort(), [
    'destination-symlink',
    'destination-symlink',
    'destination-symlink',
  ]);
  assert.equal(plan.writes.length, 4);

  assert.equal(await readFile(join(home.dshHome, 'AGENTS.md'), 'utf8'), 'old root rule\n');
  assert.equal(await readFile(join(home.dshHome, 'skills', 'alpha', 'notes.txt'), 'utf8'), 'unrelated\n');
  assert.equal(await readFile(join(home.dshHome, 'skills', 'alpha', 'SKILL.md'), 'utf8'), 'old skill\n');
  assert.equal(await readFile(join(outside, 'SKILL.md'), 'utf8'), CANARY.outsideLink);
  assert.equal((await lstat(join(home.agentsHome, 'skills', 'beta', 'SKILL.md'))).isSymbolicLink(), true);
  assert.equal(jsonText(plan).includes(home.home), false);
});

test('file planning reports missing blobs without blocking valid files and rejects structural invalid items', async (t) => {
  const home = await makeProfile(t);
  const blobs = new Map();
  const contentDigest = sha256Digest(Buffer.from('ok\n'));
  const value = { root: 'dsh-home', path: 'ok.md', mode: 0o644, contentDigest };
  blobs.set(contentDigest, Buffer.from('ok\n'));
  const good = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: 'ok.md',
    fingerprint: itemFingerprint('file', value),
    contentDigest,
    mode: 0o644,
  });
  const missingDigest = `sha256:${'0'.repeat(64)}`;
  const missingValue = { root: 'dsh-home', path: 'missing.md', mode: 0o644, contentDigest: missingDigest };
  const missing = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: 'missing.md',
    fingerprint: itemFingerprint('file', missingValue),
    contentDigest: missingDigest,
    mode: 0o644,
  });

  const plan = planSnapshotFiles({
    snapshot: { items: [good, missing], blobs },
    roots: { 'dsh-home': home.dshHome, 'agents-home': home.agentsHome },
    policy: createPortablePolicy(),
  });
  assert.equal(plan.writes.length, 1);
  assert.deepEqual(plan.omissions.map((omission) => omission.reason), ['missing-blob']);

  const badRootValue = { root: 'unknown-home', path: 'x.md', mode: 0o644, contentDigest };
  const badRoot = fileItem({
    category: 'skill',
    root: 'unknown-home',
    path: 'x.md',
    fingerprint: itemFingerprint('file', badRootValue),
    contentDigest,
    mode: 0o644,
  });
  assert.throws(
    () => planSnapshotFiles({
      snapshot: { items: [badRoot], blobs },
      roots: { 'dsh-home': home.dshHome, 'agents-home': home.agentsHome },
    }),
    (error) => error instanceof SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );

  const unsafeValue = { root: 'dsh-home', path: '../escape.md', mode: 0o644, contentDigest };
  const unsafe = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: '../escape.md',
    fingerprint: itemFingerprint('file', unsafeValue),
    contentDigest,
    mode: 0o644,
  });
  assert.throws(
    () => planSnapshotFiles({
      snapshot: { items: [unsafe], blobs },
      roots: { 'dsh-home': home.dshHome, 'agents-home': home.agentsHome },
    }),
    (error) => error instanceof SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );
});
