import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createTransaction, digestFile, installAction, makeFixture, makeLiveHost, RELEASE, requestWith,
} from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

async function installNew(fixture, version = '2.0.0') {
  return installAction('dsh-new-bundle', version, { kind: 'registry', name: 'dsh-new-bundle', version }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', version),
  })
}

async function committedRequest(fixture, planRevision) {
  return {
    ...requestWith({
      planRevision,
      packages: [await installNew(fixture)],
      rows: [{ row: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { zai: { reasoning: 'high' } } } }, change: { id: 'llm-pi-ai', changed: true, patch: 'update' } }],
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: '# ordinary proof\n', contentDigest: digestFile('# ordinary proof\n'), mode: 0o644 }] },
    }),
    semanticIdentity,
  }
}

function expectedProof(planRevision, rawBeforeDigest, rawAfterDigest) {
  return {
    identityVersion: 1,
    id: 'tx-fixture-1',
    direction: 'apply',
    planRevision,
    dshVersion: RELEASE.version,
    ...semanticIdentity,
    rawBeforeDigest,
    rawAfterDigest,
    verificationState: 'verified',
  }
}

test('live ordinary commit exposes attempt-correlating proof and recreating the adapter recovers it', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const rawBeforeDigest = await first.localDigest()
  const request = await committedRequest(fixture, 'ordinary-live-attempt')
  const applied = await first.apply(request)
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const rawAfterDigest = await first.localDigest()

  const status = await first.status()
  assert.deepEqual(status.lastCommitted, {
    state: 'committed',
    transactionId: 'tx-fixture-1',
    committedAt: '2026-11-28T02:00:00.000Z',
    proof: expectedProof('ordinary-live-attempt', rawBeforeDigest, rawAfterDigest),
  })
  assert.equal(status.lastCommitted.receipt, undefined)

  const recreated = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.deepEqual((await recreated.status()).lastCommitted, status.lastCommitted)
  assert.equal((await recreated.status()).lastCommitted.proof.rawAfterDigest, await recreated.localDigest())
})

test('offline guarded completion exposes the same ordinary committed proof', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture)
  const applied = await first.apply(await committedRequest(fixture, 'ordinary-offline-attempt'))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const pending = await first.status()
  assert.equal(pending.transaction.planRevision, 'ordinary-offline-attempt')
  assert.equal(pending.lastCommitted, null)

  const restarted = await createTransaction(fixture)
  const recovered = await restarted.recover({
    expectedTransaction: pending.transaction,
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-proof', inventory: await fixture.inventory() }),
  })
  assert.equal(recovered.status, 'committed', JSON.stringify(recovered))
  const status = await restarted.status()
  assert.deepEqual(status.lastCommitted, {
    state: 'committed',
    transactionId: 'tx-fixture-1',
    committedAt: '2026-11-28T02:00:00.000Z',
    proof: expectedProof('ordinary-offline-attempt', pending.transaction.rawBeforeDigest, await restarted.localDigest()),
  })
  assert.equal(status.lastCommitted.receipt, undefined)
})

test('a stale current raw image becomes explicitly unverified while the committed summary remains readable', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  await tx.apply(await committedRequest(fixture, 'ordinary-stale-attempt'))
  const committed = (await tx.status()).lastCommitted
  assert.equal(committed.proof.verificationState, 'verified')

  await fixture.write('cordis.patch.yml', `${await fixture.file('cordis.patch.yml')}# later local edit\n`)
  const changed = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const current = await changed.status()
  assert.notEqual(await changed.localDigest(), committed.proof.rawAfterDigest)
  assert.equal(current.lastCommitted.state, committed.state)
  assert.equal(current.lastCommitted.transactionId, committed.transactionId)
  assert.deepEqual(current.lastCommitted.proof, { verificationState: 'unverified' })
})

test('independent attempts with identical target semantics remain distinct by planRevision', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture, { host: makeLiveHost(fixture), newId: () => 'tx-first' })
  const second = await createTransaction(fixture, { host: makeLiveHost(fixture), newId: () => 'tx-second' })
  const firstApply = await first.apply(await committedRequest(fixture, 'same-semantics-first'))
  const secondApply = await second.apply(await committedRequest(fixture, 'same-semantics-second'))
  assert.equal(firstApply.status, 'committed', JSON.stringify(firstApply))
  assert.equal(secondApply.status, 'committed', JSON.stringify(secondApply))

  const committed = (await second.status()).lastCommitted
  assert.equal(committed.transactionId, 'tx-second')
  assert.equal(committed.proof.planRevision, 'same-semantics-second')
  assert.notEqual(committed.proof.planRevision, 'same-semantics-first')
})

test('partial and malformed committed records remain readable as unverified proof', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  await tx.apply(await committedRequest(fixture, 'ordinary-legacy-attempt'))
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))

  delete original.requestSummary.semanticIdentity
  await writeFile(recordPath, JSON.stringify(original))
  assert.deepEqual((await tx.status()).lastCommitted, {
    state: original.state,
    transactionId: original.id,
    committedAt: original.committedAt,
    proof: { verificationState: 'unverified' },
  })

  original.after.digest = 'malformed'
  await writeFile(recordPath, JSON.stringify(original))
  assert.deepEqual((await tx.status()).lastCommitted, {
    state: original.state,
    transactionId: original.id,
    committedAt: original.committedAt,
    proof: { verificationState: 'unverified' },
  })
})

test('ordinary undo still works and does not leak committed proof into user status', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  await tx.apply(await committedRequest(fixture, 'ordinary-undo-attempt'))
  const undone = await tx.undo()
  assert.equal(undone.status, 'undo-committed', JSON.stringify(undone))
  const status = await tx.status()
  assert.equal(status.lastCommitted, null)
  assert.equal(status.undoAvailable, false)
  assert.equal(status.lastUndo.proof, undefined)
})

test('deferred receipts keep their strict contract and do not become ordinary proof', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply({
    ...requestWith({
      planRevision: 'ordinary-deferred-attempt',
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
      rows: [{ row: { id: 'new-row', name: 'dsh-new-bundle', config: { enabled: true } }, change: { id: 'new-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
    }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted, null)
  assert.equal((await tx.status()).transaction.rawAfterDigest, null)

  const restartedHost = makeLiveHost(fixture)
  restartedHost.bootId = 'boot-after-deferred'
  restartedHost.entries.push({ options: { id: 'new-row', name: 'dsh-new-bundle', config: { enabled: true } }, entryId: 'entry:new-row', fiber: {} })
  const baseInventory = restartedHost.inventory.bind(restartedHost)
  restartedHost.inventory = async () => {
    const result = await baseInventory()
    const entry = restartedHost.entries.find((candidate) => candidate.options.id === 'new-row')
    if (!result.rows.some((row) => row.id === 'new-row')) result.rows.push({ id: 'new-row', entryId: entry.entryId, slot: 'dsh-new-bundle', name: 'dsh-new-bundle', disabled: false, config: structuredClone(entry.options.config) })
    if (!result.rowOrder.includes('new-row')) result.rowOrder.push('new-row')
    return result
  }
  const restarted = await createTransaction(fixture, { host: restartedHost })
  const recovered = await restarted.recover({ expectedTransaction: (await tx.status()).transaction })
  assert.equal(recovered.status, 'committed', JSON.stringify(recovered))
  const committed = (await restarted.status()).lastCommitted
  assert.equal(committed.receipt.verificationState, 'verified')
  assert.equal(committed.receipt.planRevision, 'ordinary-deferred-attempt')
  assert.equal(committed.receipt.rawAfterDigest, await restarted.localDigest())
})
