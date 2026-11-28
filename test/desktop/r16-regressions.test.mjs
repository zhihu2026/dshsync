import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access, lstat, mkdir, readFile, readlink, rename, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTransaction, digestFile, installAction, makeFixture, requestWith } from './helpers.mjs'

const controls = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml']
async function controlImages(root) {
  return Promise.all(controls.map(async name => {
    const path = join(root, name)
    try { return { name, bytes: await readFile(path, 'utf8'), mode: (await stat(path)).mode & 0o777 } }
    catch (error) { if (error.code === 'ENOENT') return { name }; throw error }
  }))
}

test('offline undo preflights a materialized linked skill before controls and permits direct retry', async () => {
  const fixture = await makeFixture()
  const source = join(fixture.root, 'source')
  const linked = join(fixture.agentsHome, 'skills', 'sample')
  await mkdir(source, { recursive: true })
  await mkdir(join(fixture.agentsHome, 'skills'), { recursive: true })
  await writeFile(join(source, 'SKILL.md'), 'source\n')
  await symlink(source, linked)
  const data = 'synced\n'
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })],
    files: { writes: [
      { root: 'agents-home', path: 'skills/sample/SKILL.md', data, contentDigest: digestFile(data), mode: 0o644 },
      { root: 'agents-home', path: 'skills/sample/docs/reference.md', data, contentDigest: digestFile(data), mode: 0o644 },
    ] },
  }))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const committed = await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-r16', inventory: await fixture.inventory() }) })
  assert.equal(committed.status, 'committed', JSON.stringify(committed))
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const record = await readFile(recordPath, 'utf8')
  const before = await controlImages(fixture.profileDir)
  const packageBefore = await fixture.inventory()
  const fingerprint = packageBefore.plugins.find(p => p.slot === 'dsh-new-bundle').contentFingerprint
  await writeFile(join(linked, 'local-notes.md'), 'local\n')
  const refusal = await tx.undo()
  assert.equal(refusal.ok, false, JSON.stringify(refusal))
  assert.deepEqual(await controlImages(fixture.profileDir), before)
  assert.equal(await readFile(recordPath, 'utf8'), record)
  await assert.rejects(access(journalPath))
  assert.equal((await fixture.inventory()).plugins.find(p => p.slot === 'dsh-new-bundle').contentFingerprint, fingerprint)
  assert.equal(await readFile(join(linked, 'SKILL.md'), 'utf8'), data)
  assert.equal(await readFile(join(linked, 'docs/reference.md'), 'utf8'), data)
  assert.equal(await readFile(join(linked, 'local-notes.md'), 'utf8'), 'local\n')
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), 'source\n')
  await rename(join(linked, 'local-notes.md'), join(fixture.root, 'saved-note.md'))
  const undo = await tx.undo()
  assert.equal(undo.status, 'undo-pending', JSON.stringify(undo))
  const completed = await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-r16-undo', inventory: await fixture.inventory() }) })
  assert.equal(completed.status, 'committed', JSON.stringify(completed))
  assert.equal((await lstat(linked)).isSymbolicLink(), true)
  assert.equal(await readlink(linked), source)
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), 'source\n')
  assert.equal(await readFile(join(fixture.root, 'saved-note.md'), 'utf8'), 'local\n')
})

test('offline undo compensation restores committed materialized files after an install failure', async () => {
  const fixture = await makeFixture()
  const source = join(fixture.root, 'source-compensation')
  const linked = join(fixture.agentsHome, 'skills', 'sample')
  await mkdir(source, { recursive: true })
  await mkdir(join(fixture.agentsHome, 'skills'), { recursive: true })
  await writeFile(join(source, 'SKILL.md'), 'source\n')
  await symlink(source, linked)
  const data = 'synced\n'
  const tx = await createTransaction(fixture)
  assert.equal((await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })],
    files: { writes: [{ root: 'agents-home', path: 'skills/sample/SKILL.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))).status, 'restart-pending')
  assert.equal((await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-r16-compensation', inventory: await fixture.inventory() }) })).status, 'committed')
  const before = await controlImages(fixture.profileDir)
  fixture.runner.failFrozen.push({ message: 'ordinary one-time install failure' })
  const result = await tx.undo()
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'undo-install-failed', JSON.stringify(result))
  assert.equal(result.rollback?.ok, true, JSON.stringify(result))
  assert.deepEqual(await controlImages(fixture.profileDir), before)
  assert.equal(await readFile(join(linked, 'SKILL.md'), 'utf8'), data)
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), 'source\n')
  await assert.rejects(access(join(fixture.profileDir, '.dshsync', 'transaction.json')))
  const retry = await tx.undo()
  assert.equal(retry.status, 'undo-pending', JSON.stringify(retry))
  const completed = await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-r16-compensation-undo', inventory: await fixture.inventory() }) })
  assert.equal(completed.status, 'committed', JSON.stringify(completed))
  assert.equal(await readlink(linked), source)
})
