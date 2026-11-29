// The vendored lockfile parser and the evidence the inverse relies on.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { desktopLockfileMatches } from '../../src/desktop/transaction.mjs'
import { parseAllDocuments } from '../../src/desktop/vendor/yaml/dist/index.js'
import { absolutizeStagedLockfile } from '../../src/desktop/stage.mjs'
import { createTransaction, installAction, makeFixture, makeLiveHost, requestWith } from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

const lockPath = (fixture) => join(fixture.profileDir, 'pnpm-lock.yaml')

test('the vendored yaml parser loads from the packaged path', () => {
  const documents = parseAllDocuments('lockfileVersion: \'9.0\'\nsettings:\n  autoInstallPeers: false\n', { strict: true })
  assert.equal(documents.length, 1)
  assert.equal(documents[0].errors.length, 0)
  assert.deepEqual(documents[0].toJS(), { lockfileVersion: '9.0', settings: { autoInstallPeers: false } })
})

test('a compound file reference resolves every archive on its own', () => {
  const staged = absolutizeStagedLockfile(
    "importers:\n\n  .:\n    dependencies:\n      peer-top:\n        specifier: file:./top.tgz\n        version: file:./top.tgz(peer@file:./provider.tgz)\n",
    '/profile',
  )
  assert.match(staged, /version: file:\/profile\/top\.tgz\(peer@file:\/profile\/provider\.tgz\)/)
  assert.match(staged, /specifier: file:\/profile\/top\.tgz/)
})

test('an empty mapping and a null value are different documents', () => {
  const options = { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }
  const empty = 'snapshots:\n\n  older@1.0.0: {}\n'
  const nullValue = 'snapshots:\n\n  older@1.0.0:\n'
  assert.equal(desktopLockfileMatches(empty, empty, options), true)
  assert.equal(desktopLockfileMatches(empty, nullValue, options), false)
  assert.equal(desktopLockfileMatches(nullValue, nullValue, options), true)
})

test('a sequence entry outdented from its key never matches', () => {
  const options = { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }
  const nested = 'snapshots:\n\n  peer-top@1.0.0:\n    transitivePeerDependencies:\n      - peer-provider\n'
  const outdented = 'snapshots:\n\n  peer-top@1.0.0:\n    transitivePeerDependencies:\n- peer-provider\n'
  assert.equal(desktopLockfileMatches(nested, nested, options), true)
  assert.equal(desktopLockfileMatches(outdented, nested, options), false)
})

test('a lockfile the transaction created keeps the mode the write produced', async () => {
  const fixture = await makeFixture()
  await writeFile(lockPath(fixture), '')
  const before = await stat(lockPath(fixture))
  await chmod(lockPath(fixture), before.mode & 0o777)
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply({
    ...requestWith({
      planRevision: 'created-lockfile-mode',
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
    }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const mode = (await stat(lockPath(fixture))).mode & 0o777
  assert.equal(mode, before.mode & 0o777)
})
