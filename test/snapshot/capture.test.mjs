import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  captureSnapshot,
  createPortablePolicy,
  snapshotEntries,
  itemFingerprint,
  SnapshotError,
} from '../../src/snapshot/index.mjs';
import {
  CANARY,
  GIT_COMMIT,
  byKey,
  configItem,
  installPackage,
  makeProfile,
  makeTemp,
  scanForStrings,
  jsonText,
  writeText,
  writeJson,
} from './helpers.mjs';

const PORTABLE_POLICY = createPortablePolicy({
  pluginSchemas: {
    '@acme/plugin-a': {
      fields: {
        mode: { portability: 'portable', type: 'string' },
        endpoint: { portability: 'portable', type: 'url' },
        apiKey: { portability: 'secret' },
        requestHeaders: { portability: 'secret' },
        devicePath: { portability: 'device-local' },
        featureFlags: { '*': { portability: 'portable', type: 'boolean' } },
      },
    },
  },
});

async function pluginScenario(t) {
  const localDir = await makeTemp(t, 'local-package');
  await writeJson(join(localDir, 'package.json'), { name: '@acme/plugin-local', version: '2.0.0' });
  await writeText(join(localDir, 'index.js'), 'export default 2;\n');
  const profile = await makeProfile(t, {
    plugins: [
      { name: '@acme/plugin-a', spec: '1.2.3', version: '1.2.3' },
      {
        name: '@acme/plugin-b',
        spec: `git+https://example.com/acme/plugin-b.git#${GIT_COMMIT}`,
        version: '0.4.0',
      },
      {
        name: '@acme/plugin-local',
        spec: 'file:../local-package',
        version: '2.0.0',
        localDir,
      },
    ],
  });
  return { profile, localDir };
}

function pluginInventory() {
  return {
    dshVersion: '0.2.2-rc.5',
    plugins: [
      {
        name: '@acme/plugin-a',
        version: '1.2.3',
        source: { kind: 'registry', name: '@acme/plugin-a', version: '1.2.3' },
        enabled: true,
        entryId: 'loader-a',
        patchId: 'row-a',
        fiberPhase: CANARY.fiber,
        diagnostic: CANARY.diagnostic,
      },
      {
        name: '@acme/plugin-b',
        version: '0.4.0',
        source: { kind: 'git', url: 'https://example.com/acme/plugin-b.git', commit: GIT_COMMIT },
        enabled: true,
        entryId: 'loader-b',
        patchId: 'row-b',
      },
      {
        name: '@acme/plugin-local',
        version: '2.0.0',
        source: { kind: 'local' },
        enabled: false,
        entryId: 'loader-local',
        patchId: 'row-local',
      },
    ],
    bundleOrder: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@acme/plugin-a', '@acme/plugin-b', '@acme/plugin-local'],
    rowOrder: ['row-a', 'row-b'],
    rows: [
      { id: 'row-a', entryId: 'loader-a', name: '@acme/plugin-a', disabled: false },
      { id: 'row-b', entryId: 'loader-b', name: '@acme/plugin-b', disabled: false },
      { id: 'row-local', entryId: 'loader-local', name: '@acme/plugin-local', disabled: true },
    ],
  };
}

async function capture(profile, extra = {}) {
  return captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    policy: PORTABLE_POLICY,
    inventory: pluginInventory(),
    ...extra,
  });
}

