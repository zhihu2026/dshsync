// Lockfile control contract: exact bytes without an approved dependency
// transition, YAML-path comparison with one, and same-target file references
// resolved against the lockfile that owns them.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { desktopLockfileMatches } from '../../src/desktop/transaction.mjs'
import { createTransaction, digestFile, installAction, makeFixture, makeLiveHost, requestWith } from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

const lockfileText = [
  "lockfileVersion: '9.0'",
  '',
  'settings:',
  '  autoInstallPeers: false',
  '  excludeLinksFromLockfile: false',
  '',
  'importers:',
  '',
  '  .:',
  '    dependencies:',
  '      dsh-new-bundle:',
  '        specifier: 2.0.0',
  '        version: 2.0.0',
  '      dsh-old-bundle:',
  '        specifier: 1.0.0',
  '        version: 1.0.0',
  '',
  'packages:',
  '',
  '  dsh-new-bundle@2.0.0:',
  '    resolution: {integrity: sha512-aaa}',
  '',
].join('\n')

const lockPath = (fixture) => join(fixture.profileDir, 'pnpm-lock.yaml')

test('a file reference to the same target matches in relative and absolute form only for an approved transition', () => {
  const relative = 'packages:\n\n  dsh-new-bundle@file:./new-2.0.0.tgz:\n    resolution: {tarball: file:./new-2.0.0.tgz}\n'
  const absolute = relative.replaceAll('file:./new-2.0.0.tgz', 'file:/profile/new-2.0.0.tgz')
  assert.equal(desktopLockfileMatches(relative, absolute, { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }), true)
  // Without an approved dependency transition the lockfile bytes decide.
  assert.equal(desktopLockfileMatches(relative, absolute, { actualBaseDir: '/profile', expectedBaseDir: '/profile' }), false)
  assert.equal(desktopLockfileMatches(relative, relative, { actualBaseDir: '/profile', expectedBaseDir: '/profile' }), true)
})

test('without an approved dependency transition the lockfile bytes must be identical', () => {
  assert.equal(desktopLockfileMatches(lockfileText, lockfileText, { actualBaseDir: '/profile', expectedBaseDir: '/profile' }), true)
  assert.equal(desktopLockfileMatches(lockfileText, lockfileText.replaceAll('\n', '\r\n'), { actualBaseDir: '/profile', expectedBaseDir: '/profile' }), false)
  assert.equal(desktopLockfileMatches(lockfileText, `${lockfileText}\n`, { actualBaseDir: '/profile', expectedBaseDir: '/profile' }), false)
})

test('an approved dependency transition compares the lockfile by its YAML path', () => {
  const reordered = lockfileText.replace(
    '      dsh-new-bundle:\n        specifier: 2.0.0\n        version: 2.0.0\n      dsh-old-bundle:\n        specifier: 1.0.0\n        version: 1.0.0\n',
    '      dsh-old-bundle:\n        specifier: 1.0.0\n        version: 1.0.0\n      dsh-new-bundle:\n        specifier: 2.0.0\n        version: 2.0.0\n',
  )
  assert.notEqual(reordered, lockfileText)
  assert.equal(desktopLockfileMatches(reordered, lockfileText, { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }), true)
  const swapped = lockfileText.replace('        specifier: 2.0.0\n        version: 2.0.0\n', '        specifier: 1.0.0\n        version: 2.0.0\n')
  assert.equal(desktopLockfileMatches(swapped, lockfileText, { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }), false)
  const moved = lockfileText.replace('  autoInstallPeers: false\n', '').replace('  .:\n', '  .:\n    autoInstallPeers: false\n')
  assert.equal(desktopLockfileMatches(moved, lockfileText, { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }), false)
})

test('an approved dependency transition preserves YAML scalar types and comments', () => {
  const typed = lockfileText.replace('  autoInstallPeers: false\n', '  autoInstallPeers: "false"\n')
  const options = { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }
  assert.equal(desktopLockfileMatches(typed, lockfileText, options), false)
})

