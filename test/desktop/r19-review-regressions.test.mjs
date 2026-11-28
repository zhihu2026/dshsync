import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createTransaction, digestFile, installAction, makeFixture, makeLiveHost, RELEASE, requestWith } from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

async function requestFor(fixture, planRevision, order = null) {
  const version = '2.0.0'
  return {
    ...requestWith({
      planRevision,
      packages: [installAction('dsh-new-bundle', version, { kind: 'registry', name: 'dsh-new-bundle', version }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', version) })],
      rows: [{ row: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { zai: { reasoning: 'high' } } } }, change: { id: 'llm-pi-ai', changed: true, patch: 'update' } }],
      order,
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: '# review\n', contentDigest: digestFile('# review\n'), mode: 0o644 }] },
    }),
    semanticIdentity,
  }
}

async function committedFixture(planRevision = 'review-ordinary') {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture, { bundleReorder: true }) })
  const applied = await tx.apply(await requestFor(fixture, planRevision))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  return { fixture, tx, recordPath, original: JSON.parse(await readFile(recordPath, 'utf8')) }
}

async function corrupt(name, mutate) {
  await test(name, async () => {
    const context = await committedFixture()
    const record = structuredClone(context.original)
    mutate(record)
    await writeFile(context.recordPath, JSON.stringify(record))
    const fresh = await createTransaction(context.fixture, { host: makeLiveHost(context.fixture) })
    assert.deepEqual((await fresh.status()).lastCommitted.proof, { verificationState: 'unverified' })
  })
}

await corrupt('missing target package fails closed', (record) => { record.after.inventory.plugins = record.after.inventory.plugins.filter((entry) => entry.slot !== 'dsh-new-bundle') })
await corrupt('missing target order fails closed', (record) => { delete record.after.inventory.bundleOrder; delete record.verification.actual.bundleOrder })
await corrupt('changed DSH identity fails closed', (record) => { record.dshVersion = '0.0.0' })
await corrupt('changed exact registry source fails closed', (record) => { record.after.inventory.plugins.find((entry) => entry.slot === 'dsh-new-bundle').source.version = '2.0.1' })
await corrupt('empty target and actual fail closed', (record) => { record.after.inventory = { dshVersion: null, plugins: [], managedBundleOrder: null }; record.verification.actual = {} })
await corrupt('array image bytes fail closed', (record) => { record.after.files['package.json'] = Buffer.from(record.after.files['package.json']).toJSON().data })

test('guarded offline requires loaded activation evidence', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture)
  const applied = await first.apply(await requestFor(fixture, 'offline-loaded'))
  assert.equal(applied.status, 'restart-pending')
  const pending = (await first.status()).transaction
  const restarted = await createTransaction(fixture)
  const recovered = await restarted.recover({ expectedTransaction: pending, runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-loaded', inventory: await fixture.inventory() }) })
  assert.equal(recovered.status, 'committed', JSON.stringify(recovered))
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  for (const plugin of record.verification.actual.plugins.filter((entry) => entry.slot === 'dsh-new-bundle')) {
    delete plugin.loadedOriginVerified
    delete plugin.loadedVersion
  }
  await writeFile(recordPath, JSON.stringify(record))
  const fresh = await createTransaction(fixture)
  assert.deepEqual((await fresh.status()).lastCommitted.proof, { verificationState: 'unverified' })
})

test('deferred traces never fall through as ordinary proof', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const first = await createTransaction(fixture, { host })
  const applied = await first.apply({
    ...requestWith({ planRevision: 'deferred-trace', packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })], rows: [{ row: { id: 'new-row', name: 'dsh-new-bundle', config: { enabled: true } }, change: { id: 'new-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }] }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'activation-deferred')
  const pending = (await first.status()).transaction
  const restartedHost = makeLiveHost(fixture)
  restartedHost.bootId = 'boot-deferred'
  restartedHost.entries.push({ options: { id: 'new-row', name: 'dsh-new-bundle', config: { enabled: true } }, entryId: 'entry:new-row', fiber: {} })
  const base = restartedHost.inventory.bind(restartedHost)
  restartedHost.inventory = async () => {
    const result = await base()
    const entry = restartedHost.entries.find((candidate) => candidate.options.id === 'new-row')
    if (!result.rows.some((row) => row.id === 'new-row')) result.rows.push({ id: 'new-row', entryId: entry.entryId, slot: 'dsh-new-bundle', name: 'dsh-new-bundle', disabled: false, config: structuredClone(entry.options.config) })
    if (!result.rowOrder.includes('new-row')) result.rowOrder.push('new-row')
    return result
  }
  const restarted = await createTransaction(fixture, { host: restartedHost })
  assert.equal((await restarted.recover({ expectedTransaction: pending })).status, 'committed')
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))
  for (const mutate of [
    (record) => { delete record.reason; delete record.receiptApproval; delete record.receiptReplay },
    (record) => { record.effects.deferredPlan = {} },
  ]) {
    const record = structuredClone(original)
    mutate(record)
    await writeFile(recordPath, JSON.stringify(record))
    const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
    const status = await fresh.status()
    assert.equal(status.lastCommitted.receipt, undefined)
    assert.ok(status.lastCommitted.proof === undefined || status.lastCommitted.proof.verificationState === 'unverified')
  }
})

test('successful live order retry persists final controls and current raw digest', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { bundleReorder: true })
  let toggles = 0
  const setBundleEnabled = host.pluginManager.setBundleEnabled.bind(host.pluginManager)
  host.pluginManager.setBundleEnabled = async (name, enabled) => {
    toggles += 1
    return setBundleEnabled(name, enabled)
  }
  const desiredManaged = ['dsh-other-bundle', 'dsh-new-bundle']
  const originalInventory = host.inventory.bind(host)
  let forcedVerificationFailure = false
  let retryObserved = false
  host.inventory = async () => {
    const result = await originalInventory()
    const managed = result.bundleOrder.filter((name) => desiredManaged.includes(name))
    if (!forcedVerificationFailure && JSON.stringify(managed) === JSON.stringify(desiredManaged)) {
      forcedVerificationFailure = true
      return {
        ...result,
        bundleOrder: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', 'dsh-new-bundle', 'dsh-other-bundle'],
      }
    }
    if (forcedVerificationFailure) retryObserved = true
    return result
  }
  const request = await requestFor(fixture, 'order-retry', {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', ...desiredManaged],
    rows: [],
    managedSlots: desiredManaged,
  })
  request.packages.actions.push(installAction('dsh-other-bundle', '1.0.0', { kind: 'registry', name: 'dsh-other-bundle', version: '1.0.0' }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-other-bundle', '1.0.0'),
  }))
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(request)
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  assert.equal(retryObserved, true)
  assert.ok(toggles >= 4, `expected a reorder retry, saw ${String(toggles)} toggles`)
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  const finalManifest = JSON.parse(await fixture.file('package.json'))
  assert.deepEqual(finalManifest.dsh.profile.bundles.slice(-2), desiredManaged)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const status = await fresh.status()
  assert.equal(status.lastCommitted.proof.verificationState, 'verified')
  assert.equal(status.lastCommitted.proof.rawAfterDigest, await fresh.localDigest())
  assert.deepEqual(JSON.parse(record.after.files['package.json']).dsh.profile.bundles.slice(-2), desiredManaged)
})
