import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import {
  CANARY,
  byKey,
  configItem,
  fileItem,
  installPackage,
  jsonText,
  makeProfile,
  makeTemp,
  rowItem,
  settingItem,
  snapshotWith,
  writeBytes,
  writeText,
} from './helpers.mjs';

const GIT_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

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

const REVIEW_FULL = `sha256:${'e'.repeat(64)}`;

async function capture(profile, extra = {}) {
  return api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    ...extra,
  });
}

/* P1.1 — typed default rc.5 provider fields, safe values, leaf-only merge */

test('default rc.5 provider schema captures only typed safe leaves and drops auth-bearing URLs and object subtrees', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-provider';
  const inventory = {
    dshVersion: '0.2.2-rc.5',
    plugins: [{
      name: '@deepseek-ai/dsh-llm-pi-ai',
      version: '0.2.2-rc.5',
      source: { kind: 'registry', name: '@deepseek-ai/dsh-llm-pi-ai', version: '0.2.2-rc.5' },
      enabled: true,
      entryId: 'loader-provider',
      patchId: rowId,
      contentFingerprint: REVIEW_FULL,
    }],
    bundleOrder: ['@deepseek-ai/dsh-llm-pi-ai'],
    rowOrder: [rowId],
    rows: [{ id: rowId, entryId: 'loader-provider', name: '@deepseek-ai/dsh-llm-pi-ai', disabled: false }],
  };
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [{
      id: rowId,
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: {
        providers: {
          good: {
            displayName: 'Good Route',
            baseURL: 'https://gw.example.com/v1',
          },
          bad: {
            displayName: 'Bad Route',
            baseURL: `https://gw.example.com/v1?api_key=${CANARY.apiKey}`,
          },
          private: {
            displayName: 'Private Route',
            compat: { supportsStore: true, privateChild: CANARY.apiKey },
            models: [{ id: 'm', apiKey: CANARY.apiKey }],
          },
        },
      },
    }],
  });

  assert.equal(configItem(snapshot, '@deepseek-ai/dsh-llm-pi-ai', 'providers.good.displayName', rowId).value, 'Good Route');
  assert.equal(snapshot.items.some((item) => item.key.endsWith('providers.good.baseURL')), false);
  assert.equal(
    configItem(snapshot, '@deepseek-ai/dsh-llm-pi-ai', 'providers.private.displayName').value,
    'Private Route',
  );
  assert.equal(snapshot.items.some((item) => item.key.endsWith('providers.bad.baseURL')), false);
  assert.equal(snapshot.items.some((item) => item.key.includes('compat')), false);
  assert.equal(snapshot.items.some((item) => item.key.includes('models')), false);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'providers.bad.baseURL' && omission.reason === 'device-local-field'
  )));
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'providers.private.compat' && omission.reason === 'unknown-field'
  )));
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'providers.private.models' && omission.reason === 'unknown-field'
  )));

  const hits = [];
  for (const entry of api.snapshotEntries(snapshot)) {
    if (Buffer.from(entry.data).toString('utf8').includes(CANARY.apiKey)) hits.push(entry.path);
  }
  assert.deepEqual(hits, []);
});

