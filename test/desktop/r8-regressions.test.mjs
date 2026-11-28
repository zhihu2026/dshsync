import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, rowChange, digestFile,
} from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

test('R8-1 offline undo refuses newer bytes from a clean first install', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  await writeFile(join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'later.txt'), 'later\n')
  const before = withoutJournal(await fixture.snapshot())
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'package-third-state')
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
})

test('R8-2 offline undo preserves unrelated rows and restores enablement', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const patchPath = join(fixture.profileDir, 'cordis.patch.yml')
  await writeFile(patchPath, (await readFile(patchPath, 'utf8')).replace('deviceWidget: keep-me', 'deviceWidget: newer-local'))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.match(await readFile(patchPath, 'utf8'), /deviceWidget: newer-local/)
  assert.match(await readFile(patchPath, 'utf8'), /reasoning: high/)

  const fixture2 = await makeFixture()
  const tx2 = await createTransaction(fixture2, { verifyNow: async () => fixture2.inventory() })
  const disabled = await tx2.apply(requestWith({
    rows: [{ row: { id: 'old-plugin', name: 'dsh-old-bundle', config: { enabled: true, deviceWidget: 'keep-me' }, disabled: true }, change: { id: 'old-plugin', changed: true, patch: 'update', disabled: true } }],
  }))
  assert.equal(disabled.ok, true, JSON.stringify(disabled))
  assert.match(await readFile(join(fixture2.profileDir, 'cordis.patch.yml'), 'utf8'), /disabled: true/)
  const undo2 = await tx2.undo()
  assert.equal(undo2.ok, true, JSON.stringify(undo2))
  assert.doesNotMatch(await readFile(join(fixture2.profileDir, 'cordis.patch.yml'), 'utf8'), /disabled: true/)
})

test('R8-3 restart evidence provider must belong to this profile', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, {
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.stageRoot, bootId: 'boot-later', inventory: await fixture.inventory() }),
  })
  await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: 'x\n', contentDigest: digestFile('x\n'), mode: 0o644 }] },
  }))
  const recovered = await tx.recover()
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'restart-not-observed')
})

test('R8-4 quoted allowBuilds keeps one header and accepts scoped keys as valid YAML', async () => {
  const fixture = await makeFixture()
  const workspacePath = join(fixture.profileDir, 'pnpm-workspace.yaml')
  await writeFile(workspacePath, (await readFile(workspacePath, 'utf8')).replace('allowBuilds:\n', "'allowBuilds':\n"))
  const { applyBuildApprovals } = await import('../../src/desktop/yaml.mjs')
  const applied = applyBuildApprovals(await readFile(workspacePath, 'utf8'), ['@scope/fixture'], { allowAdd: true })
  assert.equal(applied.ok, true)
  assert.equal((applied.text.match(/^["']?allowBuilds["']?\s*:/gm) ?? []).length, 1, applied.text)
  assert.match(applied.text, /"@scope\/fixture": true/)
})

test('R8-6 offline undo preserves a newer user chmod', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const data = '# committed\n'
  const applied = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  await chmod(join(fixture.profileDir, 'package.json'), 0o600)
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal((await stat(join(fixture.profileDir, 'package.json'))).mode & 0o777, 0o600)
})

test('R8-7 live rollback skips an absent new slot and accepts an inactive prior dependency', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle']
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture)
  host.state.failInstallOnce = true
  const remove = host.pluginManager.removeBundle
  host.pluginManager.removeBundle = async (name) => {
    const current = JSON.parse(await fixture.file('package.json'))
    if (!(name in (current.dependencies ?? {}))) return { changed: false, application: 'failed', stage: 'remove', target: name, error: { code: 'not-removable' } }
    return await remove(name)
  }
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    return { ...inventory, plugins: inventory.plugins.map((plugin) => plugin.slot === 'dsh-other-bundle'
      ? { ...plugin, enabled: false, active: false, loadedOriginVerified: false, loadedVersion: undefined } : plugin) }
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'install-failed')
  assert.equal(result.rollback.previousUsable, true, JSON.stringify(result.rollback))
})

test('R8-8b a not-yet-addressable created row defers durably and completes after Host restart', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    const entry = host.entries.find((candidate) => candidate.options.id === 'new-row')
    if (entry !== undefined && !inventory.rows.some((row) => row.id === 'new-row')) {
      inventory.rows.push({ id: 'new-row', entryId: 'entry:new-row', slot: 'dsh-new-bundle', name: 'dsh-new-bundle', disabled: false, config: JSON.parse(JSON.stringify(entry.options.config)) })
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'new-row', name: 'dsh-new-bundle', config: { approved: 'yes' } }, change: { id: 'new-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(result.status, 'activation-deferred', JSON.stringify(result))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
  assert.equal((journal.effects.deferredRows ?? []).length, 1)
  host.entries.push({ options: { id: 'new-row', name: 'dsh-new-bundle', config: { defaultKey: 'package-default' } }, entryId: 'entry:new-row', fiber: {} })
  host.bootId = 'boot-after-row'
  const recovered = await tx.recover({ bootId: 'boot-after-row' })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'committed', JSON.stringify(recovered))
  assert.equal(host.entries.find((entry) => entry.options.id === 'new-row').options.config.approved, 'yes')
})

test('R8-9 rollbackAfterQuit rolls a pending offline activation back without a running Host', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const data = 'x\n'
  const applied = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'restart-pending')
  const recovered = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'rolled-back')
  await assert.rejects(readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'))
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
})
