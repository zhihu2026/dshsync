import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import { createZip, readZip } from '../../src/vault/zip.mjs';
import {
  CANARY,
  jsonText,
  makeProfile,
  makeTemp,
  settingItem,
  snapshotWith,
  writeText,
} from './helpers.mjs';

const CREDENTIALS_LOCAL = '@deepseek-ai/dsh-credentials-local';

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
  return entries.map((entry) => Buffer.from(entry.data).toString('utf8')).join('\u0000');
}

function decodedText(snapshot) {
  return [...snapshot.blobs.values()].map((bytes) => bytes.toString('utf8')).join('\u0000');
}

function credentialRecord(config) {
  return {
    id: 'row-credentials',
    slot: CREDENTIALS_LOCAL,
    name: CREDENTIALS_LOCAL,
    config,
  };
}

async function assertPrivate(snapshot, { logicalPath, canary, privatePaths }) {
  assert.equal(snapshot.items.some((item) => item.key.includes(logicalPath)), false);
  assert.equal(zipText(api.snapshotEntries(snapshot)).includes(canary), false);
  const decoded = await api.snapshotFromEntries(readZip(createZip(api.snapshotEntries(snapshot))));
  assert.equal(decodedText(decoded).includes(canary), false);
  assert.equal(jsonText(decoded.items).includes(canary), false);
  const omissionText = JSON.stringify(snapshot.omissions);
  for (const path of privatePaths) assert.equal(omissionText.includes(path), false);
  assert.equal(omissionText.includes(canary), false);
}

/* Spec P1.1 RED at 04af7b7: classification-only run. The fixture stores sit
 * outside the approved skill library, so the first resolver variant stopped at
 * the `symlink-outside-approved` versus `private-profile` omission assertion
 * before any archive assertion or the other variants. Raw/M2 ZIP inclusion was
 * reviewer-k's separate synthetic observation, not this checked-in RED. */

const resolverCases = [
  {
    name: 'an explicit path keeps its trailing space byte',
    config: (cwd) => ({ path: 'fixtures/credentials.yaml ' }),
    store: (cwd) => join(cwd, 'fixtures', 'credentials.yaml '),
  },
  {
    name: 'an explicitly empty dshHome resolves against the Host cwd',
    config: () => ({ dshHome: '' }),
    store: (cwd) => join(cwd, '.credentials.yaml'),
  },
  {
    name: 'a tilde dshHome expands against the trusted Host account home',
    config: () => ({ dshHome: '~/credentials-home' }),
    store: (cwd, accountHome) => join(accountHome, 'credentials-home', '.credentials.yaml'),
  },
];

test('tagged rc.5 provider path semantics protect every supported credential store location', async (t) => {
  for (const resolverCase of resolverCases) {
    const profile = await makeProfile(t);
    const library = join(profile.home, 'library');
    const skill = join(library, 'alpha');
    await writeText(join(skill, 'SKILL.md'), 'ordinary marker\n');
    await writeText(join(skill, 'notes.txt'), 'ordinary resource\n');
    await symlink(library, join(profile.dshHome, 'skills'));

    const cwd = await makeTemp(t, 'host-cwd');
    const accountHome = await makeTemp(t, 'host-home');
    const store = resolverCase.store(cwd, accountHome);
    await writeText(store, CANARY.credentialFile);
    const linkName = 'credential-link.txt';
    await symlink(store, join(skill, linkName));

    const snapshot = await capture(profile, {
      approvedSourceRoots: [library],
      hostCwd: cwd,
      hostHome: accountHome,
      pluginConfigs: [credentialRecord(resolverCase.config(cwd))],
    });

    assert.equal(
      snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'),
      true,
      `${resolverCase.name}: ordinary marker must survive`,
    );
    const reasons = new Map(snapshot.omissions.map((omission) => [omission.path, omission.reason]));
    assert.equal(reasons.get(`alpha/${linkName}`), 'private-profile', resolverCase.name);
    await assertPrivate(snapshot, {
      logicalPath: linkName,
      canary: CANARY.credentialFile,
      privatePaths: [cwd, accountHome, profile.profileDir, profile.dshHome, store],
    });
  }
});

/* Spec P1.1 (fail closed on unknown/disallowed forms) RED at 04af7b7. */

test('unknown provider path forms and an unexpandable tilde fail closed with a redacted omission', async (t) => {
  for (const [label, extra] of [
    ['a non-string path', { pluginConfigs: [credentialRecord({ path: 42 })] }],
    ['a tilde home without a trusted account home', {
      hostCwd: await makeTemp(t, 'host-cwd'),
      pluginConfigs: [credentialRecord({ dshHome: '~/credentials-home' })],
    }],
  ]) {
    const profile = await makeProfile(t);
    const library = join(profile.home, 'library');
    await writeText(join(library, 'alpha', 'SKILL.md'), 'ordinary marker\n');
    await symlink(library, join(profile.dshHome, 'skills'));

    const snapshot = await capture(profile, { approvedSourceRoots: [library], ...extra });
    assert.equal(snapshot.items.some((item) => item.kind === 'file'), false, label);
    assert.equal(snapshot.blobs.size, 0, label);
    assert.ok(snapshot.omissions.some((omission) => (
      omission.reason === 'private-boundary-unavailable' && omission.category === 'global'
    )), label);
    const omissionText = JSON.stringify(snapshot.omissions);
    assert.equal(omissionText.includes('credentials-home'), false, label);
    assert.equal(omissionText.includes('fixtures/'), false, label);
    assert.equal(omissionText.includes(CANARY.credentialFile), false, label);
  }
});

