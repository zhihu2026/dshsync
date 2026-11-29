import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { createTransaction, digestFile, installAction, makeFixture, makeLiveHost, makeRequest, RELEASE } from './helpers.mjs'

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

test('attempt metadata retains only the bounded approved digests', async (t) => {
  const { files, tx } = await fixture(t)
  const attempt = await authorize(tx)
  const input = {
    ...request(attempt),
    expectedLocalDigest: await tx.localDigest(),
    semanticIdentity: {
      approvedSnapshotDigest: `sha256:${'1'.repeat(64)}`,
      approvedLocalDigest: `sha256:${'2'.repeat(64)}`,
      expectedAfterSnapshotDigest: `sha256:${'3'.repeat(64)}`,
      unrelatedPrivateValue: 'fixture-only-private-value',
      oversized: 'x'.repeat(10000),
    },
  }
  assert.equal((await tx.apply(input)).status, 'committed')
  const bytes = await readFile(join(files.profileDir, '.dshsync', 'sync-attempt.json'), 'utf8')
  const recorded = JSON.parse(bytes)
  assert.equal(bytes.includes('fixture-only-private-value'), false)
  assert.ok(bytes.length < 2048)
  assert.deepEqual(Object.keys(recorded.semanticIdentity).sort(), ['approvedLocalDigest', 'approvedSnapshotDigest', 'expectedAfterSnapshotDigest'])
})

test('non-string digest values do not enter attempt metadata', async (t) => {
  const { files, tx } = await fixture(t)
  const attempt = await authorize(tx)
  const input = {
    ...request(attempt),
    expectedLocalDigest: await tx.localDigest(),
    semanticIdentity: {
      approvedSnapshotDigest: `sha256:${'1'.repeat(64)}`,
      approvedLocalDigest: [`sha256:${'2'.repeat(64)}`],
      expectedAfterSnapshotDigest: `sha256:${'3'.repeat(64)}`,
    },
  }
  assert.equal((await tx.apply(input)).status, 'rejected')
  const recorded = JSON.parse(await readFile(join(files.profileDir, '.dshsync', 'sync-attempt.json'), 'utf8'))
  assert.equal(recorded.semanticIdentity, undefined)
})

test('a prior commit cannot acknowledge a different running execution', async (t) => {
  const { files, tx } = await fixture(t)
  const attempt = await authorize(tx)
  assert.equal((await tx.apply(request(attempt))).status, 'committed')
  const path = join(files.profileDir, '.dshsync', 'sync-attempt.json')
  const record = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...record, state: 'running', executionId: '33333333-3333-4333-8333-333333333333' }))
  const result = await tx.acknowledgeSyncAttempt(attempt)
  assert.notEqual(result.status, 'acknowledged', JSON.stringify(result))
  assert.equal(JSON.parse(await readFile(path, 'utf8')).state, 'running')
})

test('a corrupted commit identity cannot acknowledge a running execution', async (t) => {
  for (const mutate of [
    (record) => { record.dshVersion = '0.0.0' },
    (record) => { record.mode = record.mode === 'live' ? 'offline' : 'live' },
    (record) => { record.requestSummary.planRevision = 'other-plan' },
  ]) {
    const { files, tx } = await fixture(t)
    const attempt = await authorize(tx)
    assert.equal((await tx.apply(request(attempt))).status, 'committed')
    const attemptPath = join(files.profileDir, '.dshsync', 'sync-attempt.json')
    const attemptRecord = JSON.parse(await readFile(attemptPath, 'utf8'))
    await writeFile(attemptPath, JSON.stringify({ ...attemptRecord, state: 'running' }))
    const commitPath = join(files.profileDir, '.dshsync', 'last-committed.json')
    const commit = JSON.parse(await readFile(commitPath, 'utf8'))
    mutate(commit)
    await writeFile(commitPath, JSON.stringify(commit))
    const result = await tx.acknowledgeSyncAttempt(attempt)
    assert.notEqual(result.status, 'acknowledged', JSON.stringify(result))
    assert.equal(JSON.parse(await readFile(attemptPath, 'utf8')).state, 'running')
  }
})

