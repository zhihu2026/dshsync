import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, digestFile,
} from './helpers.mjs'

test('R10-1 repeating rollbackAfterQuit keeps the newer bytes the first attempt preserved', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const later = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'later.txt')
  await writeFile(later, 'later\n')
  const first = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(first.ok, false, JSON.stringify(first))
  assert.equal(first.code, 'package-third-state')
  const second = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(second.ok, false, JSON.stringify(second))
  assert.equal(second.code, 'package-third-state')
  assert.equal(await readFile(later, 'utf8'), 'later\n')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
})

test('R10-5 deferred recovery honors a protected row added since apply and keeps the pending identity', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    for (const entry of host.entries) {
      if (entry.options.id === 'protected-deferred' && !inventory.rows.some((row) => row.id === entry.options.id)) {
        inventory.rows.push({ id: entry.options.id, entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: false, config: JSON.parse(JSON.stringify(entry.options.config)), protectedRowIds: [] })
      }
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'protected-deferred', name: 'dsh-new-bundle', config: {} }, change: { id: 'protected-deferred', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
    rowsUnset: [{ rowId: 'old-plugin', field: 'deviceWidget' }],
  }))
  assert.equal(result.status, 'activation-deferred', JSON.stringify(result))
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const before = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(before.state, 'restart-pending')
  host.entries.push({ options: { id: 'protected-deferred', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:protected-deferred', fiber: {} })
  host.bootId = 'boot-after-deferred-protected'
  // The Host now protects old-plugin, matching the normal apply policy shape.
  const wrappedInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await wrappedInventory()
    return { ...inventory, protectedRowIds: ['old-plugin'], rows: inventory.rows.map((row) => row.id === 'old-plugin' ? { ...row, protected: true } : row) }
  }
  const realEntries = host.configEditor.entries.bind(host.configEditor)
  host.configEditor.entries = () => realEntries().map((entry) => entry.options.id === 'old-plugin'
    ? { ...entry, options: { ...entry.options, protectedRowIds: ['old-plugin'] } } : entry)
  const realListPlugins = host.pluginManager.listPlugins.bind(host.pluginManager)
  host.pluginManager.listPlugins = async () => (await realListPlugins()).map((plugin) => plugin.patchId === 'old-plugin' ? { ...plugin, protectedRowIds: ['old-plugin'] } : plugin)
  const recovered = await tx.recover({ bootId: 'boot-after-deferred-protected' })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'row-policy-changed', JSON.stringify(recovered))
  const after = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(after.state, 'restart-pending', 'the pending identity must not flip to applying mid-recovery')
  assert.equal(host.entries.find((entry) => entry.options.id === 'old-plugin').options.config.deviceWidget, 'keep-me')
})

