import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  makeFixture, createTransaction, requestWith, installAction, rowChange, RELEASE, changedEntries, snapshotTree, digestFile,
} from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

async function installNewBundle(fixture, name = 'dsh-new-bundle', version = '2.0.0') {
  return installAction(name, version, { kind: 'registry', name, version }, {
    contentFingerprint: await fixture.packageFingerprint(name, version),
  })
}

test('exact install saves an exact version, installs the verified package and preserves private profile fields', async () => {
  const fixture = await makeFixture()
  const credentialsBefore = await fixture.credentialsSnapshot()
  const request = requestWith({
    packages: [await installNewBundle(fixture)],
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } }, welcomeNoticeVersion: 7 })],
    order: { bundles: ['dsh-old-bundle', 'dsh-new-bundle'], rows: [] },
  })
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(request)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'committed')
  assert.equal(result.verification.ok, true)

  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['dsh-new-bundle'], '2.0.0')
  assert.equal(manifest.dependencies['dsh-old-bundle'], '1.0.0')
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', 'dsh-new-bundle'])
  const installed = JSON.parse(await readFile(join(fixture.profileDir, 'node_modules', 'dsh-new-bundle', 'package.json'), 'utf8'))
  assert.equal(installed.version, '2.0.0')

  const patch = await fixture.file('cordis.patch.yml')
  assert.match(patch, /apiKeyEnv: ZAI_CODING_CN_KEY/)
  assert.match(patch, /reasoning: max/)
  assert.match(patch, /welcomeNoticeVersion: 7/)
  assert.match(patch, /deviceWidget: keep-me/)

  assert.deepEqual(changedEntries(credentialsBefore, await fixture.credentialsSnapshot()), [])
  const calls = fixture.runner.log()
  assert.ok(calls.some((call) => call.args[0] === 'add' && call.cwd !== fixture.profileDir))
  assert.ok(calls.some((call) => call.args[0] === 'install' && call.args.includes('--frozen-lockfile')))
  assert.ok(calls.every((call) => call.command === fixture.cliPath || call.command === fixture.pnpmPath))
})

test('exact replacement reinstalls a previous plugin at the pinned version and enable order follows the plan', async () => {
  const fixture = await makeFixture({ packages: {
    'dsh-new-bundle': { name: 'dsh-new-bundle', version: '3.0.0', bundle: true },
    'dsh-other-bundle': { name: 'dsh-other-bundle', version: '1.0.0', bundle: true },
  } })
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const request = requestWith({
    packages: [
      await installNewBundle(fixture, 'dsh-new-bundle', '3.0.0'),
      await installNewBundle(fixture, 'dsh-other-bundle', '1.0.0'),
    ],
    order: {
      bundles: ['dsh-other-bundle', 'dsh-new-bundle', 'dsh-old-bundle'],
      rows: ['old-plugin'],
    },
  })
  const result = await tx.apply(request)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'committed')
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.deepEqual(manifest.dsh.profile.bundles, [
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-other-bundle', 'dsh-new-bundle', 'dsh-old-bundle',
  ])
  assert.equal(manifest.dependencies['dsh-new-bundle'], '3.0.0')
  const inventory = await fixture.inventory()
  assert.deepEqual(inventory.plugins.filter((plugin) => plugin.enabled && plugin.source?.kind !== 'built-in').map((plugin) => plugin.name),
    ['dsh-other-bundle', 'dsh-new-bundle', 'dsh-old-bundle'])
})

test('a failed target install rolls the whole profile back and proves the previous plugin still loads', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  fixture.runner.failFrozen.push({ message: 'ERR_PNPM_FETCH_404: dsh-new-bundle\n' })
  const result = await tx.apply(requestWith({
    packages: [await installNewBundle(fixture)],
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'install-failed')
  assert.equal(result.rollback.status, 'rolled-back')
  assert.equal(result.rollback.previousUsable, true)
  const after = withoutJournal(await fixture.snapshot())
  assert.deepEqual(changedEntries(before, after), [])
  const inventory = await fixture.inventory()
  assert.equal(inventory.plugins.find((plugin) => plugin.name === 'dsh-old-bundle').version, '1.0.0')
  assert.equal(inventory.plugins.some((plugin) => plugin.name === 'dsh-new-bundle'), false)
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['dsh-new-bundle'], undefined)
})