async function rolledBackFixture(t) {
  let fail = true
  const { files, options, tx } = await fixture(t, { testHooks: { afterLiveFiles: async () => { if (fail) { fail = false; throw new Error('fixture failure') } } } })
  const attempt = await authorize(tx)
  const path = join(files.agentsHome, 'AGENTS.md')
  await writeFile(path, 'original\n')
  const data = 'approved\n'
  const input = {
    ...request(attempt),
    expectedLocalDigest: await tx.localDigest(),
    semanticIdentity: { approvedSnapshotDigest: `sha256:${'1'.repeat(64)}`, approvedLocalDigest: `sha256:${'2'.repeat(64)}`, expectedAfterSnapshotDigest: `sha256:${'3'.repeat(64)}` },
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }
  const failed = await tx.apply(input)
  assert.equal(failed.status, 'failed', JSON.stringify(failed))
  assert.equal(failed.rollback?.status, 'rolled-back', JSON.stringify(failed))
  assert.equal(failed.rollback?.previousUsable, true)
  assert.equal(await readFile(path, 'utf8'), 'original\n')
  assert.equal((await tx.status()).transaction, null)
  const rollbackPath = join(files.profileDir, '.dshsync', 'last-rollback.json')
  const attemptPath = join(files.profileDir, '.dshsync', 'sync-attempt.json')
  const rollback = JSON.parse(await readFile(rollbackPath, 'utf8'))
  const recorded = JSON.parse(await readFile(attemptPath, 'utf8'))
  return { files, options, tx, attempt, path, data, input, rollbackPath, attemptPath, rollback, recorded }
}

test('a verified file rollback records the attempt and permits a guarded retry', async (t) => {
  const f = await rolledBackFixture(t)
  assert.equal(f.rollback.planRevision, f.attempt.planRevision)
  assert.equal(f.rollback.verification.ok, true)
  assert.equal(f.recorded.state, 'rolled-back')
  assert.equal(f.recorded.rollbackTransactionId, f.rollback.id)
  assert.equal(f.recorded.executionId, f.rollback.syncAttemptExecutionId)
  const rebuilt = await createTransaction(f.files, { ...f.options, testHooks: {} })
  const retried = await rebuilt.apply(f.input)
  assert.equal(retried.status, 'committed', JSON.stringify(retried))
  assert.equal(await readFile(f.path, 'utf8'), f.data)
})

test('a durable rollback survives interruption before the attempt state update', async (t) => {
  const f = await rolledBackFixture(t)
  const running = { ...f.recorded, state: 'running' }
  delete running.rollbackTransactionId
  await writeFile(f.attemptPath, JSON.stringify(running))
  const rebuilt = await createTransaction(f.files, { ...f.options, testHooks: {} })
  const retried = await rebuilt.apply(f.input)
  assert.equal(retried.status, 'committed', JSON.stringify(retried))
  assert.equal(await readFile(f.path, 'utf8'), f.data)
})

test('a rollback from an earlier execution cannot authorize a different in-flight execution', async (t) => {
  const f = await rolledBackFixture(t)
  const running = { ...f.recorded, state: 'running', executionId: '33333333-3333-4333-8333-333333333333' }
  delete running.rollbackTransactionId
  await writeFile(f.attemptPath, JSON.stringify(running))
  const rebuilt = await createTransaction(f.files, { ...f.options, testHooks: {} })
  const retried = await rebuilt.apply(f.input)
  assert.equal(retried.status, 'rejected', JSON.stringify(retried))
  assert.equal(retried.code, 'sync-attempt-unverified', JSON.stringify(retried))
  assert.equal(await readFile(f.path, 'utf8'), 'original\n')
})

test('a mismatched or unverified rollback record cannot authorize a retry', async (t) => {
  for (const change of [
    (record) => { record.id = 'another-transaction' },
    (record) => { record.planRevision = 'other-plan' },
    (record) => { record.requestSummary.planRevision = 'other-plan' },
    (record) => { record.dshVersion = '0.0.0' },
    (record) => { record.verification.ok = false },
    (record) => { record.verification.mismatches.push({ code: 'contradictory' }) },
    (record) => { record.before.digest = `sha256:${'f'.repeat(64)}` },
    (record) => { record.before.files['package.json'] += '\n' },
    (record) => { record.requestSummary.semanticIdentity.approvedSnapshotDigest = `sha256:${'f'.repeat(64)}` },
  ]) {
    const f = await rolledBackFixture(t)
    change(f.rollback)
    await writeFile(f.rollbackPath, JSON.stringify(f.rollback))
    const rebuilt = await createTransaction(f.files, { ...f.options, testHooks: {} })
    const retried = await rebuilt.apply(f.input)
    assert.equal(retried.status, 'rejected', JSON.stringify(retried))
    assert.equal(retried.code, 'sync-attempt-unverified', JSON.stringify(retried))
    assert.equal(await readFile(f.path, 'utf8'), 'original\n')
  }
})

