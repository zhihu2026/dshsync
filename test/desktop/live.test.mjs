import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeFixture, makeLiveHost, createTransaction, requestWith, installAction, rowChange, changedEntries, RELEASE } from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

test('live preflight reports the running Host services and never uses the offline CLI to write', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const result = await tx.preflight(requestWith())
  assert.equal(result.ok, true, JSON.stringify(result.refusals))
  assert.equal(result.evidence.mode, 'live')
  assert.equal(result.evidence.host.dshVersion, RELEASE.version)
  assert.deepEqual(result.evidence.host.services, ['pluginManager', 'configEditor'])
  assert.equal(fixture.runner.log().length, 0)
})

test('live apply installs through the Host plugin manager, edits config with ConfigEditor and preserves private values', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
    approvals: { builds: [] },
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'committed')
  assert.equal(result.application.application, 'applied')

  const methods = host.calls.map((call) => call.method)
  assert.deepEqual(methods, ['installBundle', 'edit'])
  assert.equal(host.calls[0].options.saveExact, true)
  assert.deepEqual(host.calls[0].options.expected, { name: 'dsh-new-bundle', version: '2.0.0' })

  const config = host.state.configs.get('llm-pi-ai')
  assert.equal(config.apiKeyEnv, 'ZAI_CODING_CN_KEY')
  assert.equal(config.providers.zai.reasoning, 'max')

  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['dsh-new-bundle'], '2.0.0')
  // The profile-changing calls belong to the Host services; M5 only ran package-manager work in its staging root.
  assert.ok(fixture.runner.log().every((call) => call.cwd.startsWith(fixture.stageRoot)))
})

test('live config commit checks the whole Host-written profile patch for an ID override', async (t) => {
  const before = '# Local profile overrides\n- id: llm-pi-ai\n  config:\n    privateDirs:\n    - "local-one"\n    - "local-two"\n'
  const formatted = '# Local profile overrides\n- id: llm-pi-ai\n  config:\n    privateDirs:\n      - local-one\n      - local-two\n    providers:\n      zai:\n        reasoning: max\n'
  const cases = [
    ['retaining an already-enabled row without writing a disabled override', formatted, 'committed', false],
    ['formatting an ID override', formatted, 'committed'],
    ['reordering private directories', formatted.replace('local-one\n      - local-two', 'local-two\n      - local-one'), 'needs-attention'],
    ['changing an unrelated comment', formatted.replace('# Local profile overrides', '# Changed comment'), 'needs-attention'],
    ['changing an unrelated override', `${formatted}- id: another-row\n  disabled: true\n`, 'needs-attention'],
  ]
  for (const [label, after, status, disabled] of cases) {
    await t.test(label, async () => {
      const fixture = await makeFixture()
      await fixture.write('cordis.patch.yml', before)
      const host = makeLiveHost(fixture)
      const edit = host.configEditor.edit
      host.configEditor.edit = async (entry, change) => {
        await edit(entry, change)
        await fixture.write('cordis.patch.yml', after)
      }
      const change = rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })
      if (disabled !== undefined) change.row.disabled = disabled
      const tx = await createTransaction(fixture, { host })
      const result = await tx.apply(requestWith({ rows: [change] }))
      assert.equal(result.status, status, JSON.stringify(result))
      assert.equal(await fixture.file('cordis.patch.yml'), after)
      if (status === 'needs-attention') assert.equal(result.code, 'control-file-independent-edit')
    })
  }
})

test('live apply rolls a failed Host installation back without claiming a change', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  const host = makeLiveHost(fixture, { failInstall: true })
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'install-failed')
  assert.equal(result.targetUntouched, true)
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
})

test('live apply without HMR refuses configuration and row changes instead of restart-pending every time', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { hmr: false })
  const tx = await createTransaction(fixture, { host })
  const result = await tx.preflight(requestWith({
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'live-hmr-required')
})

test('live post-install verification failure rolls back through the Host services and proves the previous state usable', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { failVerify: true })
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'verify-failed')
  assert.equal(result.rollback.status, 'rolled-back')
  assert.equal(result.rollback.previousUsable, true)
  const methods = host.calls.map((call) => call.method)
  assert.ok(methods.includes('removeBundle'))
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['dsh-new-bundle'], undefined)
})

test('a live change the Host reports as restart-required stays pending, and recovery commits after relaunch', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { restartRequired: true })
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'restart-pending')
  assert.equal(result.application.application, 'restart-required')
  assert.equal(result.application.restartReason, 'host-module')
  host.bootId = 'boot-2'
  const recovered = await tx.recover()
  assert.equal(recovered.status, 'committed')
})