test('default rc.5 projection applies only typed leaves and retains private target compat children', () => {
  const target = {
    rows: [{
      id: 'row-provider',
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: {
        providers: {
          deepseek: {
            displayName: 'Old',
            baseURL: 'https://old.example.com/v1',
            compat: { supportsStore: true, privateChild: 'keep-private' },
            models: [{ id: 'old-model', private: 'keep-model' }],
          },
          openai: { displayName: 'Sibling', private: 'sibling' },
          bad: { baseURL: 'https://old.example.com/v1', private: 'keep-bad' },
        },
      },
    }],
  };
  const items = [
    settingItem('row-provider', '@deepseek-ai/dsh-llm-pi-ai', 'providers.deepseek.baseURL', 'https://new.example.com/v1'),
    settingItem('row-provider', '@deepseek-ai/dsh-llm-pi-ai', 'providers.deepseek.displayName', 'New'),
    settingItem('row-provider', '@deepseek-ai/dsh-llm-pi-ai', 'providers.deepseek.compat.supportsStore', false),
    settingItem('row-provider', '@deepseek-ai/dsh-llm-pi-ai', 'providers.deepseek.models', [{ id: 'evil' }]),
    settingItem(
      'row-provider',
      '@deepseek-ai/dsh-llm-pi-ai',
      'providers.bad.baseURL',
      `https://old.example.com/v1?api_key=${CANARY.apiKey}`,
    ),
  ];
  const result = api.projectPluginRows({ items, policy: api.createPortablePolicy(), target });

  const row = result.rows.find((entry) => entry.id === 'row-provider');
  assert.equal(row.config.providers.deepseek.baseURL, 'https://old.example.com/v1');
  assert.equal(row.config.providers.deepseek.displayName, 'New');
  assert.deepEqual(row.config.providers.deepseek.compat, { supportsStore: true, privateChild: 'keep-private' });
  assert.deepEqual(row.config.providers.deepseek.models, [{ id: 'old-model', private: 'keep-model' }]);
  assert.deepEqual(row.config.providers.openai, { displayName: 'Sibling', private: 'sibling' });
  assert.deepEqual(row.config.providers.bad, {
    baseURL: 'https://old.example.com/v1',
    private: 'keep-bad',
  });
  assert.deepEqual(result.refused.map((entry) => entry.reason).sort(), [
    'nonportable-field',
    'nonportable-field',
    'nonportable-field',
    'nonportable-field',
  ]);
  assert.equal(result.blocked, true);
});

test('default rc.5 skill-filesystem schema enforces leaf types and ranges', async (t) => {
  const profile = await makeProfile(t);
  const rowId = 'row-skill-fs';
  const inventory = {
    dshVersion: '0.2.2-rc.5',
    plugins: [{
      name: '@deepseek-ai/dsh-skill-filesystem',
      version: '0.2.2-rc.5',
      source: { kind: 'registry', name: '@deepseek-ai/dsh-skill-filesystem', version: '0.2.2-rc.5' },
      enabled: true,
      entryId: 'loader-skill-fs',
      patchId: rowId,
      contentFingerprint: REVIEW_FULL,
    }],
    bundleOrder: ['@deepseek-ai/dsh-skill-filesystem'],
    rowOrder: [rowId],
    rows: [{ id: rowId, entryId: 'loader-skill-fs', name: '@deepseek-ai/dsh-skill-filesystem', disabled: false }],
  };
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [{
      id: rowId,
      name: '@deepseek-ai/dsh-skill-filesystem',
      config: {
        watch: true,
        watchMaxProjects: 999999,
        includeDefaultRoots: 'yes',
        customSkillDirs: ['/Users/canary/private'],
        bundledSkillDir: { __jsExpr: 'resolveBundledSkillDirectory()' },
        watchUsePolling: { __jsExpr: 'readPollingPreference()' },
      },
    }],
  });

  assert.equal(configItem(snapshot, '@deepseek-ai/dsh-skill-filesystem', 'watch', rowId).value, true);
  assert.equal(snapshot.items.some((item) => item.key.endsWith('watchMaxProjects')), false);
  assert.equal(snapshot.items.some((item) => item.key.endsWith('includeDefaultRoots')), false);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'watchMaxProjects' && omission.reason === 'invalid-value'
  )));
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'includeDefaultRoots' && omission.reason === 'invalid-value'
  )));
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'customSkillDirs' && omission.reason === 'device-local-field'
  )));
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'bundledSkillDir' && omission.reason === 'device-local-field' && omission.subject === 'none'
  )));
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'watchUsePolling' && omission.reason === 'dynamic-value' && omission.subject === 'config'
  )));
  assert.equal(snapshot.items.some((item) => item.key.endsWith('#bundledSkillDir')), false);
});