test('a post-install version mismatch rolls back to the previously usable target', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  fixture.runner.frozenDrift = { 'dsh-new-bundle': '1.9.9' }
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(requestWith({
    packages: [await installNewBundle(fixture)],
    order: { bundles: ['dsh-old-bundle', 'dsh-new-bundle'], rows: [] },
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'verify-failed')
  assert.equal(result.verification.ok, false)
  assert.equal(result.rollback.status, 'rolled-back')
  assert.equal(result.rollback.previousUsable, true)
  const after = withoutJournal(await fixture.snapshot())
  assert.deepEqual(changedEntries(before, after), [])
  const inventory = await fixture.inventory()
  assert.equal(inventory.plugins.find((plugin) => plugin.name === 'dsh-old-bundle').version, '1.0.0')
})

test('a successful write without an in-app verifier is restart-pending and recovery commits after relaunch', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const result = await tx.apply(requestWith({ packages: [await installNewBundle(fixture)] }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'restart-pending')
  assert.equal(result.application.application, 'restart-required')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')

  const recovered = await tx.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-after-1', inventory: await fixture.inventory() }) })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'committed')
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  const again = await tx.recover()
  assert.equal(again.status, 'nothing')
})

test('recovery after a crash mid-transaction restores the previous usable profile', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  const tx = await createTransaction(fixture, { testHooks: { interruptAfter: 'files' } })
  const result = await tx.apply(requestWith({
    packages: [await installNewBundle(fixture)],
    rows: [rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'interrupted')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'applying')

  const recovered = await tx.recover()
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'rolled-back')
  assert.equal(recovered.verification.ok, true)
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
})

test('recovery rolls back when the relaunched inventory does not match the planned exact versions', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  const tx = await createTransaction(fixture)
  const result = await tx.apply(requestWith({ packages: [await installNewBundle(fixture)] }))
  assert.equal(result.status, 'restart-pending')
  const drifted = await createTransaction(fixture, {
    readInventory: async () => {
      const inventory = await fixture.inventory()
      return { ...inventory, plugins: inventory.plugins.map((plugin) => plugin.name === 'dsh-new-bundle' ? { ...plugin, version: '1.9.9' } : plugin) }
    },
  })
  const driftedInventory = { ...(await fixture.inventory()), plugins: (await fixture.inventory()).plugins.map((plugin) => plugin.name === 'dsh-new-bundle' ? { ...plugin, version: '1.9.9' } : plugin) }
  const recovered = await drifted.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-after-2', inventory: driftedInventory }) })
  assert.equal(recovered.ok, false)
  assert.equal(recovered.status, 'needs-attention')
  assert.equal(recovered.code, 'transaction-changed')
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
})

test('an unavailable exact source fails before any target write', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  fixture.runner.failAdd.push({ message: 'ERR_PNPM_NO_MATCHING_VERSION: dsh-new-bundle@2.0.0\n' })
  const tx = await createTransaction(fixture)
  const result = await tx.apply(requestWith({ packages: [await installNewBundle(fixture)] }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'install-failed')
  assert.equal(result.targetUntouched, true)
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
})

test('unapproved pnpm build scripts refuse the install with exact pending keys; approval applies them', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const request = requestWith({
    packages: [installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
    })],
  })
  const refused = await tx.apply(request)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'build-approval-required')
  assert.deepEqual(refused.pendingBuilds, ['dsh-build-bundle'])
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])

  const approved = await tx.apply({ ...request, approvals: { builds: ['dsh-build-bundle'] } })
  assert.equal(approved.ok, true, JSON.stringify(approved))
  assert.equal(approved.status, 'committed')
  const workspace = await fixture.file('pnpm-workspace.yaml')
  assert.match(workspace, /dsh-build-bundle: true/)
})

