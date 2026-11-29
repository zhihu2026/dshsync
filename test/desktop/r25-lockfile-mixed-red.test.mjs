import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTransaction, digestFile, installAction, makeFixture, makeLiveHost, requestWith } from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

async function installRequest(fixture, revision) {
  return {
    ...requestWith({
      planRevision: revision,
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
    }),
    semanticIdentity,
  }
}

async function committedPath(fixture) {
  return join(fixture.profileDir, '.dshsync', 'last-committed.json')
}

for (const [name, change] of [
  ['lockfile settings', (text) => `${text}\nsettings:\n  autoInstallPeers: false\n`],
  ['lockfile specifier', (text) => text.replace('specifier: 2.0.0', 'specifier: 9.9.9')],
]) {
  test(`independent ${name} edit is rejected`, async () => {
    const fixture = await makeFixture()
    const host = makeLiveHost(fixture)
    const install = host.pluginManager.installBundle.bind(host.pluginManager)
    host.pluginManager.installBundle = async (...args) => {
      const result = await install(...args)
      const lockPath = join(fixture.profileDir, 'pnpm-lock.yaml')
      await writeFile(lockPath, change(await readFile(lockPath, 'utf8')))
      return result
    }
    const tx = await createTransaction(fixture, { host })
    const applied = await tx.apply(await installRequest(fixture, `lock-${name}`))
    assert.notEqual(applied.status, 'committed', JSON.stringify(applied))
    assert.equal((await tx.status()).lastCommitted, null)
  })
}

test('file-only commit rejects an unrelated lockfile edit', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, {
    host,
      testHooks: {
        afterLiveFiles: async () => {
          const lockPath = join(fixture.profileDir, 'pnpm-lock.yaml')
          await writeFile(lockPath, `${await readFile(lockPath, 'utf8')}\nsettings:\n  autoInstallPeers: false\n`)
        },
      },
    })
  const data = '# file only\n'
  const applied = await tx.apply({
    ...requestWith({
      planRevision: 'file-only-lock',
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
    }),
    semanticIdentity,
  })
  assert.notEqual(applied.status, 'committed', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted, null)
})

test('strict deferred commit with ordinary residue does not emit a receipt', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const first = await createTransaction(fixture, { host })
  const applied = await first.apply({
    ...requestWith({
      planRevision: 'deferred-with-ordinary',
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
      rows: [{ row: { id: 'new-row', name: 'dsh-new-bundle', config: { enabled: true } }, change: { id: 'new-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
    }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const pending = (await first.status()).transaction
  const nextHost = makeLiveHost(fixture)
  nextHost.bootId = 'boot-deferred-ordinary'
  nextHost.entries.push({ options: { id: 'new-row', name: 'dsh-new-bundle', config: { enabled: true } }, entryId: 'entry:new-row', fiber: {} })
  const baseInventory = nextHost.inventory.bind(nextHost)
  nextHost.inventory = async () => {
    const result = await baseInventory()
    const entry = nextHost.entries.find((candidate) => candidate.options.id === 'new-row')
    if (!result.rows.some((row) => row.id === 'new-row')) result.rows.push({ id: 'new-row', entryId: entry.entryId, slot: 'dsh-new-bundle', name: 'dsh-new-bundle', disabled: false, config: structuredClone(entry.options.config) })
    if (!result.rowOrder.includes('new-row')) result.rowOrder.push('new-row')
    return result
  }
  const restarted = await createTransaction(fixture, { host: nextHost })
  assert.equal((await restarted.recover({ expectedTransaction: pending })).status, 'committed')
  const path = await committedPath(fixture)
  const record = JSON.parse(await readFile(path, 'utf8'))
  record.ordinaryProofProtocol = 'dshsync/desktop-ordinary-proof@2'
  record.ordinaryPlanBinding = { version: 2, digest: `sha256:${'0'.repeat(64)}` }
  await writeFile(path, JSON.stringify(record))
  const status = await restarted.status()
  assert.equal(status.lastCommitted.receipt, undefined)
  assert.deepEqual(status.lastCommitted.proof, { verificationState: 'unverified' })
})

for (const field of ['receiptReplay', 'receiptApproval', 'receiptBinding']) {
  test(`modern pending checkpoint with ${field} residue stays pending`, async () => {
    const fixture = await makeFixture()
    const first = await createTransaction(fixture)
    await first.apply(await installRequest(fixture, `pending-${field}`))
    const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    journal[field] = null
    await writeFile(journalPath, JSON.stringify(journal))
    const before = await readFile(journalPath, 'utf8')
    const recovered = await (await createTransaction(fixture)).recover({ expectedTransaction: (await first.status()).transaction })
    assert.equal(recovered.ok, false, JSON.stringify(recovered))
    assert.equal(await readFile(journalPath, 'utf8'), before)
  })
}