/* P1.2 — trusted inventory, persisted ids, split bundle/row order, self exclusion */

test('trusted Desktop inventory yields separate bundle/row order with persisted patch ids', async (t) => {
  const profile = await makeProfile(t);
  await installPackage(profile.profileDir, '@acme/plugin-a', { version: '1.0.0' });
  const inventory = trustedInventory({
    plugins: [{
      name: '@acme/plugin-a',
      version: '1.0.0',
      source: { kind: 'registry', name: '@acme/plugin-a', version: '1.0.0' },
      enabled: true,
      entryId: 'loader-plugina',
      patchId: 'row-a',
    }],
    bundleOrder: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@acme/plugin-a'],
    rowOrder: ['row-a'],
    rows: [{ id: 'row-a', entryId: 'loader-plugina', name: '@acme/plugin-a', disabled: false }],
  });

  const snapshot = await capture(profile, { inventory });

  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@acme/plugin-a',
  ]);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-a']);
  assert.equal(byKey(snapshot.items, 'order:enabled-plugins'), undefined);
  const plugin = byKey(snapshot.items, 'plugin:@acme/plugin-a');
  assert.equal(plugin.value.version, '1.0.0');
  assert.deepEqual(plugin.value.source, {
    kind: 'registry',
    name: '@acme/plugin-a',
    version: '1.0.0',
  });
  assert.match(plugin.value.contentFingerprint, /^sha256:/);
  assert.deepEqual(byKey(snapshot.items, 'plugin-row:row-a#@acme/plugin-a').value, {
    name: '@acme/plugin-a',
    disabled: false,
  });
  assert.equal(jsonText(snapshot.items).includes('loader-plugina'), false);
});

test('DSHSYNC self package, row and config are excluded while built-ins are not synced', async (t) => {
  const profile = await makeProfile(t);
  await installPackage(profile.profileDir, '@acme/plugin-a', { version: '1.0.0' });
  const inventory = trustedInventory({
    plugins: [
      {
        name: '@acme/plugin-a',
        version: '1.0.0',
        source: { kind: 'registry', name: '@acme/plugin-a', version: '1.0.0' },
        enabled: true,
        entryId: 'loader-plugina',
        patchId: 'row-a',
      },
      {
        name: '@dshsync/plugin',
        version: '0.1.0',
        source: { kind: 'registry', name: '@dshsync/plugin', version: '0.1.0' },
        enabled: true,
        entryId: 'loader-self',
        patchId: 'row-self',
      },
      {
        name: '@deepseek-ai/dsh-base',
        version: '0.2.2-rc.5',
        source: { kind: 'built-in' },
        enabled: true,
        entryId: 'loader-base',
        patchId: 'row-base',
      },
    ],
    bundleOrder: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@acme/plugin-a', '@dshsync/plugin'],
    rowOrder: ['row-base', 'row-a', 'row-self'],
    rows: [
      { id: 'row-a', entryId: 'loader-plugina', name: '@acme/plugin-a', disabled: false },
      { id: 'row-self', entryId: 'loader-self', name: '@dshsync/plugin', disabled: false },
      { id: 'row-base', entryId: 'loader-base', name: '@deepseek-ai/dsh-base', disabled: false },
    ],
  });
  const snapshot = await capture(profile, {
    inventory,
    pluginConfigs: [
      { id: 'row-self', name: '@dshsync/plugin', config: { mode: 'never' }, disabled: false },
      { id: 'row-a', name: '@acme/plugin-a', config: {} },
    ],
  });

  assert.equal(snapshot.items.some((item) => item.key.includes('@dshsync/plugin')), false);
  assert.equal(snapshot.items.some((item) => item.key.includes('@deepseek-ai/dsh-base')), false);
  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@acme/plugin-a',
  ]);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-a']);
});

