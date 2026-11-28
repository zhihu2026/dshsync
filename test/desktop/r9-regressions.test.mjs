import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, rowChange, digestFile,
} from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

test('R9-1 rollbackAfterQuit refuses newer bytes from a clean first install', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  await writeFile(join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'later.txt'), 'later\n')
  const before = withoutJournal(await fixture.snapshot())
  const recovered = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'package-third-state')
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
})

test('R9-2 offline undo accepts an untouched npm alias manifest spec', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0' } })
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [{
      ...installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0', alias: 'alias-slot' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      }),
      slot: 'alias-slot',
    }],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['alias-slot'], 'npm:dsh-new-bundle@2.0.0')
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(JSON.parse(await fixture.file('package.json')).dependencies['alias-slot'], undefined)
})

test('R9-4 live undo restores the consumed build approval to its prior pending value', async () => {
  const fixture = await makeFixture()
  const workspacePath = join(fixture.profileDir, 'pnpm-workspace.yaml')
  await writeFile(workspacePath, (await readFile(workspacePath, 'utf8')).replace('allowBuilds:\n', 'allowBuilds:\n  dsh-build-bundle: set this to true or false\n'))
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle
  host.pluginManager.installBundle = async (spec, options) => {
    const result = await install(spec, options)
    const text = await readFile(workspacePath, 'utf8')
    await writeFile(workspacePath, text.replace('dsh-build-bundle: set this to true or false', 'dsh-build-bundle: true'))
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
    })],
    approvals: ['dsh-build-bundle'],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.match(await readFile(workspacePath, 'utf8'), /dsh-build-bundle: set this to true or false/)
})

test('R9-6 failed undo restores the whole committed implicit managed order', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-other-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture, { bundleReorder: true })
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [
      installAction('dsh-old-bundle', '1.0.0', { kind: 'registry', name: 'dsh-old-bundle', version: '1.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-old-bundle', '1.0.0'),
      }),
      installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      }),
    ],
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const committed = JSON.parse(await fixture.file('package.json')).dsh.profile.bundles
  const edit = host.configEditor.edit
  let refuse = true
  host.configEditor.edit = async (entry, change) => {
    if (refuse) { refuse = false; throw new Error('undo refusal') }
    return await edit(entry, change)
  }
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'undo-failed')
  assert.deepEqual(JSON.parse(await fixture.file('package.json')).dsh.profile.bundles, committed)
})

test('R9-8 undo of a created row proves absence and removes the originally absent patch file', async () => {
  const fixture = await makeFixture()
  await rm(join(fixture.profileDir, 'cordis.patch.yml'), { force: true })
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    rows: [{ row: { id: 'created-row', name: 'dsh-new-bundle', config: { enabled: true } }, change: { id: 'created-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  await assert.rejects(readFile(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'))
})

test('R9-7 staged relative tarball lockfile paths are rebased to absolute target paths', async () => {
  const { absolutizeStagedLockfile } = await import('../../src/desktop/stage.mjs')
  const text = "packages:\n  fixture:\n    resolution: {tarball: file:../fixtures/pkg.tgz}\n"
  const rewritten = absolutizeStagedLockfile(text, '/tmp/run/home/state/acceptance-stage')
  assert.match(rewritten, /file:\/tmp\/run\/home\/state\/fixtures\/pkg\.tgz/)
  assert.doesNotMatch(rewritten, /file:\.\./)
})

test('R9-3b trusted restart observation is taken inside the writer lock', async () => {
  const fixture = await makeFixture()
  const seen = []
  const tx = await createTransaction(fixture, {
    runningHostProvider: async () => {
      const { existsSync } = await import('node:fs')
      seen.push(existsSync(join(fixture.profileDir, 'package.json.lock')))
      return { pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-later', inventory: await fixture.inventory() }
    },
  })
  await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: 'x\n', contentDigest: digestFile('x\n'), mode: 0o644 }] },
  }))
  const recovered = await tx.recover()
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.deepEqual(seen, [true])
})