test('a pnpm peer dependency sequence is a genuine lockfile shape', () => {

  const peer = [
    "lockfileVersion: '9.0'",
    '',
    'settings:',
    '  autoInstallPeers: false',
    '',
    'snapshots:',
    '',
    '  peer-top@1.0.0(peer-provider@1.0.0):',
    '    dependencies:',
    '      peer-alias: peer-consumer@1.0.0(peer-provider@1.0.0)',
    '    transitivePeerDependencies:',
    '      - peer-provider',
    '',
  ].join('\n')
  const options = { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }
  assert.equal(desktopLockfileMatches(peer, peer, options), true)
  const other = peer.replace('      - peer-provider', '      - other-provider')
  assert.equal(desktopLockfileMatches(other, peer, options), false)
  // The same sequence under another snapshot is a different association.
  const moved = peer.replace('    transitivePeerDependencies:\n      - peer-provider\n', '').replace(
    '  peer-consumer@1.0.0(peer-provider@1.0.0):\n',
    '  peer-consumer@1.0.0(peer-provider@1.0.0):\n    transitivePeerDependencies:\n      - peer-provider\n',
  )
  assert.notEqual(moved, peer)
  assert.equal(desktopLockfileMatches(moved, peer, options), false)
})

test('an approved dependency transition compares parsed inline comments and typed sequence items', () => {
  const apostrophe = [
    "lockfileVersion: '9.0'",
    'packages:',
    '',
    "  new@file:../archives'lab/new-2.0.0.tgz:",
    "    resolution: {tarball: file:../archives'lab/new-2.0.0.tgz}",
    '',
  ].join('\n')
  const commented = apostrophe.replace(
    "    resolution: {tarball: file:../archives'lab/new-2.0.0.tgz}",
    "    resolution: {tarball: file:../archives'lab/new-2.0.0.tgz} # independent inline note",
  )
  const typedSequence = [
    "lockfileVersion: '9.0'",
    'snapshots:',
    '',
    '  peer-top@1.0.0:',
    '    transitivePeerDependencies:',
    '      - peer-provider',
    '      - peer-provider',
    '',
  ].join('\n')
  const changedSequence = typedSequence.replace('      - peer-provider', '      - false')
  const options = { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }
  const sequenceComment = typedSequence.replace('      - peer-provider\n', '      - peer-provider # sequence note\n')
  const quotedSubtreeComment = lockfileText.replace('settings:', '"settings":').replace(
    '  autoInstallPeers: false\n', '  autoInstallPeers: false # subtree note\n',
  )
  assert.equal(desktopLockfileMatches(commented, apostrophe, options), false)
  assert.equal(desktopLockfileMatches(sequenceComment, typedSequence, options), false)
  assert.equal(desktopLockfileMatches(quotedSubtreeComment, lockfileText, options), false)
  assert.equal(desktopLockfileMatches(typedSequence, typedSequence, options), true)
  assert.equal(desktopLockfileMatches(changedSequence, typedSequence, options), false)
  const unresolved = `${lockfileText}\nindependent: *unresolved\n`
  assert.equal(desktopLockfileMatches(unresolved, lockfileText, options), false)
  const recursive = `${lockfileText}\nindependent: &self [*self]\n`
  assert.equal(desktopLockfileMatches(recursive, recursive, options), false)
  const commentFileReference = lockfileText.replace(
    "lockfileVersion: '9.0'\n",
    "lockfileVersion: '9.0' # file:archives/../note\n",
  )
  const normalizedCommentFileReference = commentFileReference.replace(
    '# file:archives/../note', '# file:/note',
  )
  assert.equal(desktopLockfileMatches(normalizedCommentFileReference, commentFileReference, options), false)
  const quotedTrue = `${lockfileText}\n'true':\n  value: 1\n`
  const booleanTrue = quotedTrue.replace("'true':", 'true:')
  assert.equal(desktopLockfileMatches(quotedTrue, quotedTrue, options), true)
  assert.equal(desktopLockfileMatches(booleanTrue, quotedTrue, options), false)
  const quotedNumber = `${lockfileText}\n'1':\n  value: 1\n`
  const numericKey = quotedNumber.replace("'1':", '1:')
  assert.equal(desktopLockfileMatches(quotedNumber, quotedNumber, options), true)
  assert.equal(desktopLockfileMatches(numericKey, quotedNumber, options), false)
  const mergeKey = lockfileText.replace(
    'settings:\n  autoInstallPeers: false\n',
    'settings:\n  !!str <<: {autoInstallPeers: true}\n  autoInstallPeers: false\n',
  )
  assert.notEqual(mergeKey, lockfileText)
  assert.equal(desktopLockfileMatches(mergeKey, mergeKey, options), false)
  const collectionTag = lockfileText.replace(
    '  dsh-new-bundle@2.0.0:\n    resolution: {integrity: sha512-aaa}\n',
    '  dsh-new-bundle@2.0.0: !!set {}\n',
  )
  assert.notEqual(collectionTag, lockfileText)
  assert.equal(desktopLockfileMatches(collectionTag, lockfileText, options), false)
})

