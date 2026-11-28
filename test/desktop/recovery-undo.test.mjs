import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeFixture, createTransaction, requestWith, installAction, rowChange, changedEntries, digestFile } from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

test('undo restores the previous plugin, patch row and exact lockfile while preserving unrelated local edits', async () => {
  const fixture = await makeFixture({ packages: {
    'dsh-unrelated': { name: 'dsh-unrelated', version: '0.9.0', bundle: false },
  } })
  const fingerprint = await fixture.packageFingerprint('dsh-new-bundle', '2.0.0')
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: fingerprint })],
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  assert.equal(applied.status, 'committed')

  // Unrelated local edits after commit must survive undo.
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dependencies['dsh-unrelated'] = '0.9.0'
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const patch = await fixture.file('cordis.patch.yml')
  await fixture.write('cordis.patch.yml', `${patch}- id: local-only-row\n  name: "dsh-local-only"\n  config:\n    localOnly: true\n`)

  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(undo.status, 'undo-committed')
  const restored = JSON.parse(await fixture.file('package.json'))
  assert.equal(restored.dependencies['dsh-new-bundle'], undefined)
  assert.equal(restored.dependencies['dsh-old-bundle'], '1.0.0')
  assert.equal(restored.dependencies['dsh-unrelated'], '0.9.0')
  assert.deepEqual(restored.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle'])
  const restoredPatch = await fixture.file('cordis.patch.yml')
  assert.match(restoredPatch, /reasoning: high/)
  assert.doesNotMatch(restoredPatch, /reasoning: max/)
  assert.match(restoredPatch, /local-only-row/)
  const inventory = await fixture.inventory()
  assert.equal(inventory.plugins.find((plugin) => plugin.name === 'dsh-old-bundle').version, '1.0.0')
})

test('undo refuses when the affected plugin config was edited locally after commit and leaves the target untouched', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  const patch = await fixture.file('cordis.patch.yml')
  await fixture.write('cordis.patch.yml', patch.replace('reasoning: max', 'reasoning: locally-edited'))
  const manifest = JSON.parse(await fixture.file('package.json'))
  const before = withoutJournal(await fixture.snapshot())
  const undo = await tx.undo()
  assert.equal(undo.ok, false)
  assert.equal(undo.code, 'newer-local-edits')
  assert.equal(undo.status, 'blocked')
  const after = withoutJournal(await fixture.snapshot())
  assert.deepEqual(changedEntries(before, after), [])
  const reread = JSON.parse(await fixture.file('package.json'))
  assert.equal(reread.dependencies['dsh-new-bundle'], manifest.dependencies['dsh-new-bundle'])
})

test('an undo without an in-app verifier stays undo-pending and recovery commits it', async () => {
  const fixture = await makeFixture()
  const writer = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await writer.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'committed')

  const later = await createTransaction(fixture)
  const undo = await later.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(undo.status, 'undo-pending')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')

  const recovered = await later.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-after-undo', inventory: await fixture.inventory() }) })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'committed')
  const inventory = await fixture.inventory()
  assert.equal(inventory.plugins.find((plugin) => plugin.name === 'dsh-old-bundle').version, '1.0.0')
  assert.equal(inventory.plugins.some((plugin) => plugin.name === 'dsh-new-bundle'), false)
})

test('the durable journal is private, atomic and leaves no temporary files', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const journalInfo = await stat(journalPath)
  assert.equal(journalInfo.mode & 0o777, 0o600)
  const directoryInfo = await stat(join(fixture.profileDir, '.dshsync'))
  assert.equal(directoryInfo.mode & 0o777, 0o700)
  const names = await readdir(join(fixture.profileDir, '.dshsync'))
  assert.deepEqual(names.filter((name) => name.includes('.tmp')), [])
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(journal.direction, 'apply')
  assert.ok(journal.before.digest)
  assert.ok(journal.after.digest)
})

test('status exposes the pending transaction and undo availability without applying anything', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const initial = await tx.status()
  assert.equal(initial.transaction, null)
  assert.equal(initial.undoAvailable, false)

  await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  const pending = await tx.status()
  assert.equal(pending.transaction.state, 'restart-pending')
  await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-after-status', inventory: await fixture.inventory() }) })
  const committed = await tx.status()
  assert.equal(committed.transaction, null)
  assert.equal(committed.undoAvailable, true)
  assert.equal(committed.lastCommitted.state, 'committed')
})

test('an interruption after the in-flight journal write rolls the file back and never commits', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { testHooks: { interruptDuring: 'file-inflight' } })
  const data = '# synced\n'
  const result = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'interrupted')
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(journal.state, 'applying')
  assert.equal(journal.effects.files[0].inflight, true)
  assert.equal(journal.effects.files[0].applied, false)

  const recovered = await tx.recover()
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'rolled-back')
  await assert.rejects(readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'))
  await assert.rejects(readFile(journalPath, 'utf8'))
})

test('apply, recover and undo share one durable ownership lock and refuse on contention', async () => {
  const fixture = await makeFixture()
  const data = '# committed\n'
  const tx = await createTransaction(fixture, {
    verifyNow: async () => fixture.inventory(), isProcessAlive: () => true, lockWaitMs: 30,
  })
  const committed = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(committed.ok, true, JSON.stringify(committed))
  assert.equal(committed.status, 'committed')
  const before = withoutJournal(await fixture.snapshot())

  const lockPath = join(fixture.profileDir, '.dshsync', 'package.json.lock')
  await mkdir(join(fixture.profileDir, '.dshsync'), { recursive: true })
  await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600 })

  const apply = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: '# other\n', contentDigest: digestFile('# other\n'), mode: 0o644 }] },
  }))
  assert.equal(apply.ok, false, JSON.stringify(apply))
  assert.equal(apply.code, 'lock-timeout')
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'lock-timeout')
  const recover = await tx.recover()
  assert.equal(recover.ok, false, JSON.stringify(recover))
  assert.equal(recover.code, 'lock-timeout')

  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
  assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`)
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  await rm(lockPath, { force: true })
  assert.equal((await tx.undo()).ok, true)
})

test('R3-3 offline recovery verifies a compatible later Host read-only before quiescence', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture)
  const applied = await first.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const second = await createTransaction(fixture, {
    isProcessAlive: () => true,
    scanProcesses: async () => [{ pid: 4321, command: fixture.profileDir }],
  })
  const recovered = await second.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-later', inventory: await fixture.inventory() }) })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'committed')
})

test('R3-3 a mutating offline repair validates the pinned toolchain before writing', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  const tx = await createTransaction(fixture, { testHooks: { interruptAfter: 'files' } })
  const crashed = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(crashed.code, 'interrupted')
  fixture.runner.cliVersion = '0.2.2-rc.1'
  const recovered = await tx.recover()
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'toolchain-mismatch')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'applying')
  assert.notDeepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
})
