import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTransaction, digestFile, installAction, makeFixture, makeLiveHost, requestWith } from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

async function fileRequest(fixture) {
  const data = '# reviewer c\n'
  return {
    ...requestWith({
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      })],
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
    }),
    semanticIdentity,
  }
}

test('guarded recovery does not bind proof from incomplete pending target evidence', async () => {
  const fixture = await makeFixture()
  const first = await createTransaction(fixture)
  const applied = await first.apply(await fileRequest(fixture))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const expectedTransaction = (await first.status()).transaction
  const path = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const journal = JSON.parse(await readFile(path, 'utf8'))
  journal.after.inventory.plugins = []
  await writeFile(path, JSON.stringify(journal))
  const restarted = await createTransaction(fixture)
  const recovered = await restarted.recover({
    expectedTransaction,
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-incomplete', inventory: await fixture.inventory() }),
  })
  assert.equal(recovered.status, 'committed', JSON.stringify(recovered))
  const proof = (await restarted.status()).lastCommitted.proof
  assert.ok(proof === undefined || proof.verificationState === 'unverified')
})

test('immediate live file mode and bytes must match approved effect', async () => {
  const fixture = await makeFixture()
  const target = join(fixture.agentsHome, 'AGENTS.md')
  const tx = await createTransaction(fixture, {
    host: makeLiveHost(fixture),
    testHooks: {
      afterLiveFiles: async () => {
        await writeFile(target, '# independent edit\n')
      },
    },
  })
  const applied = await tx.apply(await fileRequest(fixture))
  assert.notEqual(applied.status, 'committed', JSON.stringify(applied))
  assert.equal(await readFile(target, 'utf8'), '# independent edit\n')
})

test('immediate disk file mode must match approved mode under real umask', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(await fileRequest(fixture))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const info = await stat(join(fixture.agentsHome, 'AGENTS.md'))
  assert.equal(info.mode & 0o777, 0o644)
  assert.equal((await tx.status()).lastCommitted.proof.verificationState, 'verified')
})
