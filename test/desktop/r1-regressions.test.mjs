import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, rowChange,
  RELEASE, digestFile, hashPackageTree,
} from './helpers.mjs'
import { verifyInventoryProof } from '../../src/desktop/index.mjs'
import { readRowConfigValues } from '../../src/desktop/yaml.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

async function installed(fixture) {
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  return await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
}

test('R1-1 verification fails closed on an inactive, disabled package with no source or fingerprint', () => {
  const proof = {
    dshVersion: RELEASE.version,
    plugins: [{
      slot: 'x', name: 'x', version: '1.0.0', family: 'registry', fingerprint: `sha256:${'a'.repeat(64)}`,
      enabled: true, active: true,
    }],
    managedNames: ['x'],
    managedBundleOrder: ['x'],
    rowOrder: ['row-1'],
    rowsDisabled: [{ id: 'row-1', disabled: false }],
  }
  const inventory = {
    dshVersion: RELEASE.version,
    plugins: [{ slot: 'x', name: 'x', version: '1.0.0', enabled: false, active: false, source: null }],
    bundleOrder: ['x'],
    rowOrder: [],
    rows: [],
  }
  const result = verifyInventoryProof(proof, inventory)
  assert.equal(result.ok, false)
  const codes = result.mismatches.map((mismatch) => mismatch.code)
  assert.ok(codes.includes('not-active'))
  assert.ok(codes.includes('not-enabled'))
  assert.ok(codes.includes('source-unavailable'))
  assert.ok(codes.includes('fingerprint-unavailable'))
  assert.ok(codes.includes('row-order-mismatch'))
  assert.ok(codes.includes('row-missing'))
})

test('R1-1b verification binds a registry plugin to its loaded origin and loaded version', () => {
  const source = { kind: 'registry', name: 'x', version: '2.0.0' }
  const fingerprint = `sha256:${'b'.repeat(64)}`
  const proof = {
    dshVersion: RELEASE.version,
    plugins: [{ slot: 'x', name: 'x', version: '2.0.0', family: 'registry', source, fingerprint, enabled: true, active: true }],
    managedNames: ['x'],
    managedBundleOrder: ['x'],
    rowOrder: [],
    rowsDisabled: [],
  }
  const base = {
    dshVersion: RELEASE.version, bundleOrder: ['x'], rowOrder: [], rows: [],
    plugins: [{ slot: 'x', name: 'x', version: '2.0.0', source, contentFingerprint: fingerprint, enabled: true, active: true }],
  }
  const unverified = verifyInventoryProof(proof, { ...base, plugins: [{ ...base.plugins[0] }] })
  assert.equal(unverified.ok, false)
  assert.deepEqual(unverified.mismatches.map((mismatch) => mismatch.code), ['loaded-origin-unverified'])

  const noLoadedVersion = verifyInventoryProof(proof, { ...base, plugins: [{ ...base.plugins[0], loadedOriginVerified: true }] })
  assert.equal(noLoadedVersion.ok, false)
  assert.deepEqual(noLoadedVersion.mismatches.map((mismatch) => mismatch.code), ['loaded-version-unavailable'])

  const moved = verifyInventoryProof(proof, { ...base, plugins: [{ ...base.plugins[0], loadedOriginVerified: true, loadedVersion: '1.9.9' }] })
  assert.equal(moved.ok, false)
  assert.deepEqual(moved.mismatches.map((mismatch) => mismatch.code), ['loaded-version-mismatch'])

  const clean = verifyInventoryProof(proof, { ...base, plugins: [{ ...base.plugins[0], loadedOriginVerified: true, loadedVersion: '2.0.0' }] })
  assert.equal(clean.ok, true, JSON.stringify(clean.mismatches))
})

test('R1-2 a failed same-version live reinstall restores the previously usable package', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  await installed(fixture)
  host.state.failInstallOnce = true
  host.calls.length = 0
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'install-failed')
  assert.equal(result.rollback.status, 'rolled-back')
  assert.equal(result.rollback.previousUsable, true)
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['dsh-new-bundle'], '2.0.0')
  const inventory = await fixture.inventory()
  assert.equal(inventory.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle').active, true)
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
})