test('R9-5 deferred recovery resumes several rows, enablement and a portable file', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    for (const entry of host.entries) {
      if (entry.options.id.startsWith('deferred-row') && !inventory.rows.some((row) => row.id === entry.options.id)) {
        inventory.rows.push({ id: entry.options.id, entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: host.state.disabledRows.get(entry.options.id) === true, config: JSON.parse(JSON.stringify(entry.options.config)) })
      }
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const data = '# deferred\n'
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [
      { row: { id: 'deferred-row-a', name: 'dsh-new-bundle', config: { approved: 'a' }, disabled: false }, change: { id: 'deferred-row-a', name: 'dsh-new-bundle', changed: true, patch: 'create' } },
      { row: { id: 'deferred-row-b', name: 'dsh-new-bundle', config: { approved: 'b' }, disabled: true }, change: { id: 'deferred-row-b', name: 'dsh-new-bundle', changed: true, patch: 'create' } },
    ],
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(result.status, 'activation-deferred', JSON.stringify(result))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.effects.deferredPlan.rows.length, 2)
  host.entries.push({ options: { id: 'deferred-row-a', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:deferred-a', fiber: {} })
  host.entries.push({ options: { id: 'deferred-row-b', name: 'dsh-new-bundle', config: {}, disabled: false }, entryId: 'entry:deferred-b', fiber: {} })
  host.bootId = 'boot-after-deferred-rows'
  const recovered = await tx.recover({ bootId: 'boot-after-deferred-rows' })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(host.entries.find((entry) => entry.options.id === 'deferred-row-a').options.config.approved, 'a')
  assert.equal(host.entries.find((entry) => entry.options.id === 'deferred-row-b').options.config.approved, 'b')
  assert.equal(host.state.disabledRows.get('deferred-row-b'), true)
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
})

test('R9-4b pinned YAML accepts a quoted header with a comment, flow trailing comments and scoped keys', async () => {
  const { applyBuildApprovals } = await import('../../src/desktop/yaml.mjs')
  const quoted = '"allowBuilds": # managed by the Host\n  \'pending-key\': \'set this to true or false\' # undecided\n'
  const added = applyBuildApprovals(quoted, ['@scope/new-key'], { allowAdd: true })
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.equal((added.text.match(/^["']?allowBuilds["']?\s*:/gm) ?? []).length, 1, added.text)
  assert.match(added.text, /^  "@scope\/new-key": true$/m)
  const flow = applyBuildApprovals("allowBuilds: {pending-key: 'set this to true or false'} # trailing note\n", ['pending-key'])
  assert.equal(flow.ok, true, JSON.stringify(flow))
  assert.match(flow.text, /pending-key: true/)
  assert.match(flow.text, /# trailing note/)
  assert.doesNotMatch(flow.text, /set this to true or false/)
})

test('R9-P2a status binds the journal mode and reason to the caller identity', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'pending-row', name: 'dsh-new-bundle', config: {} }, change: { id: 'pending-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const status = await tx.status()
  assert.equal(status.transaction.mode, 'live')
  assert.equal(status.transaction.reason, 'row-not-yet-addressable')
  for (const wrong of [{ mode: 'offline' }, { reason: 'packaged-no-restart' }]) {
    const result = await tx.recover({ expectedTransaction: { id: status.transaction.id, direction: 'apply', planRevision: 'plan-r1', mode: status.transaction.mode, reason: status.transaction.reason, ...wrong } })
    assert.equal(result.code, 'desktop-transaction-mismatch', JSON.stringify(result))
  }
})

test('R9-P2b an inactive dependency must still be inactive when the Host is observed', async () => {
  const { proofFromInventory, verifyInventoryProof } = await import('../../src/desktop/verify.mjs')
  const { RELEASE } = await import('./helpers.mjs')
  const inventory = {
    dshVersion: RELEASE.version,
    bundleOrder: ['inactive-dep'],
    plugins: [{
      name: 'inactive-dep', slot: 'inactive-dep', version: '1.0.0',
      source: { kind: 'registry', name: 'inactive-dep', version: '1.0.0' }, enabled: false, active: false,
    }],
  }
  const proof = proofFromInventory(inventory, ['inactive-dep'])
  assert.equal(verifyInventoryProof(proof, inventory).ok, true)
  const activated = { ...inventory, plugins: [{ ...inventory.plugins[0], enabled: true, active: true }] }
  const result = verifyInventoryProof(proof, activated)
  assert.equal(result.ok, false)
  assert.deepEqual(result.mismatches.map((mismatch) => mismatch.code).sort(), ['unexpected-active', 'unexpected-enabled'])
})

test('R9-1b rollbackAfterQuit refuses a different installed version from a clean first install', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const manifestPath = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.version = '1.9.9'
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const recovered = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'package-third-state')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
})

test('R9-5b deferred recovery restores the complete managed bundle order', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-other-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture, { bundleReorder: true })
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    for (const entry of host.entries) {
      if (entry.options.id.startsWith('deferred-order-row') && !inventory.rows.some((row) => row.id === entry.options.id)) {
        inventory.rows.push({ id: entry.options.id, entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: false, config: JSON.parse(JSON.stringify(entry.options.config)) })
      }
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'deferred-order-row', name: 'dsh-new-bundle', config: { approved: 'order' } }, change: { id: 'deferred-order-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
    order: { bundles: ['dsh-other-bundle', 'dsh-old-bundle', 'dsh-new-bundle'], managedSlots: ['dsh-other-bundle', 'dsh-old-bundle', 'dsh-new-bundle'], rows: [] },
  }))
  assert.equal(result.status, 'activation-deferred', JSON.stringify(result))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  const expected = journal.effects.order.after
  assert.deepEqual(expected, ['dsh-other-bundle', 'dsh-old-bundle', 'dsh-new-bundle'])
  host.entries.push({ options: { id: 'deferred-order-row', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:deferred-order', fiber: {} })
  host.bootId = 'boot-after-deferred-order'
  const recovered = await tx.recover({ bootId: 'boot-after-deferred-order' })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  const order = (await host.inventory()).bundleOrder
  assert.deepEqual(order.filter((name) => expected.includes(name)), expected)
})
