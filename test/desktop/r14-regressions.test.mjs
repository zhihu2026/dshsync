import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeFixture, makeLiveHost, createTransaction, requestWith, installAction } from './helpers.mjs'

const action = async (fixture) => installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })

test('interrupted first install preserves a later package occupant', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { testHooks: { interruptDuring: 'frozen-install' } })
  assert.equal((await tx.apply(requestWith({ packages: [await action(fixture)] }))).code, 'interrupted')
  const slot = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  await mkdir(slot, { recursive: true })
  await writeFile(join(slot, 'package.json'), JSON.stringify({ name: 'dsh-new-bundle', version: '9.0.0' }))
  await writeFile(join(slot, 'note.txt'), 'local')
  const status = await tx.status()
  const result = await tx.recover({ rollbackAfterQuit: true, expectedTransaction: status.transaction })
  assert.equal(result.code, 'package-third-state', JSON.stringify(result))
  assert.equal(await readFile(join(slot, 'note.txt'), 'utf8'), 'local')
})

test('rollback prechecks every control before writing and supports retry', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  assert.equal((await tx.apply(requestWith({ packages: [await action(fixture)] }))).status, 'restart-pending')
  const paths = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].map(n => join(fixture.profileDir, n))
  const original = await Promise.all(paths.map(p => readFile(p, 'utf8')))
  await writeFile(paths[2], original[2] + '# local\n')
  const result = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(result.code, 'control-file-third-state', JSON.stringify(result))
  assert.equal(await readFile(paths[0], 'utf8'), original[0])
  assert.equal(await readFile(paths[1], 'utf8'), original[1])
  await writeFile(paths[2], original[2])
  const retry = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(retry.status, 'rolled-back', JSON.stringify(retry))
})

test('deferred absent unset reports a conflict when an ancestor became scalar', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const baseInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await baseInventory()
    const deferred = host.entries.find(e => e.options.id === 'deferred')
    if (deferred && !inventory.rows.some(row => row.id === 'deferred')) inventory.rows.push({ id: 'deferred', name: 'dsh-new-bundle', disabled: false, config: deferred.options.config })
    return inventory
  }
  const entry = host.entries.find(e => e.options.id === 'llm-pi-ai')
  delete entry.options.config.providers.zai.reasoning
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({ packages: [await action(fixture)], rows: [{ row: { id: 'deferred', name: 'dsh-new-bundle', config: {} }, change: { id: 'deferred', name: 'dsh-new-bundle', changed: true, patch: 'create' } }], rowsUnset: [{ rowId: 'llm-pi-ai', field: 'providers.zai.reasoning' }] }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  host.entries.push({ options: { id: 'deferred', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:deferred', fiber: {} })
  host.bootId = 'boot-r14'
  entry.options.config.providers.zai = 'local'
  const result = await tx.recover({ bootId: 'boot-r14' })
  assert.equal(result.code, 'deferred-conflict', JSON.stringify(result))
  assert.equal(entry.options.config.providers.zai, 'local')
  entry.options.config.providers.zai = {}
  const retry = await tx.recover({ bootId: 'boot-r14' })
  assert.equal(retry.status, 'committed', JSON.stringify(retry))
})

test('rollback prechecks portable conflicts before changing control files', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const data = 'approved\n'
  const { digestFile } = await import('./helpers.mjs')
  const applied = await tx.apply(requestWith({ packages: [await action(fixture)], files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] } }))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const manifest = await readFile(join(fixture.profileDir, 'package.json'), 'utf8')
  await writeFile(join(fixture.agentsHome, 'AGENTS.md'), 'local edit\n')
  const recovered = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(await readFile(join(fixture.profileDir, 'package.json'), 'utf8'), manifest)
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), 'local edit\n')
})

test('an interrupted install keeps an existing local link when its target is unavailable', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { testHooks: { interruptDuring: 'frozen-install' } })
  assert.equal((await tx.apply(requestWith({ packages: [await action(fixture)] }))).code, 'interrupted')
  const slot = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  const { symlink, lstat } = await import('node:fs/promises')
  await symlink('temporarily-unavailable-package', slot)
  const result = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(result.code, 'package-third-state', JSON.stringify(result))
  assert.equal((await lstat(slot)).isSymbolicLink(), true)
})