test('R1-3 a pending journal blocks a second apply until recovery', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({ packages: [await installNew(fixture)] }))
  assert.equal(applied.status, 'restart-pending')
  const second = await tx.apply(requestWith({ packages: [await installNew(fixture)] }))
  assert.equal(second.ok, false)
  assert.equal(second.code, 'transaction-pending')
  assert.equal(await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-after-r1', inventory: await fixture.inventory() }) }).then((result) => result.status), 'committed')
})

async function installNew(fixture) {
  return installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
  })
}

test('R1-4 an unaddressable live row is refused before any mutation', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    rows: [rowChange('ghost-row', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'live-row-unavailable')
  assert.equal(result.targetUntouched, true)
  assert.equal(host.calls.length, 0)
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
})

test('R1-5 build approvals bind to the exact pending keys and policy', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const build = installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
  })
  const pending = await tx.apply(requestWith({ packages: [build] }))
  assert.equal(pending.code, 'build-approval-required')
  assert.deepEqual(pending.pendingBuilds, ['dsh-build-bundle'])

  const wildcard = await tx.apply(requestWith({ packages: [build], approvals: ['*'] }))
  assert.equal(wildcard.code, 'invalid-request')
  const wrong = await tx.apply(requestWith({ packages: [build], approvals: ['not-this-package'] }))
  assert.equal(wrong.code, 'stale-approval')

  const workspace = await fixture.file('pnpm-workspace.yaml')
  await fixture.write('pnpm-workspace.yaml', workspace.replace('  old-build: true', '  old-build: true\n  dsh-build-bundle: false'))
  const denied = await tx.apply(requestWith({ packages: [build], approvals: ['dsh-build-bundle'] }))
  assert.equal(denied.code, 'build-approval-denied')
})

test('R1-7 config and enablement in one write do not corrupt the row; typed paths and raw conditions are respected', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(requestWith({
    rows: [{
      row: { id: 'old-plugin', name: 'dsh-old-bundle', config: { enabled: true, deviceWidget: 'keep-me', welcomeNoticeVersion: 9 }, disabled: true },
      change: { id: 'old-plugin', changed: true, patch: 'update' },
    }],
    applied: [{ rowId: 'old-plugin', field: 'welcomeNoticeVersion', value: 9, changed: true }],
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  const patch = await fixture.file('cordis.patch.yml')
  assert.match(patch, /^ {2}disabled: true$/m)
  const config = readRowConfigValues(patch, { id: 'old-plugin' })
  assert.equal(config.welcomeNoticeVersion, 9)
  assert.equal(config.deviceWidget, 'keep-me')

  const typed = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() }).then((tx2) => tx2.apply(requestWith({
    rows: [{ row: { id: 'old-plugin', name: 'dsh-old-bundle', config: { providers: {} } }, change: { id: 'old-plugin', changed: true, patch: 'update' } }],
    applied: [{ rowId: 'old-plugin', field: 'providers.team%2Ecloud.displayName', value: 'Team.Cloud', changed: true }],
  })))
  assert.equal(typed.ok, true, JSON.stringify(typed))
  const typedPatch = await fixture.file('cordis.patch.yml')
  assert.match(typedPatch, /team\.cloud:/)
  assert.match(typedPatch, /displayName: Team\.Cloud/)

  const missingRequest = requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { welcomeNoticeVersion: 10 })],
  })
  missingRequest.rows.applied = []
  const missingApplied = await tx.preflight(missingRequest)
  assert.equal(missingApplied.ok, false)
  assert.equal(missingApplied.code, 'invalid-config')

  const conditional = await makeFixture({ patch: [
    '- id: old-plugin',
    '  name: "dsh-old-bundle"',
    '  disabled: !!js "ctx.get(\'profileContext\').name !== \'desktop\'"',
    '  config:',
    '    enabled: true',
    '',
  ].join('\n') })
  const conditionalTx = await createTransaction(conditional)
  const refused = await conditionalTx.apply(requestWith({
    rows: [{ row: { id: 'old-plugin', name: 'dsh-old-bundle', config: {}, disabled: false }, change: { id: 'old-plugin', changed: true, patch: 'update' } }],
  }))
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'row-conditional')
})

