import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { symlink } from 'node:fs/promises';
import * as api from '../../src/snapshot/index.mjs';
import { makeProfile, writeText } from './helpers.mjs';

/* Spec P2 RED at d3f8539: the name-byte overflow branch returned before
 * registering the canonical directory, so a later stable alias rescanned it
 * and emitted a second marker (and exhausted a 600-entry cap). */

async function aliasSnapshot(t, limits) {
  const profile = await makeProfile(t);
  const skills = join(profile.dshHome, 'skills');
  await writeText(join(skills, 'alpha', 'SKILL.md'), 'alpha marker\n');
  for (let index = 0; index < 400; index += 1) {
    await writeText(join(skills, 'alpha', `${'x'.repeat(190)}-${index}`), 'v');
  }
  await symlink(join(skills, 'alpha'), join(skills, 'beta'));
  await writeText(join(skills, 'zeta', 'SKILL.md'), 'zeta marker\n');
  await writeText(join(profile.dshHome, 'AGENTS.md'), 'dsh rules\n');
  await writeText(join(profile.agentsHome, 'AGENTS.md'), 'agents rules\n');
  return api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [],
    limits,
  });
}

function assertAliasOutcome(snapshot) {
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/beta/SKILL.md'), false);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'beta' && omission.reason === 'duplicate-target'
  )));
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/zeta/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/agents-home/AGENTS.md'), true);
}

test('default limits: overflow branch registers the canonical directory for alias dedup', async (t) => {
  assertAliasOutcome(await aliasSnapshot(t));
});

test('600-entry cap: alias dedup preserves the sibling and second AGENTS after the overflow scan', async (t) => {
  assertAliasOutcome(await aliasSnapshot(t, { maxVisitedEntries: 600 }));
});
