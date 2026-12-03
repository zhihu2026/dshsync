import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTransaction, digestFile, installAction, makeFixture, makeLiveHost, requestWith } from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

async function installRequest(fixture, revision, files = false) {
  return {
    ...requestWith({
      planRevision: revision,
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
      ...(files ? { files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: '# f\n', contentDigest: digestFile('# f\n'), mode: 0o644 }] } } : {}),
    }),
    semanticIdentity,
  }
}

test('restart-pending control edit is rejected before pending commitment', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  host.state.restartRequired = true
  const install = host.pluginManager.installBundle.bind(host.pluginManager)
  host.pluginManager.installBundle = async (...args) => {
    const result = await install(...args)
    const manifest = JSON.parse(await fixture.file('package.json'))
    manifest.description = 'independent restart edit'
    await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
    await chmod(join(fixture.profileDir, 'package.json'), 0o600)
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(await installRequest(fixture, 'restart-control-edit'))
  assert.notEqual(applied.status, 'restart-pending', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted, null)
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.description, 'independent restart edit')
})

test('ordinary committed record with malformed deferred residue is unverified', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await tx.apply(await installRequest(fixture, 'mixed-committed'))).status, 'committed')
  const path = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const record = JSON.parse(await readFile(path, 'utf8'))
  record.receiptReplay = null
  await writeFile(path, JSON.stringify(record))
  assert.deepEqual((await tx.status()).lastCommitted.proof, { verificationState: 'unverified' })
})

test('ordinary offline checkpoint with malformed deferred residue stays pending', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  await tx.apply(await installRequest(fixture, 'mixed-pending', true))
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  journal.receiptReplay = null
  await writeFile(journalPath, JSON.stringify(journal))
  const recovered = await (await createTransaction(fixture)).recover({ expectedTransaction: (await tx.status()).transaction })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal((await readFile(journalPath, 'utf8')).length > 0, true)
})

test('first file import commits in a profile without a dependency map', async t => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const manifest = JSON.parse(await fixture.file('package.json'))
  delete manifest.dependencies
  const original = `${JSON.stringify(manifest, null, 2)}\n`
  await fixture.write('package.json', original)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const data = '# From the server\n'
  const applied = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
  assert.equal(await fixture.file('package.json'), original)
})

test('live file-only commit preserves absent optional controls', async () => {
  const fixture = await makeFixture()
  await rm(join(fixture.profileDir, 'cordis.patch.yml'))
  await rm(join(fixture.profileDir, 'pnpm-workspace.yaml'))
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const data = '# absent controls\n'
  const applied = await tx.apply({
    ...requestWith({
      planRevision: 'absent-controls',
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
    }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  assert.equal(await readFile(join(fixture.profileDir, 'cordis.patch.yml')).then(() => true, () => false), false)
  assert.equal(await readFile(join(fixture.profileDir, 'pnpm-workspace.yaml')).then(() => true, () => false), false)
})
