import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createTransaction, digestFile, installAction, makeFixture, makeLiveHost, requestWith,
} from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

async function packageRequest(fixture, planRevision, files = true) {
  const data = '# reviewer d\n'
  return {
    ...requestWith({
      planRevision,
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
      ...(files ? { files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] } } : {}),
    }),
    semanticIdentity,
  }
}

async function journalPath(fixture) {
  return join(fixture.profileDir, '.dshsync', 'transaction.json')
}

async function mutateJournal(fixture, mutate) {
  const path = await journalPath(fixture)
  const journal = JSON.parse(await readFile(path, 'utf8'))
  mutate(journal)
  await writeFile(path, JSON.stringify(journal))
  return path
}

async function assertNoProof(fixture) {
  const status = await createTransaction(fixture, { host: makeLiveHost(fixture) }).then((tx) => tx.status())
  assert.equal(status.lastCommitted, null, JSON.stringify(status.lastCommitted))
}

test('guarded offline rejects incomplete modern checkpoint before committing', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture)
  await first.apply(await packageRequest(fixture, 'offline-incomplete'))
  const expectedTransaction = (await first.status()).transaction
  await mutateJournal(fixture, (journal) => { journal.after.inventory.plugins = [] })
  const restarted = await createTransaction(fixture)
  const recovered = await restarted.recover({
    expectedTransaction,
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-d-offline', inventory: await fixture.inventory() }),
  })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal((await readFile(await journalPath(fixture), 'utf8')).length > 0, true)
  await assertNoProof(fixture)
})

test('guarded live new boot rejects incomplete modern checkpoint before committing', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  live.state.restartRequired = true
  const first = await createTransaction(fixture, { host: live })
  const applied = await first.apply(await packageRequest(fixture, 'live-incomplete'))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const expectedTransaction = (await first.status()).transaction
  await mutateJournal(fixture, (journal) => { journal.after.inventory.plugins = [] })
  const nextHost = makeLiveHost(fixture)
  nextHost.bootId = 'boot-d-live'
  const restarted = await createTransaction(fixture, { host: nextHost })
  const recovered = await restarted.recover({ expectedTransaction })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal((await readFile(await journalPath(fixture), 'utf8')).length > 0, true)
  await assertNoProof(fixture)
})

test('modern checkpoint without binding is rejected before committing', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture)
  await first.apply(await packageRequest(fixture, 'missing-binding'))
  const expectedTransaction = (await first.status()).transaction
  await mutateJournal(fixture, (journal) => {
    delete journal.ordinaryPlanBinding
    journal.after.inventory.plugins = []
  })
  const restarted = await createTransaction(fixture)
  const recovered = await restarted.recover({
    expectedTransaction,
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-d-missing', inventory: await fixture.inventory() }),
  })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  await assertNoProof(fixture)
})

test('pre-M13 semantic journal recovers without proof', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture)
  await first.apply(await packageRequest(fixture, 'legacy'))
  const expectedTransaction = (await first.status()).transaction
  await mutateJournal(fixture, (journal) => {
    delete journal.ordinaryProofProtocol
    delete journal.ordinaryPlanBinding
  })
  const restarted = await createTransaction(fixture)
  const recovered = await restarted.recover({
    expectedTransaction,
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-d-legacy', inventory: await fixture.inventory() }),
  })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  const committed = (await restarted.status()).lastCommitted
  assert.equal(Object.hasOwn(committed, 'proof'), false, JSON.stringify(committed))
})