test('R1-8 portable writes require verified digests, reject credential components and restore binary prior bytes', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const noDigest = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'skills/a/SKILL.md', data: 'x', mode: 0o644 }] },
  }))
  assert.equal(noDigest.ok, false)
  assert.equal(noDigest.code, 'invalid-request')

  const credential = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'skills/.credentials.yaml/SKILL.md', data: 'x', contentDigest: digestFile('x'), mode: 0o644 }] },
  }))
  assert.equal(credential.ok, false)
  assert.equal(credential.code, 'credential-path')

  await mkdir(join(fixture.agentsHome, 'skills', 'bin'), { recursive: true })
  await writeFile(join(fixture.agentsHome, 'skills', 'bin', 'SKILL.md'), Buffer.from([0, 1, 2, 255]))
  const before = await fixture.snapshot()
  const writer = await createTransaction(fixture)
  fixture.runner.failFrozen.push({ message: 'ERR_PNPM_FETCH_404\n' })
  const binary = await writer.apply(requestWith({
    packages: [await installNew(fixture)],
    files: { writes: [{ root: 'agents-home', path: 'skills/bin/SKILL.md', data: 'new\n', contentDigest: digestFile('new\n'), mode: 0o644 }] },
  }))
  assert.equal(binary.ok, false)
  assert.equal(binary.rollback.status, 'rolled-back')
  assert.deepEqual(Buffer.from(await readFile(join(fixture.agentsHome, 'skills', 'bin', 'SKILL.md'))), Buffer.from([0, 1, 2, 255]))
})

test('R1-9 live undo restores a committed config edit without false newer-edit refusal', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    packages: [await installNew(fixture)],
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  assert.equal(result.status, 'committed')
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(undo.status, 'undo-committed')
  assert.equal(host.state.configs.get('llm-pi-ai')?.providers?.zai?.reasoning ?? 'high', 'high')
})

test('R1-9b a restart-pending live journal waits for a new Host boot before committing', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { restartRequired: true })
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({ packages: [await installNew(fixture)] }))
  assert.equal(result.status, 'restart-pending')
  const sameBoot = await tx.recover()
  assert.equal(sameBoot.status, 'restart-pending')
  assert.equal(sameBoot.code, 'restart-not-observed')
  host.bootId = 'boot-2'
  assert.equal((await tx.recover()).status, 'committed')
})