test('rowOrder alone identifies managed out-of-tree rows for row order and enablement', async (t) => {
  const profile = await makeProfile(t);
  const snapshot = await capture(profile, {
    inventory: {
      dshVersion: '0.2.2-rc.5',
      plugins: [],
      bundleOrder: [],
      rowOrder: ['row-a'],
      rows: [{ id: 'row-a', entryId: 'loader-a', name: '@acme/plugin-a', disabled: false }],
    },
    pluginConfigs: [{ id: 'row-a', name: '@acme/plugin-a', config: {} }],
  });
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-a']);
  assert.deepEqual(byKey(snapshot.items, 'plugin-row:row-a#@acme/plugin-a').value, {
    name: '@acme/plugin-a',
    disabled: false,
  });
  assert.equal(byKey(snapshot.items, 'plugin:@acme/plugin-a'), undefined);
});

test('a managed row without a persisted patch id is omitted from row order instead of using the Loader entry id', async (t) => {
  const profile = await makeProfile(t);
  await installPackage(profile.profileDir, '@acme/plugin-a', { version: '1.0.0' });
  const inventory = trustedInventory({
    plugins: [{
      name: '@acme/plugin-a',
      version: '1.0.0',
      source: { kind: 'registry', name: '@acme/plugin-a', version: '1.0.0' },
      enabled: true,
      entryId: 'loader-only',
    }],
    bundleOrder: ['@acme/plugin-a'],
    rowOrder: [],
    rows: [],
  });
  const snapshot = await capture(profile, { inventory });

  assert.equal(byKey(snapshot.items, 'plugin:@acme/plugin-a').value.version, '1.0.0');
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, []);
  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-row:')), false);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.scope === '@acme/plugin-a' && omission.reason === 'row-id-unresolved'
  )));
  assert.equal(jsonText(snapshot.items).includes('loader-only'), false);
});

/* P1.3 — approved canonical source roots and source/logical credential exclusions */

test('approved Magpie library links are captured, unapproved links are omitted, and credential paths stay excluded', async (t) => {
  const home = await makeProfile(t);
  const library = await makeTemp(t, 'library');
  const skill = join(library, 'skill-a');
  await writeText(join(skill, 'SKILL.md'), '---\nname: skill-a\n---\nbody\n');
  await writeBytes(join(skill, 'assets', 'data.bin'), Buffer.from([1, 2, 3]));
  await writeText(join(skill, '.env'), CANARY.credentialFile);
  const secretSkill = join(library, 'credentials', 'skill-b');
  await writeText(join(secretSkill, 'SKILL.md'), 'secret body\n');
  const skillsRoot = join(home.dshHome, 'skills');
  await mkdir(skillsRoot, { recursive: true });
  await symlink(skill, join(skillsRoot, 'linked'));
  await symlink(secretSkill, join(skillsRoot, 'linked-secret'));

  const unapproved = await capture(home);
  assert.equal(unapproved.items.some((item) => item.key.includes('/linked/')), false);
  assert.ok(unapproved.omissions.some((omission) => omission.reason === 'symlink-outside-approved'));

  const approved = await capture(home, { approvedSourceRoots: [library] });
  const linked = approved.items.filter((item) => item.key.includes('/linked/'));
  assert.deepEqual(linked.map((item) => item.key).sort(), [
    'file:skill/dsh-home/linked/SKILL.md',
    'file:skill/dsh-home/linked/assets/data.bin',
  ]);
  assert.ok(approved.omissions.some((omission) => (
    omission.path === 'linked/.env' && omission.reason === 'credential-file'
  )));
  assert.equal(approved.items.some((item) => item.key.includes('linked-secret')), false);
  assert.ok(approved.omissions.some((omission) => (
    omission.path === 'linked-secret' && omission.reason === 'credential-ancestry'
  )));
  for (const entry of api.snapshotEntries(approved)) {
    if (Buffer.from(entry.data).toString('utf8').includes(CANARY.credentialFile)) {
      assert.fail(`credential leaked into ${entry.path}`);
    }
  }
});