test('captures exact versions, immutable sources, enabled order and portable fields only', async (t) => {
  const { profile } = await pluginScenario(t);

  const snapshot = await capture(profile, {
    pluginConfigs: [
      {
        id: 'row-a',
        name: '@acme/plugin-a',
        config: {
          mode: 'fast',
          endpoint: 'https://api.example.com/v1',
          apiKey: CANARY.apiKey,
          requestHeaders: { Cookie: CANARY.header, Authorization: `Bearer ${CANARY.apiKey}` },
          devicePath: CANARY.devicePath,
          featureFlags: { alpha: true, beta: false },
          unknownField: 'unknown-value',
          dynamicField: { __jsExpr: 'process.env.DSH_LIVE_VALUE' },
        },
      },
      {
        id: 'row-b',
        name: '@acme/plugin-b',
        config: { region: 'eu-west', token: CANARY.apiKey },
      },
    ],
  });

  const pluginA = byKey(snapshot.items, 'plugin:@acme/plugin-a');
  assert.equal(pluginA.kind, 'plugin');
  assert.equal(pluginA.category, 'plugin');
  assert.equal(pluginA.value.name, '@acme/plugin-a');
  assert.equal(pluginA.value.version, '1.2.3');
  assert.deepEqual(pluginA.value.source, {
    kind: 'registry',
    name: '@acme/plugin-a',
    version: '1.2.3',
  });
  assert.match(pluginA.value.contentFingerprint, /^sha256:/);
  assert.equal(pluginA.fingerprint, itemFingerprint('plugin', pluginA.value));

  const pluginB = byKey(snapshot.items, 'plugin:@acme/plugin-b');
  assert.equal(pluginB.value.version, '0.4.0');
  assert.deepEqual(pluginB.value.source, {
    kind: 'git',
    url: 'https://example.com/acme/plugin-b.git',
    commit: GIT_COMMIT,
  });

  const pluginLocal = byKey(snapshot.items, 'plugin:@acme/plugin-local');
  assert.equal(pluginLocal.value.version, '2.0.0');
  assert.deepEqual(pluginLocal.value.source, { kind: 'local' });
  assert.match(pluginLocal.value.contentFingerprint, /^sha256:/);

  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-a', 'row-b']);
  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@acme/plugin-a',
    '@acme/plugin-b',
    '@acme/plugin-local',
  ]);

  const rowA = byKey(snapshot.items, 'plugin-row:row-a#@acme/plugin-a');
  assert.deepEqual(rowA.value, { name: '@acme/plugin-a', disabled: false });
  const rowLocal = byKey(snapshot.items, 'plugin-row:row-local#@acme/plugin-local');
  assert.deepEqual(rowLocal.value, { name: '@acme/plugin-local', disabled: true });

  assert.equal(configItem(snapshot, '@acme/plugin-a', 'mode', 'row-a').value, 'fast');
  assert.equal(configItem(snapshot, '@acme/plugin-a', 'endpoint', 'row-a').value, 'https://api.example.com/v1');
  assert.equal(configItem(snapshot, '@acme/plugin-a', 'featureFlags.alpha', 'row-a').value, true);
  assert.equal(configItem(snapshot, '@acme/plugin-a', 'featureFlags.beta').value, false);
  assert.equal(snapshot.items.some((item) => item.key.endsWith('#apiKey')), false);
  assert.equal(snapshot.items.some((item) => item.key.endsWith('#region')), false);

  const reasons = new Map(snapshot.omissions.map((omission) => [omission.path ?? omission.scope, omission.reason]));
  assert.equal(reasons.get('apiKey'), 'secret-field');
  assert.equal(reasons.get('requestHeaders'), 'secret-field');
  assert.equal(reasons.get('devicePath'), 'device-local-field');
  assert.equal(reasons.get('unknownField'), 'unknown-field');
  assert.equal(reasons.get('dynamicField'), 'dynamic-value');
  assert.equal(reasons.get('token'), 'secret-field');

  const entries = snapshotEntries(snapshot);
  const hits = scanForStrings(entries, [
    CANARY.apiKey,
    CANARY.cookie,
    CANARY.header,
    CANARY.devicePath,
    CANARY.fiber,
    CANARY.diagnostic,
  ]);
  assert.deepEqual(hits, []);
  const serialized = jsonText({ items: snapshot.items, source: snapshot.source, omissions: snapshot.omissions });
  assert.equal(serialized.includes(profile.home), false);
  assert.equal(serialized.includes('file:../local-package'), false);
});

