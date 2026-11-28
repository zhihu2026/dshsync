import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, digestFile, rowChange,
} from './helpers.mjs'

test('R12-1a rollbackAfterQuit of a pending undo refuses a newer occupant under the emptied slot', async () => {
  const fixture = await makeFixture()
  const writer = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await writer.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const undoTx = await createTransaction(fixture)
  const undo = await undoTx.undo()
  assert.equal(undo.status, 'undo-pending', JSON.stringify(undo))
  // A newer package and a note now occupy the emptied slot.
  const slotDir = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  await mkdir(slotDir, { recursive: true })
  await writeFile(join(slotDir, 'package.json'), `${JSON.stringify({ name: 'dsh-new-bundle', version: '9.0.0' }, null, 2)}\n`)
  await writeFile(join(slotDir, 'note.txt'), 'keep me\n')
  const recovered = await undoTx.recover({ rollbackAfterQuit: true })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'package-third-state', JSON.stringify(recovered))
  assert.equal(await readFile(join(slotDir, 'note.txt'), 'utf8'), 'keep me\n')
})

test('R12-1b quit recovery after an interrupted same-version replacement proves the in-flight boundary', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const tx = await createTransaction(fixture, { testHooks: { interruptDuring: 'frozen-install' } })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      replacesVersion: '2.0.0',
      replacesFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.code, 'interrupted', JSON.stringify(result))
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  // The durable state must record that the transaction itself removed the
  // slot mid-apply, so quit recovery does not read the empty slot as a third
  // state.
  assert.equal(journal.state, 'applying')
  const effect = journal.effects.dependencies.find((candidate) => candidate.slot === 'dsh-new-bundle')
  assert.equal(effect.inFlightRemoval === true || effect.removalBoundary === true, true, JSON.stringify(effect))
  const recovered = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.status, 'rolled-back', JSON.stringify(recovered))
  const inventory = await fixture.inventory()
  assert.equal(inventory.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle')?.version, '2.0.0')
})