test('a symlinked skills root requires explicit approval and is otherwise omitted', async (t) => {
  const home = await makeProfile(t);
  const library = await makeTemp(t, 'library-root');
  await writeText(join(library, 'skill-a', 'SKILL.md'), 'root body\n');
  await mkdir(home.dshHome, { recursive: true });
  await symlink(library, join(home.dshHome, 'skills'));

  const unapproved = await capture(home);
  assert.equal(unapproved.items.some((item) => item.category === 'skill'), false);
  assert.ok(unapproved.omissions.some((omission) => omission.reason === 'root-outside-approved'));

  const approved = await capture(home, { approvedSourceRoots: [library] });
  assert.ok(approved.items.some((item) => item.key === 'file:skill/dsh-home/skill-a/SKILL.md'));
});

/* P1.6 + P2.1 — archive/file layout, exact modes, entries, collisions, invalid capture paths */

function validInstructionItem(content, overrides = {}) {
  const buffer = Buffer.from(content);
  const value = {
    root: 'dsh-home',
    path: 'AGENTS.md',
    mode: 0o644,
    contentDigest: api.sha256Digest(buffer),
    ...overrides.value,
  };
  return {
    item: fileItem({
      category: 'instruction',
      root: value.root,
      path: value.path,
      mode: value.mode,
      contentDigest: value.contentDigest,
      fingerprint: api.itemFingerprint('file', value),
    }),
    digest: value.contentDigest,
    buffer,
  };
}

