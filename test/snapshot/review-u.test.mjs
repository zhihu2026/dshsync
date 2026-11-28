import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as api from '../../src/snapshot/index.mjs';
import { makeProfile, makeTemp, writeText } from './helpers.mjs';

const NATIVE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'snapshot', 'native', 'anchor-read');

async function identity(path) {
  const info = await stat(path, { bigint: true });
  return `${info.dev}:${info.ino}`;
}

function runNative(payload, { timeoutMs = 2000 } = {}) {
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

/* Spec P1 RED at 5257d74: the helper had no descriptor-relative listing
 * operation, so enumeration still used a pathname. Ordinary synthetic dirs. */

test('the native helper lists an admitted directory through its verified descriptor', async (t) => {
  const root = await makeTemp(t, 'listing-root');
  await writeText(join(root, 'alpha.txt'), 'a');
  await writeText(join(root, 'beta.txt'), 'b');

  const frame = listFrame({
    anchor: root,
    anchorIdentity: await identity(root),
    maxEntries: 8,
    maxBytes: 4096,
  });
  const result = await runNative(frame);
  assert.equal(result.code, 0);
  const names = result.stdout.toString('utf8').split('\0').filter((name) => name.length > 0);
  assert.deepEqual(names.sort(), ['alpha.txt', 'beta.txt']);
  assert.match(result.stderr, /^OK entries=2 bytes=19\n$/);
});

test('listing failure consumes no names and reports a root-only redacted budget reason', async (t) => {
  const root = await makeTemp(t, 'listing-budget');
  for (const name of ['a', 'b', 'c']) await writeText(join(root, name), 'x');

  const result = await runNative(listFrame({
    anchor: root,
    anchorIdentity: await identity(root),
    maxEntries: 2,
    maxBytes: 4096,
  }));
  assert.equal(result.code, 2);
  assert.equal(result.stdout.length, 0);
  assert.match(result.stderr, /^ERR reason=work-limit\n$/);

  const changed = await runNative(listFrame({
    anchor: root,
    anchorIdentity: '0:0',
    maxEntries: 8,
    maxBytes: 4096,
  }));
  assert.equal(changed.code, 2);
  assert.equal(changed.stdout.length, 0);
  assert.match(changed.stderr, /^ERR reason=approved-directory-changed\n$/);
});

test('the wrapper returns bounded entries only after the listing succeeded', async (t) => {
  const nativeReader = await import('../../src/snapshot/native-read.mjs');
  const root = await makeTemp(t, 'listing-wrapper');
  await writeText(join(root, 'alpha.txt'), 'a');
  const result = await nativeReader.listAnchoredDirectory({
    anchor: root,
    anchorIdentity: await identity(root),
    directories: [],
    maxEntries: 8,
    maxBytes: 4096,
  });
  assert.deepEqual(result.entries, ['alpha.txt']);
  assert.equal(result.count, 1);
});

/* Spec P2 RED at 5257d74: a shared pathname-keyed scoped map dropped the
 * agents home when its canonical directory equals the DSH skills root. */

test('ordinary overlapping home and skill roots independently retain both logical scopes', async (t) => {
  const profile = await makeProfile(t);
  const shared = join(profile.dshHome, 'skills');
  await mkdir(shared, { recursive: true });
  await writeText(join(shared, 'AGENTS.md'), 'agents rules\n');
  await writeText(join(shared, 'alpha', 'SKILL.md'), 'skill marker\n');

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: shared,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [],
  });
  assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/agents-home/AGENTS.md'), true);
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
});
