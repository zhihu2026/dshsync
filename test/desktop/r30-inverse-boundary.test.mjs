// The inverse boundary: a destructive package-manager rollback must not run
// while the lockfile carries an edit the approved transaction did not write.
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
const committedPath = (fixture) => join(fixture.profileDir, '.dshsync', 'last-committed.json')

async function installRequest(fixture, revision) {
  return {
    ...requestWith({
      planRevision: revision,
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
    }),
    semanticIdentity,
  }
}

async function editLockfile(fixture) {
  const before = await readFile(lockPath(fixture), 'utf8')
  const after = before.includes('autoInstallPeers: false')
    ? before.replace('autoInstallPeers: false', 'autoInstallPeers: true')
    : `${before}\nsettings:\n  autoInstallPeers: true\n`
  assert.notEqual(before, after)
  await writeFile(lockPath(fixture), after)
  return after
}

test('a failed install keeps an independent lockfile edit and never runs the inverse', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    await install(...args)
    await editLockfile(fixture)
    return { changed: true, application: 'failed', stage: 'install', target: 'dsh-new-bundle' }
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'install-failed-independent-edit'))
  assert.equal(applied.status, 'needs-attention', JSON.stringify(applied))
  assert.equal(applied.code, 'control-file-independent-edit')
  assert.equal(host.calls.some((call) => call.method === 'removeBundle'), false, JSON.stringify(host.calls))
  assert.match(await readFile(lockPath(fixture), 'utf8'), /autoInstallPeers: true/)
  const journal = JSON.parse(await readFile(journalPath(fixture), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
  assert.equal(await readFile(committedPath(fixture), 'utf8').then(() => true, () => false), false)
})

test('a failed install without an independent edit still restores the previous plugin', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    await install(...args)
    return { changed: true, application: 'failed', stage: 'install', target: 'dsh-new-bundle' }
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'install-failed-plain'))
  assert.equal(applied.status, 'failed', JSON.stringify(applied))
  assert.equal(applied.code, 'install-failed')
  assert.equal(applied.rollback.status, 'rolled-back')
  assert.equal(host.calls.some((call) => call.method === 'removeBundle'), true, JSON.stringify(host.calls))
  const manifest = JSON.parse(await readFile(join(fixture.profileDir, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['dsh-new-bundle'], undefined)
})

test('a new boot recovery keeps an independent lockfile edit and never runs the inverse', async () => {
  const fixture = await makeFixture()
  const firstHost = makeLiveHost(fixture, { restartRequired: true })
  const first = await createTransaction(fixture, { host: firstHost })
  const applied = await first.apply(await installRequest(fixture, 'restart-independent-edit'))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const expectedTransaction = (await first.status()).transaction
  const edited = await editLockfile(fixture)

  const nextHost = makeLiveHost(fixture)
  nextHost.bootId = 'boot-2'
  const next = await createTransaction(fixture, { host: nextHost })
  const recovered = await next.recover({ expectedTransaction })
  assert.equal(recovered.status, 'needs-attention', JSON.stringify(recovered))
  assert.equal(recovered.code, 'control-file-independent-edit')
  assert.equal(nextHost.calls.some((call) => call.method === 'removeBundle'), false, JSON.stringify(nextHost.calls))
  assert.equal(await readFile(lockPath(fixture), 'utf8'), edited)
  const journal = JSON.parse(await readFile(journalPath(fixture), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
  // A held conflict keeps the transaction pending for a later reconciliation.
  assert.equal((await next.undo()).code, 'transaction-pending')
  assert.equal((await next.apply(requestWith({ planRevision: 'held-conflict' }))).code, 'transaction-pending')
})