test('a live bundle-order change that the Host cannot reload is refused before mutation', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    order: { bundles: ['dsh-new-bundle', 'dsh-old-bundle'], rows: [] },
  }))
  assert.equal(result.ok, false)
  assert.equal(result.status, 'rejected')
  assert.equal(result.code, 'unsupported-bundle-order-live')
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
})


test('a supported live managed reorder fixes bundle order without restart-pending', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { bundleReorder: true })
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    order: { bundles: ['dsh-new-bundle', 'dsh-old-bundle'], rows: [] },
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'committed')
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.deepEqual(manifest.dsh.profile.bundles, [
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-new-bundle', 'dsh-old-bundle',
  ])
  const methods = host.calls.map((call) => call.method)
  assert.ok(methods.includes('setBundleEnabled'))
})


test('live exact reinstall replaces a same-version installed copy through the Host manager', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const fingerprint = await fixture.packageFingerprint('dsh-new-bundle', '2.0.0')
  const first = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: fingerprint })],
  }))
  assert.equal(first.status, 'committed')
  // Corrupt the installed copy, then ask for the exact same version and content.
  await writeFile(join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'index.js'), 'export default "local-edit"\n')
  host.calls.length = 0
  const second = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: fingerprint })],
  }))
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.status, 'committed')
  const methods = host.calls.map((call) => call.method)
  assert.deepEqual(methods.slice(0, 2), ['removeBundle', 'installBundle'])
  assert.equal(await readFile(join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'index.js'), 'utf8'), 'export default "dsh-new-bundle"\n')
})


test('live undo removes a committed install locally without any remote action', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const fingerprint = await fixture.packageFingerprint('dsh-new-bundle', '2.0.0')
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: fingerprint })],
  }))
  assert.equal(result.status, 'committed')
  host.calls.length = 0
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(undo.status, 'undo-committed')
  assert.ok(host.calls.some((call) => call.method === 'removeBundle' && call.name === 'dsh-new-bundle'))
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['dsh-new-bundle'], undefined)
  const status = await tx.status()
  assert.equal(status.undoAvailable, false)
})

test('R3-2 a ConfigEditor mutation that throws after writing is restored from a pre-call inverse', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const original = JSON.parse(JSON.stringify(host.entries[0].options.config))
  const edit = host.configEditor.edit
  let calls = 0
  host.configEditor.edit = async (entry, change) => {
    calls += 1
    const next = change(entry.options.config, {})
    entry.options.config = next
    if (calls === 1) throw new Error('mutated then threw')
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'live-write-failed')
  assert.equal(result.rollback.status, 'rolled-back')
  assert.equal(result.rollback.previousUsable, true)
  assert.deepEqual(host.entries[0].options.config, original)
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(host.configEditor.edit, host.configEditor.edit)
})

test('R3-2 a rollback whose prior state does not verify keeps the durable journal', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  let tampered = false
  const edit = host.configEditor.edit
  host.configEditor.edit = async (entry, change) => {
    const result = await edit(entry, change)
    tampered = true
    return result
  }
  host.inventory = async () => {
    const inventory = await realInventory()
    if (!tampered) return inventory
    return { ...inventory, rows: inventory.rows.map((row) => row.id === 'old-plugin' ? { ...row, config: { ...(row.config ?? {}), enabled: !(row.config?.enabled === true), deviceWidget: 'tampered' } } : row) }
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  if (result.code !== 'verify-failed' && result.code !== 'live-write-failed') throw new Error(`unexpected ${JSON.stringify(result)}`)
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
  assert.equal(journal.verification.ok, false)
})

test('R3-2 failed same-version reinstall restores locally modified prior bytes', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const note = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'local-note.txt')
  await writeFile(note, 'locally modified but loadable\n')
  const host = makeLiveHost(fixture)
  host.state.failInstallOnce = true
  const tx = await createTransaction(fixture, { host })
  const before = await fixture.inventory()
  const beforePlugin = before.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle')
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'install-failed')
  assert.equal(result.rollback.previousUsable, true, JSON.stringify(result.rollback))
  assert.equal(await readFile(note, 'utf8'), 'locally modified but loadable\n')
  const after = await fixture.inventory()
  assert.equal(after.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle').contentFingerprint, beforePlugin.contentFingerprint)
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
})

test('R3-3 a live apply without a validated boot identity is refused before mutation', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  host.bootId = undefined
  const tx = await createTransaction(fixture, { host })
  const before = withoutJournal(await fixture.snapshot())
  const result = await tx.preflight(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'boot-proof-unavailable')
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
})

test('R3-3 recovery refuses a live journal with no recorded boot identity', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  host.state.restartRequired = true
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  delete journal.bootId
  await writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`)
  const recovered = await tx.recover({ bootId: 'boot-after-1' })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'boot-proof-unavailable')
  assert.equal(JSON.parse(await readFile(journalPath, 'utf8')).state, 'restart-pending')
})
