import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, digestFile,
} from './helpers.mjs'

test('R13-2 interrupted replacement refuses an independently populated manifest-less slot', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const tx = await createTransaction(fixture, { testHooks: { interruptDuring: 'frozen-install' } })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      replacesVersion: '2.0.0', replacesFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.code, 'interrupted', JSON.stringify(result))
  const slotDir = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  await mkdir(slotDir, { recursive: true })
  await writeFile(join(slotDir, 'note.txt'), 'keep me\n')
  const recovered = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'package-third-state', JSON.stringify(recovered))
  assert.equal(await readFile(join(slotDir, 'note.txt'), 'utf8'), 'keep me\n')
})

test('R13-2b exact pending undo image is accepted by quit compensation', async () => {
  const fixture = await makeFixture({
    initialDependencies: { 'dsh-new-bundle': '1.0.0' },
    packages: { 'dsh-new-bundle': { name: 'dsh-new-bundle', version: '2.0.0', bundle: true, content: 'new', versions: { '1.0.0': { content: 'old' } } } },
  })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      replacesVersion: '1.0.0', replacesFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '1.0.0'),
    })],
  }))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const undoTx = await createTransaction(fixture)
  const undo = await undoTx.undo()
  assert.equal(undo.status, 'undo-pending', JSON.stringify(undo))
  const before = await fixture.inventory()
  assert.equal(before.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle')?.version, '1.0.0')
  const status = await undoTx.status()
  const recovered = await undoTx.recover({ rollbackAfterQuit: true, expectedTransaction: status.transaction })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'rolled-back', JSON.stringify(recovered))
  assert.equal((await fixture.inventory()).plugins.find((plugin) => plugin.slot === 'dsh-new-bundle')?.version, '2.0.0')
})

test('R13-3 pending undo preserves a newer control or portable file instead of clearing the journal', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const data = '# applied portable\n'
  const applied = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const undoTx = await createTransaction(fixture)
  const undo = await undoTx.undo()
  assert.equal(undo.status, 'undo-pending', JSON.stringify(undo))
  const workspace = join(fixture.profileDir, 'pnpm-workspace.yaml')
  await writeFile(workspace, `${await readFile(workspace, 'utf8')}# later local note\n`)
  await writeFile(join(fixture.agentsHome, 'AGENTS.md'), '# later portable note\n')
  const inventory = await fixture.inventory()
  const recovered = await undoTx.recover({
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-r13-3', inventory }),
  })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
  assert.match(await readFile(workspace, 'utf8'), /# later local note/)
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), '# later portable note\n')
})

test('R13-3b pending undo refuses an untracked physical slot that inventory omits', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const undoTx = await createTransaction(fixture)
  const undo = await undoTx.undo()
  assert.equal(undo.status, 'undo-pending', JSON.stringify(undo))
  const slotDir = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  await mkdir(slotDir, { recursive: true })
  await writeFile(join(slotDir, 'package.json'), `${JSON.stringify({ name: 'dsh-new-bundle', version: '9.0.0' }, null, 2)}\n`)
  await writeFile(join(slotDir, 'note.txt'), 'keep me\n')
  const inventory = await fixture.inventory()
  assert.equal(inventory.plugins.some((plugin) => plugin.slot === 'dsh-new-bundle'), false)
  const recovered = await undoTx.recover({
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-r13-3b', inventory }),
  })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'package-third-state', JSON.stringify(recovered))
  assert.equal(await readFile(join(slotDir, 'note.txt'), 'utf8'), 'keep me\n')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
})

test('R13-4 deferred unset-only row preserves a later approved-leaf edit', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    for (const entry of host.entries) {
      if (entry.options.id === 'unset-deferred' && !inventory.rows.some((row) => row.id === entry.options.id)) {
        inventory.rows.push({ id: entry.options.id, entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: false, config: JSON.parse(JSON.stringify(entry.options.config)) })
      }
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'unset-deferred', name: 'dsh-new-bundle', config: {} }, change: { id: 'unset-deferred', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
    rowsUnset: [{ rowId: 'llm-pi-ai', field: 'providers.zai.reasoning' }],
  }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  host.entries.push({ options: { id: 'unset-deferred', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:unset-deferred', fiber: {} })
  host.bootId = 'boot-r13-4'
  // Legitimate later local change on the allowed unset leaf.
  host.entries.find((entry) => entry.options.id === 'llm-pi-ai').options.config.providers.zai.reasoning = 'max'
  const recovered = await tx.recover({ bootId: 'boot-r13-4' })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'deferred-conflict', JSON.stringify(recovered))
  assert.equal(recovered.phase, 'unset', JSON.stringify(recovered))
  assert.equal(host.entries.find((entry) => entry.options.id === 'llm-pi-ai').options.config.providers.zai.reasoning, 'max')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
})

test('R13-5 a built-ins-only later Host observation can verify file-only activation', async () => {
  const fixture = await makeFixture({ initialDependencies: {} })
  const tx = await createTransaction(fixture)
  const data = '# built-ins only\n'
  const applied = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const inventory = await fixture.inventory()
  // The pinned Host adapter represents built-ins as active with
  // loadedEvidence:'built-in' but loadedOriginVerified:false.
  inventory.plugins = inventory.plugins.filter((plugin) => plugin.source?.kind === 'built-in').map((plugin) => ({
    ...plugin, active: true, enabled: true, loadedOriginVerified: false, loadedEvidence: 'built-in',
  }))
  const recovered = await tx.recover({
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-built-ins-only', inventory }),
  })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'committed')
})
