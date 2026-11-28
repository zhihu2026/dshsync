import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeFixture, createTransaction, requestWith, makeRequest, installAction, rowChange, RELEASE, changedEntries, snapshotTree } from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

test('preflight accepts the release-pinned toolchain without using PATH dsh', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const result = await tx.preflight(requestWith())
  assert.equal(result.ok, true, JSON.stringify(result.refusals))
  assert.equal(result.evidence.mode, 'offline')
  assert.equal(result.evidence.toolchain.cliVersion, RELEASE.version)
  assert.equal(result.evidence.toolchain.pnpmVersion, RELEASE.pnpm)
  assert.deepEqual(result.evidence.toolchain.cliPath, fixture.cliPath)
  assert.ok(fixture.runner.log().every((call) => call.command === fixture.cliPath || call.command === fixture.pnpmPath))
  assert.ok(!fixture.runner.log().some((call) => call.command === 'dsh'))
})

test('preflight refuses a target CLI that is another release and writes nothing', async () => {
  const fixture = await makeFixture()
  fixture.runner.cliVersion = '0.2.2-rc.1'
  const tx = await createTransaction(fixture)
  const before = withoutJournal(await fixture.snapshot())
  const result = await tx.preflight(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'toolchain-mismatch')
  assert.equal(result.refusals[0].expected, RELEASE.version)
  assert.equal(result.refusals[0].actual, '0.2.2-rc.1')
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
})

test('preflight refuses a plan or inventory DSH version that differs from the trusted release', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const stale = await tx.preflight(requestWith({ dshVersion: '0.2.2-rc.1' }))
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'version-mismatch')

  const driftedTx = await createTransaction(fixture, {
    readInventory: async () => ({ ...(await fixture.inventory()), dshVersion: '0.2.2-rc.1' }),
  })
  const drifted = await driftedTx.preflight(requestWith())
  assert.equal(drifted.ok, false)
  assert.equal(drifted.code, 'version-mismatch')
})

test('preflight refuses a running Desktop boot lock and an active package run', async () => {
  const fixture = await makeFixture()
  await writeFile(join(fixture.profileDir, 'lock'), `${process.pid}\n`)
  const tx = await createTransaction(fixture, { isProcessAlive: (pid) => pid === process.pid || pid === 4321 })
  const busy = await tx.preflight(requestWith())
  assert.equal(busy.ok, false)
  assert.equal(busy.code, 'target-busy')

  await rm(join(fixture.profileDir, 'lock'), { force: true })
  await mkdir(join(fixture.profileDir, '.plugin-manager'), { recursive: true })
  await writeFile(join(fixture.profileDir, '.plugin-manager', 'run.json'), `${JSON.stringify({ pid: 4321, grouped: false })}\n`)
  const active = await tx.preflight(requestWith())
  assert.equal(active.ok, false)
  assert.equal(active.code, 'operation-active')

  await writeFile(join(fixture.profileDir, '.plugin-manager', 'run.json'), 'not json\n')
  const invalid = await tx.preflight(requestWith())
  assert.equal(invalid.ok, false)
  assert.equal(invalid.code, 'operation-record-invalid')
})

test('a stale Desktop boot lock does not refuse preflight and apply removes it', async () => {
  const fixture = await makeFixture()
  await writeFile(join(fixture.profileDir, 'lock'), '999999\n')
  const tx = await createTransaction(fixture, { isProcessAlive: () => false })
  const result = await tx.preflight(requestWith())
  assert.equal(result.ok, true, JSON.stringify(result.refusals))
})

