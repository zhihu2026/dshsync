import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import { rememberDirectoryIdentity } from '../../src/snapshot/files.mjs';
import { makeProfile, makeTemp, writeText } from './helpers.mjs';

/* Spec P1: top-level skill origin is admitted/list-verified before a linked
 * marker whose target is allowed under a different explicit grant. */

test('a top-level linked marker under another grant captures only after the origin listing proof', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  await writeText(join(library, 'linked', 'SKILL.md'), 'linked marker\n');
  await writeText(join(library, 'linked', 'notes.txt'), 'linked resource\n');
  const skills = join(profile.dshHome, 'skills');
  await mkdir(join(skills, 'alpha'), { recursive: true });
  await symlink(join(library, 'linked', 'SKILL.md'), join(skills, 'alpha', 'SKILL.md'));
  await writeText(join(skills, 'alpha', 'resource.txt'), 'origin resource\n');

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [library],
  });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/resource.txt'), true);
});

/* Spec P1: a linked home keeps its explicit ancestor grant but records its
 * canonical home identity at admission before the first AGENTS read. */

test('an AGENTS read in a linked home under an explicit ancestor uses the admitted home identity', async (t) => {
  const root = await makeTemp(t, 'linked-home');
  const approved = join(root, 'approved');
  const realDsh = join(approved, 'dsh');
  const profileDir = join(realDsh, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  await writeText(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }));
  await writeText(join(realDsh, 'AGENTS.md'), 'linked home rules\n');
  const dshLink = join(root, 'dsh-link');
  await symlink(realDsh, dshLink);
  const agentsHome = join(root, 'agents');
  await mkdir(agentsHome, { recursive: true });
  await writeText(join(agentsHome, 'AGENTS.md'), 'agents rules\n');

  const snapshot = await api.captureSnapshot({
    profileDir,
    dshHome: dshLink,
    agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [approved],
  });
  assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/dsh-home/AGENTS.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/agents-home/AGENTS.md'), true);
});

/* Inert admission map: a newly admitted child is recorded once without
 * refreshing an already admitted parent; a later parent disagreement refused. */

test('inert admission ids keep the parent identity while recording a new child', async () => {
  const state = { directoryIdentities: new Map() };
  assert.deepEqual(await rememberDirectoryIdentity(state, '/fixture/home', '1:2'), { identity: '1:2' });
  assert.deepEqual(await rememberDirectoryIdentity(state, '/fixture/home/skills', '3:4'), { identity: '3:4' });
  assert.deepEqual(state.directoryIdentities.get('/fixture/home'), '1:2');
  assert.deepEqual(await rememberDirectoryIdentity(state, '/fixture/home', '9:9'), {
    reason: 'approved-directory-changed',
  });
  assert.deepEqual(state.directoryIdentities.get('/fixture/home'), '1:2');
});
