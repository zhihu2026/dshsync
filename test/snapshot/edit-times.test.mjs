import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { captureSnapshot, snapshotEntries, snapshotFromEntries } from '../../src/snapshot/index.mjs';
import { makeProfile, writeText } from './helpers.mjs';

const dshVersion = '0.2.2-rc.5';

async function setMtime(path, milliseconds) {
  const at = new Date(milliseconds);
  await utimes(path, at, at);
}

test('capture binds modification times to canonical file keys even when bytes are shared', async (t) => {
  const profile = await makeProfile(t);
  const instruction = join(profile.dshHome, 'AGENTS.md');
  const agentsInstruction = join(profile.agentsHome, 'AGENTS.md');
  const library = join(profile.home, 'library');
  const script = join(library, 'alpha', 'tools', 'run.sh');
  const marker = join(library, 'alpha', 'SKILL.md');
  await writeText(instruction, 'shared bytes\n');
  await writeText(agentsInstruction, 'shared bytes\n');
  await writeText(marker, '# Alpha\n');
  await writeText(script, 'exit 0\n');
  await symlink(library, join(profile.dshHome, 'skills'));
  await setMtime(instruction, 1_700_000_000_125);
  await setMtime(agentsInstruction, 1_700_000_001_250);
  await setMtime(marker, 1_700_000_002_500);
  await setMtime(script, 1_700_000_003_875);

  const snapshot = await captureSnapshot({ ...profile, dshVersion, approvedSourceRoots: [library] });
  assert.deepEqual(snapshot.editTimes, {
    'file:instruction/dsh-home/AGENTS.md': 1_700_000_000_125,
    'file:instruction/agents-home/AGENTS.md': 1_700_000_001_250,
    'file:skill/dsh-home/alpha/SKILL.md': 1_700_000_002_500,
    'file:skill/dsh-home/alpha/tools/run.sh': 1_700_000_003_875,
  });
  assert.equal(snapshot.blobs.size, 3);

  const entries = snapshotEntries(snapshot);
  assert.equal(entries.some(({ data }) => data.includes('editTimes') || data.includes(profile.home)), false);
  assert.equal(Object.hasOwn(await snapshotFromEntries(entries), 'editTimes'), false);
});

test('capture omits unusable and private file times without dropping a portable file', async (t) => {
  const profile = await makeProfile(t);
  const instruction = join(profile.dshHome, 'AGENTS.md');
  const omitted = join(profile.profileDir, 'private-source.md');
  await writeText(instruction, 'portable\n');
  await setMtime(instruction, 0);
  await writeText(omitted, 'fixture-private\n');
  await mkdir(profile.agentsHome);
  await symlink(omitted, join(profile.agentsHome, 'AGENTS.md'));

  const snapshot = await captureSnapshot({ ...profile, dshVersion });
  assert.deepEqual(snapshot.items.filter(({ kind }) => kind === 'file').map(({ key }) => key), [
    'file:instruction/dsh-home/AGENTS.md',
  ]);
  assert.deepEqual(snapshot.editTimes, {});
});
