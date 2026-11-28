import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cp, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, rowChange, digestFile,
} from './helpers.mjs'
import { verifyInventoryProof } from '../../src/desktop/index.mjs'
import { applyBuildApprovals } from '../../src/desktop/yaml.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

test('R6-1 a same-version proof requires every required row to advance', () => {
  const source = { kind: 'registry', name: 'x', version: '2.0.0', alias: 'x' }
  const proof = {
    dshVersion: '0.2.2-rc.5', managedNames: ['x'], managedBundleOrder: null, rowOrder: [], rowsDisabled: [],
    plugins: [{
      slot: 'x', name: 'x', version: '2.0.0', family: 'registry', fingerprint: 'sha256:' + 'a'.repeat(64),
      source, enabled: true, active: true, generationRequired: true,
      activationBaseline: [{ entryId: 'row-a', token: '1:url-a' }, { entryId: 'row-b', token: '2:url-b' }],
    }],
  }
  const base = {
    dshVersion: '0.2.2-rc.5', bundleOrder: [], rowOrder: [], rows: [],
    plugins: [{
      slot: 'x', name: 'x', version: '2.0.0', source, contentFingerprint: 'sha256:' + 'a'.repeat(64),
      enabled: true, active: true, loadedOriginVerified: true, loadedVersion: '2.0.0', loadedEvidence: 'complete',
      activationRows: [{ entryId: 'row-a', token: '9:url-a' }, { entryId: 'row-b', token: '2:url-b' }],
    }],
  }
  const stale = verifyInventoryProof(proof, base)
  assert.equal(stale.ok, false)
  assert.deepEqual(stale.mismatches.map((mismatch) => mismatch.code), ['loaded-generation-unverified'])
  const advanced = verifyInventoryProof(proof, { ...base, plugins: [{ ...base.plugins[0], activationRows: [{ entryId: 'row-a', token: '9:url-a' }, { entryId: 'row-b', token: '10:url-b' }] }] })
  assert.equal(advanced.ok, true, JSON.stringify(advanced.mismatches))
})

test('R6-2 protectedRowIds is enforced on live and offline unsets', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const offline = await tx.preflight(requestWith({
    rowsUnset: [{ rowId: 'old-plugin', field: 'deviceWidget' }],
    target: { installed: [], localMappings: [], protectedRowIds: ['old-plugin'] },
  }))
  assert.equal(offline.ok, false, JSON.stringify(offline.refusals))
  assert.equal(offline.code, 'row-protected')

  const host = makeLiveHost(fixture)
  const live = await createTransaction(fixture, { host })
  const result = await live.preflight(requestWith({
    rowsUnset: [{ rowId: 'old-plugin', field: 'deviceWidget' }],
    target: { installed: [], localMappings: [], protectedRowIds: ['old-plugin'] },
  }))
  assert.equal(result.ok, false, JSON.stringify(result.refusals))
  assert.equal(result.code, 'row-protected')
})

test('R6-3 a typed leaf that would displace a scalar is refused before mutation', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  host.entries[1].options.config = { providers: 'scalar', apiKeyEnv: 'ZAI_CODING_CN_KEY' }
  const tx = await createTransaction(fixture, { host })
  const before = withoutJournal(await fixture.snapshot())
  const result = await tx.apply(requestWith({
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'invalid-config')
  assert.equal(result.targetUntouched, true)
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
})

test('R6-4 a restart-deferred install keeps its after image for undo', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { restartRequired: true })
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  host.bootId = 'boot-after-deferred'
  const recovered = await tx.recover({ bootId: 'boot-after-deferred' })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  await writeFile(join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'later.txt'), 'later\n')
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'package-third-state')
})

test('R6-5b offline undo restores the extended prior bytes instead of the published tarball', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const note = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'local-note.txt')
  await writeFile(note, 'local prior bytes\n')
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(await readFile(note, 'utf8'), 'local prior bytes\n')
})

test('R6-6 pinned YAML policy accepts quoted pending and flow denials without duplicates', () => {
  const quoted = applyBuildApprovals("allowBuilds:\n  'quoted-key': 'set this to true or false' # note\n", ['quoted-key'])
  assert.equal(quoted.ok, true)
  assert.match(quoted.text, /quoted-key: true/)
  const denied = applyBuildApprovals('allowBuilds: { a: false # keep denied, b: "set this to true or false" }\n', ['a', 'b'])
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'build-approval-denied')
  assert.doesNotMatch(denied.text ?? '', /a: true/)
  const flow = applyBuildApprovals('allowBuilds: { b: "set this to true or false", a: false }\n', ['b'])
  assert.equal(flow.ok, true)
  assert.equal((flow.text.match(/b:/g) ?? []).length, 1)
})

