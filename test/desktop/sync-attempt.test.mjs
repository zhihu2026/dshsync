import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { createTransaction, digestFile, makeFixture, makeLiveHost, makeRequest, RELEASE } from './helpers.mjs'

const identity = 'plan-r1#attempt-11111111-1111-4111-8111-111111111111'

async function fixture(t, extra = {}) {
  const files = await makeFixture()
  t.after(() => rm(files.root, { recursive: true, force: true }))
  const options = { host: makeLiveHost(files), lockWaitMs: 0, isProcessAlive: () => true, ...extra }
  return { files, options, tx: await createTransaction(files, options) }
}

async function authorize(tx) {
  assert.equal(typeof tx.beginSyncAttempt, 'function')
  const result = await tx.beginSyncAttempt({ planRevision: identity })
  assert.equal(result.status, 'authorized', JSON.stringify(result))
  assert.equal(typeof result.token, 'string')
  return { planRevision: identity, token: result.token }
}

function request(attempt) {
  return makeRequest({ planRevision: attempt.planRevision, syncAttempt: attempt })
}

test('retirement survives reconstruction and fences a delayed original request', async (t) => {
  const { files, options, tx } = await fixture(t)
  const attempt = await authorize(tx)
  const rebuilt = await createTransaction(files, options)
  const retired = await rebuilt.retireSyncAttempt(attempt)
  assert.equal(retired.status, 'retired', JSON.stringify(retired))
  const late = await tx.apply(request(attempt))
  assert.equal(late.status, 'rejected', JSON.stringify(late))
  assert.equal(late.code, 'sync-attempt-retired', JSON.stringify(late))
  const blocked = await rebuilt.beginSyncAttempt({ planRevision: 'another-plan#attempt-222' })
  assert.notEqual(blocked.status, 'authorized', JSON.stringify(blocked))
  assert.equal((await rebuilt.acknowledgeSyncAttempt(attempt)).status, 'acknowledged')
  assert.equal((await rebuilt.beginSyncAttempt({ planRevision: 'another-plan#attempt-222' })).status, 'authorized')
  assert.equal((await tx.apply(request(attempt))).status, 'rejected')
})

test('retirement in another process fences the original process', async (t) => {
  const { files, tx } = await fixture(t)
  const attempt = await authorize(tx)
  const moduleUrl = new URL('../../src/desktop/index.mjs', import.meta.url).href
  const input = {
    profileDir: files.profileDir, dshHome: files.dshHome, agentsHome: files.agentsHome,
    stageRoot: files.stageRoot, appDir: files.appDir, cliPath: files.cliPath,
    pnpmPath: files.pnpmPath, descriptorPath: files.descriptorPath, attempt, release: RELEASE,
  }
  const source = `
    import { createDesktopTransaction } from ${JSON.stringify(moduleUrl)};
    const input = JSON.parse(process.argv[1]);
    const tx = createDesktopTransaction({
      profileDir: input.profileDir,
      roots: { 'dsh-home': input.dshHome, 'agents-home': input.agentsHome },
      release: { appDir: input.appDir, cliPath: input.cliPath, pnpmPath: input.pnpmPath, descriptorPath: input.descriptorPath, expected: input.release },
      stageRoot: input.stageRoot, runner: { run: async () => ({}) },
      readInventory: async () => ({}), fingerprintPackage: async () => '', lockWaitMs: 0,
    });
    process.stdout.write(JSON.stringify(await tx.retireSyncAttempt(input.attempt)));
  `
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source, JSON.stringify(input)], { timeout: 30000 })
  assert.equal(JSON.parse(stdout).status, 'retired')
  const late = await tx.apply(request(attempt))
  assert.equal(late.code, 'sync-attempt-retired', JSON.stringify(late))
})

test('a completed writer cannot be retired as untouched', async (t) => {
  const { tx } = await fixture(t)
  const attempt = await authorize(tx)
  const result = await tx.apply(request(attempt))
  assert.equal(result.status, 'committed', JSON.stringify(result))
  const retired = await tx.retireSyncAttempt(attempt)
  assert.equal(retired.status, 'effect-possible', JSON.stringify(retired))
  assert.notEqual((await tx.beginSyncAttempt({ planRevision: 'other#attempt-2' })).status, 'authorized')
})

