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
  inventory,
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
        mode: 'portable',
        endpoint: 'portable',
        apiKey: 'secret',
        requestHeaders: 'secret',
        devicePath: 'device-local',
        featureFlags: { '*': 'portable' },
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
  return inventory([
    { entryId: 'row-base', moduleName: '@deepseek-ai/dsh-base', enabled: true, fiberPhase: CANARY.fiber },
    { entryId: 'row-a', moduleName: '@acme/plugin-a', enabled: true, diagnostic: CANARY.diagnostic },
    { entryId: 'row-b', moduleName: '@acme/plugin-b/tools', enabled: true },
    { entryId: 'row-local', moduleName: '@acme/plugin-local', enabled: false },
  ]);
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

  const order = byKey(snapshot.items, 'order:enabled-plugins');
  assert.equal(order.kind, 'order');
  assert.deepEqual(order.value, ['row-a', 'row-b']);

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

test('strips credentials from tarball sources and refuses mutable git refs', async (t) => {
  const profile = await makeProfile(t, {
    plugins: [
      {
        name: '@acme/plugin-tarball',
        spec: `https://alice:${CANARY.apiKey}@registry.example.com/plugin-tarball.tgz?token=${CANARY.tarballExtra}`,
        version: '3.1.0',
      },
      {
        name: '@acme/plugin-branch',
        spec: 'git+https://example.com/acme/plugin-branch.git#main',
        version: '1.1.0',
      },
      {
        name: '@acme/plugin-tarball-plain',
        spec: 'https://registry.example.com/plugin-tarball-plain.tgz',
        version: '1.0.0',
      },
    ],
  });
  const snapshot = await capture(profile);

  const tarball = byKey(snapshot.items, 'plugin:@acme/plugin-tarball');
  assert.deepEqual(tarball.value.source, { kind: 'local' });
  assert.ok(snapshot.omissions.some((omission) => (
    omission.scope === '@acme/plugin-tarball' && omission.reason === 'auth-bearing-source'
  )));

  const branch = byKey(snapshot.items, 'plugin:@acme/plugin-branch');
  assert.deepEqual(branch.value.source, { kind: 'local' });
  assert.ok(snapshot.omissions.some((omission) => (
    omission.scope === '@acme/plugin-branch' && omission.reason === 'mutable-source'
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
  assert.equal(serialized.includes('?token'), false);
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
  const snapshot = await capture(profile, {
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

  const snapshot = await captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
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
  assert.equal(alias.value.alias, '@acme/plugin-alias');
  assert.equal(alias.value.version, '1.0.0');
  assert.deepEqual(alias.value.source, {
    kind: 'registry',
    name: '@acme/core',
    version: '1.0.0',
    alias: '@acme/plugin-alias',
  });

  const order = byKey(snapshot.items, 'order:enabled-plugins');
  assert.deepEqual(order.value, ['@acme/plugin-range', '@acme/plugin-alias']);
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
    inventory: inventory([
      { entryId: 'row-one', moduleName: '@acme/plugin-a', enabled: true },
      { entryId: 'row-two', moduleName: '@acme/plugin-a', enabled: true },
    ]),
    pluginConfigs: [
      { id: 'row-one', name: '@acme/plugin-a', disabled: false, config: { mode: 'one', apiKey: CANARY.apiKey } },
      { id: 'row-two', name: '@acme/plugin-a', disabled: true, config: { mode: 'two' } },
    ],
  });

  assert.deepEqual(byKey(snapshot.items, 'order:enabled-plugins').value, ['row-one']);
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