test('trusted source validation blocks auth-bearing, incomplete tarball and path-bearing local records', async (t) => {
  const profile = await makeProfile(t);
  const fingerprint = `sha256:${'b'.repeat(64)}`;
  const inventory = {
    dshVersion: '0.2.2-rc.5',
    plugins: [
      {
        name: '@acme/plugin-tarball',
        version: '3.1.0',
        source: {
          kind: 'tarball',
          url: `https://alice:${CANARY.apiKey}@registry.example.com/plugin-tarball.tgz?token=${CANARY.tarballExtra}`,
          requiresContentVerification: true,
        },
        enabled: true,
        entryId: 'loader-tarball',
        patchId: 'row-tarball',
        contentFingerprint: fingerprint,
      },
      {
        name: '@acme/plugin-local-path',
        version: '1.1.0',
        source: { kind: 'local', path: '/private/plugin' },
        enabled: true,
        entryId: 'loader-local-path',
        patchId: 'row-local-path',
        contentFingerprint: fingerprint,
      },
      {
        name: '@acme/plugin-tarball-plain',
        version: '1.0.0',
        source: {
          kind: 'tarball',
          url: 'https://registry.example.com/plugin-tarball-plain.tgz',
          requiresContentVerification: true,
        },
        enabled: true,
        entryId: 'loader-plain',
        patchId: 'row-plain',
        contentFingerprint: fingerprint,
      },
    ],
    bundleOrder: ['@acme/plugin-tarball', '@acme/plugin-local-path', '@acme/plugin-tarball-plain'],
    rowOrder: ['row-tarball', 'row-local-path', 'row-plain'],
    rows: [
      { id: 'row-tarball', entryId: 'loader-tarball', name: '@acme/plugin-tarball', disabled: false },
      { id: 'row-local-path', entryId: 'loader-local-path', name: '@acme/plugin-local-path', disabled: false },
      { id: 'row-plain', entryId: 'loader-plain', name: '@acme/plugin-tarball-plain', disabled: false },
    ],
  };
  const snapshot = await capture(profile, { inventory });

  assert.equal(byKey(snapshot.items, 'plugin:@acme/plugin-tarball'), undefined);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.scope === '@acme/plugin-tarball' && omission.reason === 'auth-bearing-source'
  )));
  assert.equal(byKey(snapshot.items, 'plugin:@acme/plugin-local-path'), undefined);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.scope === '@acme/plugin-local-path' && omission.reason === 'local-source-has-path'
  )));

  const plain = byKey(snapshot.items, 'plugin:@acme/plugin-tarball-plain');
  assert.deepEqual(plain.value.source, {
    kind: 'tarball',
    url: 'https://registry.example.com/plugin-tarball-plain.tgz',
    requiresContentVerification: true,
  });
  assert.equal(snapshot.omissions.some((omission) => omission.scope === '@acme/plugin-tarball-plain'), false);

  const serialized = jsonText(snapshot.items) + jsonText(snapshot.omissions);
  assert.equal(serialized.includes(CANARY.apiKey), false);
  assert.equal(serialized.includes(CANARY.tarballExtra), false);
  assert.equal(serialized.includes('alice:'), false);
  assert.equal(serialized.includes('/private/plugin'), false);
});

test('verifies the local package mapping and never serializes its absolute path', async (t) => {
  const profile = await makeProfile(t, { plugins: [] });
  const goodDir = await makeTemp(t, 'good-local');
  const badDir = await makeTemp(t, 'bad-local');
  await writeJson(join(goodDir, 'package.json'), { name: '@acme/good-local', version: '4.0.0' });
  await writeText(join(goodDir, 'index.js'), 'export default 4;\n');
  await writeJson(join(badDir, 'package.json'), { name: '@acme/somebody-else', version: '9.9.9' });

  await mkdir(join(profile.profileDir, 'node_modules', '@acme'), { recursive: true });
  await symlink(goodDir, join(profile.profileDir, 'node_modules', '@acme', 'good-local'));
  await symlink(badDir, join(profile.profileDir, 'node_modules', '@acme', 'bad-local'));
  await writeJson(join(profile.profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {
      '@acme/good-local': 'file:../good-local',
      '@acme/bad-local': 'file:../bad-local',
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@acme/good-local'] } },
  });

  const snapshot = await captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    policy: PORTABLE_POLICY,
  });

  const good = byKey(snapshot.items, 'plugin:@acme/good-local');
  assert.equal(good.value.version, '4.0.0');
  assert.deepEqual(good.value.source, { kind: 'local' });
  assert.match(good.value.contentFingerprint, /^sha256:/);
  assert.equal(byKey(snapshot.items, 'plugin:@acme/bad-local'), undefined);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.scope === '@acme/bad-local' && omission.reason === 'local-mapping-mismatch'
  )));
  assert.equal(jsonText(snapshot.items).includes(goodDir), false);
  assert.equal(jsonText(snapshot.items).includes(badDir), false);
});