test('snapshotEntries rejects file items outside the exact instruction/skill layout', async () => {
  const blobs = new Map();
  const instruction = validInstructionItem('rule\n');
  blobs.set(instruction.digest, instruction.buffer);

  const wrongInstruction = validInstructionItem('rule\n', { value: { path: 'notes.md' } });
  blobs.set(wrongInstruction.digest, wrongInstruction.buffer);
  const wrongSnapshot = snapshotWith([wrongInstruction.item], blobs);
  assert.throws(
    () => api.snapshotEntries(wrongSnapshot),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );

  const skillBlob = Buffer.from('x\n');
  const skillDigest = api.sha256Digest(skillBlob);
  const skillValue = { root: 'dsh-home', path: 'private/notes.txt', mode: 0o644, contentDigest: skillDigest };
  const skillItem = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: 'private/notes.txt',
    mode: 0o644,
    contentDigest: skillDigest,
    fingerprint: api.itemFingerprint('file', skillValue),
  });
  const skillSnapshot = snapshotWith([skillItem], new Map([[skillDigest, skillBlob]]));
  assert.throws(
    () => api.snapshotEntries(skillSnapshot),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );

  const flatValue = { root: 'dsh-home', path: 'notes.txt', mode: 0o644, contentDigest: skillDigest };
  const flatItem = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: 'notes.txt',
    mode: 0o644,
    contentDigest: skillDigest,
    fingerprint: api.itemFingerprint('file', flatValue),
  });
  assert.throws(
    () => api.snapshotEntries(snapshotWith([flatItem], new Map([[skillDigest, skillBlob]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );

  const badModeValue = { root: 'dsh-home', path: 'AGENTS.md', mode: 0o600, contentDigest: instruction.digest };
  const badMode = {
    item: fileItem({
      category: 'instruction',
      root: 'dsh-home',
      path: 'AGENTS.md',
      mode: 0o600,
      contentDigest: instruction.digest,
      fingerprint: api.itemFingerprint('file', badModeValue),
    }),
    digest: instruction.digest,
    buffer: instruction.buffer,
  };
  assert.throws(
    () => api.snapshotEntries(snapshotWith([badMode.item], new Map([[badMode.digest, badMode.buffer]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_MODE',
  );
});

test('snapshot entries require fingerprints, matching refs and collision-free one-to-one layout', async () => {
  const buffer = Buffer.from('x\n');
  const digest = api.sha256Digest(buffer);
  const value = { root: 'dsh-home', path: 'foo.md', mode: 0o644, contentDigest: digest };
  const missingFingerprint = {
    key: 'file:skill/dsh-home/foo.md',
    kind: 'file',
    category: 'skill',
    value,
    ref: `blob:${digest}`,
  };
  assert.throws(
    () => api.snapshotEntries(snapshotWith([missingFingerprint], new Map([[digest, buffer]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'MISSING_FINGERPRINT',
  );

  const mismatchedRef = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: 'foo.md',
    mode: 0o644,
    contentDigest: digest,
    fingerprint: api.itemFingerprint('file', value),
  });
  mismatchedRef.ref = 'blob:sha256:other';
  assert.throws(
    () => api.snapshotEntries(snapshotWith([mismatchedRef], new Map([[digest, buffer]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );

  const foo = { ...mismatchedRef, ref: `blob:${digest}` };
  const FooValue = { ...value, path: 'Foo.md' };
  const Foo = fileItem({
    category: 'skill',
    root: 'dsh-home',
    path: 'Foo.md',
    mode: 0o644,
    contentDigest: digest,
    fingerprint: api.itemFingerprint('file', FooValue),
  });
  assert.throws(
    () => api.snapshotEntries(snapshotWith([foo, Foo], new Map([[digest, buffer]]))),
    (error) => error instanceof api.SnapshotError && error.code === 'PATH_COLLISION',
  );

  const valid = validInstructionItem('rule\n');
  const entries = api.snapshotEntries(snapshotWith([valid.item], new Map([[valid.digest, valid.buffer]])));
  const withExtra = [...entries, { path: 'evil.txt', data: Buffer.from('extra'), mode: 0o644 }];
  await assert.rejects(
    () => api.snapshotFromEntries(withExtra),
    (error) => error instanceof api.SnapshotError && error.code === 'UNEXPECTED_ENTRY',
  );
});

test('direct plan refuses an invalid snapshot layout before considering destinations', async (t) => {
  const home = await makeProfile(t);
  const buffer = Buffer.from('x\n');
  const digest = api.sha256Digest(buffer);
  const value = { root: 'dsh-home', path: 'notes.md', mode: 0o644, contentDigest: digest };
  const item = fileItem({
    category: 'instruction',
    root: 'dsh-home',
    path: 'notes.md',
    mode: 0o644,
    contentDigest: digest,
    fingerprint: api.itemFingerprint('file', value),
  });
  const snapshot = snapshotWith([item], new Map([[digest, buffer]]));
  assert.throws(
    () => api.planSnapshotFiles({
      snapshot,
      roots: { 'dsh-home': home.dshHome, 'agents-home': home.agentsHome },
    }),
    (error) => error instanceof api.SnapshotError && error.code === 'INVALID_FILE_LAYOUT',
  );
});

test('capture bounds actual traversal work and omission growth, and reports unsafe names during capture', async (t) => {
  const home = await makeProfile(t);
  const alpha = join(home.dshHome, 'skills', 'alpha');
  await writeText(join(alpha, 'SKILL.md'), 'body\n');
  for (let index = 0; index < 20; index += 1) {
    await writeText(join(alpha, `file-${String(index).padStart(2, '0')}.txt`), 'x\n');
  }
  await writeText(join(alpha, 'bad:name.txt'), 'bad\n');

  const bounded = await capture(home, { limits: { maxVisitedEntries: 5, maxOmissions: 3 } });
  assert.ok(bounded.items.length <= 5);
  assert.ok(bounded.omissions.length <= 3);
  assert.ok(bounded.omissions.some((omission) => omission.reason === 'work-limit'
    || omission.reason === 'omissions-truncated'));

  const unsafe = await capture(home);
  assert.equal(unsafe.items.some((item) => item.key.includes('bad:name.txt')), false);
  assert.ok(unsafe.omissions.some((omission) => (
    omission.path.endsWith('bad:name.txt') && omission.reason === 'unsafe-path'
  )));
});

/* P1.4 — read-only API and root/ancestor link reporting */

test('M4 exposes no mutating writer and reports a linked destination root or ancestor', async (t) => {
  assert.equal(typeof api.writeSnapshotFiles, 'undefined');

  const home = await makeProfile(t);
  const realParent = await makeTemp(t, 'real-parent');
  await mkdir(join(realParent, 'home'), { recursive: true });
  const linkedParent = join(await makeTemp(t, 'link-parent'), 'parent');
  await symlink(realParent, linkedParent);
  await writeText(join(realParent, 'home', 'AGENTS.md'), 'rule\n');

  const buffer = Buffer.from('new\n');
  const digest = api.sha256Digest(buffer);
  const value = { root: 'dsh-home', path: 'AGENTS.md', mode: 0o644, contentDigest: digest };
  const item = fileItem({
    category: 'instruction',
    root: 'dsh-home',
    path: 'AGENTS.md',
    mode: 0o644,
    contentDigest: digest,
    fingerprint: api.itemFingerprint('file', value),
  });
  const snapshot = snapshotWith([item], new Map([[digest, buffer]]));

  const linkedRoot = join(home.home, 'linked-home');
  await symlink(home.dshHome, linkedRoot);
  const rootPlan = api.planSnapshotFiles({
    snapshot,
    roots: { 'dsh-home': linkedRoot, 'agents-home': home.agentsHome },
  });
  assert.ok(rootPlan.omissions.some((omission) => omission.reason === 'root-symlink'));
  assert.equal(rootPlan.writes.length, 0);

  const ancestorPlan = api.planSnapshotFiles({
    snapshot,
    roots: { 'dsh-home': join(linkedParent, 'home'), 'agents-home': home.agentsHome },
  });
  assert.ok(ancestorPlan.omissions.some((omission) => omission.reason === 'root-ancestor-symlink'));
  assert.equal(ancestorPlan.writes.length, 0);
});

/* P2.2 — refused settings never create rows */

test('entirely refused settings never create a row or a create patch', () => {
  const items = [
    settingItem('row-new', '@acme/plugin-a', 'apiKey', CANARY.apiKey),
    settingItem('row-new', '@acme/plugin-a', 'unknownField', 'x'),
    rowItem('row-new', '@acme/plugin-a', 'not-a-boolean'),
  ];
  const result = api.projectPluginRows({
    items,
    policy: api.createPortablePolicy({
      pluginSchemas: { '@acme/plugin-a': { fields: { mode: { portability: 'portable', type: 'string' } } } },
    }),
    target: { rows: [] },
  });
  assert.equal(result.rows.length, 0);
  assert.deepEqual(result.changes, []);
  assert.equal(result.blocked, true);
});

/* P1.5 — shared source validation and versioned staged package fingerprint */

test('shared source validation covers exact versions, HTTPS, tarball verification and local paths', () => {
  assert.equal(typeof api.validatePackageSource, 'function');
  const fingerprint = `sha256:${'a'.repeat(64)}`;
  const ok = api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'registry', name: '@acme/p', version: '1.0.0' },
    contentFingerprint: fingerprint,
  });
  assert.equal(ok.ok, true);

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'registry', name: '@acme/p', version: '9.9.9' },
    contentFingerprint: fingerprint,
  }).reason, 'source-version-mismatch');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'http://example.com/a.git', commit: GIT_COMMIT },
    contentFingerprint: fingerprint,
  }).reason, 'insecure-source');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'git', url: 'https://user:fake-secret@example.com/a.git', commit: GIT_COMMIT },
    contentFingerprint: fingerprint,
  }).reason, 'auth-bearing-source');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'tarball', url: 'https://example.com/p.tgz' },
    contentFingerprint: fingerprint,
  }).reason, 'unverified-source');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'local', path: '/private/p' },
    contentFingerprint: fingerprint,
  }).reason, 'local-source-has-path');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: { kind: 'local' },
  }).reason, 'missing-content-fingerprint');

  assert.equal(api.validatePackageSource({
    name: '@acme/p',
    version: '1.0.0',
    source: {
      kind: 'registry',
      name: '@acme/p',
      version: '1.0.0',
      path: '/private/plugin',
    },
    contentFingerprint: fingerprint,
  }).reason, 'unexpected-source-field');

  assert.deepEqual(api.sanitizePackageSource({
    kind: 'registry',
    name: '@acme/p',
    version: '1.0.0',
    path: '/private/plugin',
    token: 'must-not-survive',
  }), { kind: 'registry', name: '@acme/p', version: '1.0.0' });
});

