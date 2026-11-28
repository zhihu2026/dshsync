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

async function committedDeferredFixture(t, { order = null, otherProofFields = false, gitSource = false } = {}) {
  const git = { kind: 'git', url: 'https://example.test/bundle.git', commit: 'd'.repeat(40) }
  const fixture = await makeFixture(gitSource ? {
    packages: { 'dsh-new-bundle': { name: 'dsh-new-bundle', version: '2.0.0', bundle: true, gitCommit: git.commit, url: git.url } },
  } : {})
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const firstHost = makeLiveHost(fixture, { bundleReorder: order !== null })
  const tx = await createTransaction(fixture, { host: firstHost })
  const data = '# deferred receipt fixture\n'
  const extraPackages = otherProofFields ? [
    { name: 'dsh-old-bundle', action: 'keep', version: '1.0.0', contentFingerprint: await fixture.packageFingerprint('dsh-old-bundle', '1.0.0') },
    { name: 'dsh-other-bundle', action: 'remove' },
  ] : []
  const applied = await tx.apply({
    ...requestWith({
      packages: [installAction('dsh-new-bundle', '2.0.0', gitSource ? git : { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      }), ...extraPackages],
      rows: [{ row: { id: 'receipt-row', name: 'dsh-new-bundle', config: { approved: 'yes' }, ...(otherProofFields ? { disabled: false } : {}) }, change: { id: 'receipt-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
      rowsUnset: otherProofFields ? [{ rowId: 'llm-pi-ai', field: 'providers.zai.reasoning' }] : [],
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
      order,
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

  const secondHost = makeLiveHost(fixture, { bundleReorder: order !== null })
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
    ['missing managed bundle order', (record) => { delete record.after.inventory.managedBundleOrder }],
    ['missing bundle order', (record) => { delete record.after.inventory.bundleOrder }],
    ['scalar managed bundle order', (record) => { record.after.inventory.managedBundleOrder = 'bundle' }],
    ['object bundle order', (record) => { record.after.inventory.bundleOrder = {} }],
    ['invalid managed bundle order member', (record) => { record.after.inventory.managedBundleOrder = ['bundle', null] }],
    ['invalid bundle order member', (record) => { record.after.inventory.bundleOrder = ['bundle', 7] }],
    ['invalid managed-name member', (record) => { record.after.inventory.managedNames = [1] }],
    ['invalid row-order member', (record) => { record.after.inventory.rowOrder = [{}] }],
    ['malformed plugin proof', (record) => { record.after.inventory.plugins = [null] }],
    ['plugin proof missing slot', (record) => { delete record.after.inventory.plugins[0].slot }],
    ['plugin proof missing version', (record) => { delete record.after.inventory.plugins[0].version }],
    ['plugin proof missing family', (record) => { delete record.after.inventory.plugins[0].family }],
    ['plugin proof missing fingerprint', (record) => { delete record.after.inventory.plugins[0].fingerprint }],
    ['plugin proof with invalid source', (record) => { record.after.inventory.plugins[0].source = 'registry' }],
    ['plugin source missing registry name', (record) => { delete record.after.inventory.plugins[0].source.name }],
    ['plugin source missing registry version', (record) => { delete record.after.inventory.plugins[0].source.version }],
    ['plugin proof with invalid active state', (record) => { record.after.inventory.plugins[0].active = 'true' }],
    ['plugin proof with invalid baseline', (record) => { record.after.inventory.plugins[0].activationBaseline = {} }],
    ['malformed absent-plugin proof', (record) => { record.after.inventory.pluginsAbsent = [{ slot: 1, name: 'bundle' }] }],
    ['malformed row enablement proof', (record) => { record.after.inventory.rowsDisabled = [{ id: 'row', disabled: 'false' }] }],
    ['malformed row config proof', (record) => { record.after.inventory.rowConfigs = [{ id: 'row', config: [] }] }],
    ['malformed row unset proof', (record) => { record.after.inventory.rowUnsets = [{ id: 'row', field: 1 }] }],
    ['verified selected package missing activation', (record) => {
      const expected = record.after.inventory.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle')
      assert.equal(expected.active, true)
      const actual = record.verification.actual.plugins.find((plugin) => plugin.slot === expected.slot)
      assert.equal(actual.active, true)
      delete actual.active
    }],
    ['verified changed row missing identity', (record) => {
      const expected = record.after.inventory.rowConfigs.find((row) => row.id === 'receipt-row')
      assert.deepEqual(expected.config, { approved: 'yes' })
      const actual = record.verification.actual.rows.find((row) => row.id === expected.id)
      assert.equal(actual.config.approved, 'yes')
      delete actual.id
    }],
    ['selected package missing enablement', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').enabled }],
    ['selected package missing loaded origin', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').loadedOriginVerified }],
    ['selected package wrong loaded version', (record) => { record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').loadedVersion = '1.0.0' }],
    ['selected package missing fingerprint', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').fingerprint }],
    ['selected package missing source family', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').family }],
    ['selected package source family conflicts with verified source', (record) => { record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').family = 'tarball' }],
    ['changed row missing verified config', (record) => { delete record.verification.actual.rows.find((entry) => entry.id === 'receipt-row').config }],
    ['changed row verified config differs', (record) => { record.verification.actual.rows.find((entry) => entry.id === 'receipt-row').config.approved = 'no' }],
    ['verified bundle order differs from target', (record) => { record.verification.actual.bundleOrder = [] }],
    ['malformed verified plugin', (record) => { record.verification.actual.plugins = [null] }],
    ['malformed verified row', (record) => { record.verification.actual.rows = [null] }],
    ['malformed verified bundle order', (record) => { record.verification.actual.bundleOrder = [false] }],
    ['malformed verified row order', (record) => { record.verification.actual.rowOrder = [1] }],
    ...['plugins', 'pluginsAbsent', 'managedNames', 'rowOrder', 'rowsDisabled', 'rowConfigs', 'rowUnsets'].flatMap((field) => [
      [`missing target ${field}`, (record) => { delete record.after.inventory[field] }],
      [`mistyped target ${field}`, (record) => { record.after.inventory[field] = {} }],
    ]),
    ...['plugins', 'bundleOrder', 'rowOrder', 'rows'].flatMap((field) => [
      [`missing verified ${field}`, (record) => { delete record.verification.actual[field] }],
      [`mistyped verified ${field}`, (record) => { record.verification.actual[field] = {} }],
    ]),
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
      assert.deepEqual(status.lastCommitted, {
        state: record.state,
        transactionId: record.id,
        committedAt: record.committedAt ?? null,
      })
    })
  }
  await writeFile(recordPath, '{invalid json')
  assert.equal((await tx.status()).lastCommitted, null)
  await rm(recordPath)
  assert.equal((await tx.status()).lastCommitted, null)
})

test('well-formed null, empty and populated stored bundle orders remain eligible', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))
  const receipt = (await tx.status()).lastCommitted.receipt
  assert.equal(receipt.verificationState, 'verified')
  const recordedOrder = original.verification.actual.bundleOrder
  for (const [managed, bundles, observed] of [
    [null, null, recordedOrder],
    [[], [], []],
    [['dsh-new-bundle'], recordedOrder, recordedOrder],
  ]) {
    const record = structuredClone(original)
    record.after.inventory.managedBundleOrder = managed
    record.after.inventory.bundleOrder = bundles
    record.verification.actual.bundleOrder = observed
    await writeFile(recordPath, JSON.stringify(record))
    assert.deepEqual((await tx.status()).lastCommitted.receipt, receipt)
  }
})

test('a deferred apply with a populated managed order retains its receipt after recovery', async (t) => {
  const fixture = await committedDeferredFixture(t, { order: { bundles: ['dsh-new-bundle'], rows: [] } })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.deepEqual(record.after.inventory.managedBundleOrder, ['dsh-new-bundle'])
  assert.ok(record.after.inventory.bundleOrder.includes('dsh-new-bundle'))
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('a deferred apply accepts populated package and row proof structures', async (t) => {
  const fixture = await committedDeferredFixture(t, { otherProofFields: true })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  const proof = record.after.inventory
  assert.equal(proof.plugins.length, 2)
  assert.equal(proof.plugins.find((entry) => entry.slot === 'dsh-old-bundle').source, undefined)
  assert.deepEqual(proof.pluginsAbsent, [{ slot: 'dsh-other-bundle', name: 'dsh-other-bundle' }])
  assert.deepEqual(proof.rowsDisabled, [{ id: 'receipt-row', disabled: false }])
  assert.deepEqual(proof.rowConfigs, [{ id: 'receipt-row', config: { approved: 'yes' } }])
  assert.deepEqual(proof.rowUnsets, [{ id: 'llm-pi-ai', field: 'providers.zai.reasoning' }])
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('inventory fields not required by the target proof may be absent', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))
  const receipt = (await tx.status()).lastCommitted.receipt
  const cases = [
    ['unrelated package and row fields', (record) => {
      const plugin = record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-old-bundle')
      assert.ok(plugin)
      for (const field of ['active', 'enabled', 'version', 'family', 'fingerprint', 'loadedOriginVerified', 'loadedVersion']) delete plugin[field]
      const row = record.verification.actual.rows.find((entry) => entry.id === 'old-plugin')
      assert.ok(row)
      delete row.id
      delete row.config
    }],
    ['selected package name when the slot is present', (record) => {
      delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').name
    }],
    ['selected package slot when its name identifies it', (record) => {
      delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').slot
    }],
  ]
  for (const [name, modify] of cases) {
    await t.test(name, async () => {
      const record = structuredClone(original)
      modify(record)
      await writeFile(recordPath, JSON.stringify(record))
      assert.deepEqual((await tx.status()).lastCommitted.receipt, receipt)
    })
  }
})

test('stored evidence must satisfy populated absence, row enablement and unset proofs', async (t) => {
  const fixture = await committedDeferredFixture(t, { otherProofFields: true })
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))
  assert.equal((await tx.status()).lastCommitted.receipt.verificationState, 'verified')
  const cases = [
    ['a removed package appears in the verified inventory', (record) => { record.verification.actual.plugins.push({ slot: 'dsh-other-bundle' }) }],
    ['a changed row has the wrong verified enablement', (record) => { record.verification.actual.rows.find((row) => row.id === 'receipt-row').disabled = true }],
    ['an unset field appears in the verified row', (record) => { record.verification.actual.rows.find((row) => row.id === 'llm-pi-ai').config.providers.zai.reasoning = 'high' }],
  ]
  for (const [name, modify] of cases) {
    await t.test(name, async () => {
      const record = structuredClone(original)
      modify(record)
      await writeFile(recordPath, JSON.stringify(record))
      assert.deepEqual((await tx.status()).lastCommitted, {
        state: record.state, transactionId: record.id, committedAt: record.committedAt,
      })
    })
  }
})

test('a genuinely verified deferred Git package keeps its receipt', async (t) => {
  const fixture = await committedDeferredFixture(t, { gitSource: true })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  const expected = record.after.inventory.plugins.find((entry) => entry.slot === 'dsh-new-bundle')
  const actual = record.verification.actual.plugins.find((entry) => entry.slot === expected.slot)
  assert.deepEqual(expected.source, { kind: 'git', url: 'https://example.test/bundle.git', commit: 'd'.repeat(40) })
  assert.equal(actual.family, 'git')
  assert.equal(actual.source, undefined)
  assert.equal(actual.loadedOriginVerified, true)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})
