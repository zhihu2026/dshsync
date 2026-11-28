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
  const wrongVersion = await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-later', inventory: { dshVersion: '0.2.1' } }) })
  assert.equal(wrongVersion.code, 'version-mismatch')
  const committed = await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-later', inventory: await fixture.inventory() }) })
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
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-later', inventory: await fixture.inventory() }),
  })
  assert.equal(committed.ok, true, JSON.stringify(committed))
})

test('R7-3 offline undo refuses a newer same-version package before mutation', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  await writeFile(join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'later.txt'), 'later\n')
  const before = withoutJournal(await fixture.snapshot())
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'package-third-state')
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
})

test('R7-3b recovered deferred reinstall keeps its byte backup for undo', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const note = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'local-note.txt')
  await writeFile(note, 'prior local\n')
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending')
  const recovered = await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-later', inventory: await fixture.inventory() }) })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(await readFile(note, 'utf8'), 'prior local\n')
})

test('R7-6 offline recovery preserves a newer mode and refuses to commit old bytes', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { testHooks: { interruptAfter: 'install' } })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.code, 'interrupted')
  const packagePath = join(fixture.profileDir, 'package.json')
  await (await import('node:fs/promises')).chmod(packagePath, 0o640)
  const recovered = await tx.recover()
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'control-file-third-state')
  assert.equal(((await (await import('node:fs/promises')).stat(packagePath)).mode & 0o777), 0o640)
})

test('R7-7 config-only restart-pending needs an alive running Host; live journals refuse offline recovery', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: 'x\n', contentDigest: digestFile('x\n'), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'restart-pending')
  const diskOnly = await tx.recover({ runningHostProvider: async () => ({ bootId: 'boot-later', inventory: await fixture.inventory() }) })
  assert.equal(diskOnly.code, 'restart-not-observed')
  const committed = await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-later', inventory: await fixture.inventory() }) })
  assert.equal(committed.ok, true, JSON.stringify(committed))

  const liveFixture = await makeFixture()
  const liveHost = makeLiveHost(liveFixture, { restartRequired: true })
  const live = await createTransaction(liveFixture, { host: liveHost })
  const pending = await live.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await liveFixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(pending.status, 'restart-pending')
  const offline = await createTransaction(liveFixture)
  const refused = await offline.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: liveFixture.profileDir, bootId: 'boot-later', inventory: await liveFixture.inventory() }) })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.equal(refused.code, 'host-mode-mismatch')
})

test('R7-8 semantic identity fields are persisted separately and rechecked in-lock', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const semanticIdentity = {
    approvedSnapshotDigest: 'sha256:' + 'a'.repeat(64),
    approvedLocalDigest: 'sha256:' + 'b'.repeat(64),
    expectedAfterSnapshotDigest: 'sha256:' + 'c'.repeat(64),
  }
  await tx.apply({ ...requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }), semanticIdentity })
  const status = await tx.status()
  assert.equal(status.transaction.approvedSnapshotDigest, semanticIdentity.approvedSnapshotDigest)
  assert.equal(status.transaction.approvedLocalDigest, semanticIdentity.approvedLocalDigest)
  assert.equal(status.transaction.expectedAfterSnapshotDigest, semanticIdentity.expectedAfterSnapshotDigest)
  assert.notEqual(status.transaction.approvedSnapshotDigest, status.transaction.rawBeforeDigest)
  for (const wrong of [
    { approvedLocalDigest: 'sha256:' + 'd'.repeat(64) },
    { state: 'applying' },
    { startedAt: '2020-01-01T00:00:00.000Z' },
  ]) {
    const result = await tx.recover({
      expectedTransaction: {
        id: status.transaction.id, direction: 'apply', planRevision: 'plan-r1',
        approvedSnapshotDigest: semanticIdentity.approvedSnapshotDigest,
        approvedLocalDigest: semanticIdentity.approvedLocalDigest,
        expectedAfterSnapshotDigest: semanticIdentity.expectedAfterSnapshotDigest,
        state: status.transaction.state, startedAt: status.transaction.startedAt, ...wrong,
      },
    })
    assert.equal(result.code, 'desktop-transaction-mismatch', JSON.stringify(result))
  }
  const committed = await tx.recover({
    expectedTransaction: {
      id: status.transaction.id, direction: 'apply', planRevision: 'plan-r1',
      approvedSnapshotDigest: semanticIdentity.approvedSnapshotDigest,
      approvedLocalDigest: semanticIdentity.approvedLocalDigest,
      expectedAfterSnapshotDigest: semanticIdentity.expectedAfterSnapshotDigest,
      state: status.transaction.state, startedAt: status.transaction.startedAt,
    },
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-later', inventory: await fixture.inventory() }),
  })
  assert.equal(committed.ok, true, JSON.stringify(committed))
})

test('R7-2b a ConfigEditor refusal before its callback rolls back the untouched row and clears the journal', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const edit = host.configEditor.edit
  let refused = false
  host.configEditor.edit = async (entry, change) => {
    if (!refused) { refused = true; throw new Error('refused before callback') }
    return await edit(entry, change)
  }
  const tx = await createTransaction(fixture, { host })
  const before = host.entries[0].options.config.enabled
  const result = await tx.apply(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.rollback.previousUsable, true, JSON.stringify(result.rollback))
  assert.equal(host.entries[0].options.config.enabled, before)
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
})

