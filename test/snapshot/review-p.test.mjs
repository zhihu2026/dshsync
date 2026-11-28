import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as api from '../../src/snapshot/index.mjs';
import { makeProfile, makeTemp, writeText } from './helpers.mjs';

const NATIVE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'snapshot', 'native', 'anchor-read');

async function identity(path) {
  const info = await stat(path, { bigint: true });
  return `${info.dev}:${info.ino}`;
}

function request({ anchor, anchorIdentity, directories = [], leaf, maxFileBytes, totalBytes, denyIdentities = [] }) {
  const fields = [anchor, anchorIdentity, String(directories.length)];
  for (const directory of directories) fields.push(directory.name, directory.identity);
  fields.push(
    leaf.name,
    leaf.identity,
    String(maxFileBytes),
    String(totalBytes),
    String(denyIdentities.length),
  );
  for (const deny of denyIdentities) fields.push(deny);
  return Buffer.from(`${fields.join('\0')}\0`, 'utf8');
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

/* Spec P2 RED at fcddcd8: a valid stable child whose root-relative parent
 * spelling is exactly `..assets` was rejected, while root-level AGENTS files
 * were already accepted. */

test('root-level AGENTS files and a valid ..assets skill directory both capture', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  await writeText(join(library, '..assets', 'SKILL.md'), 'ordinary marker\n');
  await writeText(join(library, '..assets', 'notes.txt'), 'ordinary asset\n');
  await writeText(join(profile.dshHome, 'AGENTS.md'), 'dsh rules\n');
  await writeText(join(profile.agentsHome, 'AGENTS.md'), 'agents rules\n');
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [library],
  });

  for (const key of [
    'file:skill/dsh-home/..assets/SKILL.md',
    'file:skill/dsh-home/..assets/notes.txt',
    'file:instruction/dsh-home/AGENTS.md',
    'file:instruction/agents-home/AGENTS.md',
  ]) {
    assert.equal(snapshot.items.some((item) => item.key === key), true, key);
  }
});

/* Spec P1 RED at fcddcd8: no executable, so no descriptor-relative ancestry
 * proof existed. The fixture is ordinary synthetic content and static ids. */

test('the shipped helper is a universal macOS executable that reads an ordinary anchored file', async (t) => {
  const root = await makeTemp(t, 'anchor-root');
  const file = join(root, 'ordinary.txt');
  await writeText(file, 'ordinary anchored bytes\n');

  const architectures = execFileSync('lipo', ['-info', NATIVE], { encoding: 'utf8' });
  assert.match(architectures, /arm64/);
  assert.match(architectures, /x86_64/);

  const result = await runNative(request({
    anchor: root,
    anchorIdentity: await identity(root),
    leaf: { name: 'ordinary.txt', identity: await identity(file) },
    maxFileBytes: 4096,
    totalBytes: 4096,
  }));
  assert.equal(result.code, 0);
  assert.equal(result.stdout.toString('utf8'), 'ordinary anchored bytes\n');
  assert.match(result.stderr, /^OK mode=6[0-7]{2} size=24\n$/);
});

test('the helper refuses a FIFO leaf without waiting for a writer', async (t) => {
  const root = await makeTemp(t, 'anchor-fifo');
  const fifo = join(root, 'pipe');
  await mkdir(root, { recursive: true });
  execFileSync('mkfifo', [fifo]);

  const result = await runNative(request({
    anchor: root,
    anchorIdentity: await identity(root),
    leaf: { name: 'pipe', identity: await identity(fifo) },
    maxFileBytes: 4096,
    totalBytes: 4096,
  }));
  assert.equal(result.code, 2);
  assert.equal(result.stdout.length, 0);
  assert.match(result.stderr, /^ERR reason=not-regular-file\n$/);
});

/* The launcher binds the anchor identity before any descriptor-relative walk. */

test('the anchored reader refuses an anchor identity disagreement and returns bytes only on agreement', async (t) => {
  const nativeReader = await import('../../src/snapshot/native-read.mjs');
  const root = await makeTemp(t, 'anchor-reader');
  const file = join(root, 'ordinary.txt');
  await writeText(file, 'anchored reader bytes\n');
  const anchorIdentity = await identity(root);
  const leafIdentity = await identity(file);
  const directories = [];
  const base = {
    anchor: root,
    anchorIdentity,
    directories,
    leaf: { name: 'ordinary.txt', identity: leafIdentity },
    maxFileBytes: 4096,
    totalBytes: 4096,
    denyIdentities: [],
  };

  const accepted = await nativeReader.readAnchoredFile(base);
  assert.equal(accepted.bytes.toString('utf8'), 'anchored reader bytes\n');

  const refused = await nativeReader.readAnchoredFile({ ...base, anchorIdentity: '0:0' });
  assert.equal(refused.reason, 'approved-directory-changed');
  assert.equal(refused.bytes, undefined);
});