test('config rows merge per row id, preserve unrelated keys and create missing rows', async () => {
  const fixture = await makeFixture({ patch: [
    '- id: old-plugin-a',
    '  name: "dsh-old-bundle"',
    '  config:',
    '    enabled: true',
    '    deviceWidget: row-a',
    '- id: old-plugin-b',
    '  name: "dsh-old-bundle"',
    '  config:',
    '    enabled: true',
    '    deviceWidget: row-b',
    '',
  ].join('\n') })
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(requestWith({
    rows: [
      rowChange('old-plugin-b', 'dsh-old-bundle', { enabled: false }),
      rowChange('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { zai: { reasoning: 'max' } } }, { patch: 'create' }),
    ],
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  const patch = await fixture.file('cordis.patch.yml')
  const rowA = patch.slice(patch.indexOf('- id: old-plugin-a'), patch.indexOf('- id: old-plugin-b'))
  assert.match(rowA, /deviceWidget: row-a/)
  assert.match(rowA, /enabled: true/)
  const rowB = patch.slice(patch.indexOf('- id: old-plugin-b'))
  assert.match(rowB, /deviceWidget: row-b/)
  assert.match(rowB, /enabled: false/)
  assert.match(patch, /- id: llm-pi-ai/)
  assert.match(patch, /reasoning: max/)
})

test('ambiguous patch rows and duplicate config keys are refused without touching the target', async () => {
  const duplicateConfig = await makeFixture({ patch: [
    '- id: old-plugin',
    '  name: "dsh-old-bundle"',
    '  config:',
    '    enabled: true',
    '  config:',
    '    enabled: false',
    '',
  ].join('\n') })
  const before = withoutJournal(await duplicateConfig.snapshot())
  const tx = await createTransaction(duplicateConfig)
  const result = await tx.apply(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: true })],
  }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'patch-ambiguous')
  assert.deepEqual(changedEntries(before, withoutJournal(await duplicateConfig.snapshot())), [])

  const multiRow = await makeFixture({ patch: [
    '- id: old-plugin-a',
    '  name: "dsh-old-bundle"',
    '  config:',
    '    enabled: true',
    '- id: old-plugin-b',
    '  name: "dsh-old-bundle"',
    '  config:',
    '    enabled: true',
    '',
  ].join('\n') })
  const multiTx = await createTransaction(multiRow)
  const ambiguous = await multiTx.apply(requestWith({
    rows: [{ row: { id: 'old-plugin', name: 'dsh-old-bundle', config: { enabled: false } }, change: { id: 'old-plugin', changed: true, patch: 'update' } }],
  }))
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, 'patch-ambiguous')
})

test('portable file writes back up a symlinked skill root and never write outside the root', async () => {
  const fixture = await makeFixture()
  const source = join(fixture.root, 'magpie-source-skill')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'SKILL.md'), 'source stays untouched\n')
  const skills = join(fixture.agentsHome, 'skills')
  await mkdir(skills, { recursive: true })
  await symlink(source, join(skills, 'magpie-skill'))
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'skills/magpie-skill/SKILL.md', data: '# synced\n', contentDigest: digestFile('# synced\n'), mode: 0o644 }] },
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  const destination = join(skills, 'magpie-skill', 'SKILL.md')
  const info = await lstat(destination)
  assert.equal(info.isFile(), true)
  assert.equal(info.isSymbolicLink(), false)
  assert.equal(await readFile(destination, 'utf8'), '# synced\n')
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), 'source stays untouched\n')
  const backupRoot = join(fixture.agentsHome, '.dshsync-backups')
  const backups = await lstat(backupRoot)
  assert.equal(backups.isDirectory(), true)
  const links = await readdirRecursive(backupRoot)
  assert.ok(links.some((entry) => entry.kind === 'symlink' && entry.target === source))
})

async function readdirRecursive(root) {
  const result = []
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      if (entry.isSymbolicLink()) result.push({ kind: 'symlink', target: await readlink(absolute) })
      else if (entry.isDirectory()) await walk(absolute)
    }
  }
  await walk(root)
  return result
}

