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

function request({ anchor, anchorIdentity, directories = [], leaf, fileMaxBytes, totalBytes, denyIdentities = [] }) {
  const fields = [anchor, anchorIdentity, String(directories.length)];
  for (const directory of directories) fields.push(directory.name, directory.identity);
  fields.push(
    leaf.name,
    leaf.identity,
    String(fileMaxBytes),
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

async function readFixture(t, label, content, { fileMaxBytes, totalBytes }) {
  const root = await makeTemp(t, label);
  const file = join(root, 'leaf.txt');
  await writeText(file, content);
  return runNative(request({
    anchor: root,
    anchorIdentity: await identity(root),
    leaf: { name: 'leaf.txt', identity: await identity(file) },
    fileMaxBytes,
    totalBytes,
  }));
}

/* Spec P1 at 9134e44: the baseline run's anchor test passed the exit-code
 * assertion but failed the reason match with `ERR reason=unavailable` (the old
 * parser rejected the new request frame); the absolute-path anchor open is a
 * separate source observation. This inert synthetic link verifies the
 * canonical-component no-follow contract on the fixed helper. */

test('native anchor resolution is a no-follow walk of the canonical components', async (t) => {
  const parent = await makeTemp(t, 'anchor-parent');
  const real = join(parent, 'real');
  await mkdir(join(real, 'root'), { recursive: true });
  const file = join(real, 'root', 'leaf.txt');
  await writeText(file, 'ordinary\n');
  const linked = join(parent, 'linked');
  await symlink(real, linked);

  const result = await runNative(request({
    anchor: join(linked, 'root'),
    anchorIdentity: await identity(join(real, 'root')),
    leaf: { name: 'leaf.txt', identity: await identity(file) },
    fileMaxBytes: 4096,
    totalBytes: 4096,
  }));
  assert.equal(result.code, 2);
  assert.match(result.stderr, /^ERR reason=approved-directory-unavailable\n$/);
});

/* Spec P2 RED at 9134e44: one cap conflated file and total budgets. */

test('file and total byte budgets keep distinct outcomes, including an empty file at limit zero', async (t) => {
  const empty = await readFixture(t, 'empty-zero', '', { fileMaxBytes: 0, totalBytes: 5 });
  assert.equal(empty.code, 0);
  assert.equal(empty.stdout.length, 0);
  assert.match(empty.stderr, /^OK mode=6[0-7]{2} size=0\n$/);

  const individual = await readFixture(t, 'file-limit', '0123456789', { fileMaxBytes: 5, totalBytes: 4 });
  assert.equal(individual.code, 2);
  assert.match(individual.stderr, /^ERR reason=file-too-large\n$/);

  const remaining = await readFixture(t, 'total-limit', '0123', { fileMaxBytes: 5, totalBytes: 3 });
  assert.equal(remaining.code, 2);
  assert.match(remaining.stderr, /^ERR reason=total-too-large\n$/);

  const exact = await readFixture(t, 'exact-limit', '0123', { fileMaxBytes: 5, totalBytes: 4 });
  assert.equal(exact.code, 0);
  assert.equal(exact.stdout.toString('utf8'), '0123');
});

/* Spec P2 RED at 9134e44: a synchronous spawn rejection escaped as a promise
 * rejection instead of a redacted omission. Contained adapter failure only. */

test('a synchronous launcher failure returns the redacted omission instead of aborting capture', async () => {
  const nativeReader = await import('../../src/snapshot/native-read.mjs');
  const result = await nativeReader.readAnchoredFile({
    anchor: '/fixture/approved-root',
    anchorIdentity: '1:2',
    directories: [],
    leaf: { name: 'leaf.txt', identity: '3:4' },
    maxBytes: 16,
    maxFileBytes: 16,
    totalBytes: 16,
    denyIdentities: [],
  }, {
    spawn() {
      throw new Error('synchronous launch failure');
    },
  });
  assert.deepEqual(result, { reason: 'anchored-read-unavailable' });
});

/* Spec P2 RED at 9134e44: the native parser appended a terminator and accepted
 * an unterminated frame. Trailing input is rejected on both sides. */

test('native request framing requires the final NUL and exact field count', async (t) => {
  const root = await makeTemp(t, 'framing');
  const file = join(root, 'leaf.txt');
  await writeText(file, 'ordinary\n');
  const frame = request({
    anchor: root,
    anchorIdentity: await identity(root),
    leaf: { name: 'leaf.txt', identity: await identity(file) },
    fileMaxBytes: 4096,
    totalBytes: 4096,
  });
  const unterminated = frame.subarray(0, frame.length - 1);
  const result = await runNative(unterminated);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /^ERR reason=unavailable\n$/);

  const fieldRoot = await makeTemp(t, 'framing-fields');
  const fieldFile = join(fieldRoot, 'leaf.txt');
  await writeText(fieldFile, 'ordinary\n');
  const short = Buffer.from([
    fieldRoot,
    await identity(fieldRoot),
    '0',
    'leaf.txt',
    await identity(fieldFile),
    '4096',
    '4096',
  ].join('\0') + '\0', 'utf8');
  const shortResult = await runNative(short);
  assert.equal(shortResult.code, 2);
  assert.match(shortResult.stderr, /^ERR reason=unavailable\n$/);

  const exact = request({
    anchor: fieldRoot,
    anchorIdentity: await identity(fieldRoot),
    leaf: { name: 'leaf.txt', identity: await identity(fieldFile) },
    fileMaxBytes: 4096,
    totalBytes: 4096,
  });
  const extra = Buffer.concat([exact.subarray(0, exact.length - 1), Buffer.from('\0extra\0', 'utf8')]);
  const extraResult = await runNative(extra);
  assert.equal(extraResult.code, 2);
  assert.match(extraResult.stderr, /^ERR reason=unavailable\n$/);
});

/* Capture-level zero file limit still admits an empty regular file. The
 * historical baseline attempt used an empty skill and stopped at its non-empty
 * marker; this committed fixture uses an eligible instruction file. */

test('an empty eligible instruction file captures when the per-file byte limit is zero', async (t) => {
  const profile = await makeProfile(t);
  await writeText(join(profile.dshHome, 'AGENTS.md'), '');

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    limits: { maxFileBytes: 0 },
  });
  assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/dsh-home/AGENTS.md'), true);
});