/* Spec P1.2 RED at 04af7b7: a DSHSYNC-reserved slot spelling was admitted for
 * installation when the package canonical name was portable and the target had
 * no occupant. */

const FULL = `sha256:${'5'.repeat(64)}`;
const RESERVED_SLOT = 'dshsync-owned-slot';
const PORTABLE = 'portable-example';
const configPolicy = api.createPortablePolicy({
  pluginSchemas: { [PORTABLE]: { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } } },
});

function reservedItems() {
  const value = {
    name: PORTABLE,
    slot: RESERVED_SLOT,
    version: '1.0.0',
    source: { kind: 'registry', name: PORTABLE, version: '1.0.0', alias: RESERVED_SLOT },
    contentFingerprint: FULL,
  };
  return [
    {
      key: `plugin:${RESERVED_SLOT}`,
      kind: 'plugin',
      category: 'plugin',
      value,
      fingerprint: api.itemFingerprint('plugin', value),
    },
    {
      ...settingItem('row-reserved', PORTABLE, 'maxBytes', 9),
      fingerprint: api.itemFingerprint('setting', 9),
    },
  ];
}

test('a DSHSYNC-reserved slot is refused across package, config and M2 ZIP projection', async (t) => {
  const target = {
    installed: [],
    localMappings: [],
    rows: [{ id: 'row-reserved', name: PORTABLE, slot: RESERVED_SLOT, disabled: false, config: { maxBytes: 5 } }],
  };
  const summary = (snapshot) => {
    const projection = api.projectSnapshot({ snapshot, target, policy: configPolicy });
    return {
      actions: projection.plugins.actions.map((action) => [action.slot, action.action, action.reason ?? null]),
      blocked: projection.plugins.blocked,
      rows: projection.configs.rows.map((row) => row.id),
      refused: projection.configs.refused
        .filter((entry) => typeof entry.key === 'string' && entry.key.startsWith('plugin-config:'))
        .map((entry) => [entry.rowId ?? null, entry.reason]),
    };
  };

  const direct = summary(snapshotWith(reservedItems(), new Map()));
  const restored = await api.snapshotFromEntries(
    readZip(createZip(api.snapshotEntries(snapshotWith(reservedItems(), new Map()))))
    ,
  );
  const zip = summary(restored);
  assert.deepEqual(zip, direct);
  assert.deepEqual(direct, {
    actions: [[RESERVED_SLOT, 'blocked', 'self-package']],
    blocked: true,
    rows: ['row-reserved'],
    refused: [['row-reserved', 'self-package']],
  });
});

/* Spec/P2 RED at 04af7b7: every provider candidate was materialized even
 * though the discovery budget was already exhausted or Profile discovery had
 * failed. A counting proxy observes the candidate config reads. */

function countingPluginConfigs(records) {
  const state = { configReads: 0 };
  const instrumented = records.map((record) => new Proxy(record, {
    get(target, property, receiver) {
      if (property === 'config') state.configReads += 1;
      return Reflect.get(target, property, receiver);
    },
  }));
  return { records: instrumented, state };
}

function providerRecords(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `row-credentials-${index}`,
    slot: CREDENTIALS_LOCAL,
    name: CREDENTIALS_LOCAL,
    config: { path: `fixtures/credentials-${index}.yaml` },
  }));
}

test('provider candidate materialization stops at the discovery budget and after Profile discovery fails', async (t) => {
  const plain = await makeProfile(t);
  const library = join(plain.home, 'library');
  await writeText(join(library, 'alpha', 'SKILL.md'), 'ordinary marker\n');
  await symlink(library, join(plain.dshHome, 'skills'));
  const cwd = await makeTemp(t, 'host-cwd');

  const bounded = countingPluginConfigs(providerRecords(64));
  const snapshot = await capture(plain, {
    approvedSourceRoots: [library],
    hostCwd: cwd,
    pluginConfigs: bounded.records,
    limits: { maxVisitedEntries: 3, maxOmissions: 3 },
  });
  assert.ok(bounded.state.configReads <= 3, `read ${bounded.state.configReads} provider candidates`);
  assert.equal(snapshot.items.some((item) => item.kind === 'file'), false);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'private-boundary-unavailable'));

  const withFailedProfile = await makeProfile(t);
  for (let index = 0; index < 4; index += 1) {
    await writeText(
      join(withFailedProfile.profileDir, `cordis.patch.yml.bak-1764300000000${index === 0 ? '' : `-${index}`}`),
      'backup\n',
    );
  }
  const short = countingPluginConfigs(providerRecords(64));
  const failed = await capture(withFailedProfile, {
    hostCwd: cwd,
    pluginConfigs: short.records,
    limits: { maxVisitedEntries: 1, maxOmissions: 3 },
  });
  assert.equal(short.state.configReads, 0, 'provider scan must be skipped after Profile discovery failed');
  assert.ok(failed.omissions.some((omission) => omission.reason === 'private-boundary-unavailable'));
});