test('R7-3c offline undo restores the exact prior pending approval line', async () => {
  const fixture = await makeFixture()
  const workspacePath = join(fixture.profileDir, 'pnpm-workspace.yaml')
  await writeFile(workspacePath, (await readFile(workspacePath, 'utf8')).replace('allowBuilds:\n', 'allowBuilds:\n  dsh-build-bundle: set this to true or false\n'))
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
    })],
    approvals: ['dsh-build-bundle'],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.match(await readFile(workspacePath, 'utf8'), /dsh-build-bundle: set this to true or false/)
  assert.doesNotMatch(await readFile(workspacePath, 'utf8'), /dsh-build-bundle: true/)
})

test('R7-4 quoted top-level allowBuilds and empty flow are parsed and written correctly', async () => {
  const fixture = await makeFixture()
  const workspacePath = join(fixture.profileDir, 'pnpm-workspace.yaml')
  await writeFile(workspacePath, (await readFile(workspacePath, 'utf8')).replace('allowBuilds:\n', "'allowBuilds':\n  'dsh-build-bundle': 'set this to true or false' # note\n"))
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const preflight = await tx.preflight(requestWith({
    packages: [installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
    })],
    approvals: ['dsh-build-bundle'],
  }))
  assert.equal(preflight.ok, true, JSON.stringify(preflight.refusals))
  const flow = applyBuildApprovals('allowBuilds: {}\n', ['fixture'], { allowAdd: true })
  assert.equal(flow.ok, true)
  assert.equal(applyBuildApprovals(flow.text, ['fixture']).ok, true)
  const quotedPending = applyBuildApprovals("allowBuilds:\n  'k': 'set this to true or false' # note\n", ['k'], { allowAdd: false })
  assert.equal(quotedPending.ok, true)
  assert.match(quotedPending.text, /k: true # note/)
})

test('R7-5 a protected layer after the touched package is refused before mutation', async () => {
  const fixture = await makeFixture({
    initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0', 'dsh-build-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' },
  })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-other-bundle', 'dsh-old-bundle', 'dsh-build-bundle', 'dsh-new-bundle']
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture, { bundleReorder: true })
  const tx = await createTransaction(fixture, { host })
  const before = withoutJournal(await fixture.snapshot())
  const result = await tx.preflight(requestWith({
    packages: [installAction('dsh-old-bundle', '1.0.0', { kind: 'registry', name: 'dsh-old-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-old-bundle', '1.0.0'),
    })],
    target: { installed: [], localMappings: [], protectedPackages: ['dsh-build-bundle'] },
  }))
  assert.equal(result.ok, false, JSON.stringify(result.refusals))
  assert.equal(result.code, 'bundle-order-unrecoverable')
  assert.deepEqual(withoutJournal(await fixture.snapshot()), before)
})

test('R8-5 replacement plus a new install plans both forward and inverse order', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-other-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture, { bundleReorder: true })
  const tx = await createTransaction(fixture, { host })
  const expected = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', 'dsh-other-bundle', 'dsh-new-bundle']
  const result = await tx.apply(requestWith({
    packages: [
      installAction('dsh-old-bundle', '1.0.0', { kind: 'registry', name: 'dsh-old-bundle', version: '1.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-old-bundle', '1.0.0'),
      }),
      installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      }),
    ],
    target: { installed: [], localMappings: [], protectedPackages: ['dsh-build-bundle'] },
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(JSON.parse(await fixture.file('package.json')).dsh.profile.bundles, expected)
  host.calls.length = 0
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.deepEqual(JSON.parse(await fixture.file('package.json')).dsh.profile.bundles.slice(0, 4), ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', 'dsh-other-bundle'])
})

test('R8-8 a package-introduced row is configured after verified install without touching unrelated rows', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const install = host.pluginManager.installBundle
  host.pluginManager.installBundle = async (spec, options) => {
    const result = await install(spec, options)
    if (String(spec).includes('dsh-new-bundle')) {
      host.entries.push({ options: { id: 'new-row', name: 'dsh-new-bundle', config: { defaultKey: 'package-default' } }, entryId: 'entry:new-row', fiber: {} })
    }
    return result
  }
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    const newEntry = host.entries.find((entry) => entry.options.id === 'new-row')
    if (newEntry !== undefined && !inventory.rows.some((row) => row.id === 'new-row')) {
      inventory.rows.push({ id: 'new-row', entryId: 'entry:new-row', slot: 'dsh-new-bundle', name: 'dsh-new-bundle', disabled: false, config: JSON.parse(JSON.stringify(newEntry.options.config)) })
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const beforeOther = JSON.parse(JSON.stringify(host.entries[0].options.config))
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'new-row', name: 'dsh-new-bundle', config: { approved: 'yes' } }, change: { id: 'new-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(host.entries.find((entry) => entry.options.id === 'new-row').options.config.approved, 'yes')
  assert.deepEqual(host.entries[0].options.config, beforeOther)
})
