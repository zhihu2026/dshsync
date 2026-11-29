import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import * as state from '../../src/sync/state.mjs';

const { createFileStateStore, createMemoryStateStore } = state;
async function withStateExclusive(store, work) {
  assert.equal(typeof state.withStateExclusive, 'function');
  return state.withStateExclusive(store, work);
}

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dshsync-state-owner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('independent file store instances exclude one another and release after failure', async (t) => {
  const dir = await directory(t);
  const first = await createFileStateStore({ directory: dir });
  const second = await createFileStateStore({ directory: dir });
  let signal;
  const entered = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const running = withStateExclusive(first, async () => { signal(); await gate; throw new Error('fixture failure'); });
  try {
    await entered;
    await assert.rejects(withStateExclusive(second, async () => {}), { code: 'STATE_BUSY' });
  } finally {
    release();
    await assert.rejects(running, /fixture failure/);
  }
  assert.equal(await withStateExclusive(second, async () => 'available'), 'available');
  await assert.rejects(withStateExclusive(second, () => { throw new Error('synchronous failure'); }), /synchronous failure/);
  assert.equal(await withStateExclusive(first, async () => 'available again'), 'available again');
});

test('a live subprocess owns the file store until it exits and a new process takes over', async (t) => {
  const dir = await directory(t);
  const fileUrl = new URL('../../src/sync/state.mjs', import.meta.url).href;
  const source = `
    import { createFileStateStore, withStateExclusive } from ${JSON.stringify(fileUrl)};
    const store = await createFileStateStore({ directory: process.argv[1] });
    await withStateExclusive(store, async () => {
      process.stdout.write('locked\\n');
      await new Promise(() => { setInterval(() => {}, 1000); });
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const [chunk] = await once(child.stdout, 'data');
  assert.match(chunk.toString(), /locked/);
  const store = await createFileStateStore({ directory: dir });
  await assert.rejects(withStateExclusive(store, async () => {}), { code: 'STATE_BUSY' });
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  const other = await createFileStateStore({ directory: dir });
  let signal;
  const entered = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const attempts = [store, other].map((candidate) => withStateExclusive(candidate, async () => {
    signal();
    await gate;
    return 'recovered';
  }).then((value) => ({ value }), (error) => ({ code: error.code })));
  await entered;
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await Promise.all(attempts);
  assert.equal(results.filter((result) => result.value === 'recovered').length, 1);
  assert.equal(results.filter((result) => result.code === 'STATE_BUSY').length, 1);
});

test('an unsafe lock file is refused without touching its target', async (t) => {
  const dir = await directory(t);
  const target = join(dir, 'target');
  const path = join(dir, '.coordinator.lock');
  await writeFile(target, 'unchanged', { mode: 0o600 });
  await symlink(target, path);
  const store = await createFileStateStore({ directory: dir });
  await assert.rejects(withStateExclusive(store, async () => {}), { code: 'STATE_LOCK_INVALID' });
  assert.equal(await readFile(target, 'utf8'), 'unchanged');
  await rm(path);
  await writeFile(path, '', { mode: 0o600 });
  await chmod(path, 0o644);
  await assert.rejects(withStateExclusive(store, async () => {}), { code: 'STATE_LOCK_INVALID' });
  await chmod(path, 0o600);
  assert.equal(await withStateExclusive(store, async () => 'available'), 'available');
});

test('a file store fails closed on an unsupported platform', async (t) => {
  const dir = await directory(t);
  const fileUrl = new URL('../../src/sync/state.mjs', import.meta.url).href;
  const source = `
    import { createFileStateStore, withStateExclusive } from ${JSON.stringify(fileUrl)};
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const store = await createFileStateStore({ directory: process.argv[1] });
    try { await withStateExclusive(store, () => 'unsafe'); }
    catch (error) { process.stdout.write(error.code); }
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source, dir], { timeout: 30000 });
  assert.equal(stdout, 'STATE_LOCK_UNSUPPORTED');
  await assert.rejects(readFile(join(dir, '.coordinator.lock')), { code: 'ENOENT' });
});

test('the same injected store has bounded exclusion even without a lock method', async () => {
  const store = createMemoryStateStore();
  const injected = { read: () => store.read(), write: (value) => store.write(value) };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const running = withStateExclusive(injected, () => gate);
  try {
    await assert.rejects(withStateExclusive(injected, async () => {}), { code: 'STATE_BUSY' });
  } finally {
    release();
    await running;
  }
});
