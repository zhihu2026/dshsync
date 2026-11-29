import assert from 'node:assert/strict'
import { chmod, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { captureSnapshot } from '../../src/snapshot/index.mjs'
import {
  createTransaction, digestFile, hashPackageTree, installAction, makeFixture, makeLiveHost, RELEASE, requestWith,
} from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

function addCreatedRow(host, slot = 'dsh-new-bundle') {
  host.entries.push({
    options: { id: 'receipt-row', name: 'dsh-new-bundle', config: {} },
    entryId: 'entry:receipt-row', fiber: {},
  })
  const inventory = host.inventory.bind(host)
  host.inventory = async () => {
    const result = await inventory()
    const entry = host.entries.find((candidate) => candidate.options.id === 'receipt-row')
    if (entry !== undefined && !result.rows.some((row) => row.id === 'receipt-row')) {
      result.rows.push({ id: 'receipt-row', entryId: entry.entryId, slot, name: entry.options.name, disabled: entry.options.disabled === true, config: structuredClone(entry.options.config) })
    }
    return result
  }
}

async function committedDeferredFixture(t, { order = null, otherProofFields = false, gitSource = false, keepLocal = false, aliasInstall = false, rowConfig = { approved: 'yes' }, disabled, evidenceVariant, pendingEdit, portableFiles, prepare, hostEdit } = {}) {
  const canonicalGit = { kind: 'git', url: 'https://example.test/bundle.git', commit: 'd'.repeat(40) }
  const git = gitSource === 'raw'
    ? { ...canonicalGit, url: `git+${canonicalGit.url}`, commit: canonicalGit.commit.toUpperCase() }
    : canonicalGit
  const fixture = await makeFixture(gitSource ? {
    packages: { 'dsh-new-bundle': { name: 'dsh-new-bundle', version: '2.0.0', bundle: true, gitCommit: canonicalGit.commit, url: canonicalGit.url } },
  } : {})
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  if (prepare !== undefined) await prepare(fixture)
  const installedSlot = aliasInstall ? 'dsh-alias' : 'dsh-new-bundle'
  if (aliasInstall) {
    const recordedEntry = fixture.runner.recordedEntry.bind(fixture.runner)
    fixture.runner.recordedEntry = (name, specifier) => name === installedSlot && specifier === '2.0.0'
      ? fixture.runner.resolveSpec(`${installedSlot}@npm:dsh-new-bundle@2.0.0`)
      : recordedEntry(name, specifier)
  }
  let localMapping
  if (keepLocal) {
    const slot = 'dsh-old-bundle'
    const linkPath = join(fixture.profileDir, 'node_modules', slot)
    const localPath = join(fixture.root, 'local-old-bundle')
    await rename(linkPath, localPath)
    await symlink(localPath, linkPath, 'junction')
    fixture.localMappings.set(localPath, { name: slot, version: '1.0.0', bundle: true })
    const manifest = JSON.parse(await fixture.file('package.json'))
    manifest.dependencies[slot] = `link:${localPath}`
    await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
    await fixture.runner.writeLockfile(fixture.profileDir, [])
    localMapping = { slot, name: slot, version: '1.0.0', contentFingerprint: await hashPackageTree(localPath), spec: `link:${localPath}` }
  }
  const firstHost = makeLiveHost(fixture, { bundleReorder: order !== null })
  const tx = await createTransaction(fixture, { host: firstHost })
  const data = '# deferred receipt fixture\n'
  const requestedDisabled = disabled ?? (otherProofFields ? false : undefined)
  const extraPackages = otherProofFields ? [
    { name: 'dsh-old-bundle', action: keepLocal ? 'keep-local' : 'keep', version: '1.0.0', contentFingerprint: localMapping?.contentFingerprint ?? await fixture.packageFingerprint('dsh-old-bundle', '1.0.0') },
    { name: 'dsh-other-bundle', action: 'remove' },
  ] : []
  const applied = await tx.apply({
    ...requestWith({
      packages: [installAction('dsh-new-bundle', '2.0.0', gitSource ? git : { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0', ...(aliasInstall ? { alias: installedSlot } : {}) }, {
        ...(aliasInstall ? { slot: installedSlot } : {}),
        contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      }), ...extraPackages],
      rows: [{ row: { id: 'receipt-row', name: 'dsh-new-bundle', config: rowConfig, ...(requestedDisabled === undefined ? {} : { disabled: requestedDisabled }) }, change: { id: 'receipt-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
      rowsUnset: otherProofFields ? [{ rowId: 'llm-pi-ai', field: 'providers.zai.reasoning' }] : [],
      files: portableFiles ?? { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
      target: localMapping === undefined ? undefined : { installed: [], localMappings: [localMapping] },
      order,
    }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const pending = await tx.status()
  assert.equal(pending.transaction.id, 'tx-fixture-1')
  assert.equal(pending.transaction.direction, 'apply')
  assert.equal(pending.transaction.state, 'restart-pending')
  assert.equal(pending.transaction.reason, 'row-not-yet-addressable')
  assert.equal(pending.transaction.rawAfterDigest, null)
  assert.equal(pending.lastCommitted, null)
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const pendingJournal = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(pendingJournal.receiptBinding, undefined)
  assert.equal(pendingJournal.receiptApproval.version, 2)
  assert.match(pendingJournal.receiptApproval.digest, /^sha256:[0-9a-f]{64}$/)
  if (pendingEdit !== undefined) {
    pendingEdit(pendingJournal)
    await writeFile(journalPath, JSON.stringify(pendingJournal))
  }

  const secondHost = makeLiveHost(fixture, { bundleReorder: order !== null })
  secondHost.bootId = 'boot-after-restart'
  addCreatedRow(secondHost, installedSlot)
  if (hostEdit !== undefined) hostEdit(secondHost)
  if (evidenceVariant !== undefined) {
    const inventory = secondHost.inventory.bind(secondHost)
    secondHost.inventory = async () => {
      const result = await inventory()
      if (evidenceVariant === 'unrelated') {
        const plugin = result.plugins.find((entry) => entry.slot === 'dsh-old-bundle')
        for (const field of ['active', 'enabled', 'version', 'source', 'contentFingerprint', 'loadedOriginVerified', 'loadedVersion']) delete plugin[field]
        const row = result.rows.find((entry) => entry.id === 'old-plugin')
        delete row.id
        delete row.config
      } else if (evidenceVariant === 'selected-name' || evidenceVariant === 'selected-slot') {
        const plugin = result.plugins.find((entry) => entry.slot === installedSlot)
        delete plugin[evidenceVariant === 'selected-name' ? 'name' : 'slot']
      } else if (evidenceVariant === 'empty-order') {
        result.bundleOrder = result.bundleOrder.filter((entry) => entry !== installedSlot)
      }
      return result
    }
  }
  const restarted = await createTransaction(fixture, { host: secondHost })
  const recovery = await restarted.recover({ expectedTransaction: pending.transaction })
  assert.equal(recovery.status, 'committed', JSON.stringify(recovery))
  assert.equal(recovery.verification.ok, true)
  if (portableFiles === undefined) assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
  return fixture
}

async function appliedModeCheckpoint(t, { absentPatch = false } = {}) {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const packagePath = join(fixture.profileDir, 'package.json')
  await chmod(packagePath, 0o644)
  if (absentPatch) await rm(join(fixture.profileDir, 'cordis.patch.yml'))
  const first = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const data = '# applied checkpoint\n'
  const applied = await first.apply({
    ...requestWith({
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })],
      rows: [{ row: { id: 'receipt-row', name: 'dsh-new-bundle', config: { approved: 'yes' } }, change: { id: 'receipt-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
    }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const pending = (await first.status()).transaction
  assert.equal(pending.rawAfterDigest, null)
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const host = makeLiveHost(fixture)
  host.bootId = 'boot-after-restart'
  addCreatedRow(host)
  const inventory = host.inventory.bind(host)
  let interrupted = false
  host.inventory = async () => {
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    if (!interrupted && journal.state === 'applied') {
      interrupted = true
      throw new Error('fixture inventory interruption after applied checkpoint')
    }
    return inventory()
  }
  const restarted = await createTransaction(fixture, { host })
  await assert.rejects(restarted.recover({ expectedTransaction: pending }), /fixture inventory interruption after applied checkpoint/)
  assert.equal(interrupted, true)
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(journal.state, 'applied')
  assert.equal(journal.receiptReplay.state, 'complete')
  assert.equal(journal.after.modes['package.json'], 0o644)
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
  const checkpoint = (await restarted.status()).transaction
  assert.equal(checkpoint.state, 'applied')
  assert.equal(checkpoint.rawAfterDigest, journal.after.digest)
  assert.deepEqual(host.entries.find((entry) => entry.options.id === 'receipt-row').options.config, { approved: 'yes' })
  return { fixture, host, journal, journalPath, packagePath, checkpoint }
}

test('applied checkpoint requires complete control mode evidence for a receipt', async (t) => {
  const cases = [
    { name: 'intact modes', expected: 'receipt' },
    { name: 'intact modes with later chmod', changeMode: true, expected: 'rollback' },
    { name: 'mode map missing', missing: 'map', expected: 'no receipt' },
    { name: 'mode map missing with later chmod', missing: 'map', changeMode: true, expected: 'no receipt' },
    { name: 'individual mode missing', missing: 'entry', expected: 'rollback' },
    { name: 'individual mode missing with later chmod', missing: 'entry', changeMode: true, expected: 'rollback' },
    { name: 'unexpected control mode', missing: 'extra', expected: 'no receipt' },
    { name: 'mode for an absent control', missing: 'absent', expected: 'no receipt' },
  ]
  for (const scenario of cases) {
    await t.test(scenario.name, async (subtest) => {
      const { fixture, host, journal, journalPath, packagePath, checkpoint } = await appliedModeCheckpoint(subtest, { absentPatch: scenario.missing === 'absent' })
      if (scenario.missing === 'map') delete journal.after.modes
      if (scenario.missing === 'entry') delete journal.after.modes['package.json']
      if (scenario.missing === 'extra') journal.after.modes['unknown.control'] = 0o644
      if (scenario.missing === 'absent') {
        assert.equal(journal.after.files['cordis.patch.yml'], undefined)
        assert.equal(journal.after.modes['cordis.patch.yml'], undefined)
        journal.after.modes['cordis.patch.yml'] = 0o644
      }
      if (scenario.missing !== undefined) await writeFile(journalPath, JSON.stringify(journal))
      if (scenario.changeMode) await chmod(packagePath, 0o600)
      const retryHost = makeLiveHost(fixture)
      retryHost.bootId = 'boot-after-restart'
      addCreatedRow(retryHost)
      retryHost.entries.find((entry) => entry.options.id === 'receipt-row').options.config = structuredClone(host.entries.find((entry) => entry.options.id === 'receipt-row').options.config)
      const retry = await createTransaction(fixture, { host: retryHost })
      assert.deepEqual((await retry.status()).transaction, checkpoint)
      assert.equal(await retry.localDigest(), checkpoint.rawAfterDigest)
      const recovered = await retry.recover({ expectedTransaction: checkpoint })
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      const status = await fresh.status()
      if (scenario.expected === 'rollback') {
        assert.equal(recovered.status, 'rolled-back', JSON.stringify(recovered))
        assert.equal(status.lastCommitted, null)
      } else {
        assert.equal(recovered.status, 'committed', JSON.stringify(recovered))
        assert.equal(status.undoAvailable, true)
        if (scenario.expected === 'receipt') {
          assert.equal(status.lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
        } else {
          assert.deepEqual(status.lastCommitted, {
            state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
          })
          const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
          assert.equal(record.receiptBinding, undefined)
        }
      }
    })
  }
})

test('genuine after-images allow absent controls and empty text at recorded modes', async (t) => {
  for (const mode of [0o400, 0o600, 0o640, 0o755]) {
    await t.test(`mode ${mode.toString(8)}`, async (subtest) => {
      const fixture = await committedDeferredFixture(subtest, {
        prepare: async (created) => {
          await rm(join(created.profileDir, 'cordis.patch.yml'))
          await writeFile(join(created.profileDir, 'pnpm-workspace.yaml'), '')
          await chmod(join(created.profileDir, 'pnpm-workspace.yaml'), mode)
        },
      })
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      assert.equal(Object.hasOwn(record.after.files, 'cordis.patch.yml'), false)
      assert.equal(Object.hasOwn(record.after.modes, 'cordis.patch.yml'), false)
      assert.equal(record.after.files['pnpm-workspace.yaml'], '')
      assert.equal(record.after.modes['pnpm-workspace.yaml'], mode)
      assert.equal((await stat(join(fixture.profileDir, 'pnpm-workspace.yaml'))).mode & 0o777, mode)
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
    })
  }
})

test('pending target proof omissions withhold the receipt after successful replay', async (t) => {
  for (const omitted of ['row entry', 'config leaf']) {
    await t.test(omitted, async (subtest) => {
      const name = '@deepseek-ai/dsh-skill-filesystem'
      const version = '0.2.2-rc.5'
      const rowId = 'portable-skill-row'
      const data = '# portable deferred receipt fixture\n'
      const fixture = await makeFixture({ packages: { [name]: { name, version, bundle: true } } })
      subtest.after(() => rm(fixture.root, { recursive: true, force: true }))
      const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      const apply = await tx.apply({
        ...requestWith({
          packages: [installAction(name, version, { kind: 'registry', name, version }, { contentFingerprint: await fixture.packageFingerprint(name, version) })],
          rows: [{ row: { id: rowId, name, config: { watch: true } }, change: { id: rowId, name, changed: true, patch: 'create' } }],
          files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
        }),
        semanticIdentity,
      })
      assert.equal(apply.status, 'activation-deferred', JSON.stringify(apply))
      const pending = await tx.status()
      assert.equal(pending.transaction.rawAfterDigest, null)
      assert.equal(pending.lastCommitted, null)
      const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
      const journal = JSON.parse(await readFile(journalPath, 'utf8'))
      assert.deepEqual(journal.after.inventory.rowConfigs.find((row) => row.id === rowId).config, { watch: true })
      assert.deepEqual(journal.effects.deferredPlan.rows.find((row) => row.id === rowId).config, { watch: true })
      if (omitted === 'row entry') journal.after.inventory.rowConfigs = []
      else delete journal.after.inventory.rowConfigs.find((row) => row.id === rowId).config.watch
      await writeFile(journalPath, JSON.stringify(journal))

      const host = makeLiveHost(fixture)
      host.bootId = 'boot-portable'
      host.entries.push({ options: { id: rowId, name, config: {} }, entryId: `entry:${rowId}`, fiber: {} })
      const inventory = host.inventory.bind(host)
      host.inventory = async () => {
        const result = await inventory()
        const entry = host.entries.find((candidate) => candidate.options.id === rowId)
        if (!result.rows.some((row) => row.id === rowId)) result.rows.push({ id: rowId, entryId: entry.entryId, slot: name, name, disabled: false, config: structuredClone(entry.options.config) })
        if (!result.rowOrder.includes(rowId)) result.rowOrder.push(rowId)
        return result
      }
      const restarted = await createTransaction(fixture, { host })
      const recovered = await restarted.recover({ expectedTransaction: pending.transaction })
      assert.equal(recovered.status, 'committed', JSON.stringify(recovered))
      assert.equal(recovered.verification.ok, true)
      assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
      assert.deepEqual(host.entries.find((entry) => entry.options.id === rowId).options.config, { watch: true })
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      const effect = record.effects.rows.find((row) => row.rowId === rowId && row.applied === true)
      assert.deepEqual(effect.leaves.find((leaf) => leaf.segments.join('.') === 'watch').after, { present: true, value: true })
      assert.equal(record.verification.actual.rows.find((row) => row.id === rowId).config.watch, true)
      assert.equal(record.receiptBinding, undefined)
      const snapshot = await captureSnapshot({
        profileDir: fixture.profileDir, dshHome: fixture.dshHome, agentsHome: fixture.agentsHome,
        dshVersion: version, inventory: await host.inventory(),
        pluginConfigs: host.entries.map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })),
      })
      assert.equal(snapshot.items.find((item) => item.key === `plugin-config:${rowId}#${name}#watch`)?.value, true)
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      const status = await fresh.status()
      assert.equal(status.undoAvailable, true)
      assert.deepEqual(status.lastCommitted, {
        state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
      })
    })
  }
})

test('portable replay retains every initially approved file before issuing a receipt', async (t) => {
  for (const omitSecond of [false, true]) {
    await t.test(omitSecond ? 'one pending replay item omitted' : 'both files retained', async (subtest) => {
      const name = '@deepseek-ai/dsh-skill-filesystem'
      const version = '0.2.2-rc.5'
      const rowId = 'portable-skill-row'
      const files = [
        { root: 'agents-home', data: '# agents instructions\n' },
        { root: 'dsh-home', data: '# dsh instructions\n' },
      ]
      const fixture = await makeFixture({ packages: { [name]: { name, version, bundle: true } } })
      subtest.after(() => rm(fixture.root, { recursive: true, force: true }))
      const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      const apply = await tx.apply({
        ...requestWith({
          packages: [installAction(name, version, { kind: 'registry', name, version }, { contentFingerprint: await fixture.packageFingerprint(name, version) })],
          rows: [{ row: { id: rowId, name, config: { watch: true } }, change: { id: rowId, name, changed: true, patch: 'create' } }],
          files: { writes: files.map(({ root, data }) => ({ key: `file:instruction/${root}/AGENTS.md`, category: 'instruction', root, path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 })) },
        }),
        semanticIdentity,
      })
      assert.equal(apply.status, 'activation-deferred', JSON.stringify(apply))
      const pending = (await tx.status()).transaction
      assert.equal(pending.rawAfterDigest, null)
      const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
      const initial = JSON.parse(await readFile(journalPath, 'utf8'))
      assert.deepEqual(initial.effects.files.map((file) => file.root), files.map((file) => file.root))
      assert.deepEqual(initial.effects.deferredPlan.files.map((file) => file.root), files.map((file) => file.root))
      const approval = structuredClone(initial.receiptApproval)
      if (omitSecond) {
        initial.effects.deferredPlan.files.splice(1, 1)
        await writeFile(journalPath, JSON.stringify(initial))
      }

      const host = makeLiveHost(fixture)
      host.bootId = 'boot-portable'
      host.entries.push({ options: { id: rowId, name, config: {} }, entryId: `entry:${rowId}`, fiber: {} })
      const inventory = host.inventory.bind(host)
      host.inventory = async () => {
        const result = await inventory()
        const entry = host.entries.find((candidate) => candidate.options.id === rowId)
        if (!result.rows.some((row) => row.id === rowId)) result.rows.push({ id: rowId, entryId: entry.entryId, slot: name, name, disabled: false, config: structuredClone(entry.options.config) })
        if (!result.rowOrder.includes(rowId)) result.rowOrder.push(rowId)
        return result
      }
      const restarted = await createTransaction(fixture, { host })
      const recovery = await restarted.recover({ expectedTransaction: pending })
      assert.equal(recovery.status, 'committed', JSON.stringify(recovery))
      assert.equal(recovery.verification.ok, true)
      assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), files[0].data)
      if (omitSecond) await assert.rejects(readFile(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), { code: 'ENOENT' })
      else assert.equal(await readFile(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), files[1].data)
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      assert.deepEqual(record.receiptApproval, approval)
      assert.deepEqual(record.effects.files.map((file) => file.root), files.slice(0, omitSecond ? 1 : 2).map((file) => file.root))
      assert.equal(record.receiptReplay.state, omitSecond ? 'invalid' : 'complete')
      if (omitSecond) assert.equal(record.receiptBinding, undefined)
      const snapshot = await captureSnapshot({
        profileDir: fixture.profileDir, dshHome: fixture.dshHome, agentsHome: fixture.agentsHome,
        dshVersion: version, inventory: await host.inventory(),
        pluginConfigs: host.entries.map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })),
      })
      assert.equal(snapshot.items.find((item) => item.key === `plugin-config:${rowId}#${name}#watch`)?.value, true)
      assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/agents-home/AGENTS.md'), true)
      assert.equal(snapshot.items.some((item) => item.key === 'file:instruction/dsh-home/AGENTS.md'), !omitSecond)
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      const status = await fresh.status()
      assert.equal(status.undoAvailable, true)
      if (omitSecond) {
        assert.deepEqual(status.lastCommitted, {
          state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
        })
      } else {
        assert.equal(status.lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
      }
    })
  }
})

test('changed pending file content or mode withholds the receipt after replay', async (t) => {
  for (const changed of ['content', 'mode']) {
    await t.test(changed, async (subtest) => {
      const approved = '# approved file\n'
      const replacement = '# different file\n'
      const fixture = await committedDeferredFixture(subtest, {
        portableFiles: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: approved, contentDigest: digestFile(approved), mode: 0o644 }] },
        pendingEdit: (journal) => {
          const file = journal.effects.deferredPlan.files[0]
          if (changed === 'content') {
            file.dataBase64 = Buffer.from(replacement).toString('base64')
            file.after.digest = digestFile(replacement)
          } else {
            file.mode = 0o755
            file.after.mode = 0o755
          }
        },
      })
      assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), changed === 'content' ? replacement : approved)
      assert.equal((await stat(join(fixture.agentsHome, 'AGENTS.md'))).mode & 0o777, changed === 'mode' ? 0o755 : 0o644)
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      assert.equal(record.receiptReplay.state, 'invalid')
      assert.equal(record.receiptBinding, undefined)
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      assert.deepEqual((await fresh.status()).lastCommitted, {
        state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
      })
    })
  }
})