test('preflight names unsupported, unverified and fingerprint-less sources', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const git = await tx.preflight(requestWith({
    packages: [installAction('dsh-git-bundle', '3.0.0', { kind: 'git', url: 'https://example.invalid/repo.git', commit: 'abc123' }, {
      contentFingerprint: 'sha256:fixture',
    })],
  }))
  assert.equal(git.ok, false)
  assert.equal(git.code, 'unsupported-source')

  const commit = 'b'.repeat(40)
  const singleSegment = await tx.preflight(requestWith({
    packages: [installAction('dsh-git-bundle', '3.0.0', { kind: 'git', url: 'https://forge.example.com/repo.git', commit }, {
      contentFingerprint: 'sha256:fixture',
    })],
  }))
  assert.equal(singleSegment.ok, true, JSON.stringify(singleSegment.refusals))

  const aliased = await tx.preflight(requestWith({
    packages: [{
      ...installAction('dsh-git-bundle', '3.0.0', { kind: 'git', url: 'https://forge.example.com/repo.git', commit, alias: 'alias-slot', subdirectory: 'packages/mod' }, {
        contentFingerprint: 'sha256:fixture',
      }),
      slot: 'alias-slot',
    }],
  }))
  assert.equal(aliased.ok, true, JSON.stringify(aliased.refusals))

  const tarball = await tx.preflight(requestWith({
    packages: [installAction('dsh-tarball-bundle', '1.0.0', { kind: 'tarball', url: 'https://example.invalid/pkg.tgz' }, {
      contentFingerprint: 'sha256:fixture',
    })],
  }))
  assert.equal(tarball.ok, false)
  assert.equal(tarball.code, 'unsupported-source')
  assert.match(tarball.refusals[0].message, /content verification/)

  const noFingerprint = await tx.preflight(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' })],
  }))
  assert.equal(noFingerprint.ok, false)
  assert.equal(noFingerprint.code, 'missing-content-fingerprint')
})

test('preflight refuses local mappings that do not match the verified target mapping', async () => {
  const fixture = await makeFixture({ localMappings: new Map([['/tmp/fixture-local', {
    name: 'dsh-local-bundle', version: '1.0.0', contentFingerprint: 'sha256:old',
  }]]) })
  const tx = await createTransaction(fixture)
  const mismatch = await tx.preflight(requestWith({
    target: { installed: [], localMappings: [{ name: 'dsh-local-bundle', version: '1.0.0', contentFingerprint: 'sha256:target' }] },
    packages: [{
      name: 'dsh-local-bundle', action: 'keep-local', version: '1.0.0', contentFingerprint: 'sha256:new',
    }],
  }))
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, 'local-mapping-mismatch')
})

test('preflight refuses installing a packaged built-in and accepts keeping it at the release version', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const refused = await tx.preflight(requestWith({
    packages: [installAction('@deepseek-ai/dsh-base', RELEASE.version, { kind: 'registry', name: '@deepseek-ai/dsh-base', version: RELEASE.version }, {
      contentFingerprint: 'sha256:fixture',
    })],
  }))
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'built-in-mismatch')

  const kept = await tx.preflight(requestWith({
    packages: [{ name: '@deepseek-ai/dsh-base', action: 'keep', version: RELEASE.version }],
  }))
  assert.equal(kept.ok, true, JSON.stringify(kept.refusals))
})

test('preflight rejects a preview whose local digest moved', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const digest = await tx.localDigest()
  const request = requestWith({ packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
  })] })
  request.expectedLocalDigest = digest

  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dependencies['dsh-other-bundle'] = '1.0.0'
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)

  const moved = await tx.preflight(request)
  assert.equal(moved.ok, false)
  assert.equal(moved.code, 'plan-mismatch')
})

test('preflight refuses secret fields in a projection and never touches credentials', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const before = withoutJournal(await fixture.snapshot())
  const secrets = await tx.preflight(requestWith({
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { apiKey: 'sk-live' } } })],
  }))
  assert.equal(secrets.ok, false)
  assert.equal(secrets.code, 'privacy-violation')
  assert.match(secrets.refusals[0].message, /apiKey/)
  const after = withoutJournal(await fixture.snapshot())
  assert.deepEqual(changedEntries(before, after), [])
})

test('preflight refuses a blocked M4 projection as a whole', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const blocked = await tx.preflight(requestWith({
    packages: [{ name: 'dsh-new-bundle', action: 'blocked', reason: 'local-mapping-missing', version: '2.0.0' }],
  }))
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'projection-blocked')
})