test('acknowledging a verified commit recovers a crash before the attempt record update', async (t) => {
  const { files, options, tx } = await fixture(t)
  const attempt = await authorize(tx)
  const result = await tx.apply(request(attempt))
  assert.equal(result.status, 'committed', JSON.stringify(result))
  const path = join(files.profileDir, '.dshsync', 'sync-attempt.json')
  const record = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...record, state: 'running' }))
  const rebuilt = await createTransaction(files, options)
  assert.equal((await rebuilt.retireSyncAttempt(attempt)).status, 'effect-possible')
  assert.equal((await rebuilt.acknowledgeSyncAttempt(attempt)).status, 'acknowledged')
  assert.equal((await rebuilt.apply(request(attempt))).code, 'sync-attempt-retired')
})

test('an interrupted writer remains fenced after reconstruction', async (t) => {
  const { files, options, tx } = await fixture(t, { testHooks: { interruptDuring: 'file-inflight' } })
  const attempt = await authorize(tx)
  const data = '# approved\n'
  const interrupted = await tx.apply({
    ...request(attempt),
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  })
  assert.equal(interrupted.code, 'interrupted', JSON.stringify(interrupted))
  assert.equal((await tx.status()).transaction.state, 'applying')
  const rebuilt = await createTransaction(files, { ...options, testHooks: {} })
  const retired = await rebuilt.retireSyncAttempt(attempt)
  assert.equal(retired.status, 'effect-possible', JSON.stringify(retired))
  assert.notEqual((await rebuilt.beginSyncAttempt({ planRevision: 'other#attempt-4' })).status, 'authorized')
})

test('a writer holding the ownership lock cannot be retired', async (t) => {
  let signal
  const entered = new Promise((resolve) => { signal = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { files, options, tx } = await fixture(t)
  const inventory = options.host.inventory.bind(options.host)
  options.host.inventory = async () => { signal(); await gate; return inventory() }
  const attempt = await authorize(tx)
  const running = tx.apply(request(attempt))
  let refusal
  try {
    await entered
    const rebuilt = await createTransaction(files, options)
    refusal = await rebuilt.retireSyncAttempt(attempt)
  } finally {
    release()
    await running
  }
  assert.notEqual(refusal.status, 'retired', JSON.stringify(refusal))
  assert.equal(refusal.code, 'lock-timeout', JSON.stringify(refusal))
  assert.equal((await tx.retireSyncAttempt(attempt)).status, 'effect-possible')
})

test('a corrupt last commit cannot prove an authorized attempt untouched', async (t) => {
  const { files, tx } = await fixture(t)
  const attempt = await authorize(tx)
  await writeFile(join(files.profileDir, '.dshsync', 'last-committed.json'), '{broken')
  assert.notEqual((await tx.retireSyncAttempt(attempt)).status, 'retired')
})

test('an unidentifiable last commit cannot prove the attempt untouched', async (t) => {
  const { files, tx } = await fixture(t)
  const attempt = await authorize(tx)
  const path = join(files.profileDir, '.dshsync', 'sync-attempt.json')
  const record = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(join(files.profileDir, '.dshsync', 'last-committed.json'), JSON.stringify({ schema: record.schema, state: 'committed' }))
  assert.notEqual((await tx.retireSyncAttempt(attempt)).status, 'retired')
})

test('retirement is rechecked against a journal that appeared afterward', async (t) => {
  const { files, options, tx } = await fixture(t)
  const attempt = await authorize(tx)
  assert.equal((await tx.retireSyncAttempt(attempt)).status, 'retired')
  const other = await createTransaction(files, { ...options, testHooks: { interruptDuring: 'file-inflight' } })
  const data = '# other\n'
  const interrupted = await other.apply(makeRequest({
    planRevision: 'independent-plan',
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(interrupted.code, 'interrupted', JSON.stringify(interrupted))
  assert.equal((await other.status()).transaction.state, 'applying')
  assert.notEqual((await tx.retireSyncAttempt(attempt)).status, 'retired')
  assert.notEqual((await tx.acknowledgeSyncAttempt(attempt)).status, 'acknowledged')
})

test('an unreadable attempt record cannot authorize or retire', async (t) => {
  const { files, tx } = await fixture(t)
  const attempt = await authorize(tx)
  await writeFile(join(files.profileDir, '.dshsync', 'sync-attempt.json'), '{broken')
  assert.notEqual((await tx.retireSyncAttempt(attempt)).status, 'retired')
  assert.notEqual((await tx.beginSyncAttempt({ planRevision: 'new#attempt-3' })).status, 'authorized')
  assert.equal((await tx.apply(request(attempt))).status, 'rejected')
})