test('deferred recovery exposes its verified committed receipt after the return is lost', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const committed = await fresh.status()
  const actualLocalDigest = await fresh.localDigest()
  assert.equal(committed.transaction, null)
  assert.equal(committed.undoAvailable, true)
  assert.deepEqual(committed.lastCommitted, {
    state: 'committed',
    transactionId: 'tx-fixture-1',
    committedAt: '2026-11-28T02:00:00.000Z',
    receipt: {
      identityVersion: 1,
      id: 'tx-fixture-1',
      direction: 'apply',
      planRevision: 'plan-r1',
      dshVersion: RELEASE.version,
      ...semanticIdentity,
      rawAfterDigest: actualLocalDigest,
      verificationState: 'verified',
    },
  })
  assert.match(actualLocalDigest, /^sha256:[0-9a-f]{64}$/)
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.deepEqual(Object.keys(record.receiptApproval).sort(), ['digest', 'version'])
  assert.equal(record.receiptApproval.version, 2)
  assert.match(record.receiptApproval.digest, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(Object.keys(record.receiptBinding).sort(), ['digest', 'version'])
  assert.equal(record.receiptBinding.version, 1)
  assert.match(record.receiptBinding.digest, /^sha256:[0-9a-f]{64}$/)

  await fixture.write('cordis.patch.yml', `${await fixture.file('cordis.patch.yml')}# unrelated later edit\n`)
  const changed = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.notEqual(await changed.localDigest(), actualLocalDigest)
  assert.deepEqual((await changed.status()).lastCommitted.receipt, committed.lastCommitted.receipt)
})

