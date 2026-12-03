import test from 'node:test';
import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { captureSnapshot, snapshotEntries } from '../../src/snapshot/index.mjs';
import { makeProfile, writeText } from './helpers.mjs';

const dshVersion = '0.2.2-rc.5';

test('file watch targets follow capture admission and exclude disabled or private paths', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'approved-library');
  const skill = join(library, 'alpha');
  const privateDir = join(skill, 'local-data');
  const outsideDir = join(profile.home, 'outside-approval');
  await writeText(join(profile.dshHome, 'AGENTS.md'), 'instruction');
  await writeText(join(skill, 'SKILL.md'), '# Alpha');
  await writeText(join(skill, 'tools', 'run.sh'), 'exit 0');
  await writeText(join(privateDir, 'local.txt'), 'private fixture');
  await writeText(join(outsideDir, 'SKILL.md'), 'outside fixture');
  await symlink(outsideDir, join(library, 'outside-link'));
  await symlink(library, join(profile.dshHome, 'skills'));

  let targets;
  const snapshot = await captureSnapshot({
    ...profile, dshVersion, approvedSourceRoots: [library], privatePaths: [privateDir],
    fileWatch: { categories: ['skill'], onTargets: observed => { targets = observed; } },
  });
  assert.ok(Array.isArray(targets), 'capture should supply local watch targets');
  const byDirectory = new Map(targets.map(target => [target.directory, target]));
  assert.deepEqual([...byDirectory.keys()].sort(), [profile.dshHome, library, skill, join(skill, 'tools')].sort());
  assert.equal(byDirectory.get(profile.dshHome).accepts('skills'), true);
  assert.equal(byDirectory.get(profile.dshHome).accepts('AGENTS.md'), false);
  assert.equal(byDirectory.get(profile.dshHome).accepts('profiles'), false);
  assert.equal(byDirectory.get(library).accepts('.system'), false);
  assert.equal(byDirectory.get(skill).accepts('local-data'), false);
  assert.equal(byDirectory.get(skill).accepts('credentials'), false);
  assert.equal(byDirectory.get(skill).accepts('new-script.sh'), true);
  assert.equal(snapshotEntries(snapshot).some(({ data }) => data.includes(profile.home)), false);
});