test('a malformed lockfile never matches, not even against itself', () => {
  const malformed = lockfileText.replace('  autoInstallPeers: false', '   autoInstallPeers: false')
  const options = { actualBaseDir: '/profile', expectedBaseDir: '/profile', dependencyTransitionApproved: true }
  assert.equal(desktopLockfileMatches(malformed, lockfileText, options), false)
  assert.equal(desktopLockfileMatches(malformed, malformed, options), false)
})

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

function swapDependencyBlocks(text) {
  const pattern = / {6}\S+:\n {8}specifier: [^\n]*\n {8}version: [^\n]*\n/g
  const blocks = [...text.matchAll(pattern)]
  assert.equal(blocks.length, 2, text)
  const [first, second] = blocks
  return text.slice(0, first.index) + second[0] + first[0] + text.slice(second.index + second[0].length)
}

test('an independent lockfile edit is preserved, the journal is kept and no inverse runs', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    const result = await install(...args)
    const before = await readFile(lockPath(fixture), 'utf8')
    const after = before.replace('packages: {}', 'packages: {}\nsettings:\n  autoInstallPeers: true')
    assert.notEqual(before, after)
    await writeFile(lockPath(fixture), after)
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'preserve-independent-edit'))
  assert.equal(applied.status, 'needs-attention', JSON.stringify(applied))
  assert.equal(applied.code, 'control-file-independent-edit')
  assert.equal(applied.rollback.status, 'rollback-failed')
  assert.equal(host.calls.some((call) => call.method === 'removeBundle'), false, JSON.stringify(host.calls))
  assert.match(await readFile(lockPath(fixture), 'utf8'), /autoInstallPeers: true/)
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
  assert.equal(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8').then(() => true, () => false), false)
})

test('a successful install never binds an after-image edit as ordinary proof', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    const result = await install(...args)
    const before = await readFile(lockPath(fixture), 'utf8')
    const after = before.replace("lockfileVersion: '9.0'\n", "lockfileVersion: '9.0' # independent inline note\n")
    assert.notEqual(before, after)
    await writeFile(lockPath(fixture), after)
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'after-image-inline-comment'))
  assert.equal(applied.status, 'needs-attention', JSON.stringify(applied))
  assert.equal(applied.code, 'control-file-independent-edit')
  assert.equal(host.calls.some((call) => call.method === 'removeBundle'), false, JSON.stringify(host.calls))
  assert.match(await readFile(lockPath(fixture), 'utf8'), /# independent inline note/)
  assert.equal(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8').then(() => true, () => false), false)
})

test('a re-ordered lockfile map entry keeps every association and commits', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    const result = await install(...args)
    const before = await readFile(lockPath(fixture), 'utf8')
    const after = swapDependencyBlocks(before)
    assert.notEqual(before, after)
    await writeFile(lockPath(fixture), after)
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'reordered-lockfile'))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted.proof.verificationState, 'verified')
})

test('a swapped lockfile association is refused and preserved', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    const result = await install(...args)
    const before = await readFile(lockPath(fixture), 'utf8')
    const after = before.replace('        specifier: 2.0.0\n', '        specifier: 9.9.9\n')
    assert.notEqual(before, after)
    await writeFile(lockPath(fixture), after)
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'swapped-lockfile'))
  assert.equal(applied.status, 'needs-attention', JSON.stringify(applied))
  assert.equal(applied.code, 'control-file-independent-edit')
  assert.match(await readFile(lockPath(fixture), 'utf8'), /specifier: 9\.9\.9/)
})

test('a file-only transaction refuses a lockfile that only changed its line endings', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, {
    host,
    testHooks: {
      afterLiveFiles: async () => {
        const before = await readFile(lockPath(fixture), 'utf8')
        await writeFile(lockPath(fixture), before.replaceAll('\n', '\r\n'))
      },
    },
  })
  const data = '# file only\n'
  const applied = await tx.apply({
    ...requestWith({
      planRevision: 'file-only-crlf',
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
    }),
    semanticIdentity,
  })
  assert.notEqual(applied.status, 'committed', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted, null)
  const after = await readFile(lockPath(fixture), 'utf8')
  assert.ok(after.includes('\r\n'), 'the independent line-ending edit must survive the refusal')
})