test('denies unknown plugin schemas and never writes credentials through omission details', async (t) => {
  const profile = await makeProfile(t, { plugins: [] });
  const fingerprint = `sha256:${'d'.repeat(64)}`;
  const snapshot = await capture(profile, {
    inventory: {
      dshVersion: '0.2.2-rc.5',
      plugins: [{
        name: '@acme/unsupported',
        version: '1.0.0',
        source: { kind: 'registry', name: '@acme/unsupported', version: '1.0.0' },
        enabled: true,
        entryId: 'loader-unsupported',
        patchId: 'row-unsupported',
        contentFingerprint: fingerprint,
      }],
      bundleOrder: ['@acme/unsupported'],
      rowOrder: ['row-unsupported'],
      rows: [{ id: 'row-unsupported', entryId: 'loader-unsupported', name: '@acme/unsupported', disabled: false }],
    },
    pluginConfigs: [{
      id: 'row-unsupported',
      name: '@acme/unsupported',
      config: {
        endpoint: 'https://unsupported.example.com',
        apiKey: CANARY.apiKey,
        accessToken: CANARY.apiKey,
        loginState: CANARY.login,
        credential: CANARY.cookie,
      },
    }],
  });

  assert.equal(snapshot.items.some((item) => item.key.startsWith('plugin-config:@acme/unsupported')), false);
  for (const reason of ['unknown-field', 'secret-field']) {
    assert.ok(snapshot.omissions.some((omission) => (
      omission.scope === '@acme/unsupported' && omission.reason === reason
    )));
  }
  for (const omission of snapshot.omissions) {
    assert.equal('value' in omission, false);
    assert.equal('content' in omission, false);
    assert.equal(jsonText(omission).includes(CANARY.apiKey), false);
  }
});

test('rejects a snapshot without a trusted full version and keeps output deterministic', async (t) => {
  const { profile } = await pluginScenario(t);
  await assert.rejects(
    () => captureSnapshot({
      profileDir: profile.profileDir,
      dshHome: profile.dshHome,
      agentsHome: profile.agentsHome,
      dshVersion: '',
    }),
    (error) => error instanceof SnapshotError && error.code === 'INVALID_VERSION',
  );

  const first = await capture(profile);
  const second = await capture(profile);
  assert.equal(JSON.stringify(first.items), JSON.stringify(second.items));
  assert.equal(first.source.dshVersion, '0.2.2-rc.5');
  assert.equal(first.source.os, 'darwin');
});