test('pinned hosted git path and absolute local specs are classified without raw paths', () => {
  const pinned = api.parsePackageSource({
    name: '@acme/p',
    spec: `github:acme/p#${GIT_COMMIT}&path:/packages/plugin`,
    actualVersion: '1.0.0',
  });
  assert.deepEqual(pinned.source, {
    kind: 'git',
    url: 'https://github.com/acme/p.git',
    commit: GIT_COMMIT,
    subdirectory: 'packages/plugin',
  });

  const local = api.parsePackageSource({
    name: '@acme/p',
    spec: 'file:/plugins/acme-p',
    actualVersion: '1.0.0',
  });
  assert.deepEqual(local.source, { kind: 'local' });
  assert.equal('path' in (local.source ?? {}), false);

  const relative = api.parsePackageSource({
    name: '@acme/p',
    spec: 'file:./acme-p',
    actualVersion: '1.0.0',
  });
  assert.equal(relative.reason, 'invalid-path-source');
  assert.deepEqual(relative.source, { kind: 'local' });

  const hosted = api.parsePackageSource({
    name: '@acme/p',
    spec: `https://github.com/acme/p#${GIT_COMMIT}`,
    actualVersion: '1.0.0',
  });
  assert.equal(hosted.source.kind, 'git');
  assert.equal(hosted.source.commit, GIT_COMMIT);

  const notAPackage = api.parsePackageSource({
    name: '@acme/p',
    spec: 'https://example.com/not-a-package',
    actualVersion: '1.0.0',
  });
  assert.equal(notAPackage.reason, 'unverified-source');
  assert.deepEqual(notAPackage.source, { kind: 'local' });

  const httpGit = api.parsePackageSource({
    name: '@acme/p',
    spec: `http://example.com/acme/p.git#${GIT_COMMIT}`,
    actualVersion: '1.0.0',
  });
  assert.equal(httpGit.reason, 'insecure-source');
  assert.deepEqual(httpGit.source, { kind: 'local' });
});

test('staged package fingerprint is length framed and binds symlinks', async (t) => {
  assert.equal(typeof api.stagedPackageFingerprint, 'function');

  const first = await makeTemp(t, 'tree-a');
  const second = await makeTemp(t, 'tree-b');
  await writeFile(join(first, 'p'), Buffer.from('A\u0000q\u00000644\u0000B'));
  await writeFile(join(second, 'p'), Buffer.from('A'));
  await writeFile(join(second, 'q'), Buffer.from('B'));
  assert.notEqual(
    await api.stagedPackageFingerprint(first),
    await api.stagedPackageFingerprint(second),
  );

  const third = await makeTemp(t, 'tree-c');
  await writeFile(join(third, 'p'), Buffer.from('A'));
  await symlink('p', join(third, 'q'));
  const withoutLink = await makeTemp(t, 'tree-d');
  await writeFile(join(withoutLink, 'p'), Buffer.from('A'));
  assert.notEqual(
    await api.stagedPackageFingerprint(third),
    await api.stagedPackageFingerprint(withoutLink),
  );
});