test('actual late reorder commits final order after two real toggle passes', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { bundleReorder: true })
  let toggles = 0
  let enableCount = 0
  let firstPassCorrupted = false
  const setBundleEnabled = host.pluginManager.setBundleEnabled.bind(host.pluginManager)
  host.pluginManager.setBundleEnabled = async (name, enabled) => {
    toggles += 1
    if (enabled) enableCount += 1
    const result = await setBundleEnabled(name, enabled)
    if (!firstPassCorrupted && enableCount === 2) {
      firstPassCorrupted = true
      const manifest = JSON.parse(await fixture.file('package.json'))
      manifest.dsh.profile.bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', 'dsh-new-bundle', 'dsh-other-bundle']
      await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
    }
    return result
  }
  const desired = ['dsh-other-bundle', 'dsh-new-bundle']
  const request = await packageRequest(fixture, 'late-reorder', false)
  request.order = { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', ...desired], rows: [], managedSlots: desired }
  request.packages.actions.push(installAction('dsh-other-bundle', '1.0.0', { kind: 'registry', name: 'dsh-other-bundle', version: '1.0.0' }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-other-bundle', '1.0.0'),
  }))
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(request)
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  assert.ok(toggles >= 8, `expected two real reorder passes, saw ${String(toggles)}`)
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.deepEqual(manifest.dsh.profile.bundles.slice(-2), desired)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const status = await fresh.status()
  assert.equal(status.lastCommitted.proof.verificationState, 'verified')
  assert.equal(status.lastCommitted.proof.rawAfterDigest, await fresh.localDigest())
})

for (const [name, change] of [
  ['content', async (fixture) => {
    const manifest = JSON.parse(await fixture.file('package.json'))
    manifest.description = 'independent edit'
    await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  }],
  ['mode', async (fixture) => { await chmod(join(fixture.profileDir, 'package.json'), 0o600) }],
]) {
  test(`file-only commit preserves unrelated control ${name} edit`, async () => {
    const fixture = await makeFixture()
    await chmod(join(fixture.profileDir, 'package.json'), 0o640)
    const tx = await createTransaction(fixture, {
      host: makeLiveHost(fixture),
      testHooks: { afterLiveFiles: async () => { await change(fixture) } },
    })
    const data = '# file only\n'
    const before = await tx.localDigest()
    const applied = await tx.apply({
      ...requestWith({
        localDigest: before,
        files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
      }),
      semanticIdentity,
    })
    assert.notEqual(applied.status, 'committed', JSON.stringify(applied))
    await assertNoProof(fixture)
  })
}

test('restricted umask cannot reduce an approved portable file mode', () => {
  const script = `
    import { stat } from 'node:fs/promises'
    import { join } from 'node:path'
    import { pathToFileURL } from 'node:url'
    const helpers = await import(pathToFileURL(join(process.cwd(), 'test/desktop/helpers.mjs')).href)
    process.umask(0o027)
    const fixture = await helpers.makeFixture()
    const tx = await helpers.createTransaction(fixture, { host: helpers.makeLiveHost(fixture) })
    const data = '# umask child\\n'
    const semanticIdentity = {
      approvedSnapshotDigest: 'sha256:' + 'a'.repeat(64),
      approvedLocalDigest: 'sha256:' + 'b'.repeat(64),
      expectedAfterSnapshotDigest: 'sha256:' + 'c'.repeat(64),
    }
    const applied = await tx.apply({
      ...helpers.requestWith({ files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: helpers.digestFile(data), mode: 0o644 }] } }),
      semanticIdentity,
    })
    const info = await stat(join(fixture.agentsHome, 'AGENTS.md'))
    const status = await tx.status()
    console.log(JSON.stringify({ status: applied.status, mode: info.mode & 0o777, proof: status.lastCommitted?.proof?.verificationState }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
  })
  assert.equal(result.status, 0, result.stderr)
  const facts = JSON.parse(result.stdout.trim().split('\n').pop())
  assert.equal(facts.status, 'committed', JSON.stringify(facts))
  assert.equal(facts.mode, 0o644, JSON.stringify(facts))
  assert.equal(facts.proof, 'verified', JSON.stringify(facts))
})

test('marked committed records expose unverified proof when binding is unusable', async () => {
  for (const [name, mutate] of [
    ['missing binding', (record) => { delete record.ordinaryProofBinding }],
    ['unknown protocol', (record) => { record.ordinaryProofProtocol = 'dshsync/desktop-ordinary-proof@future' }],
  ]) {
    const fixture = await makeFixture()
    const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
    assert.equal((await tx.apply(await packageRequest(fixture, `status-${name}`, false))).status, 'committed')
    const path = join(fixture.profileDir, '.dshsync', 'last-committed.json')
    const record = JSON.parse(await readFile(path, 'utf8'))
    mutate(record)
    await writeFile(path, JSON.stringify(record))
    const status = await tx.status()
    assert.deepEqual(status.lastCommitted.proof, { verificationState: 'unverified' }, name)
  }
})
