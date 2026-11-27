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
  const recovered = await tx.recover()
  assert.equal(recovered.status, 'committed')
})

test('a live bundle-order change that the Host cannot reload is activation-deferred, not success', async () => {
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
  assert.equal(result.status, 'activation-deferred')
  assert.equal(result.code, 'bundle-order-requires-restart')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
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