test('records the actual installed version instead of a range and keeps npm aliases explicit', async (t) => {
  const profile = await makeProfile(t, {
    plugins: [
      { name: '@acme/plugin-range', spec: '^1.2.3', version: '1.2.4' },
      {
        name: '@acme/plugin-alias',
        spec: 'npm:@acme/core@1.0.0',
        version: '1.0.0',
        manifestName: '@acme/core',
      },
    ],
  });

  const fingerprint = `sha256:${'c'.repeat(64)}`;
  const snapshot = await captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    inventory: {
      dshVersion: '0.2.2-rc.5',
      plugins: [
        {
          name: '@acme/plugin-range',
          version: '1.2.4',
          source: { kind: 'registry', name: '@acme/plugin-range', version: '1.2.4' },
          enabled: true,
          entryId: 'loader-range',
          patchId: 'row-range',
        },
        {
          name: '@acme/core',
          version: '1.0.0',
          source: { kind: 'registry', name: '@acme/core', version: '1.0.0', alias: '@acme/plugin-alias' },
          enabled: true,
          entryId: 'loader-alias',
          patchId: 'row-alias',
        },
      ],
      bundleOrder: ['@acme/plugin-range', '@acme/plugin-alias'],
      rowOrder: ['row-range', 'row-alias'],
      rows: [
        { id: 'row-range', entryId: 'loader-range', name: '@acme/plugin-range', disabled: false },
        { id: 'row-alias', entryId: 'loader-alias', name: '@acme/core', disabled: false },
      ],
    },
  });

  const range = byKey(snapshot.items, 'plugin:@acme/plugin-range');
  assert.equal(range.value.version, '1.2.4');
  assert.deepEqual(range.value.source, {
    kind: 'registry',
    name: '@acme/plugin-range',
    version: '1.2.4',
  });

  const alias = byKey(snapshot.items, 'plugin:@acme/plugin-alias');
  assert.equal(alias.value.name, '@acme/core');
  assert.equal(alias.value.slot, '@acme/plugin-alias');
  assert.equal(alias.value.version, '1.0.0');
  assert.deepEqual(alias.value.source, {
    kind: 'registry',
    name: '@acme/core',
    version: '1.0.0',
    alias: '@acme/plugin-alias',
  });

  assert.deepEqual(byKey(snapshot.items, 'order:bundles').value, ['@acme/plugin-range', '@acme/plugin-alias']);
  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-range', 'row-alias']);
});

test('keeps multiple instances of one plugin separate and syncs row enablement per row', async (t) => {
  const profile = await makeProfile(t, {
    plugins: [{ name: '@acme/plugin-a', spec: '1.2.3', version: '1.2.3' }],
  });
  const snapshot = await captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    policy: PORTABLE_POLICY,
    inventory: {
      dshVersion: '0.2.2-rc.5',
      plugins: [
        {
          name: '@acme/plugin-a',
          version: '1.2.3',
          source: { kind: 'registry', name: '@acme/plugin-a', version: '1.2.3' },
          enabled: true,
          entryId: 'loader-one',
          patchId: 'row-one',
        },
        {
          name: '@acme/plugin-a',
          version: '1.2.3',
          source: { kind: 'registry', name: '@acme/plugin-a', version: '1.2.3' },
          enabled: true,
          entryId: 'loader-two',
          patchId: 'row-two',
        },
      ],
      bundleOrder: ['@acme/plugin-a'],
      rowOrder: ['row-one', 'row-two'],
      rows: [
        { id: 'row-one', entryId: 'loader-one', name: '@acme/plugin-a', disabled: false },
        { id: 'row-two', entryId: 'loader-two', name: '@acme/plugin-a', disabled: false },
      ],
    },
    pluginConfigs: [
      { id: 'row-one', name: '@acme/plugin-a', disabled: false, config: { mode: 'one', apiKey: CANARY.apiKey } },
      { id: 'row-two', name: '@acme/plugin-a', disabled: true, config: { mode: 'two' } },
    ],
  });

  assert.deepEqual(byKey(snapshot.items, 'order:rows').value, ['row-one']);
  assert.deepEqual(byKey(snapshot.items, 'plugin-row:row-one#@acme/plugin-a').value, {
    name: '@acme/plugin-a',
    disabled: false,
  });
  assert.deepEqual(byKey(snapshot.items, 'plugin-row:row-two#@acme/plugin-a').value, {
    name: '@acme/plugin-a',
    disabled: true,
  });
  assert.equal(configItem(snapshot, '@acme/plugin-a', 'mode', 'row-one').value, 'one');
  assert.equal(configItem(snapshot, '@acme/plugin-a', 'mode', 'row-two').value, 'two');
  assert.equal(snapshot.items.some((item) => item.key.endsWith('#apiKey')), false);
  assert.equal(jsonText(snapshot.items).includes(CANARY.apiKey), false);
});
