import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as api from '../../src/snapshot/index.mjs';
import { rememberDirectoryIdentity } from '../../src/snapshot/files.mjs';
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

/* Spec P2 RED at b578fa6: the entry that crosses the name-byte cap was
 * inspected but not counted. Three equal-length names with a cap for two. */

test('the entry crossing the name-byte cap is counted as inspected', async (t) => {
  const root = await makeTemp(t, 'byte-count');
  for (const name of ['aaaaa', 'bbbbb', 'ccccc']) await writeText(join(root, name), 'x');
  const result = await runNative(listFrame({
    anchor: root,
    anchorIdentity: await identity(root),
    maxEntries: 10,
    maxBytes: 13,
  }));
  assert.equal(result.code, 2);
  assert.equal(result.stdout.length, 0);
  assert.match(result.stderr, /^ERR reason=name-bytes-limit entries=3 bytes=12\n$/);
});

/* Spec P1 guard: a chain that disagrees with an admitted intermediate fails
 * before any name is emitted. Ordinary synthetic dirs only. */

test('a nested listing chain with a wrong intermediate identity emits no names', async (t) => {
  const root = await makeTemp(t, 'chain-root');
  await writeText(join(root, 'child', 'leaf.txt'), 'x');
  const result = await runNative(listFrame({
    anchor: root,
    anchorIdentity: await identity(root),
    directories: [{ name: 'child', identity: '0:0' }],
    maxEntries: 10,
    maxBytes: 4096,
  }));
  assert.equal(result.code, 2);
  assert.equal(result.stdout.length, 0);
  assert.match(result.stderr, /^ERR reason=approved-directory-changed\n$/);
});

/* Spec P1: cumulative admitted identities are immutable in the capture state. */

test('remembering a directory identity does not refresh an admitted parent', async () => {
  const state = { directoryIdentities: new Map() };
  assert.deepEqual(await rememberDirectoryIdentity(state, '/fixture/parent', '1:2'), { identity: '1:2' });
  assert.deepEqual(
    await rememberDirectoryIdentity(state, '/fixture/parent', '9:9'),
    { reason: 'approved-directory-changed' },
  );
  assert.deepEqual(await rememberDirectoryIdentity(state, '/fixture/parent'), { identity: '1:2' });
  assert.deepEqual(state.directoryIdentities.get('/fixture/parent'), '1:2');
});

/* Ordinary nested capture remains deterministic with marker/resources. */

test('ordinary nested skill directories capture marker, nested resource and both AGENTS', async (t) => {
  const profile = await makeProfile(t);
  const skills = join(profile.dshHome, 'skills');
  await writeText(join(skills, 'alpha', 'SKILL.md'), 'marker\n');
  await writeText(join(skills, 'alpha', 'nested', 'notes.txt'), 'resource\n');
  await writeText(join(skills, 'alpha', 'nested', 'deeper', 'data.txt'), 'deeper\n');
  await writeText(join(profile.dshHome, 'AGENTS.md'), 'dsh rules\n');
  await writeText(join(profile.agentsHome, 'AGENTS.md'), 'agents rules\n');

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [],
  });
  for (const key of [
    'file:skill/dsh-home/alpha/SKILL.md',
    'file:skill/dsh-home/alpha/nested/notes.txt',
    'file:skill/dsh-home/alpha/nested/deeper/data.txt',
    'file:instruction/dsh-home/AGENTS.md',
    'file:instruction/agents-home/AGENTS.md',
  ]) {
    assert.equal(snapshot.items.some((item) => item.key === key), true, key);
  }
});
