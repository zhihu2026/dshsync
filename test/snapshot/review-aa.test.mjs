import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, stat, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as api from '../../src/snapshot/index.mjs';
import { makeProfile, makeTemp, writeText } from './helpers.mjs';

const NATIVE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'snapshot', 'native', 'anchor-read');

async function identity(path) {
  const info = await stat(path, { bigint: true });
  return `${info.dev}:${info.ino}`;
}

function runNative(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(NATIVE, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({
      code,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }));
    child.stdin.end(payload);
  });
}

function listFrame({ anchor, anchorIdentity, directories = [], maxEntries, maxBytes }) {
  const fields = ['list', anchor, anchorIdentity, String(directories.length)];
  for (const directory of directories) fields.push(directory.name, directory.identity);
  fields.push(String(maxEntries), String(maxBytes));
  return Buffer.from(`${fields.join('\0')}\0`, 'utf8');
}

async function crossingEntries(directory) {
  const result = await runNative(listFrame({
    anchor: directory,
    anchorIdentity: await identity(directory),
    maxEntries: 1000,
    maxBytes: 65536,
  }));
  assert.equal(result.code, 2);
  const match = /ERR reason=name-bytes-limit entries=([0-9]+)/.exec(result.stderr);
  assert.notEqual(match, null);
  return Number(match[1]);
}

async function aliasFixture(t, { longNames, oversizedMarker, limits }) {
  const profile = await makeProfile(t);
  const skills = join(profile.dshHome, 'skills');
  const library = join(profile.home, 'library');
  await mkdir(join(skills, 'alpha'), { recursive: true });
  if (oversizedMarker) {
    await writeText(join(library, 'approved-skill', 'SKILL.md'), 'x'.repeat(32));
    await symlink(join(library, 'approved-skill', 'SKILL.md'), join(skills, 'alpha', 'SKILL.md'));
  } else {
    await writeText(join(skills, 'alpha', 'SKILL.md'), 'linked marker\n');
  }
  for (let index = 0; index < 400; index += 1) {
    const name = longNames ? `${'x'.repeat(190)}-${index}` : `r${String(index).padStart(4, '0')}`;
    await writeText(join(skills, 'alpha', name), 'v');
  }
  await symlink(join(skills, 'alpha'), join(skills, 'beta'));
  await writeText(join(skills, 'zeta', 'SKILL.md'), '');
  await writeText(join(profile.dshHome, 'AGENTS.md'), '');
  await writeText(join(profile.agentsHome, 'AGENTS.md'), '');

  return api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: oversizedMarker ? [library] : [],
    limits: oversizedMarker ? { maxFileBytes: 8, ...limits } : limits,
  });
}

function hasItem(snapshot, key) {
  return snapshot.items.some((item) => item.key === key);
}

/* Spec P2 RED at fff7ba0: a refused marker's verified listing was not cached,
 * so a stable alias rescanned and could exhaust the reduced budget. */

test('short-name refused marker: alias dedup preserves later sibling and both AGENTS', async (t) => {
  const snapshot = await aliasFixture(t, {
    longNames: false,
    oversizedMarker: true,
    limits: { maxVisitedEntries: 600 },
  });
  assert.equal(hasItem(snapshot, 'file:skill/dsh-home/alpha/SKILL.md'), false);
  assert.equal(hasItem(snapshot, 'file:skill/dsh-home/beta/SKILL.md'), false);
  assert.ok(snapshot.omissions.some((o) => o.path === 'beta' && o.reason === 'duplicate-target'));
  assert.equal(hasItem(snapshot, 'file:skill/dsh-home/zeta/SKILL.md'), true);
  assert.equal(hasItem(snapshot, 'file:instruction/agents-home/AGENTS.md'), true);
});

test('long-name refused marker: byte overflow listing still dedups the alias', async (t) => {
  const snapshot = await aliasFixture(t, {
    longNames: true,
    oversizedMarker: true,
    limits: { maxVisitedEntries: 600 },
  });
  assert.equal(hasItem(snapshot, 'file:skill/dsh-home/alpha/SKILL.md'), false);
  assert.equal(hasItem(snapshot, 'file:skill/dsh-home/beta/SKILL.md'), false);
  assert.ok(snapshot.omissions.some((o) => o.path === 'beta' && o.reason === 'duplicate-target'));
  assert.equal(hasItem(snapshot, 'file:skill/dsh-home/zeta/SKILL.md'), true);
  assert.equal(hasItem(snapshot, 'file:instruction/agents-home/AGENTS.md'), true);
});

/* Spec P2: when the crossing entry lands exactly on the shared cap, the
 * verified in-budget marker still completes; no extra scan is allowed. */

test('exact shared cap: the crossing entry is charged and the in-budget marker survives', async (t) => {
  const profile = await makeProfile(t);
  const skills = join(profile.dshHome, 'skills');
  await writeText(join(skills, 'alpha', 'SKILL.md'), 'marker\n');
  for (let index = 0; index < 400; index += 1) {
    await writeText(join(skills, 'alpha', `${'x'.repeat(190)}-${index}`), 'v');
  }
  await symlink(join(skills, 'alpha'), join(skills, 'beta'));
  await writeText(join(skills, 'zeta', 'SKILL.md'), '');
  await writeText(join(profile.dshHome, 'AGENTS.md'), '');
  await writeText(join(profile.agentsHome, 'AGENTS.md'), '');
  const crossing = await crossingEntries(join(skills, 'alpha'));

  const exact = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [],
    limits: { maxVisitedEntries: crossing + 3 },
  });
  assert.equal(hasItem(exact, 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.ok(exact.omissions.some((o) => o.path === 'alpha' && o.reason === 'name-bytes-limit'));
  assert.equal(hasItem(exact, 'file:skill/dsh-home/beta/SKILL.md'), false);

  const over = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [],
    limits: { maxVisitedEntries: crossing + 2 },
  });
  assert.equal(hasItem(over, 'file:skill/dsh-home/alpha/SKILL.md'), false);
  assert.ok(over.omissions.some((o) => o.path === 'alpha' && o.reason === 'work-limit'));

  const room = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [],
    limits: { maxVisitedEntries: crossing + 4 },
  });
  assert.equal(hasItem(room, 'file:skill/dsh-home/alpha/SKILL.md'), true);
  assert.equal(hasItem(room, 'file:skill/dsh-home/zeta/SKILL.md'), true);
  assert.equal(hasItem(room, 'file:instruction/agents-home/AGENTS.md'), true);
});