test('a verified offline install rollback retains its token and permits a guarded retry', async (t) => {
  const files = await makeFixture()
  t.after(() => rm(files.root, { recursive: true, force: true }))
  const options = { verifyNow: async () => files.inventory(), isProcessAlive: () => false, scanProcesses: async () => [], lockWaitMs: 0 }
  const tx = await createTransaction(files, options)
  const attempt = await authorize(tx)
  const controls = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml']
  const before = await Promise.all(controls.map((name) => readFile(join(files.profileDir, name))))
  const input = {
    ...request(attempt),
    expectedLocalDigest: await tx.localDigest(),
    semanticIdentity: { approvedSnapshotDigest: `sha256:${'1'.repeat(64)}`, approvedLocalDigest: `sha256:${'2'.repeat(64)}`, expectedAfterSnapshotDigest: `sha256:${'3'.repeat(64)}` },
    packages: { actions: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await files.packageFingerprint('dsh-new-bundle', '2.0.0') })], blocked: false },
  }
  files.runner.failFrozen.push({ message: 'fixture install failure' })
  const failed = await tx.apply(input)
  assert.equal(failed.status, 'failed', JSON.stringify(failed))
  assert.equal(failed.rollback?.status, 'rolled-back', JSON.stringify(failed))
  assert.equal(failed.rollback?.previousUsable, true)
  assert.deepEqual(await Promise.all(controls.map((name) => readFile(join(files.profileDir, name)))), before)
  const record = JSON.parse(await readFile(join(files.profileDir, '.dshsync', 'sync-attempt.json'), 'utf8'))
  assert.equal(record.state, 'rolled-back')
  assert.equal(record.token, attempt.token)
  const rebuilt = await createTransaction(files, options)
  const retried = await rebuilt.apply(input)
  assert.equal(retried.status, 'committed', JSON.stringify(retried))
  assert.equal(JSON.parse(await files.file('package.json')).dependencies['dsh-new-bundle'], '2.0.0')
})

test('a failed rollback never authorizes another execution or retirement', async (t) => {
  const files = await makeFixture()
  t.after(() => rm(files.root, { recursive: true, force: true }))
  const host = makeLiveHost(files, { failVerify: true, failRollback: true })
  const tx = await createTransaction(files, { host, lockWaitMs: 0, isProcessAlive: () => true })
  const attempt = await authorize(tx)
  const input = {
    ...request(attempt),
    expectedLocalDigest: await tx.localDigest(),
    semanticIdentity: { approvedSnapshotDigest: `sha256:${'1'.repeat(64)}`, approvedLocalDigest: `sha256:${'2'.repeat(64)}`, expectedAfterSnapshotDigest: `sha256:${'3'.repeat(64)}` },
    packages: { actions: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await files.packageFingerprint('dsh-new-bundle', '2.0.0') })], blocked: false },
  }
  const failed = await tx.apply(input)
  assert.equal(failed.status, 'failed', JSON.stringify(failed))
  assert.equal(failed.rollback?.status, 'rollback-failed', JSON.stringify(failed))
  assert.notEqual(failed.rollback?.previousUsable, true)
  assert.notEqual((await tx.retireSyncAttempt(attempt)).status, 'retired')
  assert.equal((await tx.apply(input)).code, 'sync-attempt-unverified')
  assert.ok((await tx.status()).transaction)
})

test('a verified rollback can retire its token before a new attempt', async (t) => {
  const f = await rolledBackFixture(t)
  const rebuilt = await createTransaction(f.files, { ...f.options, testHooks: {} })
  assert.equal((await rebuilt.retireSyncAttempt(f.attempt)).status, 'retired')
  assert.equal((await rebuilt.apply(f.input)).code, 'sync-attempt-retired')
  assert.equal((await rebuilt.acknowledgeSyncAttempt(f.attempt)).status, 'acknowledged')
  assert.equal((await rebuilt.beginSyncAttempt({ planRevision: 'new-plan#attempt-2' })).status, 'authorized')
  assert.equal(await readFile(f.path, 'utf8'), 'original\n')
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
