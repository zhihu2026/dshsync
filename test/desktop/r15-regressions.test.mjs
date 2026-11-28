import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, readlink, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeFixture, makeLiveHost, createTransaction, requestWith, installAction, digestFile, rowChange } from './helpers.mjs'

const action = async fixture => installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })

test('rollback preflights residual content before restoring a materialized skill link', async () => {
  const fixture = await makeFixture()
  const source = join(fixture.root, 'skill-source')
  const linked = join(fixture.agentsHome, 'skills', 'skill')
  await mkdir(source, { recursive: true })
  await mkdir(join(fixture.agentsHome, 'skills'), { recursive: true })
  await writeFile(join(source, 'SKILL.md'), 'source\n')
  await symlink(source, linked)
  const tx = await createTransaction(fixture)
  const priorManifest = await readFile(join(fixture.profileDir, 'package.json'), 'utf8')
  const priorLock = await readFile(join(fixture.profileDir, 'pnpm-lock.yaml'), 'utf8')
  const data = 'approved\n'
  const applied = await tx.apply(requestWith({ packages: [await action(fixture)], files: { writes: [
    { root: 'agents-home', path: 'skills/skill/SKILL.md', data, contentDigest: digestFile(data), mode: 0o644 },
    { root: 'agents-home', path: 'skills/skill/docs/reference.md', data, contentDigest: digestFile(data), mode: 0o644 },
  ] } }))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const beforeJournal = await readFile(journalPath, 'utf8')
  const manifestPath = join(fixture.profileDir, 'package.json')
  const beforeManifest = await readFile(manifestPath, 'utf8')
  const lockPath = join(fixture.profileDir, 'pnpm-lock.yaml')
  const beforeLock = await readFile(lockPath, 'utf8')
  const slotPath = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'package.json')
  const beforeSlot = await readFile(slotPath, 'utf8')
  await writeFile(join(linked, 'local-notes.md'), 'local\n')
  const status = await tx.status()
  const result = await tx.recover({ rollbackAfterQuit: true, expectedTransaction: status.transaction })
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(await readFile(manifestPath, 'utf8'), beforeManifest)
  assert.equal(await readFile(lockPath, 'utf8'), beforeLock)
  assert.equal(await readFile(slotPath, 'utf8'), beforeSlot)
  assert.equal(await readFile(journalPath, 'utf8'), beforeJournal)
  assert.equal(await readFile(join(linked, 'local-notes.md'), 'utf8'), 'local\n')
  assert.equal(await readFile(join(linked, 'SKILL.md'), 'utf8'), data)
  assert.equal(await readFile(join(linked, 'docs', 'reference.md'), 'utf8'), data)
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), 'source\n')
  await rename(join(linked, 'local-notes.md'), join(fixture.root, 'saved-notes.md'))
  const retry = await tx.recover({ rollbackAfterQuit: true, expectedTransaction: status.transaction })
  assert.equal(retry.status, 'rolled-back', JSON.stringify(retry))
  assert.equal(await readlink(linked), source)
  assert.equal(await readFile(manifestPath, 'utf8'), priorManifest)
  assert.equal(await readFile(lockPath, 'utf8'), priorLock)
  await assert.rejects(readFile(slotPath, 'utf8'))
  assert.equal(await readFile(join(fixture.root, 'saved-notes.md'), 'utf8'), 'local\n')
})

test('deferred set reports scalar ancestor conflict before journaling an in-flight row', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const inventory = host.inventory.bind(host)
  host.inventory = async () => {
    const result = await inventory()
    const entry = host.entries.find(e => e.options.id === 'new-deferred')
    if (entry) result.rows.push({ id: 'new-deferred', name: 'dsh-new-bundle', disabled: false, config: entry.options.config })
    return result
  }
  const existing = host.entries.find(e => e.options.id === 'llm-pi-ai')
  delete existing.options.config.providers.zai.reasoning
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({ packages: [await action(fixture)], rows: [
    { row: { id: 'new-deferred', name: 'dsh-new-bundle', config: {} }, change: { id: 'new-deferred', name: 'dsh-new-bundle', changed: true, patch: 'create' } },
    rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'high' } } }),
  ] }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  host.entries.push({ options: { id: 'new-deferred', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:new-deferred', fiber: {} })
  host.bootId = 'boot-r15'
  existing.options.config.providers.zai = 'local'
  let result
  await assert.doesNotReject(async () => { result = await tx.recover({ bootId: 'boot-r15' }) })
  assert.equal(result.code, 'deferred-conflict', JSON.stringify(result))
  assert.equal(existing.options.config.providers.zai, 'local')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
  assert.equal(journal.effects.rows.some(row => row.rowId === 'llm-pi-ai' && row.inflight), false)
  existing.options.config.providers.zai = {}
  assert.equal((await tx.recover({ bootId: 'boot-r15' })).status, 'committed')
})