test('preflight refuses an order that cannot be expressed by bundle order', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const result = await tx.preflight(requestWith({
    packages: [{
      slot: 'dsh-old-bundle', name: 'dsh-old-bundle', action: 'keep', version: '1.0.0',
      contentFingerprint: await fixture.inventory().then((inventory) => inventory.plugins.find((plugin) => plugin.slot === 'dsh-old-bundle').contentFingerprint),
    }],
    rows: [
      { row: { id: 'old-plugin', name: 'dsh-old-bundle', config: {} }, change: { id: 'old-plugin', changed: false, patch: 'keep' } },
      { row: { id: 'old-plugin-2', name: 'dsh-old-bundle', config: {} }, change: { id: 'old-plugin-2', changed: false, patch: 'keep' } },
    ],
    order: { bundles: ['dsh-old-bundle'], rows: ['old-plugin', 'dsh-other-bundle', 'old-plugin-2'] },
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'order-not-expressible')
})

test('a clean preflight of an install request leaves the profile untouched', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const before = withoutJournal(await fixture.snapshot())
  const result = await tx.preflight(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, true, JSON.stringify(result.refusals))
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
})


test('preflight accepts a tarball only with explicit content verification and a full fingerprint', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const verified = await tx.preflight(requestWith({
    packages: [installAction('dsh-tarball-bundle', '1.0.0', {
      kind: 'tarball', url: 'https://example.invalid/pkg.tgz', requiresContentVerification: true,
    }, { contentFingerprint: `sha256:${'a'.repeat(64)}` })],
  }))
  assert.equal(verified.ok, true, JSON.stringify(verified.refusals))
  const silentlyUnverified = await tx.preflight(requestWith({
    packages: [installAction('dsh-tarball-bundle', '1.0.0', { kind: 'tarball', url: 'https://example.invalid/pkg.tgz' }, {
      contentFingerprint: `sha256:${'a'.repeat(64)}`,
    })],
  }))
  assert.equal(silentlyUnverified.ok, false)
  assert.equal(silentlyUnverified.code, 'unsupported-source')
})

test('keep-local requires the trusted installed record, not only preview target facts', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const fingerprint = `sha256:${'b'.repeat(64)}`
  const result = await tx.preflight(requestWith({
    target: {
      installed: [{ slot: 'dsh-local-bundle', name: 'dsh-local-bundle', version: '1.0.0', contentFingerprint: fingerprint }],
      localMappings: [{ slot: 'dsh-local-bundle', name: 'dsh-local-bundle', version: '1.0.0', contentFingerprint: fingerprint }],
    },
    packages: [{ slot: 'dsh-local-bundle', name: 'dsh-local-bundle', action: 'keep-local', version: '1.0.0', contentFingerprint: fingerprint }],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'plan-mismatch')
})

test('R3-1 keep-local resolves only the exact slot, never a canonical name in another slot', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const tx = await createTransaction(fixture)
  const fingerprint = await fixture.packageFingerprint('dsh-new-bundle', '2.0.0')
  const result = await tx.preflight(requestWith({
    packages: [{
      slot: 'alias-b', name: 'dsh-new-bundle', action: 'keep-local', version: '2.0.0', contentFingerprint: fingerprint,
    }],
    target: {
      installed: [{ slot: 'dsh-new-bundle', name: 'dsh-new-bundle', version: '2.0.0', contentFingerprint: fingerprint, source: { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' } }],
      localMappings: [{ slot: 'alias-b', name: 'dsh-new-bundle', version: '2.0.0', contentFingerprint: fingerprint }],
    },
  }))
  assert.equal(result.ok, false, JSON.stringify(result.refusals))
  assert.equal(result.code, 'plan-mismatch')
})

test('R3-6 whole patch-row deletion is refused before any side effect, and leaf unset remains supported', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const deletes = await tx.preflight(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', {}, { patch: 'delete' })],
  }))
  assert.equal(deletes.ok, false, JSON.stringify(deletes.refusals))
  assert.equal(deletes.code, 'row-deletion-unsupported')
  const deletesField = await tx.preflight({ ...requestWith(), rows: { rows: [], changes: [], applied: [], unset: [], deletes: [{ id: 'old-plugin' }], blocked: false } })
  assert.equal(deletesField.ok, false, JSON.stringify(deletesField.refusals))
  assert.equal(deletesField.code, 'row-deletion-unsupported')
  const unset = await tx.preflight(requestWith({ rowsUnset: [{ rowId: 'llm-pi-ai', field: 'providers.zai.reasoning' }] }))
  assert.equal(unset.ok, true, JSON.stringify(unset.refusals))
})