test('portable file writes refuse escapes, symlinked parent components and destinations that are directories', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const escape = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: '../outside.txt', data: 'x', contentDigest: digestFile('x'), mode: 0o644 }] },
  }))
  assert.equal(escape.ok, false)
  assert.equal(escape.code, 'invalid-path')

  await mkdir(join(fixture.agentsHome, 'linked-skills'), { recursive: true })
  const outside = join(fixture.root, 'outside-skills')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'existing.md'), 'outside stays untouched\n')
  await symlink(outside, join(fixture.agentsHome, 'linked-skills', 'child'))
  const parentLink = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'linked-skills/child/SKILL.md', data: 'x', contentDigest: digestFile('x'), mode: 0o644 }] },
  }))
  assert.equal(parentLink.ok, true, JSON.stringify(parentLink))
  const destinationInfo = await lstat(join(fixture.agentsHome, 'linked-skills', 'child', 'SKILL.md'))
  assert.equal(destinationInfo.isFile(), true)
  assert.equal(await readFile(join(outside, 'SKILL.md')).catch(() => undefined), undefined)
  assert.equal(await readFile(join(outside, 'existing.md'), 'utf8'), 'outside stays untouched\n')

  await mkdir(join(fixture.agentsHome, 'AGENTS.md'), { recursive: true })
  const directory = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: 'x', contentDigest: digestFile('x'), mode: 0o644 }] },
  }))
  assert.equal(directory.ok, false)
  assert.equal(directory.code, 'destination-is-directory')

})

test('a failed verification restores the symlinked skill root and the previous files', async () => {
  const fixture = await makeFixture()
  const source = join(fixture.root, 'magpie-source-skill')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'SKILL.md'), 'source\n')
  const skills = join(fixture.agentsHome, 'skills')
  await mkdir(skills, { recursive: true })
  await symlink(source, join(skills, 'magpie-skill'))
  fixture.runner.failFrozen.push({ message: 'ERR_PNPM_FETCH_404: dsh-new-bundle\n' })
  const tx = await createTransaction(fixture)
  const result = await tx.apply(requestWith({
    packages: [await installNewBundle(fixture)],
    files: { writes: [{ root: 'agents-home', path: 'skills/magpie-skill/SKILL.md', data: '# synced\n', contentDigest: digestFile('# synced\n'), mode: 0o644 }] },
  }))
  assert.equal(result.ok, false)
  assert.equal(result.rollback.status, 'rolled-back')
  const info = await lstat(join(skills, 'magpie-skill'))
  assert.equal(info.isSymbolicLink(), true)
  assert.equal(await readlink(join(skills, 'magpie-skill')), source)
})


test('credential paths and unverified portable content are refused before any write', async () => {
  const fixture = await makeFixture()
  const credentialsBefore = await fixture.credentialsSnapshot()
  const tx = await createTransaction(fixture)
  const credential = await tx.apply(requestWith({
    files: { writes: [{ root: 'dsh-home', path: '.credentials.yaml', data: 'stolen\n', contentDigest: digestFile('stolen\n'), mode: 0o600 }] },
  }))
  assert.equal(credential.ok, false)
  assert.equal(credential.code, 'credential-path')
  assert.deepEqual(await fixture.credentialsSnapshot(), credentialsBefore)

  const mismatch = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'skills/foo/SKILL.md', data: 'bytes\n', contentDigest: `sha256:${'0'.repeat(64)}`, mode: 0o644 }] },
  }))
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, 'invalid-request')
})

