import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import { makeProfile, makeTemp, writeText } from './helpers.mjs';

/* Spec P2 RED at a8d8aa1: a direct top-level skill marker was dropped when
 * only the resource listing exceeded the per-directory name-byte cap. Ordinary
 * synthetic files only, with the entry count far below the shared budget. */

test('a top-level marker survives a resource name-byte overflow and the omission is scoped to the directory', async (t) => {
  const profile = await makeProfile(t);
  const skills = join(profile.dshHome, 'skills');
  await writeText(join(skills, 'alpha', 'SKILL.md'), 'alpha marker\n');
  for (let index = 0; index < 400; index += 1) {
    await writeText(join(skills, 'alpha', `${'x'.repeat(190)}-${index}`), 'v');
  }
  await writeText(join(skills, 'zeta', 'SKILL.md'), 'zeta marker\n');
  await writeText(join(profile.dshHome, 'AGENTS.md'), 'dsh rules\n');
  await writeText(join(profile.agentsHome, 'AGENTS.md'), 'agents rules\n');

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [],
  });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/zeta/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/agents-home/AGENTS.md'), true);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'alpha' && omission.reason === 'name-bytes-limit'
  )));
  assert.equal(snapshot.omissions.some((omission) => omission.path === 'alpha/SKILL.md'), false);
});
