import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, rowChange, digestFile,
} from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

test('R4-2 a live unset of a protected/device-local row is refused before mutation', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const before = withoutJournal(await fixture.snapshot())
  const request = requestWith({
    rows: [{ row: { id: 'old-plugin', name: 'dsh-old-bundle', protected: true, deviceLocal: true, config: { deviceWidget: 'keep-me' } }, change: { id: 'old-plugin', changed: true, patch: 'update' } }],
    rowsUnset: [{ rowId: 'old-plugin', field: 'deviceWidget' }],
  })
  const result = await tx.preflight(request)
  assert.equal(result.ok, false, JSON.stringify(result.refusals))
  assert.equal(result.code, 'row-protected')
  const applied = await tx.apply(request)
  assert.equal(applied.ok, false, JSON.stringify(applied))
  assert.equal(applied.targetUntouched, true)
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
})

test('R4-3 nested typed leaves preserve unrelated siblings and undo rejects a newer in-lock value', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const config = host.entries[1].options.config
  assert.equal(config.providers.zai.reasoning, 'max')
  assert.equal(config.providers.zai.model, undefined)
  assert.equal(config.apiKeyEnv, 'ZAI_CODING_CN_KEY')

  const edit = host.configEditor.edit
  let undoEdits = 0
  host.configEditor.edit = async (entry, change) => {
    undoEdits += 1
    if (undoEdits === 1) entry.options.config = { ...entry.options.config, providers: { zai: { reasoning: 'third-state' } } }
    return await edit(entry, change)
  }
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.notEqual(undo.status, 'undo-committed')
  assert.equal(host.entries[1].options.config.providers.zai.reasoning, 'third-state')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
})

test('R4-4 interrupted live undo recovers in the undo direction to the committed state', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host, testHooks: { interruptUndoAfter: 'rows' } })
  const applied = await tx.apply(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.code, 'interrupted', JSON.stringify(undo))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.direction, 'undo')
  assert.equal(journal.state, 'applying')
  host.bootId = 'boot-after-undo-crash'
  const recovered = await tx.recover({ bootId: host.bootId })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'rolled-back')
  assert.equal(host.entries[0].options.config.enabled, false)
})

test('R4-5 undo restores the exact prior bytes kept from the committed reinstall', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const note = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'local-note.txt')
  await writeFile(note, 'locally edited but loadable\n')
  const before = await fixture.inventory()
  const beforeFingerprint = before.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle').contentFingerprint
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(await readFile(note, 'utf8'), 'locally edited but loadable\n')
  const after = await fixture.inventory()
  assert.equal(after.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle').contentFingerprint, beforeFingerprint)
})

test('R4-6 a consumed approval that fails installation is restored to its exact prior pending value', async () => {
  const fixture = await makeFixture({ packages: {
    'dsh-build-bundle-2': { name: 'dsh-build-bundle-2', version: '1.0.0', bundle: true, buildScripts: true },
  } })
  const workspace = await readFile(join(fixture.profileDir, 'pnpm-workspace.yaml'), 'utf8')
  await writeFile(join(fixture.profileDir, 'pnpm-workspace.yaml'), workspace.replace('allowBuilds:\n', 'allowBuilds:\n  dsh-build-bundle: set this to true or false\n  dsh-build-bundle-2: set this to true or false\n'))
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle
  host.pluginManager.installBundle = async (spec, options) => {
    if (String(spec).includes('dsh-build-bundle')) {
      const text = await readFile(join(fixture.profileDir, 'pnpm-workspace.yaml'), 'utf8')
      await writeFile(join(fixture.profileDir, 'pnpm-workspace.yaml'), text.replace('dsh-build-bundle: set this to true or false', 'dsh-build-bundle: true'))
      return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'operation-error' } }
    }
    return await install(spec, options)
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
    })],
    approvals: ['dsh-build-bundle'],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.rollback.previousUsable, true)
  const restored = await readFile(join(fixture.profileDir, 'pnpm-workspace.yaml'), 'utf8')
  assert.match(restored, /dsh-build-bundle: set this to true or false/)
  assert.doesNotMatch(restored, /dsh-build-bundle: true/)
})

test('R4-7 a reorder enabling a managed slot that reports failure is recomposed to the prior order', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-other-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture, { bundleReorder: true })
  const enable = host.pluginManager.setBundleEnabled
  let failed = false
  host.pluginManager.setBundleEnabled = async (name, enabled) => {
    if (enabled && name === 'dsh-old-bundle' && !failed) {
      failed = true
      await enable(name, true)
      return { changed: false, application: 'failed', stage: 'enable', target: name }
    }
    return await enable(name, enabled)
  }
  const tx = await createTransaction(fixture, { host })
  const beforeOrder = JSON.parse(await fixture.file('package.json')).dsh.profile.bundles
  const result = await tx.apply(requestWith({
    order: { bundles: ['dsh-other-bundle', 'dsh-old-bundle'], managedSlots: ['dsh-other-bundle', 'dsh-old-bundle'], rows: [] },
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.rollback.previousUsable, true)
  assert.deepEqual(JSON.parse(await fixture.file('package.json')).dsh.profile.bundles, beforeOrder)
})

test('R4-8 rollback refuses to overwrite newer portable bytes and keeps the journal', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  let tampered = false
  host.inventory = async () => {
    const inventory = await realInventory()
    if (!tampered) return inventory
    return { ...inventory, plugins: inventory.plugins.map((plugin) => plugin.slot === 'dsh-new-bundle' ? { ...plugin, version: '9.9.9' } : plugin) }
  }
  const tx = await createTransaction(fixture, {
    host,
    testHooks: { afterLiveFiles: async () => {
      tampered = true
      await writeFile(join(fixture.agentsHome, 'AGENTS.md'), 'newer local edit\n')
    } },
  })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: '# synced\n', contentDigest: digestFile('# synced\n'), mode: 0o644 }] },
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.rollback.status, 'rollback-failed')
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), 'newer local edit\n')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
})

test('R4-9 offline same-boot recovery and live undo on another version are refused', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { bootId: 'boot-1', verifyNow: undefined })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const recovered = await tx.recover({ bootId: 'boot-1' })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'restart-not-observed')

  const fixtureLive = await makeFixture()
  const host = makeLiveHost(fixtureLive)
  const live = await createTransaction(fixtureLive, { host })
  const committed = await live.apply(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(committed.ok, true, JSON.stringify(committed))
  const calls = host.calls.length
  host.state.dshVersion = '0.2.2-rc.4'
  host.inventory = (async () => {
    const inventory = await fixtureLive.inventory()
    return { ...inventory, dshVersion: '0.2.2-rc.4' }
  })
  const undo = await live.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'version-mismatch')
  assert.equal(host.calls.length, calls)
})