test('R12-3 file-only activation refuses a bare pid/version observation without Host evidence', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const data = '# file-only\n'
  const applied = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const inventory = await fixture.inventory()
  // A disk-only inventory stripped of every loaded field, but carrying the
  // pinned version: pid + profile + version + new boot must NOT pass.
  const bare = {
    pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-bare',
    inventory: { ...inventory, plugins: inventory.plugins.map((plugin) => ({
      ...plugin, loadedOriginVerified: undefined, loadedVersion: undefined, loadedPackageName: undefined, loadedEvidence: undefined,
    })) },
  }
  const refused = await tx.recover({ runningHost: bare })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
  // The adapter-shaped inventory (loaded-origin records present) commits.
  const committed = await tx.recover({ runningHost: { pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-real', inventory } })
  assert.equal(committed.ok, true, JSON.stringify(committed))
})

test('R12-4 approving two keys in one document pass preserves unrelated settings', async () => {
  const { applyBuildApprovals, parseAllowBuildsPolicy } = await import('../../src/desktop/yaml.mjs')
  const doc = "nodeLinker: isolated\nautoInstallPeers: false\nallowBuilds: {\n  'key-one': 'set this to true or false',\n  'key-two': 'set this to true or false'\n}\notherSetting: keep\n"
  const once = applyBuildApprovals(doc, ['key-one', 'key-two'])
  assert.equal(once.ok, true, JSON.stringify(once))
  assert.match(once.text, /nodeLinker: isolated/)
  assert.match(once.text, /autoInstallPeers: false/)
  assert.match(once.text, /otherSetting: keep/)
  const reparsed = parseAllowBuildsPolicy(once.text)
  assert.deepEqual(reparsed.keys.sort(), ['key-one', 'key-two'])
  assert.equal(reparsed.duplicates, false)
  // The wrapped span rewrite must consume exactly the allowBuilds span, not
  // trailing document lines.
  const withTrailing = applyBuildApprovals(doc, ['key-one'], { allowAdd: true })
  assert.match(withTrailing.text, /otherSetting: keep/)
})

test('R12-5 deferred replay keeps approved before-images and refuses a newer local leaf edit', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    for (const entry of host.entries) {
      if (entry.options.id === 'created-deferred' && !inventory.rows.some((row) => row.id === entry.options.id)) {
        inventory.rows.push({ id: entry.options.id, entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: false, config: JSON.parse(JSON.stringify(entry.options.config)) })
      }
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [
      { row: { id: 'created-deferred', name: 'dsh-new-bundle', config: {} }, change: { id: 'created-deferred', name: 'dsh-new-bundle', changed: true, patch: 'create' } },
      rowChange('old-plugin', 'dsh-old-bundle', { reasoning: 'high' }),
    ],
  }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  const existingRow = journal.effects.deferredPlan.rows.find((row) => row.id === 'old-plugin')
  // The approved before-image is persisted at deferral, not reconstructed from
  // the current config at replay.
  assert.equal(existingRow.config.reasoning, 'high', JSON.stringify(existingRow))
  host.entries.push({ options: { id: 'created-deferred', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:created-deferred', fiber: {} })
  host.bootId = 'boot-r12-5'
  // A legitimate local edit to the existing row's approved leaf happened
  // before recovery.
  host.entries.find((entry) => entry.options.id === 'old-plugin').options.config.reasoning = 'max'
  const recovered = await tx.recover({ bootId: 'boot-r12-5' })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'deferred-conflict', JSON.stringify(recovered))
  assert.equal(recovered.phase, 'rows', JSON.stringify(recovered))
  assert.equal(host.entries.find((entry) => entry.options.id === 'old-plugin').options.config.reasoning, 'max')
  const after = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(after.state, 'restart-pending')
})

test('R12-6b the staged lockfile rebases on real emitted locks and frozen-installs at target depth', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtemp, writeFile, readFile, mkdir, copyFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const APP = '/Applications/DeepSeek Harness.app'
  const node = join(APP, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
  const pnpm = join(APP, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
  const { absolutizeStagedLockfile } = await import('../../src/desktop/stage.mjs')
  const holder = await mkdtemp(join(tmpdir(), 'r12-6-'))
  const HERE = dirname(fileURLToPath(import.meta.url))
  const fixtureSource = join(HERE, 'host-fixture', 'fixture-packages', 'v1')
  const packed = execFileSync('npm', ['pack', fixtureSource, '--pack-destination', holder, '--silent'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  for (const name of ['run, local', 'run local']) {
    const dir = join(holder, name)
    await mkdir(dir, { recursive: true })
    await copyFile(join(holder, packed), join(dir, 'pkg.tgz'))
  }
  const stage = join(holder, 'home', 'state', 'acceptance-stage', 'stage-x')
  await mkdir(stage, { recursive: true })
  await writeFile(join(stage, 'package.json'), JSON.stringify({ name: 'p', private: true, dependencies: {} }, null, 2) + '\n')
  await writeFile(join(stage, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  // Real staged emission (not handcrafted): pnpm add with comma and space paths.
  execFileSync(node, [pnpm, 'add', '--save-exact', `a@file:${join(holder, 'run, local', 'pkg.tgz')}`, `b@file:${join(holder, 'run local', 'pkg.tgz')}`], {
    cwd: stage, env: { ...process.env, CI: 'true' }, encoding: 'utf8', timeout: 120000,
  })
  const staged = await readFile(join(stage, 'pnpm-lock.yaml'), 'utf8')
  const rebased = absolutizeStagedLockfile(staged, stage)
  assert.doesNotMatch(rebased, /file:"/, 'a quote after file: is part of the plain scalar')
  assert.match(rebased, /run, local\/pkg\.tgz/)
  assert.match(rebased, /run local\/pkg\.tgz/)
  const profile = join(holder, 'home', '.dsh', 'profiles', 'desktop')
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'package.json'), await readFile(join(stage, 'package.json'), 'utf8'))
  await writeFile(join(profile, 'pnpm-workspace.yaml'), await readFile(join(stage, 'pnpm-workspace.yaml'), 'utf8'))
  await writeFile(join(profile, 'pnpm-lock.yaml'), rebased)
  let out
  try {
    out = execFileSync(node, [pnpm, 'install', '--frozen-lockfile', '--ignore-scripts'], {
      cwd: profile, env: { ...process.env, CI: 'true' }, encoding: 'utf8', timeout: 120000,
    })
  } catch (error) {
    assert.fail(`frozen install failed: ${String(error.stdout ?? '') + String(error.stderr ?? error.message)}`)
  }
  assert.match(out, /Done in|added/, out.slice(-300))
})

test('R12-P2a the pending undo proof requires clean-install slots physically absent', async () => {
  const fixture = await makeFixture()
  const writer = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await writer.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const undoTx = await createTransaction(fixture)
  const undo = await undoTx.undo()
  assert.equal(undo.status, 'undo-pending', JSON.stringify(undo))
  // An observation still reporting the removed clean-install slot, inactive.
  const observation = await fixture.inventory()
  observation.plugins.push({ name: 'dsh-new-bundle', slot: 'dsh-new-bundle', version: '2.0.0', source: { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, enabled: false, active: false, contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })
  observation.bundleOrder.push('dsh-new-bundle')
  const recovered = await undoTx.recover({
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-p2a', inventory: observation }),
  })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'undo-verify-failed', JSON.stringify(recovered))
  assert.ok((recovered.verification?.mismatches ?? []).some((mismatch) => mismatch.code === 'package-not-removed' || mismatch.code === 'unexpected-active'), JSON.stringify(recovered.verification))
})

test('R12-P2b live undo of a created row reports a structured removal refusal instead of blocking', async () => {
  const fixture = await makeFixture()
  await rm(join(fixture.profileDir, 'cordis.patch.yml'), { force: true })
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    for (const entry of host.entries) {
      if (entry.options.id === 'live-created-row' && !inventory.rows.some((row) => row.id === entry.options.id)) {
        inventory.rows.push({ id: entry.options.id, entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: false, config: JSON.parse(JSON.stringify(entry.options.config)) })
      }
    }
    return inventory
  }
  host.entries.push({ options: { id: 'live-created-row', name: 'dsh-new-bundle', config: { enabled: true } }, entryId: 'entry:live-created-row', fiber: {} })
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'live-created-row', name: 'dsh-new-bundle', config: { enabled: true } }, change: { id: 'live-created-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const realRemoveBundle = host.pluginManager.removeBundle.bind(host.pluginManager)
  let refusedOnce = false
  host.pluginManager.removeBundle = async (name) => {
    if (!refusedOnce) {
      refusedOnce = true
      return { changed: false, application: 'failed', stage: 'remove', target: name, error: { code: 'operation-error' } }
    }
    return await realRemoveBundle(name)
  }
  const undo = await tx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'undo-failed', JSON.stringify(undo))
  // The compensation rolled back to the committed state and did not leave a
  // blocked journal: the committed record stays available for a retry.
  const retry = await tx.undo()
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(retry.status, 'undo-committed')
})