function verifiedInstalledProof(record) {
  const slot = 'dsh-new-bundle'
  const action = record.requestSummary.actions.find((entry) => (entry.slot ?? entry.name) === slot)
  const effect = record.effects.dependencies.find((entry) => entry.slot === slot)
  const proof = record.after.inventory.plugins.find((entry) => entry.slot === slot)
  const actual = record.verification.actual.plugins.find((entry) => entry.slot === slot)
  assert.equal(action.action, 'install')
  assert.equal(effect.afterVersion, action.version)
  assert.deepEqual(proof.source, effect.afterSource)
  assert.deepEqual(proof.source, action.source)
  assert.equal(actual.family, proof.source.kind)
  return proof
}

function verifiedRowProof(record) {
  const expected = record.after.inventory.rowConfigs.find((row) => row.id === 'receipt-row')
  const actual = record.verification.actual.rows.find((row) => row.id === 'receipt-row')
  const effect = record.effects.rows.find((row) => row.rowId === 'receipt-row' && row.applied === true)
  assert.deepEqual(expected.config, { approved: 'yes' })
  assert.equal(actual.config.approved, 'yes')
  assert.deepEqual(effect.leaves.find((leaf) => leaf.segments.join('.') === 'approved').after, { present: true, value: 'yes' })
  return expected
}

