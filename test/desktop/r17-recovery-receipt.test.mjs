import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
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

function addCreatedRow(host) {
  host.entries.push({
    options: { id: 'receipt-row', name: 'dsh-new-bundle', config: {} },
    entryId: 'entry:receipt-row', fiber: {},
  })
  const inventory = host.inventory.bind(host)
  host.inventory = async () => {
    const result = await inventory()
    const entry = host.entries.find((candidate) => candidate.options.id === 'receipt-row')
    if (!result.rows.some((row) => row.id === 'receipt-row')) {
      result.rows.push({ id: 'receipt-row', entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: false, config: structuredClone(entry.options.config) })
    }
    return result
  }
}

async function committedDeferredFixture(t) {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const firstHost = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host: firstHost })
  const data = '# deferred receipt fixture\n'
  const applied = await tx.apply({
    ...requestWith({
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
      rows: [{ row: { id: 'receipt-row', name: 'dsh-new-bundle', config: { approved: 'yes' } }, change: { id: 'receipt-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
    }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const pending = await tx.status()
  assert.equal(pending.transaction.id, 'tx-fixture-1')
  assert.equal(pending.transaction.direction, 'apply')
  assert.equal(pending.transaction.state, 'restart-pending')
  assert.equal(pending.transaction.reason, 'row-not-yet-addressable')
  assert.equal(pending.transaction.rawAfterDigest, null)
  assert.equal(pending.lastCommitted, null)

  const secondHost = makeLiveHost(fixture)
  secondHost.bootId = 'boot-after-restart'
  addCreatedRow(secondHost)
  const restarted = await createTransaction(fixture, { host: secondHost })
  const recovery = await restarted.recover({ expectedTransaction: pending.transaction })
  assert.equal(recovery.status, 'committed', JSON.stringify(recovery))
  assert.equal(recovery.verification.ok, true)
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
  return fixture
}

test('deferred recovery exposes its verified committed receipt after the return is lost', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const committed = await fresh.status()
  const actualLocalDigest = await fresh.localDigest()
  assert.equal(committed.transaction, null)
  assert.equal(committed.undoAvailable, true)
  assert.deepEqual(committed.lastCommitted, {
    state: 'committed',
    transactionId: 'tx-fixture-1',
    committedAt: '2026-11-28T02:00:00.000Z',
    receipt: {
      identityVersion: 1,
      id: 'tx-fixture-1',
      direction: 'apply',
      planRevision: 'plan-r1',
      dshVersion: RELEASE.version,
      ...semanticIdentity,
      rawAfterDigest: actualLocalDigest,
      verificationState: 'verified',
    },
  })
  assert.match(actualLocalDigest, /^sha256:[0-9a-f]{64}$/)

  await fixture.write('cordis.patch.yml', `${await fixture.file('cordis.patch.yml')}# unrelated later edit\n`)
  const changed = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.notEqual(await changed.localDigest(), actualLocalDigest)
  assert.deepEqual((await changed.status()).lastCommitted.receipt, committed.lastCommitted.receipt)
})

test('missing, unverified, malformed and ineligible committed records do not expose a receipt', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))
  assert.equal((await tx.status()).lastCommitted.receipt.verificationState, 'verified')

  const cases = [
    ['missing verification', (record) => { delete record.verification }],
    ['failed verification', (record) => { record.verification.ok = false }],
    ['contradictory verification', (record) => { record.verification.mismatches.push({ code: 'not-verified' }) }],
    ['missing verified inventory', (record) => { delete record.verification.actual }],
    ['malformed verified inventory', (record) => { record.verification.actual = { dshVersion: record.dshVersion } }],
    ['incorrect verified version', (record) => { record.verification.actual.dshVersion = '0.0.0' }],
    ['missing target proof', (record) => { delete record.after.inventory }],
    ['malformed target proof', (record) => { record.after.inventory = {} }],
    ['incorrect target proof version', (record) => { record.after.inventory.dshVersion = '0.0.0' }],
    ['legacy missing after-image', (record) => { delete record.after.files }],
    ['missing after digest', (record) => { record.after.digest = null }],
    ['malformed after digest', (record) => { record.after.digest = 'not-a-digest' }],
    ['inconsistent after digest', (record) => { record.after.digest = `sha256:${'0'.repeat(64)}` }],
    ['malformed after-image', (record) => { record.after.files['package.json'] = 42 }],
    ['empty after-image', (record) => { record.after.files = {} }],
    ['legacy missing semantic identity', (record) => { delete record.requestSummary.semanticIdentity }],
    ['incomplete semantic identity', (record) => { delete record.requestSummary.semanticIdentity.approvedLocalDigest }],
    ['wrong semantic type', (record) => { record.requestSummary.semanticIdentity.expectedAfterSnapshotDigest = 123 }],
    ['malformed semantic digest', (record) => { record.requestSummary.semanticIdentity.approvedSnapshotDigest = 'unverified' }],
    ['missing transaction identity', (record) => { record.id = null }],
    ['empty plan identity', (record) => { record.planRevision = '' }],
    ['missing version identity', (record) => { delete record.dshVersion }],
    ['wrong state', (record) => { record.state = 'restart-pending' }],
    ['wrong direction', (record) => { record.direction = 'undo' }],
    ['wrong mode', (record) => { record.mode = 'offline' }],
    ['wrong pending reason', (record) => { record.reason = 'packaged-no-restart' }],
    ['unfinished deferred replay', (record) => { record.effects.deferredPlan = {} }],
  ]
  for (const [name, modify] of cases) {
    await t.test(name, async () => {
      const record = structuredClone(original)
      modify(record)
      await writeFile(recordPath, JSON.stringify(record))
      const status = await tx.status()
      assert.ok(status.lastCommitted)
      assert.equal(Object.hasOwn(status.lastCommitted, 'receipt'), false)
    })
  }
  await writeFile(recordPath, '{invalid json')
  assert.equal((await tx.status()).lastCommitted, null)
  await rm(recordPath)
  assert.equal((await tx.status()).lastCommitted, null)
})