test('R1-9c an undo whose install fails restores the committed portable state', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    packages: [await installNew(fixture)],
    files: { writes: [{ root: 'agents-home', path: 'skills/sync/SKILL.md', data: 'committed\n', contentDigest: digestFile('committed\n'), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'committed')
  fixture.runner.failFrozen.push({ message: 'ERR_PNPM_FETCH_404\n' })
  const undo = await tx.undo()
  assert.equal(undo.ok, false)
  assert.equal(undo.code, 'undo-install-failed')
  assert.equal(await readFile(join(fixture.agentsHome, 'skills', 'sync', 'SKILL.md'), 'utf8'), 'committed\n')
  assert.equal(JSON.parse(await fixture.file('package.json')).dependencies['dsh-new-bundle'], '2.0.0')
})


test('R1-8b explicit portable deletes are journaled, undoable and reject changed or unanchored targets', async () => {
  const fixture = await makeFixture()
  await mkdir(join(fixture.agentsHome, 'skills', 'gone'), { recursive: true })
  await writeFile(join(fixture.agentsHome, 'skills', 'gone', 'SKILL.md'), 'old\n')
  const digest = digestFile('old\n')
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const request = requestWith({
    files: { writes: [], deletes: [{ key: 'file:gone', category: 'skill', root: 'agents-home', path: 'gone/SKILL.md', expectedContentDigest: digest }] },
    affected: [{ key: 'file:gone', kind: 'file', action: 'delete-local', beforeFingerprint: digest, afterFingerprint: null }],
  })
  const result = await tx.apply(request)
  assert.equal(result.ok, true, JSON.stringify(result))
  await assert.rejects(readFile(join(fixture.agentsHome, 'skills', 'gone', 'SKILL.md'), 'utf8'))
  const undo = await tx.undo()
  assert.equal(undo.status, 'undo-committed')
  assert.equal(await readFile(join(fixture.agentsHome, 'skills', 'gone', 'SKILL.md'), 'utf8'), 'old\n')

  const changed = await makeFixture()
  await mkdir(join(changed.agentsHome, 'skills'), { recursive: true })
  await writeFile(join(changed.agentsHome, 'skills', 'x.md'), 'local-edit\n')
  const stale = await createTransaction(changed).then((tx2) => tx2.apply(requestWith({
    files: { writes: [], deletes: [{ key: 'file:x', category: 'skill', root: 'agents-home', path: 'x.md', expectedContentDigest: digestFile('approved\n') }] },
    affected: [{ key: 'file:x', kind: 'file', action: 'delete-local', beforeFingerprint: digestFile('approved\n'), afterFingerprint: null }],
  })))
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'local-changed-after-approval')
  assert.equal(await readFile(join(changed.agentsHome, 'skills', 'x.md'), 'utf8'), 'local-edit\n')

  const missing = await createTransaction(fixture).then((tx3) => tx3.apply(requestWith({
    files: { writes: [], deletes: [{ key: 'file:missing', category: 'skill', root: 'agents-home', path: 'missing/SKILL.md', expectedContentDigest: digest }] },
  })))
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'delete-target-missing')

  const linked = await makeFixture()
  const outside = join(linked.root, 'outside-skill')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'SKILL.md'), 'outside\n')
  await mkdir(join(linked.agentsHome, 'skills'), { recursive: true })
  await symlink(outside, join(linked.agentsHome, 'skills', 'linked'))
  const throughLink = await createTransaction(linked).then((tx4) => tx4.apply(requestWith({
    files: { writes: [], deletes: [{ key: 'file:linked', category: 'skill', root: 'agents-home', path: 'linked/SKILL.md', expectedContentDigest: digestFile('outside\n') }] },
  })))
  assert.equal(throughLink.ok, false)
  assert.equal(throughLink.code, 'symlink-component')
  assert.equal(await readFile(join(outside, 'SKILL.md'), 'utf8'), 'outside\n')
})


test('R1-2b a failed replacement whose Host already removed the slot restores v1 without requiring a second remove', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture, { failRemoveWhenAbsent: true })
  const tx = await createTransaction(fixture, { host })
  const fp1 = await fixture.packageFingerprint('dsh-new-bundle', '2.0.0')
  const first = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: fp1 })],
  }))
  assert.equal(first.status, 'committed')
  // A same-version replacement: the Host removes the slot, then fails install.
  host.state.failInstallOnce = true
  host.calls.length = 0
  const failed = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: fp1, replacesVersion: '2.0.0', replacesFingerprint: fp1,
    })],
  }))
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'install-failed')
  assert.equal(failed.rollback.status, 'rolled-back')
  assert.equal(failed.rollback.previousUsable, true)
  const inventory = await fixture.inventory()
  const entry = inventory.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle')
  assert.equal(entry.version, '2.0.0')
  assert.equal(entry.active, true)
  // The rollback did not call removeBundle on an already-absent slot before
  // reinstalling v1; the initial replacement removal is the only one.
  const removeCalls = host.calls.filter((call) => call.method === 'removeBundle')
  assert.equal(removeCalls.length, 1)
})
