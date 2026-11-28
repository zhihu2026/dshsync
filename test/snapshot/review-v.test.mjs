import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, stat, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as api from '../../src/snapshot/index.mjs';
import { resolveScopedBinding } from '../../src/snapshot/files.mjs';
import { makeProfile, makeTemp, writeText } from './helpers.mjs';

const NATIVE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'snapshot', 'native', 'anchor-read');

async function identity(path) {
  const info = await stat(path, { bigint: true });
  return `${info.dev}:${info.ino}`;
}

function runNative(payload, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(NATIVE, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const result = {
        code: killed ? 'timeout' : code,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString('utf8'),
      };
      if (killed) reject(Object.assign(new Error('native helper timed out'), result));
      else resolve(result);
    });
    child.stdin.end(payload);
  });
}

function listFrame({ anchor, anchorIdentity, directories = [], maxEntries, maxBytes }) {
  const fields = ['list', anchor, anchorIdentity, String(directories.length)];
  for (const directory of directories) fields.push(directory.name, directory.identity);
  fields.push(String(maxEntries), String(maxBytes));
  return Buffer.from(`${fields.join('\0')}\0`, 'utf8');
}

/* Spec P1 RED at c77029b: a broad scoped anchor won over the narrower explicit
 * root that actually authorized the target. Inert maps only. */

test('a narrower exact explicit grant wins over a broad scoped binding', () => {
  const scoped = { anchor: '/fixture/home', identity: '1:2' };
  const exact = { anchor: '/fixture/home/skills', identity: '3:4' };
  const scopedBindings = new Map([['skill:dsh-home', scoped]]);
  const explicitBindings = new Map([['/fixture/home/skills', exact]]);
  const chosen = resolveScopedBinding(
    scopedBindings,
    explicitBindings,
    'skill:dsh-home',
    '/fixture/home/skills',
    '/fixture/home/skills/alpha',
  );
  assert.deepEqual(chosen, exact);
});

/* Spec P1: a zero-hop listing must still verify the admitted directory identity. */

test('the listing wrapper refuses an anchor identity disagreement with no names', async (t) => {
  const nativeReader = await import('../../src/snapshot/native-read.mjs');
  const root = await makeTemp(t, 'zero-hop');
  await writeText(join(root, 'alpha.txt'), 'a');
  const result = await nativeReader.listAnchoredDirectory({
    anchor: root,
    anchorIdentity: '0:0',
    directories: [],
    maxEntries: 8,
    maxBytes: 4096,
  });
  assert.equal(result.reason, 'approved-directory-changed');
  assert.equal(result.entries, undefined);
});

/* Spec P2 RED at c77029b: a per-directory name-byte overflow used the shared
 * work-limit reason and stopped later siblings and the second AGENTS root.
 * Ordinary synthetic files only. */

test('a name-byte refusal is distinct from shared entry exhaustion and emits no names', async (t) => {
  const root = await makeTemp(t, 'byte-limit');
  const longDirectory = join(root, 'long');
  await mkdir(longDirectory, { recursive: true });
  for (let index = 0; index < 400; index += 1) {
    await writeText(join(longDirectory, `${'x'.repeat(190)}-${index}`), 'v');
  }
  const result = await runNative(listFrame({
    anchor: root,
    anchorIdentity: await identity(root),
    directories: [{ name: 'long', identity: await identity(longDirectory) }],
    maxEntries: 5000,
    maxBytes: 65536,
  }));
  assert.equal(result.code, 2);
  assert.equal(result.stdout.length, 0);
  assert.match(result.stderr, /^ERR reason=name-bytes-limit entries=[0-9]+ bytes=[0-9]+\n$/);
});

test('a byte-limited nested directory does not suppress sibling skills or the second AGENTS root', async (t) => {
  const profile = await makeProfile(t);
  const skills = join(profile.dshHome, 'skills');
  await writeText(join(skills, 'alpha', 'SKILL.md'), 'alpha marker\n');
  const longDirectory = join(skills, 'alpha', 'long');
  await mkdir(longDirectory, { recursive: true });
  for (let index = 0; index < 400; index += 1) {
    await writeText(join(longDirectory, `${'x'.repeat(190)}-${index}`), 'v');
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
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/zeta/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/agents-home/AGENTS.md'), true);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.path === 'alpha/long' && omission.reason === 'name-bytes-limit'
  )));
});

/* Spec P2 RED at c77029b: default localeCompare selected the älias alias while
 * the locale-independent order must select zeta. */

test('alias selection uses locale-independent entry ordering', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  await writeText(join(library, 'canonical', 'SKILL.md'), 'canonical marker\n');
  const skills = join(profile.dshHome, 'skills');
  await mkdir(skills, { recursive: true });
  await symlink(join(library, 'canonical'), join(skills, 'älias'));
  await symlink(join(library, 'canonical'), join(skills, 'zeta'));

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [library],
  });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/zeta/SKILL.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/älias/SKILL.md'), false);
});
