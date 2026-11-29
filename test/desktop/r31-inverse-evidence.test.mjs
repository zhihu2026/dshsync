// The inverse boundary works from recorded evidence: the lockfile bytes the
// approved transaction produced, nothing else.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTransaction, installAction, makeFixture, makeLiveHost, requestWith } from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

const lockPath = (fixture) => join(fixture.profileDir, 'pnpm-lock.yaml')
const journalPath = (fixture) => join(fixture.profileDir, '.dshsync', 'transaction.json')

async function installRequest(fixture, revision, packages = [['dsh-new-bundle', '2.0.0']]) {
  const actions = []
  for (const [name, version] of packages) {
    actions.push(installAction(name, version, { kind: 'registry', name, version }, {
      contentFingerprint: await fixture.packageFingerprint(name, version),
    }))
  }
  return { ...requestWith({ planRevision: revision, packages: actions }), semanticIdentity }
}

async function failingHost(fixture, edit) {
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    await install(...args)
    if (edit !== undefined) await edit()
    return { changed: true, application: 'failed', stage: 'install', target: 'dsh-new-bundle' }
  }
  return host
}

for (const [name, edit] of [
  ['an appended comment', async (fixture) => {
    await writeFile(lockPath(fixture), `${await readFile(lockPath(fixture), 'utf8')}# independent note\n`)
  }],
  ['an unrelated settings block', async (fixture) => {
    await writeFile(lockPath(fixture), `${await readFile(lockPath(fixture), 'utf8')}settings:\n  autoInstallPeers: true\n`)
  }],
  ['a replaced empty mapping', async (fixture) => {
    const before = await readFile(lockPath(fixture), 'utf8')
    await writeFile(lockPath(fixture), before.replace('importers:', 'settings: {}\nimporters:'))
  }],
]) {
  test(`a failed install keeps ${name} and never runs the inverse`, async () => {
    const fixture = await makeFixture()
    const host = await failingHost(fixture, () => edit(fixture))
    const tx = await createTransaction(fixture, { host })
    const applied = await tx.apply(await installRequest(fixture, `failed-${name}`))
    assert.equal(applied.status, 'needs-attention', JSON.stringify(applied))
    assert.equal(applied.code, 'control-file-independent-edit')
    assert.equal(host.calls.some((call) => call.method === 'removeBundle'), false, JSON.stringify(host.calls))
    const journal = JSON.parse(await readFile(journalPath(fixture), 'utf8'))
    assert.equal(journal.state, 'rollback-failed')
  })
}

test('a failed install without a lockfile keeps the independent edit', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    await install(...args)
    await writeFile(lockPath(fixture), `${await readFile(lockPath(fixture), 'utf8')}# independent note\n`)
    return { changed: true, application: 'failed', stage: 'install', target: 'dsh-new-bundle' }
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'failed-without-lockfile'))
  assert.equal(applied.status, 'needs-attention', JSON.stringify(applied))
  assert.equal(applied.code, 'control-file-independent-edit')
  assert.equal(host.calls.some((call) => call.method === 'removeBundle'), false, JSON.stringify(host.calls))
  assert.match(await readFile(lockPath(fixture), 'utf8'), /# independent note/)
})

test('a failed install of the second approved package still rolls back', async () => {
  const fixture = await makeFixture()
  const before = await readFile(lockPath(fixture), 'utf8')
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    await install(...args)
    if (String(args[0]).includes('dsh-other-bundle')) return { changed: true, application: 'failed', stage: 'install', target: 'dsh-other-bundle' }
    return { changed: true, application: 'applied', stage: 'enable', target: 'dsh-new-bundle' }
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'partial-install', [['dsh-new-bundle', '2.0.0'], ['dsh-other-bundle', '1.0.0']]))
  assert.equal(applied.status, 'failed', JSON.stringify(applied))
  assert.equal(applied.code, 'install-failed')
  assert.equal(applied.rollback.status, 'rolled-back')
  assert.equal(applied.rollback.previousUsable, true)
  assert.equal(host.calls.some((call) => call.method === 'removeBundle'), true, JSON.stringify(host.calls))
  // The rollback returns the profile to the exact approved before-image.
  assert.equal(await readFile(lockPath(fixture), 'utf8'), before)
})

test('a lockfile indented with a tab is refused and never becomes proof', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    const result = await install(...args)
    const before = await readFile(lockPath(fixture), 'utf8')
    await writeFile(lockPath(fixture), before.replace('  .:', '\t.:'))
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'tab-indent'))
  assert.equal(applied.status, 'needs-attention', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted, null)
})

test('a sequence entry without the YAML indicator is refused', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    const result = await install(...args)
    const before = await readFile(lockPath(fixture), 'utf8')
    await writeFile(lockPath(fixture), before.replace('    dependencies:', '    dependencies:\n      -peer-provider'))
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'sequence-indicator'))
  assert.equal(applied.status, 'needs-attention', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted, null)
})
