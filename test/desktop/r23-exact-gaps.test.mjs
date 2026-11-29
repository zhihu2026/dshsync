import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createTransaction, digestFile, installAction, makeFixture, makeLiveHost, requestWith,
} from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

async function installRequest(fixture, planRevision, extra = {}) {
  return {
    ...requestWith({
      planRevision,
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
      ...extra,
    }),
    semanticIdentity,
  }
}

async function committedPath(fixture) {
  return join(fixture.profileDir, '.dshsync', 'last-committed.json')
}

test('protocol absent with residual modern binding is explicitly unverified', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await tx.apply(await installRequest(fixture, 'downgrade-protocol'))).status, 'committed')
  const path = await committedPath(fixture)
  const record = JSON.parse(await readFile(path, 'utf8'))
  delete record.ordinaryProofProtocol
  await writeFile(path, JSON.stringify(record))
  assert.deepEqual((await tx.status()).lastCommitted.proof, { verificationState: 'unverified' })
})

test('deferred reason with modern ordinary residue and malformed deferred proof is rejected', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'mixed-deferred', {
    rows: [{ row: { id: 'new-row', name: 'dsh-new-bundle', config: { enabled: true } }, change: { id: 'new-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const pending = (await tx.status()).transaction
  const nextHost = makeLiveHost(fixture)
  nextHost.bootId = 'boot-mixed'
  nextHost.entries.push({ options: { id: 'new-row', name: 'dsh-new-bundle', config: { enabled: true } }, entryId: 'entry:new-row', fiber: {} })
  const baseInventory = nextHost.inventory.bind(nextHost)
  nextHost.inventory = async () => {
    const result = await baseInventory()
    if (!result.rows.some((row) => row.id === 'new-row')) result.rows.push({ id: 'new-row', entryId: 'entry:new-row', slot: 'dsh-new-bundle', name: 'dsh-new-bundle', disabled: false, config: { enabled: true } })
    if (!result.rowOrder.includes('new-row')) result.rowOrder.push('new-row')
    return result
  }
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  journal.receiptReplay = null
  journal.after.inventory.plugins = []
  journal.ordinaryProofProtocol = 'dshsync/desktop-ordinary-proof@2'
  journal.ordinaryPlanBinding = { version: 2, digest: `sha256:${'0'.repeat(64)}` }
  await writeFile(journalPath, JSON.stringify(journal))
  const restarted = await createTransaction(fixture, { host: nextHost })
  const recovered = await restarted.recover({ expectedTransaction: pending })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal((await readFile(journalPath, 'utf8')).length > 0, true)
})

test('healthy live install preserves proof after approved Host transition', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const normal = await tx.apply(await installRequest(fixture, 'normal-install'))
  assert.equal(normal.status, 'committed', JSON.stringify(normal))
  const status = await tx.status()
  assert.equal(status.lastCommitted.proof.verificationState, 'verified')
  assert.equal(status.lastCommitted.proof.rawAfterDigest, await tx.localDigest())
})

test('independent edit during pre-write inventory does not become approved control', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  let call = 0
  const base = host.inventory.bind(host)
  host.inventory = async () => {
    call += 1
    const result = await base()
    if (call === 3) {
      const manifest = JSON.parse(await fixture.file('package.json'))
      manifest.description = 'independent pre-write edit'
      await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
    }
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'pre-write-edit'))
  assert.notEqual(applied.status, 'committed', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted, null)
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.description, 'independent pre-write edit')
})

test('independent edit during late reorder is preserved without proof', async () => {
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
    if (toggles === 8) {
      const manifest = JSON.parse(await fixture.file('package.json'))
      manifest.description = 'independent reorder edit'
      await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
      await chmod(join(fixture.profileDir, 'package.json'), 0o600)
    }
    return result
  }
  const desired = ['dsh-other-bundle', 'dsh-new-bundle']
  const request = await installRequest(fixture, 'late-reorder-edit')
  request.order = { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', ...desired], rows: [], managedSlots: desired }
  request.packages.actions.push(installAction('dsh-other-bundle', '1.0.0', { kind: 'registry', name: 'dsh-other-bundle', version: '1.0.0' }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-other-bundle', '1.0.0'),
  }))
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(request)
  assert.ok(toggles >= 8, `expected eight reorder toggles, saw ${String(toggles)}`)
  assert.notEqual(applied.status, 'committed', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted, null)
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.description, 'independent reorder edit')
  assert.equal((await stat(join(fixture.profileDir, 'package.json'))).mode & 0o777, 0o600)
})