test('R6-7 explicit managed reorder is restored after an early reinstall failure', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-other-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture, { bundleReorder: true })
  host.state.failInstallOnce = true
  const tx = await createTransaction(fixture, { host })
  const beforeOrder = JSON.parse(await fixture.file('package.json')).dsh.profile.bundles
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-old-bundle', '1.0.0', { kind: 'registry', name: 'dsh-old-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-old-bundle', '1.0.0'),
    })],
    order: { bundles: ['dsh-other-bundle', 'dsh-old-bundle'], managedSlots: ['dsh-other-bundle', 'dsh-old-bundle'], rows: [] },
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.rollback.previousUsable, true)
  assert.deepEqual(JSON.parse(await fixture.file('package.json')).dsh.profile.bundles, beforeOrder)
})

test('R6-7b a capable Host preserves order for a package-only non-last replacement', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-other-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture, { bundleReorder: true })
  const tx = await createTransaction(fixture, { host })
  const beforeOrder = JSON.parse(await fixture.file('package.json')).dsh.profile.bundles
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-old-bundle', '1.0.0', { kind: 'registry', name: 'dsh-old-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-old-bundle', '1.0.0'),
    })],
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(JSON.parse(await fixture.file('package.json')).dsh.profile.bundles, beforeOrder)
})

test('R6-8 offline recovery preserves a newer control-file edit and keeps the journal', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { testHooks: { interruptAfter: 'install' } })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.code, 'interrupted')
  const patchPath = join(fixture.profileDir, 'cordis.patch.yml')
  await writeFile(patchPath, `${await readFile(patchPath, 'utf8')}# newer local comment\n`)
  const recovered = await tx.recover()
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'control-file-third-state')
  assert.match(await readFile(patchPath, 'utf8'), /# newer local comment/)
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'rolling-back')
})

test('R6-9 restart-pending needs a running compatible Host, not an arbitrary label', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  const labelled = await tx.recover({ bootId: 'arbitrary-label' })
  assert.equal(labelled.ok, false, JSON.stringify(labelled))
  assert.equal(labelled.code, 'restart-not-observed')
  const wrongVersion = await tx.recover({ runningHost: { bootId: 'boot-later', inventory: { dshVersion: '0.2.1' } } })
  assert.equal(wrongVersion.code, 'version-mismatch')
  const committed = await tx.recover({ runningHost: { bootId: 'boot-later', inventory: await fixture.inventory() } })
  assert.equal(committed.ok, true, JSON.stringify(committed))
})

test('R6-6b live preflight accepts a quoted pending approval with an inline comment', async () => {
  const fixture = await makeFixture()
  const workspacePath = join(fixture.profileDir, 'pnpm-workspace.yaml')
  await writeFile(workspacePath, (await readFile(workspacePath, 'utf8')).replace('allowBuilds:\n', "allowBuilds:\n  'dsh-build-bundle': 'set this to true or false' # decide\n"))
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const result = await tx.preflight(requestWith({
    packages: [installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
    })],
    approvals: ['dsh-build-bundle'],
  }))
  assert.equal(result.ok, true, JSON.stringify(result.refusals))
})

test('R6-10 a file-only first-adoption transaction writes both files and commits', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const agents = '# adopted\n'
  const skill = '# skill\n'
  const result = await tx.apply(requestWith({
    files: { writes: [
      { root: 'agents-home', path: 'AGENTS.md', category: 'instruction', data: agents, contentDigest: digestFile(agents), mode: 0o644 },
      { root: 'agents-home', path: 'focused-first-seed/SKILL.md', category: 'skill', data: skill, contentDigest: digestFile(skill), mode: 0o644 },
    ] },
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'committed')
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), agents)
  assert.equal(await readFile(join(fixture.agentsHome, 'skills', 'focused-first-seed', 'SKILL.md'), 'utf8'), skill)
})

test('R6-11 status exposes journal identity and recover rechecks it inside the writer', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  const status = await tx.status()
  assert.equal(status.transaction.state, 'restart-pending')
  assert.equal(typeof status.transaction.id, 'string')
  assert.equal(status.transaction.planRevision, 'plan-r1')
  assert.equal(typeof status.transaction.envelopeDigest, 'string')
  assert.equal(status.invalidJournal, false)

  const wrong = await tx.recover({ expectedTransaction: { id: 'tx-other', direction: 'apply', planRevision: 'plan-r1' } })
  assert.equal(wrong.ok, false, JSON.stringify(wrong))
  assert.equal(wrong.code, 'desktop-transaction-mismatch')
  assert.equal(wrong.targetUntouched, true)
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.id, status.transaction.id)

  const committed = await tx.recover({
    expectedTransaction: { id: status.transaction.id, direction: 'apply', planRevision: 'plan-r1', envelopeDigest: status.transaction.envelopeDigest },
    runningHost: { bootId: 'boot-later', inventory: await fixture.inventory() },
  })
  assert.equal(committed.ok, true, JSON.stringify(committed))
})
