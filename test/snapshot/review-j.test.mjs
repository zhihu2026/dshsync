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
  makeTemp,
  settingItem,
  snapshotWith,
  writeText,
} from './helpers.mjs';

const FULL = `sha256:${'5'.repeat(64)}`;
const CANONICAL = '@acme/canonical';
const COLLIDING = 'peer';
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

/* P1.1 RED at 35d23a2: only the ordinal backup name and absolute configured
 * paths were covered. The initial timestamped backup and a relative
 * credentials-local path resolved against the trusted Host cwd still entered
 * the raw and M2 ZIP byte sets. */

test('initial and ordinal Profile backups plus a trusted relative credentials-local path stay out of the real M2 ZIP', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  const skill = join(library, 'alpha');
  await writeText(join(skill, 'SKILL.md'), 'ordinary marker\n');
  await writeText(join(skill, 'notes.txt'), 'ordinary resource\n');

  const firstBackup = join(profile.profileDir, 'cordis.patch.yml.bak-1764300000000');
  const firstBacking = join(library, 'first-backup-backing.yml');
  await writeText(firstBacking, CANARY.diagnostic);
  await symlink(firstBacking, firstBackup);
  await symlink(firstBacking, join(skill, 'hard-backup-first.txt'));

  const ordinalBackup = join(profile.profileDir, 'cordis.patch.yml.bak-1764300000000-1');
  await writeText(ordinalBackup, CANARY.apiKey);
  await symlink(ordinalBackup, join(skill, 'hard-backup-ordinal.txt'));

  const hostCwd = await makeTemp(t, 'host-cwd');
  const credentialPath = join(hostCwd, 'fixtures', 'credentials.yaml');
  await writeText(credentialPath, CANARY.credentialFile);
  await symlink(credentialPath, join(skill, 'hard-credential.txt'));
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await capture(profile, {
    approvedSourceRoots: [library],
    hostCwd,
    pluginConfigs: [{
      id: 'row-credentials',
      slot: CREDENTIALS_LOCAL,
      name: CREDENTIALS_LOCAL,
      config: { path: 'fixtures/credentials.yaml' },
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
  assert.equal(reasons.get('alpha/hard-backup-first.txt'), 'private-profile');
  assert.equal(reasons.get('alpha/hard-backup-ordinal.txt'), 'private-profile');
  assert.equal(reasons.get('alpha/hard-credential.txt'), 'private-profile');

  const canaries = [CANARY.diagnostic, CANARY.apiKey, CANARY.credentialFile];
  const blobText = [...snapshot.blobs.values()].map((bytes) => bytes.toString('utf8')).join('\u0000');
  for (const canary of canaries) {
    assert.equal(blobText.includes(canary), false);
    assert.equal(zipText(api.snapshotEntries(snapshot)).includes(canary), false);
  }
  const decoded = await api.snapshotFromEntries(readZip(createZip(api.snapshotEntries(snapshot))));
  const decodedText = [...decoded.blobs.values()].map((bytes) => bytes.toString('utf8')).join('\u0000');
  for (const canary of canaries) {
    assert.equal(decodedText.includes(canary), false);
    assert.equal(jsonText(decoded.items).includes(canary), false);
  }
  const omissionText = JSON.stringify(snapshot.omissions);
  for (const privatePath of [profile.profileDir, profile.dshHome, hostCwd, library, credentialPath]) {
    assert.equal(omissionText.includes(privatePath), false);
  }
  for (const canary of canaries) assert.equal(omissionText.includes(canary), false);
});

/* P1.2 RED at 35d23a2: generic home/dir/path-like config keys were treated as
 * private roots, so the ordinary skill-filesystem provider config hid both
 * user-global homes and the unlinked agents skill root. */

test('ordinary skill-filesystem home and custom directory config keeps authorized homes and skills', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  await writeText(join(library, 'alpha', 'SKILL.md'), 'linked marker\n');
  await writeText(join(profile.dshHome, 'AGENTS.md'), 'dsh-home rules\n');
  await writeText(join(profile.agentsHome, 'AGENTS.md'), 'agents-home rules\n');
  await writeText(join(profile.agentsHome, 'skills', 'plain', 'SKILL.md'), 'plain marker\n');
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await capture(profile, {
    approvedSourceRoots: [library],
    pluginConfigs: [{
      id: 'row-skill-files',
      slot: '@deepseek-ai/dsh-skill-filesystem',
      name: '@deepseek-ai/dsh-skill-filesystem',
      config: {
        dshHome: profile.dshHome,
        agentsHome: profile.agentsHome,
        customSkillDirs: [library],
      },
    }],
  });

  for (const key of [
    'file:instruction/dsh-home/AGENTS.md',
    'file:instruction/agents-home/AGENTS.md',
    'file:skill/dsh-home/alpha/SKILL.md',
    'file:skill/agents-home/plain/SKILL.md',
  ]) {
    assert.equal(snapshot.items.some((item) => item.key === key), true, `${key} must be captured`);
  }
  assert.equal(snapshot.omissions.some((omission) => (
    omission.reason === 'private-profile' && (omission.path === 'AGENTS.md' || omission.path === 'plain')
  )), false);
});

/* P1.3 RED at 35d23a2: protection for canonical @acme/canonical derived slot
 * `peer`, and that derived string became a canonical fact for the independent
 * package whose real name is `peer`, blocking its package/row/config and
 * changing explicit order results with installed-record order. */

const configPolicy = api.createPortablePolicy({
  pluginSchemas: {
    [CANONICAL]: { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } },
    [COLLIDING]: { fields: { maxBytes: { portability: 'portable', type: 'integer', min: 0 } } },
  },
});

function packageSnapshotItem(slot, canonical) {
  const value = {
    name: canonical,
    slot,
    version: '1.0.0',
    source: { kind: 'registry', name: canonical, version: '1.0.0', alias: slot },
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

function rowSnapshotItem(rowId, canonical, slot) {
  const value = { name: canonical, disabled: false };
  return {
    key: `plugin-row:${rowId}#${canonical}`,
    kind: 'setting',
    category: 'plugin',
    value,
    fingerprint: api.itemFingerprint('setting', value),
  };
}

function configSnapshotItem(rowId, canonical) {
  const item = settingItem(rowId, canonical, 'maxBytes', 9);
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

function collisionItems(requestedSibling) {
  return [
    packageSnapshotItem(COLLIDING, CANONICAL),
    packageSnapshotItem('sibling', COLLIDING),
    rowSnapshotItem('row-peer', CANONICAL, COLLIDING),
    rowSnapshotItem('row-sibling', COLLIDING, 'sibling'),
    configSnapshotItem('row-peer', CANONICAL),
    configSnapshotItem('row-sibling', COLLIDING),
    orderSnapshotItem('order:bundles', requestedSibling ? ['sibling'] : []),
    orderSnapshotItem('order:rows', requestedSibling ? ['row-sibling'] : []),
  ];
}

function collisionRecord(slot, canonical) {
  return {
    slot,
    name: canonical,
    version: '1.0.0',
    contentFingerprint: FULL,
    source: { kind: 'registry', name: canonical, version: '1.0.0', alias: slot },
  };
}

function collisionTarget(facts, permutation) {
  const records = [collisionRecord(COLLIDING, CANONICAL), collisionRecord('sibling', COLLIDING)];
  return {
    ...facts,
    installed: permutation === 'sibling-first' ? [...records].reverse() : records,
    bundleOrder: [COLLIDING, 'sibling'],
    rowOrder: ['row-peer', 'row-sibling'],
    rows: [
      { id: 'row-peer', name: CANONICAL, slot: COLLIDING, disabled: false, config: { maxBytes: 5 } },
      { id: 'row-sibling', name: COLLIDING, slot: 'sibling', disabled: false, config: { maxBytes: 5 } },
    ],
  };
}

function collisionSummary({ snapshot, target }) {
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

const collisionCases = [
  {
    name: 'canonical protection stays on its own aliases despite a slot-name collision',
    facts: { protectedPackages: [CANONICAL] },
    empty: {
      plugins: [[COLLIDING, 'blocked', 'protected-occupant'], ['sibling', 'keep', 'installed-content-match']],
      configs: [['row-peer', 5], ['row-sibling', 9]],
      refused: [['row-peer', 'self-package']],
      bundles: { preserved: [COLLIDING], removed: ['sibling'], effective: [COLLIDING] },
      rows: { preserved: ['row-peer'], removed: ['row-sibling'], effective: ['row-peer'] },
    },
    explicit: {
      plugins: [[COLLIDING, 'blocked', 'protected-occupant'], ['sibling', 'keep', 'installed-content-match']],
      configs: [['row-peer', 5], ['row-sibling', 9]],
      refused: [['row-peer', 'self-package']],
      bundles: { preserved: [COLLIDING], removed: [], effective: [COLLIDING, 'sibling'] },
      rows: { preserved: ['row-peer'], removed: [], effective: ['row-peer', 'row-sibling'] },
    },
  },
  {
    name: 'canonical exclusion stays on its own aliases despite a slot-name collision',
    facts: { excludePackages: [CANONICAL] },
    empty: {
      plugins: [[COLLIDING, 'blocked', 'protected-occupant'], ['sibling', 'keep', 'installed-content-match']],
      configs: [['row-peer', 5], ['row-sibling', 9]],
      refused: [['row-peer', 'self-package']],
      bundles: { preserved: [COLLIDING], removed: ['sibling'], effective: [COLLIDING] },
      rows: { preserved: ['row-peer'], removed: ['row-sibling'], effective: ['row-peer'] },
    },
    explicit: {
      plugins: [[COLLIDING, 'blocked', 'protected-occupant'], ['sibling', 'keep', 'installed-content-match']],
      configs: [['row-peer', 5], ['row-sibling', 9]],
      refused: [['row-peer', 'self-package']],
      bundles: { preserved: [COLLIDING], removed: [], effective: [COLLIDING, 'sibling'] },
      rows: { preserved: ['row-peer'], removed: [], effective: ['row-peer', 'row-sibling'] },
    },
  },
];

test('canonical and slot facts for two distinct packages survive a name collision and the M2 ZIP pipeline', async (t) => {
  for (const entry of collisionCases) {
    for (const requestedSibling of [false, true]) {
      const expected = requestedSibling ? entry.explicit : entry.empty;
      const directItems = collisionItems(requestedSibling);
      const restored = await api.snapshotFromEntries(
        readZip(createZip(api.snapshotEntries(snapshotWith(directItems, new Map()))))
        ,
      );
      const results = [];
      for (const permutation of ['canonical-first', 'sibling-first']) {
        const direct = collisionSummary({
          snapshot: snapshotWith(directItems, new Map()),
          target: collisionTarget(entry.facts, permutation),
        });
        const zip = collisionSummary({
          snapshot: restored,
          target: collisionTarget(entry.facts, permutation),
        });
        assert.deepEqual(zip, direct, `${entry.name}: ZIP round-trip must not change ${permutation}`);
        assert.deepEqual(direct, expected, `${entry.name}: ${permutation} requested=${requestedSibling}`);
        results.push(direct);
      }
      assert.deepEqual(results[0], results[1], `${entry.name}: installed-record order must not matter`);
    }
  }
});

/* P2 RED at 35d23a2: private metadata discovery materialized and probed every
 * recovery copy regardless of the traversal budget. */

test('private discovery stops at the traversal budget and fails closed without naming paths', async (t) => {
  const profile = await makeProfile(t);
  for (let index = 0; index < 64; index += 1) {
    const name = index === 0
      ? 'cordis.patch.yml.bak-1764300000000'
      : `cordis.patch.yml.bak-1764300000000-${index}`;
    await writeText(join(profile.profileDir, name), `backup-${index} ${CANARY.diagnostic}\n`);
  }
  await writeText(join(profile.dshHome, 'skills', 'alpha', 'SKILL.md'), 'ordinary marker\n');

  const snapshot = await capture(profile, { limits: { maxVisitedEntries: 3, maxOmissions: 3 } });
  assert.equal(
    snapshot.items.some((item) => item.kind === 'file'),
    false,
    'file capture must fail closed when the private boundary cannot be enumerated',
  );
  assert.equal(snapshot.blobs.size, 0);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.reason === 'private-boundary-unavailable' && omission.category === 'global'
  )));
  const omissionText = JSON.stringify(snapshot.omissions);
  assert.equal(omissionText.includes(profile.profileDir), false);
  assert.equal(omissionText.includes(CANARY.diagnostic), false);
});

test('a relative credentials-local path without a trusted Host cwd fails closed with a redacted omission', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  await writeText(join(library, 'alpha', 'SKILL.md'), 'ordinary marker\n');
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await capture(profile, {
    approvedSourceRoots: [library],
    pluginConfigs: [{
      id: 'row-credentials',
      slot: CREDENTIALS_LOCAL,
      name: CREDENTIALS_LOCAL,
      config: { path: 'fixtures/credentials.yaml' },
    }],
  });
  assert.equal(snapshot.items.some((item) => item.kind === 'file'), false);
  assert.equal(snapshot.blobs.size, 0);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.reason === 'private-boundary-unavailable' && omission.category === 'global'
  )));
  assert.equal(JSON.stringify(snapshot.omissions).includes('fixtures/credentials.yaml'), false);
});