test('a content-addressed portable write from M4 blobs lands the verified bytes', async () => {
  const fixture = await makeFixture()
  const bytes = Buffer.from('# from blob\n')
  const digest = `sha256:${(await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')}`
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(requestWith({
    files: {
      writes: [{ root: 'agents-home', path: 'skills/blob-skill/SKILL.md', contentDigest: digest, mode: 0o644 }],
      blobs: new Map([[digest, bytes]]),
    },
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await readFile(join(fixture.agentsHome, 'skills', 'blob-skill', 'SKILL.md'), 'utf8'), '# from blob\n')
})


test('only the M4 applied leaf fields are rewritten and private target config stays as-is', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(requestWith({
    rows: [{
      row: { id: 'old-plugin', name: 'dsh-old-bundle', config: { enabled: true, deviceWidget: 'projection-echo' } },
      change: { id: 'old-plugin', changed: true, patch: 'update' },
    }],
    applied: [{ rowId: 'old-plugin', field: 'enabled', previous: true, value: false, changed: true }],
    files: null,
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  const patch = await fixture.file('cordis.patch.yml')
  assert.match(patch, /deviceWidget: keep-me/)
  assert.doesNotMatch(patch, /projection-echo/)
})


test('an inventory fingerprint that differs from the portable content fails and rolls back', async () => {
  const fixture = await makeFixture()
  const before = withoutJournal(await fixture.snapshot())
  const tx = await createTransaction(fixture, {
    verifyNow: async () => {
      const inventory = await fixture.inventory()
      return { ...inventory, plugins: inventory.plugins.map((plugin) => plugin.name === 'dsh-new-bundle'
        ? { ...plugin, contentFingerprint: `sha256:${'c'.repeat(64)}` } : plugin) }
    },
  })
  const result = await tx.apply(requestWith({ packages: [await installNewBundle(fixture)] }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'verify-failed')
  assert.equal(result.rollback.status, 'rolled-back')
  assert.deepEqual(changedEntries(before, withoutJournal(await fixture.snapshot())), [])
})


test('an npm-aliased slot installs under its dependency key while the canonical package is verified', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0', alias: 'alias-slot' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })].map((action) => ({ ...action, slot: 'alias-slot' })),
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['alias-slot'], 'npm:dsh-new-bundle@2.0.0')
  const installed = JSON.parse(await readFile(join(fixture.profileDir, 'node_modules', 'alias-slot', 'package.json'), 'utf8'))
  assert.equal(installed.name, 'dsh-new-bundle')
  const inventory = await fixture.inventory()
  assert.equal(inventory.plugins.find((plugin) => plugin.slot === 'alias-slot').name, 'dsh-new-bundle')
})

test('the staged fingerprint uses UTF-8 byte path lengths for non-ASCII names', async () => {
  const { stagedPackageFingerprint } = await import('../../src/desktop/fingerprint.mjs')
  const root = await mkdtemp(join(tmpdir(), 'dshsync-fp-unicode-'))
  try {
    await mkdir(join(root, '目录'), { recursive: true })
    await writeFile(join(root, '目录', '包.js'), 'x\n')
    await symlink('../目录/包.js', join(root, '链接-文件'))
    assert.equal(await stagedPackageFingerprint(root), 'sha256:92ca37d6b0d42f135cbf1f4b8a35c06c4b7e347f17e33120bf71f1fe3a00e845')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the expected full order is stitched from the trusted inventory that excludes DSHSYNC self', async () => {
  const fixture = await makeFixture({
    packages: { 'dshsync-plugin': { name: 'dshsync-plugin', version: '0.1.0', bundle: true } },
    initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dshsync-plugin': '0.1.0' },
  })
  const manifestWithSelf = JSON.parse(await fixture.file('package.json'))
  manifestWithSelf.dsh.profile.bundles = [...manifestWithSelf.dsh.profile.bundles, 'dshsync-plugin']
  await fixture.write('package.json', `${JSON.stringify(manifestWithSelf, null, 2)}\n`)
  const isSelf = (name) => String(name).toLowerCase().includes('dshsync')
  const filtered = async () => {
    const inventory = await fixture.inventory()
    return {
      ...inventory,
      plugins: inventory.plugins.filter((plugin) => !isSelf(plugin.slot ?? plugin.name)),
      bundleOrder: inventory.bundleOrder.filter((name) => !isSelf(name)),
      rows: inventory.rows.filter((row) => !isSelf(row.slot ?? row.name)),
      rowOrder: inventory.rowOrder.filter((id) => !isSelf(id)),
    }
  }
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.ok(manifest.dsh.profile.bundles.some((name) => isSelf(name)))
  const tx = await createTransaction(fixture, { readInventory: filtered, verifyNow: filtered })
  const result = await tx.apply(requestWith({
    packages: [await installNewBundle(fixture)],
    order: { bundles: ['dsh-new-bundle'], rows: [], managedSlots: ['dsh-new-bundle'] },
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'committed')
  const after = await filtered()
  assert.ok(!after.bundleOrder.some((name) => isSelf(name)), JSON.stringify(after.bundleOrder))
  assert.equal(after.bundleOrder.at(-1), 'dsh-new-bundle')
})