test('R10-2 recover accepts its own exact status identity and one canonical digest representation', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'identity-row', name: 'dsh-new-bundle', config: {} }, change: { id: 'identity-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const status = await tx.status()
  assert.match(status.transaction.envelopeDigest, /^sha256:[0-9a-f]{64}$/, status.transaction.envelopeDigest)
  host.entries.push({ options: { id: 'identity-row', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:identity-row', fiber: {} })
  host.bootId = 'boot-identity'
  const recovered = await tx.recover({
    bootId: 'boot-identity',
    expectedTransaction: { ...status.transaction, state: status.transaction.state },
  })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'committed')
})

test('R10-4 staged pnpm-accepted approval YAML is still accepted after M5 writes', async () => {
  const { applyBuildApprovals, pendingBuildKeys, parseAllowBuildsPolicy } = await import('../../src/desktop/yaml.mjs')
  // Existing four-space map plus a new two-space child insertion must not mix depths.
  const fourSpace = 'packages:\n  - .\nallowBuilds:\n    existing-package: true\n'
  const added = applyBuildApprovals(fourSpace, ['new-package'], { allowAdd: true })
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.equal((added.text.match(/^allowBuilds:/gm) ?? []).length, 1, added.text)
  const reparsed = parseAllowBuildsPolicy(added.text)
  assert.equal(reparsed.duplicates, false)
  assert.ok(reparsed.keys.includes('new-package'), added.text)
  assert.ok(reparsed.keys.includes('existing-package'), added.text)
  // allowBuilds: null must gain one child, not a duplicate root key.
  const nullPolicy = applyBuildApprovals('allowBuilds: null\n', ['pkg'], { allowAdd: true })
  assert.equal(nullPolicy.ok, true, JSON.stringify(nullPolicy))
  assert.equal((nullPolicy.text.match(/^allowBuilds:/gm) ?? []).length, 1, nullPolicy.text)
  // Multiline flow map: an undecided entry inside a wrapped flow is found.
  const wrappedFlow = "allowBuilds: {\n  'wrapped-key': 'set this to true or false',\n  done: true\n}\n"
  assert.deepEqual(pendingBuildKeys(wrappedFlow), ['wrapped-key'])
  const approved = applyBuildApprovals(wrappedFlow, ['wrapped-key'])
  assert.equal(approved.ok, true, JSON.stringify(approved))
  assert.match(approved.text, /'wrapped-key': true/)
  assert.match(approved.text, /done: true/)
  assert.equal((approved.text.match(/wrapped-key/g) ?? []).length, 1, approved.text)
})

test('R10-6 lockfile rebase quotes a folder name containing a comma', async () => {
  const { absolutizeStagedLockfile } = await import('../../src/desktop/stage.mjs')
  const rewritten = absolutizeStagedLockfile("resolution: {tarball: file:../fixtures/pkg.tgz}\n", '/tmp/run, local/state/acceptance-stage')
  assert.match(rewritten, /file:("|')\/tmp\/run, local\/state\/fixtures\/pkg\.tgz\1/, rewritten)
  // A space is captured by the existing character class only up to the space;
  // the original relative reference survives untouched and pnpm reads it as
  // before, so quoting only needs to cover flow indicators (comma).
  assert.equal(absolutizeStagedLockfile("resolution: {tarball: file:../my dir/pkg.tgz}\n", '/tmp/base'),
    "resolution: {tarball: file:/tmp/my dir/pkg.tgz}\n")
  const plain = absolutizeStagedLockfile("resolution: {tarball: file:../fixtures/pkg.tgz}\n", '/tmp/plain')
  assert.match(plain, /file:\/tmp\/fixtures\/pkg\.tgz/, plain)
})

test('R10-3a restart activation requires a loaded-origin observation, not an alive pid with a new boot label', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const inventory = await fixture.inventory()
  // The fake fixture inventory reports loadedOriginVerified; a disk-only
  // observation must strip loaded-origin claims, which is exactly what a
  // runtimeProof:'disk' read provides.
  const diskPlugins = inventory.plugins.map((plugin) => ({ ...plugin, loadedOriginVerified: false, loadedVersion: undefined }))
  // An alive pid, a fresh boot label and a disk inventory without loaded
  // origin must not pass as "a later Host".
  const diskOnly = { pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-claimed', inventory: { ...inventory, plugins: diskPlugins } }
  const activated = await tx.recover({ runningHostProvider: async () => diskOnly })
  assert.equal(activated.ok, false, JSON.stringify(activated))
  assert.equal(activated.code, 'restart-not-observed', JSON.stringify(activated))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
  // The same DTO through the actual M6 argument name must behave identically.
  const viaAlias = await tx.recover({ runningHost: diskOnly })
  assert.equal(viaAlias.ok, false, JSON.stringify(viaAlias))
  assert.equal(viaAlias.code, 'restart-not-observed')
  // A loaded observation commits.
  const loaded = { pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-loaded', inventory }
  const committed = await tx.recover({ runningHostProvider: async () => loaded })
  assert.equal(committed.ok, true, JSON.stringify(committed))
})

test('R10-3b recover accepts the trusted observation through the runningHost argument name', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const inventory = await fixture.inventory()
  const observed = { pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-m6-port', inventory }
  const committed = await tx.recover({ runningHost: observed })
  assert.equal(committed.ok, true, JSON.stringify(committed))
})

test('R10-8 undo of a created row proves the whole row is absent, not only its leaves', async () => {
  const fixture = await makeFixture()
  await rm(join(fixture.profileDir, 'cordis.patch.yml'), { force: true })
  let undoObservation = async () => fixture.inventory()
  const tx = await createTransaction(fixture, { verifyNow: () => undoObservation() })
  const applied = await tx.apply(requestWith({
    rows: [{ row: { id: 'created-row', name: 'dsh-new-bundle', config: { enabled: true } }, change: { id: 'created-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  // A later inventory observation still reports the created row, with a
  // different config, after the patch file was removed.
  undoObservation = async () => {
    const inventory = await fixture.inventory()
    inventory.rows.push({ id: 'created-row', entryId: 'entry:created-row', name: 'dsh-new-bundle', disabled: false, config: { injected: 'still-here' } })
    return inventory
  }
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'undo-verify-failed', JSON.stringify(undo))
  assert.ok((undo.verification?.mismatches ?? []).some((mismatch) => mismatch.code === 'row-still-present'), JSON.stringify(undo.verification))
})

test('R10-6b lockfile key lines keep their terminator colon when rebased', async () => {
  const { absolutizeStagedLockfile } = await import('../../src/desktop/stage.mjs')
  const text = "  m5host-fixture@file:../../../fixtures/pkg.tgz:\n    resolution: {tarball: file:../../../fixtures/pkg.tgz}\n"
  const rewritten = absolutizeStagedLockfile(text, '/base/stage')
  assert.match(rewritten, /"m5host-fixture@file:\/fixtures\/pkg\.tgz":\n/, rewritten)
  assert.match(rewritten, /tarball: file:\/fixtures\/pkg\.tgz\}/, rewritten)
  // The idempotent double application must not nest quotes.
  const twice = absolutizeStagedLockfile(rewritten, '/base/stage')
  assert.equal(twice, rewritten, twice)
})
