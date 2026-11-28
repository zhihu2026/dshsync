import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lstat, mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, rowChange, digestFile,
} from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

test('R5-2 offline unset uses trusted inventory device-local policy', async () => {
  const fixture = await makeFixture()
  const trusted = async () => {
    const inventory = await fixture.inventory()
    return { ...inventory, rows: inventory.rows.map((row) => row.id === 'old-plugin' ? { ...row, deviceLocal: true } : row) }
  }
  const tx = await createTransaction(fixture, { readInventory: trusted })
  const before = withoutJournal(await fixture.snapshot())
  const result = await tx.preflight(requestWith({ rowsUnset: [{ rowId: 'old-plugin', field: 'deviceWidget' }] }))
  assert.equal(result.ok, false, JSON.stringify(result.refusals))
  assert.equal(result.code, 'row-protected')
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
})

test('R5-2 live unset policy discovered after staging rejects before the journal', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  let reads = 0
  host.inventory = async () => {
    reads += 1
    const inventory = await realInventory()
    if (reads < 2) return inventory
    return { ...inventory, rows: inventory.rows.map((row) => row.id === 'old-plugin' ? { ...row, deviceLocal: true } : row) }
  }
  const tx = await createTransaction(fixture, { host })
  const before = withoutJournal(await fixture.snapshot())
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rowsUnset: [{ rowId: 'old-plugin', field: 'deviceWidget' }],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'row-protected')
  assert.equal(result.targetUntouched, true)
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
})

test('R5-3 an accepted leaf whose path contains a dot applies and undoes without false newer-edits', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { 'label.with.dot': 'next' })],
    applied: [{ rowId: 'old-plugin', field: 'label%2Ewith%2Edot', value: 'next', changed: true }],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(host.entries[0].options.config['label.with.dot'], 'next')
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(host.entries[0].options.config['label.with.dot'], undefined)
})

test('R5-4 live undo refuses a same-version package whose bytes changed after commit', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  await writeFile(join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'later.txt'), 'later\n')
  const calls = host.calls.length
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'package-third-state')
  assert.equal(host.calls.length, calls)
})

test('R5-4 interrupted undo recovery refuses newer same-version contents', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host, testHooks: { interruptUndoAfter: 'rows' } })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.code, 'interrupted', JSON.stringify(undo))
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dependencies['dsh-new-bundle'] = '2.0.0'
  if (!manifest.dsh.profile.bundles.includes('dsh-new-bundle')) manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  await fixture.runner.materialize(fixture.profileDir, Object.entries(manifest.dependencies).map(([name, spec]) => fixture.runner.recordedEntry(name, spec)))
  const packageDir = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  await writeFile(join(packageDir, 'later.txt'), 'later\n')
  host.bootId = 'boot-after-third-state'
  const recovered = await tx.recover({ bootId: host.bootId })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'rollback-failed', JSON.stringify(recovered))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
})

test('R5-5 a package-relative symlink is preserved by backup and undo', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const packageDir = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  await symlink('index.js', join(packageDir, 'linked.js'))
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  const info = await (await import('node:fs/promises')).lstat(join(packageDir, 'linked.js'))
  assert.equal(info.isSymbolicLink(), true)
  assert.equal(await readlink(join(packageDir, 'linked.js')), 'index.js')
})

test('R5-6 approval rollback handles a valid comment and rejects a newer false value', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0' } })
  const workspacePath = join(fixture.profileDir, 'pnpm-workspace.yaml')
  const base = await readFile(workspacePath, 'utf8')
  await writeFile(workspacePath, base.replace('allowBuilds:\n', 'allowBuilds:\n  dsh-build-bundle: set this to true or false\n'))
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle
  host.pluginManager.installBundle = async (spec, options) => {
    const text = await readFile(workspacePath, 'utf8')
    await writeFile(workspacePath, text.replace('allowBuilds:\n', 'allowBuilds:\n# consumed elsewhere\n').replace('dsh-build-bundle: set this to true or false', 'dsh-build-bundle: true'))
    return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'operation-error' } }
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
    })],
    approvals: ['dsh-build-bundle'],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  const restored = await readFile(workspacePath, 'utf8')
  assert.equal(restored.match(/dsh-build-bundle: set this to true or false/g)?.length, 1, restored)
  assert.doesNotMatch(restored, /dsh-build-bundle: true/)

  const fixture2 = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0' } })
  const workspace2 = join(fixture2.profileDir, 'pnpm-workspace.yaml')
  await writeFile(workspace2, (await readFile(workspace2, 'utf8')).replace('allowBuilds:\n', 'allowBuilds:\n  dsh-build-bundle: set this to true or false\n'))
  const host2 = makeLiveHost(fixture2)
  host2.pluginManager.installBundle = async (spec) => {
    const text = await readFile(workspace2, 'utf8')
    await writeFile(workspace2, text.replace('dsh-build-bundle: set this to true or false', 'dsh-build-bundle: false'))
    return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'operation-error' } }
  }
  const tx2 = await createTransaction(fixture2, { host: host2 })
  const failed = await tx2.apply(requestWith({
    packages: [installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture2.packageFingerprint('dsh-build-bundle', '1.0.0'),
    })],
    approvals: ['dsh-build-bundle'],
  }))
  assert.equal(failed.rollback.status, 'rollback-failed', JSON.stringify(failed))
  assert.match(await readFile(workspace2, 'utf8'), /dsh-build-bundle: false/)
})

test('R5-7 a non-last replacement without explicit order is refused before mutation', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-other-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const before = withoutJournal(await fixture.snapshot())
  const result = await tx.preflight(requestWith({
    packages: [installAction('dsh-old-bundle', '1.0.0', { kind: 'registry', name: 'dsh-old-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-old-bundle', '1.0.0'),
    })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result.refusals))
  assert.equal(result.code, 'bundle-order-unrecoverable')
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
})

test('R5-8 an in-flight file effect refuses a newer third state during recovery', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { testHooks: { interruptDuring: 'file-inflight' } })
  await writeFile(join(fixture.agentsHome, 'AGENTS.md'), 'before\n')
  const data = '# synced\n'
  const result = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(result.code, 'interrupted', JSON.stringify(result))
  await writeFile(join(fixture.agentsHome, 'AGENTS.md'), 'newer local\n')
  const recovered = await tx.recover({ bootId: 'boot-after-file-crash' })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'rollback-failed')
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), 'newer local\n')
})

test('R5-9 offline restart-pending without running-generation evidence stays pending', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const recovered = await tx.recover()
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'restart-not-observed')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
})

test('R5-5b an offline failed same-version install restores locally modified prior bytes', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const note = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'local-note.txt')
  await writeFile(note, 'locally edited but loadable\n')
  fixture.runner.failFrozen.push({ message: 'ERR_PNPM_FETCH_404\n' })
  const tx = await createTransaction(fixture)
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.rollback.previousUsable, true, JSON.stringify(result.rollback))
  assert.equal(await readFile(note, 'utf8'), 'locally edited but loadable\n')
})