test('missing, unverified, malformed and ineligible committed records do not expose a receipt', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))
  assert.equal((await tx.status()).lastCommitted.receipt.verificationState, 'verified')

  const cases = [
    ['receipt replay proof missing', (record) => { delete record.receiptReplay }],
    ['receipt replay state incomplete', (record) => { record.receiptReplay.state = 'pending' }],
    ['receipt replay digest missing', (record) => { delete record.receiptReplay.filesDigest }],
    ['receipt replay row expectations missing', (record) => { delete record.receiptReplay.rows }],
    ['legacy receipt approval version', (record) => { record.receiptApproval.version = 1; delete record.receiptReplay }],
    ['receipt approval missing', (record) => { delete record.receiptApproval }],
    ['receipt approval version unsupported', (record) => { record.receiptApproval.version = 3 }],
    ['receipt approval digest malformed', (record) => { record.receiptApproval.digest = 'invalid' }],
    ['receipt binding missing', (record) => { delete record.receiptBinding }],
    ['receipt binding version unsupported', (record) => { record.receiptBinding.version = 2 }],
    ['receipt binding digest malformed', (record) => { record.receiptBinding.digest = 'invalid' }],
    ['receipt binding digest differs', (record) => { record.receiptBinding.digest = `sha256:${'0'.repeat(64)}` }],
    ['recorded identity changed', (record) => { record.requestSummary.semanticIdentity.approvedLocalDigest = `sha256:${'e'.repeat(64)}` }],
    ['recorded row effect loses its leaf', (record) => { verifiedRowProof(record); record.effects.rows.find((row) => row.rowId === 'receipt-row').leaves = [] }],
    ['recorded observed unrelated field omitted', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-old-bundle').loadedVersion }],
    ['recorded after modes omitted', (record) => { delete record.after.modes }],
    ['after modes null', (record) => { record.after.modes = null }],
    ['after modes array', (record) => { record.after.modes = [] }],
    ['after modes empty', (record) => { record.after.modes = {} }],
    ['present control mode omitted', (record) => { delete record.after.modes['package.json'] }],
    ['control mode null', (record) => { record.after.modes['package.json'] = null }],
    ['control mode string', (record) => { record.after.modes['package.json'] = '644' }],
    ['control mode negative', (record) => { record.after.modes['package.json'] = -1 }],
    ['control mode fractional', (record) => { record.after.modes['package.json'] = 1.5 }],
    ['control mode out of range', (record) => { record.after.modes['package.json'] = 0o1000 }],
    ['unknown control mode', (record) => { record.after.modes['unknown.control'] = 0o644 }],
    ['unknown control content', (record) => { record.after.files['unknown.control'] = '' }],
    ['missing verification', (record) => { delete record.verification }],
    ['failed verification', (record) => { record.verification.ok = false }],
    ['contradictory verification', (record) => { record.verification.mismatches.push({ code: 'not-verified' }) }],
    ['missing verified inventory', (record) => { delete record.verification.actual }],
    ['malformed verified inventory', (record) => { record.verification.actual = { dshVersion: record.dshVersion } }],
    ['incorrect verified version', (record) => { record.verification.actual.dshVersion = '0.0.0' }],
    ['missing target proof', (record) => { delete record.after.inventory }],
    ['malformed target proof', (record) => { record.after.inventory = {} }],
    ['incorrect target proof version', (record) => { record.after.inventory.dshVersion = '0.0.0' }],
    ['missing managed bundle order', (record) => { delete record.after.inventory.managedBundleOrder }],
    ['missing bundle order', (record) => { delete record.after.inventory.bundleOrder }],
    ['scalar managed bundle order', (record) => { record.after.inventory.managedBundleOrder = 'bundle' }],
    ['object bundle order', (record) => { record.after.inventory.bundleOrder = {} }],
    ['invalid managed bundle order member', (record) => { record.after.inventory.managedBundleOrder = ['bundle', null] }],
    ['invalid bundle order member', (record) => { record.after.inventory.bundleOrder = ['bundle', 7] }],
    ['invalid managed-name member', (record) => { record.after.inventory.managedNames = [1] }],
    ['invalid row-order member', (record) => { record.after.inventory.rowOrder = [{}] }],
    ['malformed plugin proof', (record) => { record.after.inventory.plugins = [null] }],
    ['plugin proof missing slot', (record) => { delete record.after.inventory.plugins[0].slot }],
    ['plugin proof missing version', (record) => { delete record.after.inventory.plugins[0].version }],
    ['plugin proof missing family', (record) => { delete record.after.inventory.plugins[0].family }],
    ['plugin proof missing fingerprint', (record) => { delete record.after.inventory.plugins[0].fingerprint }],
    ['installed package source omitted', (record) => { delete verifiedInstalledProof(record).source }],
    ['installed package source null', (record) => { verifiedInstalledProof(record).source = null }],
    ['installed source has unexpected alias', (record) => { verifiedInstalledProof(record).source.alias = 'other-slot' }],
    ['installed dependency effect missing', (record) => { verifiedInstalledProof(record); record.effects.dependencies = [] }],
    ['installed dependency source missing', (record) => { verifiedInstalledProof(record); delete record.effects.dependencies.find((entry) => entry.slot === 'dsh-new-bundle').afterSource }],
    ['installed dependency source differs', (record) => { verifiedInstalledProof(record); record.effects.dependencies.find((entry) => entry.slot === 'dsh-new-bundle').afterSource.version = '2.0.1' }],
    ['installed dependency fingerprint differs', (record) => { verifiedInstalledProof(record); record.effects.dependencies.find((entry) => entry.slot === 'dsh-new-bundle').afterFingerprint = `sha256:${'0'.repeat(64)}` }],
    ['installed dependency version differs', (record) => { verifiedInstalledProof(record); record.effects.dependencies.find((entry) => entry.slot === 'dsh-new-bundle').afterVersion = '2.0.1' }],
    ['installed dependency spec differs', (record) => { verifiedInstalledProof(record); record.effects.dependencies.find((entry) => entry.slot === 'dsh-new-bundle').afterSpec = 'dsh-new-bundle@2.0.1' }],
    ['installed request missing', (record) => { verifiedInstalledProof(record); record.requestSummary.actions = [] }],
    ['installed request source differs', (record) => { verifiedInstalledProof(record); record.requestSummary.actions[0].source.version = '2.0.1' }],
    ['installed request version differs', (record) => { verifiedInstalledProof(record); record.requestSummary.actions[0].version = '2.0.1' }],
    ['installed request fingerprint differs', (record) => { verifiedInstalledProof(record); record.requestSummary.actions[0].contentFingerprint = `sha256:${'0'.repeat(64)}` }],
    ['installed target proof missing', (record) => { verifiedInstalledProof(record); record.after.inventory.plugins = [] }],
    ['plugin proof with invalid source', (record) => { record.after.inventory.plugins[0].source = 'registry' }],
    ['plugin source missing registry name', (record) => { delete record.after.inventory.plugins[0].source.name }],
    ['plugin source missing registry version', (record) => { delete record.after.inventory.plugins[0].source.version }],
    ['plugin proof with invalid active state', (record) => { record.after.inventory.plugins[0].active = 'true' }],
    ['plugin proof with invalid baseline', (record) => { record.after.inventory.plugins[0].activationBaseline = {} }],
    ['malformed absent-plugin proof', (record) => { record.after.inventory.pluginsAbsent = [{ slot: 1, name: 'bundle' }] }],
    ['malformed row enablement proof', (record) => { record.after.inventory.rowsDisabled = [{ id: 'row', disabled: 'false' }] }],
    ['malformed row config proof', (record) => { record.after.inventory.rowConfigs = [{ id: 'row', config: [] }] }],
    ['approved row config entry omitted', (record) => { verifiedRowProof(record); record.after.inventory.rowConfigs = [] }],
    ['approved row config leaf omitted', (record) => { delete verifiedRowProof(record).config.approved }],
    ['malformed row unset proof', (record) => { record.after.inventory.rowUnsets = [{ id: 'row', field: 1 }] }],
    ['verified selected package missing activation', (record) => {
      const expected = record.after.inventory.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle')
      assert.equal(expected.active, true)
      const actual = record.verification.actual.plugins.find((plugin) => plugin.slot === expected.slot)
      assert.equal(actual.active, true)
      delete actual.active
    }],
    ['verified changed row missing identity', (record) => {
      const expected = record.after.inventory.rowConfigs.find((row) => row.id === 'receipt-row')
      assert.deepEqual(expected.config, { approved: 'yes' })
      const actual = record.verification.actual.rows.find((row) => row.id === expected.id)
      assert.equal(actual.config.approved, 'yes')
      delete actual.id
    }],
    ['selected package missing enablement', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').enabled }],
    ['selected package missing loaded origin', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').loadedOriginVerified }],
    ['selected package wrong loaded version', (record) => { record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').loadedVersion = '1.0.0' }],
    ['selected package missing fingerprint', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').fingerprint }],
    ['selected package missing source family', (record) => { delete record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').family }],
    ['selected package source family conflicts with verified source', (record) => { record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').family = 'tarball' }],
    ['changed row missing verified config', (record) => { delete record.verification.actual.rows.find((entry) => entry.id === 'receipt-row').config }],
    ['changed row verified config differs', (record) => { record.verification.actual.rows.find((entry) => entry.id === 'receipt-row').config.approved = 'no' }],
    ['verified bundle order differs from target', (record) => { record.verification.actual.bundleOrder = [] }],
    ['malformed verified plugin', (record) => { record.verification.actual.plugins = [null] }],
    ['malformed verified row', (record) => { record.verification.actual.rows = [null] }],
    ['malformed verified bundle order', (record) => { record.verification.actual.bundleOrder = [false] }],
    ['malformed verified row order', (record) => { record.verification.actual.rowOrder = [1] }],
    ...['plugins', 'pluginsAbsent', 'managedNames', 'rowOrder', 'rowsDisabled', 'rowConfigs', 'rowUnsets'].flatMap((field) => [
      [`missing target ${field}`, (record) => { delete record.after.inventory[field] }],
      [`mistyped target ${field}`, (record) => { record.after.inventory[field] = {} }],
    ]),
    ...['plugins', 'bundleOrder', 'rowOrder', 'rows'].flatMap((field) => [
      [`missing verified ${field}`, (record) => { delete record.verification.actual[field] }],
      [`mistyped verified ${field}`, (record) => { record.verification.actual[field] = {} }],
    ]),
    ['legacy missing after-image', (record) => { delete record.after.files }],
    ['missing after digest', (record) => { record.after.digest = null }],
    ['malformed after digest', (record) => { record.after.digest = 'not-a-digest' }],
    ['inconsistent after digest', (record) => { record.after.digest = `sha256:${'0'.repeat(64)}` }],
    ['malformed after-image', (record) => { record.after.files['package.json'] = 42 }],
    ['after-image bytes differ', (record) => { record.after.files['package.json'] += ' ' }],
    ['empty after-image', (record) => { record.after.files = {} }],
    ['legacy missing semantic identity', (record) => { delete record.requestSummary.semanticIdentity }],
    ['incomplete semantic identity', (record) => { delete record.requestSummary.semanticIdentity.approvedLocalDigest }],
    ['wrong semantic type', (record) => { record.requestSummary.semanticIdentity.expectedAfterSnapshotDigest = 123 }],
    ['malformed semantic digest', (record) => { record.requestSummary.semanticIdentity.approvedSnapshotDigest = 'unverified' }],
    ['missing transaction identity', (record) => { record.id = null }],
    ['empty plan identity', (record) => { record.planRevision = '' }],
    ['missing version identity', (record) => { delete record.dshVersion }],
    ['wrong state', (record) => { record.state = 'restart-pending' }],
    ['wrong direction', (record) => { record.direction = 'undo' }],
    ['wrong mode', (record) => { record.mode = 'offline' }],
    ['wrong pending reason', (record) => { record.reason = 'packaged-no-restart' }],
    ['unfinished deferred replay', (record) => { record.effects.deferredPlan = {} }],
  ]
  for (const [name, modify] of cases) {
    await t.test(name, async () => {
      const record = structuredClone(original)
      modify(record)
      await writeFile(recordPath, JSON.stringify(record))
      const status = await tx.status()
      const expected = {
        state: record.state,
        transactionId: record.id,
        committedAt: record.committedAt ?? null,
      }
      if (name === 'wrong pending reason'
        || (record.ordinaryProofProtocol !== undefined && record.reason !== 'row-not-yet-addressable')) {
        expected.proof = { verificationState: 'unverified' }
      }
      assert.deepEqual(status.lastCommitted, expected)
    })
  }
  await writeFile(recordPath, '{invalid json')
  assert.equal((await tx.status()).lastCommitted, null)
  await rm(recordPath)
  assert.equal((await tx.status()).lastCommitted, null)
})

test('a later change to the stored order cannot reuse the verified receipt', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))
  assert.equal(original.after.inventory.managedBundleOrder, null)
  assert.equal((await tx.status()).lastCommitted.receipt.verificationState, 'verified')
  const recordedOrder = original.verification.actual.bundleOrder
  for (const [managed, bundles, observed] of [
    [null, null, recordedOrder],
    [[], [], []],
    [['dsh-new-bundle'], recordedOrder, recordedOrder],
  ]) {
    const record = structuredClone(original)
    record.after.inventory.managedBundleOrder = managed
    record.after.inventory.bundleOrder = bundles
    record.verification.actual.bundleOrder = observed
    await writeFile(recordPath, JSON.stringify(record))
    assert.deepEqual((await tx.status()).lastCommitted, {
      state: record.state, transactionId: record.id, committedAt: record.committedAt,
    })
  }
})

test('a deferred apply with a populated managed order retains its receipt after recovery', async (t) => {
  const fixture = await committedDeferredFixture(t, { order: { bundles: ['dsh-new-bundle'], rows: [] } })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.deepEqual(record.after.inventory.managedBundleOrder, ['dsh-new-bundle'])
  assert.ok(record.after.inventory.bundleOrder.includes('dsh-new-bundle'))
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('a deferred apply accepts populated package and row proof structures', async (t) => {
  const fixture = await committedDeferredFixture(t, { otherProofFields: true })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  const proof = record.after.inventory
  assert.equal(proof.plugins.length, 2)
  assert.equal(proof.plugins.find((entry) => entry.slot === 'dsh-old-bundle').source, undefined)
  assert.deepEqual(proof.pluginsAbsent, [{ slot: 'dsh-other-bundle', name: 'dsh-other-bundle' }])
  assert.deepEqual(proof.rowsDisabled, [{ id: 'receipt-row', disabled: false }])
  assert.deepEqual(proof.rowConfigs, [{ id: 'receipt-row', config: { approved: 'yes' } }])
  assert.deepEqual(proof.rowUnsets, [{ id: 'llm-pi-ai', field: 'providers.zai.reasoning' }])
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('genuine verification may omit inventory fields not required by the target', async (t) => {
  for (const variant of ['unrelated', 'selected-name', 'selected-slot']) {
    await t.test(variant, async (subtest) => {
      const fixture = await committedDeferredFixture(subtest, { evidenceVariant: variant })
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      const actual = record.verification.actual
      if (variant === 'unrelated') {
        const plugin = actual.plugins.find((entry) => entry.slot === 'dsh-old-bundle')
        assert.equal(plugin.active, undefined)
        assert.equal(plugin.family, undefined)
        assert.ok(actual.rows.some((row) => row.id === undefined && row.name === 'dsh-old-bundle'))
      } else if (variant === 'selected-name') {
        assert.equal(actual.plugins.find((entry) => entry.slot === 'dsh-new-bundle').name, undefined)
      } else {
        assert.equal(actual.plugins.find((entry) => entry.name === 'dsh-new-bundle').slot, 'dsh-new-bundle')
      }
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
    })
  }
})

test('stored evidence must satisfy populated absence, row enablement and unset proofs', async (t) => {
  const fixture = await committedDeferredFixture(t, { otherProofFields: true })
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(recordPath, 'utf8'))
  assert.equal((await tx.status()).lastCommitted.receipt.verificationState, 'verified')
  const cases = [
    ['a removed package appears in the verified inventory', (record) => { record.verification.actual.plugins.push({ slot: 'dsh-other-bundle' }) }],
    ['a changed row has the wrong verified enablement', (record) => { record.verification.actual.rows.find((row) => row.id === 'receipt-row').disabled = true }],
    ['an unset field appears in the verified row', (record) => { record.verification.actual.rows.find((row) => row.id === 'llm-pi-ai').config.providers.zai.reasoning = 'high' }],
  ]
  for (const [name, modify] of cases) {
    await t.test(name, async () => {
      const record = structuredClone(original)
      modify(record)
      await writeFile(recordPath, JSON.stringify(record))
      assert.deepEqual((await tx.status()).lastCommitted, {
        state: record.state, transactionId: record.id, committedAt: record.committedAt,
      })
    })
  }
})

test('a genuinely verified deferred Git package keeps its receipt', async (t) => {
  const fixture = await committedDeferredFixture(t, { gitSource: true })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  const expected = record.after.inventory.plugins.find((entry) => entry.slot === 'dsh-new-bundle')
  const actual = record.verification.actual.plugins.find((entry) => entry.slot === expected.slot)
  assert.deepEqual(expected.source, { kind: 'git', url: 'https://example.test/bundle.git', commit: 'd'.repeat(40) })
  assert.equal(actual.family, 'git')
  assert.equal(actual.source, undefined)
  assert.equal(actual.loadedOriginVerified, true)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('installed Git target source remains bound to the recorded request and effect', async (t) => {
  const fixture = await committedDeferredFixture(t, { gitSource: true })
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  const target = verifiedInstalledProof(record)
  assert.equal(target.source.kind, 'git')
  target.source.url = 'https://example.test/other-bundle.git'
  await writeFile(recordPath, JSON.stringify(record))
  assert.deepEqual((await tx.status()).lastCommitted, {
    state: record.state, transactionId: record.id, committedAt: record.committedAt,
  })
})

test('equivalent installed source descriptors keep their receipt regardless of key order', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  const receipt = (await tx.status()).lastCommitted.receipt
  const proof = verifiedInstalledProof(record)
  const source = proof.source
  proof.source = { version: source.version, name: source.name, kind: source.kind }
  record.effects.dependencies.find((entry) => entry.slot === proof.slot).afterSource = { name: source.name, kind: source.kind, version: source.version }
  await writeFile(recordPath, JSON.stringify(record))
  assert.deepEqual((await tx.status()).lastCommitted.receipt, receipt)
})

test('a genuine keep-local proof may omit source during a deferred install', async (t) => {
  const fixture = await committedDeferredFixture(t, { otherProofFields: true, keepLocal: true })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  const action = record.requestSummary.actions.find((entry) => entry.name === 'dsh-old-bundle')
  const proof = record.after.inventory.plugins.find((entry) => entry.slot === 'dsh-old-bundle')
  const actual = record.verification.actual.plugins.find((entry) => entry.slot === 'dsh-old-bundle')
  assert.equal(action.action, 'keep-local')
  assert.equal(proof.family, 'local')
  assert.equal(proof.source, undefined)
  assert.equal(actual.family, 'local')
  assert.equal(record.effects.dependencies.some((entry) => entry.slot === 'dsh-old-bundle'), false)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('a genuine raw Git request normalizes to the committed source', async (t) => {
  const fixture = await committedDeferredFixture(t, { gitSource: 'raw' })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  const action = record.requestSummary.actions.find((entry) => entry.action === 'install')
  const target = record.after.inventory.plugins.find((entry) => entry.slot === 'dsh-new-bundle')
  const effect = record.effects.dependencies.find((entry) => entry.slot === target.slot)
  assert.equal(action.source.url, `git+${target.source.url}`)
  assert.equal(action.source.commit, target.source.commit.toUpperCase())
  assert.deepEqual(effect.afterSource, target.source)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('a genuine deferred registry alias binds source to its installed slot', async (t) => {
  const fixture = await committedDeferredFixture(t, { aliasInstall: true })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  const action = record.requestSummary.actions.find((entry) => entry.slot === 'dsh-alias')
  const proof = record.after.inventory.plugins.find((entry) => entry.slot === 'dsh-alias')
  const effect = record.effects.dependencies.find((entry) => entry.slot === 'dsh-alias')
  assert.equal(action.name, 'dsh-new-bundle')
  assert.deepEqual(proof.source, { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0', alias: 'dsh-alias' })
  assert.deepEqual(effect.afterSource, proof.source)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('a genuine deferred row with no config keeps an empty target proof', async (t) => {
  const fixture = await committedDeferredFixture(t, { rowConfig: {} })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.deepEqual(record.after.inventory.rowConfigs, [])
  assert.deepEqual(record.effects.rows.find((row) => row.rowId === 'receipt-row').leaves, [])
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('explicit disable and unset survive a verified deferred recovery', async (t) => {
  const fixture = await committedDeferredFixture(t, { otherProofFields: true, disabled: true })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.deepEqual(record.after.inventory.rowsDisabled, [{ id: 'receipt-row', disabled: true }])
  assert.deepEqual(record.after.inventory.rowUnsets, [{ id: 'llm-pi-ai', field: 'providers.zai.reasoning' }])
  assert.equal(record.effects.enablement.find((entry) => entry.patchId === 'receipt-row').after, false)
  const unset = record.effects.rows.find((row) => row.rowId === 'llm-pi-ai' && row.unset?.includes('providers.zai.reasoning'))
  assert.deepEqual(unset.leaves[0].after, { present: false })
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})

test('empty portable expectations remain eligible after replay', async (t) => {
  for (const writeEmpty of [false, true]) {
    await t.test(writeEmpty ? 'empty file' : 'no files', async (subtest) => {
      const writes = writeEmpty ? [{ root: 'agents-home', path: 'AGENTS.md', data: '', contentDigest: digestFile(''), mode: 0o644 }] : []
      const fixture = await committedDeferredFixture(subtest, { portableFiles: { writes } })
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      assert.equal(record.effects.files.length, writes.length)
      if (writeEmpty) assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), '')
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
    })
  }
})

test('portable write mode and deletion retain their approved identities', async (t) => {
  for (const omitDelete of [false, true]) {
    await t.test(omitDelete ? 'deletion omitted' : 'write and deletion retained', async (subtest) => {
      const data = '# executable instruction\n'
      const old = '# deleted instruction\n'
      const fixture = await committedDeferredFixture(subtest, {
        prepare: (created) => writeFile(join(created.dshHome, 'AGENTS.md'), old),
        portableFiles: {
          writes: [{ key: 'agents-file', root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o755 }],
          deletes: [{ key: 'dsh-file', root: 'dsh-home', path: 'AGENTS.md', expectedContentDigest: digestFile(old), expectedMode: 0o644 }],
        },
        ...(omitDelete ? { pendingEdit: (journal) => { journal.effects.deferredPlan.files.pop() } } : {}),
      })
      assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
      assert.equal((await stat(join(fixture.agentsHome, 'AGENTS.md'))).mode & 0o777, 0o755)
      if (omitDelete) assert.equal(await readFile(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), old)
      else await assert.rejects(readFile(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), { code: 'ENOENT' })
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      assert.deepEqual(record.effects.files.map((file) => file.operation), omitDelete ? ['write'] : ['write', 'delete'])
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      if (omitDelete) {
        assert.deepEqual((await fresh.status()).lastCommitted, {
          state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
        })
      } else {
        assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
      }
    })
  }
})

test('missing empty-config row execution evidence withholds the receipt', async (t) => {
  for (const omission of ['plan row', 'applied row']) {
    await t.test(omission, async (subtest) => {
      const fixture = await committedDeferredFixture(subtest, {
        rowConfig: {},
        pendingEdit: (journal) => {
          if (omission === 'plan row') journal.effects.deferredPlan.rows = []
          else journal.effects.deferredPlan.progress.rowIndex = 1
        },
      })
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      assert.deepEqual(record.after.inventory.rowConfigs, [])
      assert.deepEqual(record.effects.rows, [])
      const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      assert.deepEqual((await fresh.status()).lastCommitted, {
        state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
      })
    })
  }
})

test('missing unset execution evidence withholds the receipt when the target already matches', async (t) => {
  const fixture = await committedDeferredFixture(t, {
    otherProofFields: true,
    pendingEdit: (journal) => { journal.effects.deferredPlan.progress.unsetIndex = 1 },
    hostEdit: (host) => { delete host.entries.find((entry) => entry.options.id === 'llm-pi-ai').options.config.providers.zai.reasoning },
  })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.deepEqual(record.after.inventory.rowUnsets, [{ id: 'llm-pi-ai', field: 'providers.zai.reasoning' }])
  assert.equal(record.effects.rows.some((row) => row.unset?.includes('providers.zai.reasoning')), false)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.deepEqual((await fresh.status()).lastCommitted, {
    state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
  })
})

async function replayRetryFixture(t, omitCompletedEffect) {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture, { bundleReorder: true }) })
  const data = '# replay retry fixture\n'
  const dshData = '# second replay file\n'
  const apply = await tx.apply({
    ...requestWith({
      packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })],
      rows: [{ row: { id: 'receipt-row', name: 'dsh-new-bundle', config: { approved: 'yes' } }, change: { id: 'receipt-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
      files: { writes: [
        { root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 },
        { root: 'dsh-home', path: 'AGENTS.md', data: dshData, contentDigest: digestFile(dshData), mode: 0o644 },
      ] },
      order: { bundles: ['dsh-new-bundle', 'dsh-old-bundle'], rows: [] },
    }),
    semanticIdentity,
  })
  assert.equal(apply.status, 'activation-deferred', JSON.stringify(apply))
  const pending = (await tx.status()).transaction
  assert.equal(pending.rawAfterDigest, null)
  const journalPath = join(fixture.profileDir, '.dshsync', 'transaction.json')
  const initial = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(initial.receiptApproval.version, 2)

  const host = makeLiveHost(fixture, { bundleReorder: true })
  host.bootId = 'boot-after-restart'
  addCreatedRow(host)
  host.pluginManager.setBundleEnabled = async () => ({ application: 'failed' })
  const restarted = await createTransaction(fixture, { host })
  const interrupted = await restarted.recover({ expectedTransaction: pending })
  assert.equal(interrupted.status, 'needs-attention', JSON.stringify(interrupted))
  assert.equal(interrupted.code, 'deferred-conflict')
  assert.equal(interrupted.phase, 'order')
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
  assert.equal(await readFile(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), dshData)
  assert.deepEqual(host.entries.find((entry) => entry.options.id === 'receipt-row').options.config, { approved: 'yes' })
  const progressed = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(progressed.effects.deferredPlan.progress.rowIndex, 1)
  assert.equal(progressed.effects.deferredPlan.progress.fileIndex, 2)
  assert.equal(progressed.after.digest, null)
  assert.deepEqual(progressed.receiptApproval, initial.receiptApproval)
  assert.deepEqual(progressed.receiptReplay, initial.receiptReplay)
  assert.equal(progressed.receiptReplay.state, 'pending')
  assert.deepEqual((await restarted.status()).transaction, pending)
  if (omitCompletedEffect) {
    progressed.effects.files.pop()
    await writeFile(journalPath, JSON.stringify(progressed))
  }

  const retryHost = makeLiveHost(fixture, { bundleReorder: true })
  retryHost.bootId = 'boot-after-restart'
  addCreatedRow(retryHost)
  retryHost.entries.find((entry) => entry.options.id === 'receipt-row').options.config = structuredClone(host.entries.find((entry) => entry.options.id === 'receipt-row').options.config)
  const retry = await createTransaction(fixture, { host: retryHost })
  const recovered = await retry.recover({ expectedTransaction: pending })
  assert.equal(recovered.status, 'committed', JSON.stringify(recovered))
  assert.equal(recovered.verification.ok, true)
  assert.equal(retryHost.calls.filter((call) => call.method === 'edit' && call.entryId === 'receipt-row').length, 0)
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), data)
  assert.equal(await readFile(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), dshData)
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.deepEqual(record.receiptApproval, initial.receiptApproval)
  assert.deepEqual(record.receiptReplay, { ...initial.receiptReplay, state: 'complete' })
  assert.equal(record.effects.rows.filter((row) => row.rowId === 'receipt-row' && row.applied === true).length, 1)
  assert.match(record.after.digest, /^sha256:[0-9a-f]{64}$/)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  if (omitCompletedEffect) {
    assert.equal(record.receiptBinding, undefined)
    assert.deepEqual((await fresh.status()).lastCommitted, {
      state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
    })
  } else {
    assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
  }
}

test('approval continuity survives replay progress, portable writes and a later retry', async (t) => {
  for (const omitted of [false, true]) {
    await t.test(omitted ? 'completed file evidence omitted' : 'all evidence retained', (subtest) => replayRetryFixture(subtest, omitted))
  }
})

test('unmarked or unsupported pending approval still permits recovery but not a receipt', async (t) => {
  const cases = [
    ['legacy missing approval', (journal) => { delete journal.receiptApproval }],
    ['legacy version without replay proof', (journal) => { journal.receiptApproval.version = 1; delete journal.receiptReplay }],
    ['missing replay proof', (journal) => { delete journal.receiptReplay }],
    ['unsupported approval version', (journal) => { journal.receiptApproval.version = 3 }],
    ['invalid approval digest', (journal) => { journal.receiptApproval.digest = 'invalid' }],
    ['different approval digest', (journal) => { journal.receiptApproval.digest = `sha256:${'0'.repeat(64)}` }],
  ]
  for (const [name, pendingEdit] of cases) {
    await t.test(name, async (subtest) => {
      const fixture = await committedDeferredFixture(subtest, { pendingEdit })
      const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
      const status = await tx.status()
      assert.equal(status.undoAvailable, true)
      assert.deepEqual(status.lastCommitted, {
        state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
      })
      const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
      assert.equal(record.receiptBinding, undefined)
      assert.equal(record.verification.ok, true)
    })
  }
})

test('a legacy commit without initial approval remains readable and undoable without a receipt', async (t) => {
  const fixture = await committedDeferredFixture(t)
  const recordPath = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  delete record.receiptApproval
  await writeFile(recordPath, JSON.stringify(record))
  const host = makeLiveHost(fixture)
  host.bootId = 'boot-after-restart'
  addCreatedRow(host)
  host.entries.find((entry) => entry.options.id === 'receipt-row').options.config = { approved: 'yes' }
  const removeBundle = host.pluginManager.removeBundle.bind(host.pluginManager)
  host.pluginManager.removeBundle = async (slot) => {
    const result = await removeBundle(slot)
    if (slot === 'dsh-new-bundle' && result.application === 'applied') {
      const index = host.entries.findIndex((entry) => entry.options.id === 'receipt-row')
      if (index !== -1) host.entries.splice(index, 1)
    }
    return result
  }
  const tx = await createTransaction(fixture, { host })
  const status = await tx.status()
  assert.equal(status.undoAvailable, true)
  assert.deepEqual(status.lastCommitted, {
    state: 'committed', transactionId: 'tx-fixture-1', committedAt: '2026-11-28T02:00:00.000Z',
  })
  const undo = await tx.undo()
  assert.equal(undo.status, 'undo-committed', JSON.stringify(undo))
  assert.equal((await tx.status()).undoAvailable, false)
})

test('a generated empty managed order retains its verified receipt', async (t) => {
  const fixture = await committedDeferredFixture(t, { order: { bundles: [], rows: [] }, evidenceVariant: 'empty-order' })
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.deepEqual(record.after.inventory.managedBundleOrder, [])
  assert.deepEqual(record.after.inventory.bundleOrder, record.verification.actual.bundleOrder)
  const fresh = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await fresh.status()).lastCommitted.receipt.rawAfterDigest, await fresh.localDigest())
})
