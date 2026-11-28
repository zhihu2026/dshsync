import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, digestFile, RELEASE,
} from './helpers.mjs'

test('R11-1a quit recovery and undo of a committed removal refuse a newer occupant under the slot', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  // First install must be verified/activated before we can commit then remove.
  const inventory = await fixture.inventory()
  const committed = await tx.recover({
    runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-r11', inventory }),
  })
  assert.equal(committed.ok, true, JSON.stringify(committed))
  const removeTx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const removed = await removeTx.apply(requestWith({
    packages: [{ name: 'dsh-new-bundle', action: 'remove', version: '2.0.0', source: { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') }],
  }))
  assert.equal(removed.ok, true, JSON.stringify(removed))
  // A normal newer package now occupies the emptied slot.
  const slotDir = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  await mkdir(slotDir, { recursive: true })
  await writeFile(join(slotDir, 'package.json'), `${JSON.stringify({ name: 'dsh-new-bundle', version: '9.0.0' }, null, 2)}\n`)
  await writeFile(join(slotDir, 'note.txt'), 'keep me\n')
  const undo = await removeTx.undo()
  assert.equal(undo.ok, false, JSON.stringify(undo))
  assert.equal(undo.code, 'package-third-state', JSON.stringify(undo))
  assert.equal(await readFile(join(slotDir, 'note.txt'), 'utf8'), 'keep me\n')
})

test('R11-1b quit recovery of a pending removal refuses a newer occupant under the slot', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const tx = await createTransaction(fixture, { testHooks: { interruptAfter: 'install' } })
  const result = await tx.apply(requestWith({
    packages: [{ name: 'dsh-new-bundle', action: 'remove', version: '2.0.0', source: { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') }],
  }))
  assert.equal(result.code, 'interrupted', JSON.stringify(result))
  const slotDir = join(fixture.profileDir, 'node_modules', 'dsh-new-bundle')
  await mkdir(slotDir, { recursive: true })
  await writeFile(join(slotDir, 'package.json'), `${JSON.stringify({ name: 'dsh-new-bundle', version: '9.0.0' }, null, 2)}\n`)
  const recovered = await tx.recover({ rollbackAfterQuit: true })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'package-third-state', JSON.stringify(recovered))
  assert.equal(JSON.parse(await readFile(join(slotDir, 'package.json'), 'utf8')).version, '9.0.0')
})

test('R11-3 config-only activation still needs a credible compatible later Host observation', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const data = '# config-only\n'
  const applied = await tx.apply(requestWith({
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'restart-pending', JSON.stringify(applied))
  const inventory = await fixture.inventory()
  // Stripped loaded-origin fields and version: not a Host inventory.
  const stripped = {
    pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-stripped',
    inventory: { ...inventory, dshVersion: undefined, plugins: inventory.plugins.map((plugin) => ({ ...plugin, loadedOriginVerified: undefined, loadedVersion: undefined })) },
  }
  const activated = await tx.recover({ runningHost: stripped })
  assert.equal(activated.ok, false, JSON.stringify(activated))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending')
  // The same DTO carrying the pinned version and loaded inventory commits.
  const committed = await tx.recover({ runningHost: { pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-real', inventory } })
  assert.equal(committed.ok, true, JSON.stringify(committed))
})

test('R11-2 a binding issued before the digest-representation change still recovers after upgrade', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'upgrade-row', name: 'dsh-new-bundle', config: {} }, change: { id: 'upgrade-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const status = await tx.status()
  assert.equal(status.transaction.identityVersion, 1)
  // A caller that persisted the legacy double-prefix digest (R9 build) and
  // later re-reads it through an upgraded M5 keeps a valid binding.
  const legacyDigest = `sha256:${status.transaction.envelopeDigest}`
  const legacyIdentity = { ...status.transaction, envelopeDigest: legacyDigest, identityVersion: 0 }
  host.entries.push({ options: { id: 'upgrade-row', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:upgrade-row', fiber: {} })
  host.bootId = 'boot-upgrade'
  const recovered = await tx.recover({ bootId: 'boot-upgrade', expectedTransaction: legacyIdentity })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  // A genuinely wrong digest is still rejected.
  const fixture2 = await makeFixture()
  const tx2 = await createTransaction(fixture2, { host: makeLiveHost(fixture2) })
  const applied2 = await tx2.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture2.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'upgrade-row', name: 'dsh-new-bundle', config: {} }, change: { id: 'upgrade-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied2.status, 'activation-deferred', JSON.stringify(applied2))
  const status2 = await tx2.status()
  const stale = await tx2.recover({
    expectedTransaction: { ...status2.transaction, envelopeDigest: `sha256:${'0'.repeat(64)}` },
  })
  assert.equal(stale.ok, false, JSON.stringify(stale))
  assert.equal(stale.code, 'desktop-transaction-mismatch')
})

test('R11-2b deferred replay persists a verified control image so the committed record carries a real raw digest', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    for (const entry of host.entries) {
      if (entry.options.id === 'digest-row' && !inventory.rows.some((row) => row.id === entry.options.id)) {
        inventory.rows.push({ id: entry.options.id, entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: false, config: JSON.parse(JSON.stringify(entry.options.config)) })
      }
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const data = '# verified\n'
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'digest-row', name: 'dsh-new-bundle', config: {} }, change: { id: 'digest-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  const pending = await tx.status()
  assert.equal(pending.transaction.rawAfterDigest, null)
  host.entries.push({ options: { id: 'digest-row', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:digest-row', fiber: {} })
  host.bootId = 'boot-digest'
  const recovered = await tx.recover({ bootId: 'boot-digest' })
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  const names = await (await import('node:fs/promises')).readdir(join(fixture.profileDir, '.dshsync'))
  const recordFile = names.find((name) => name.endsWith('.json'))
  const record = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', recordFile), 'utf8'))
  const body = record.record ?? record
  assert.equal(typeof body.after?.digest, 'string', JSON.stringify(body.after?.digest ?? null))
  assert.match(body.after.digest, /^sha256:[0-9a-f]{64}$/)
})

test('R11-4 wrapped flow approvals round-trip the bundled pnpm grammar exactly', async () => {
  const { applyBuildApprovals, parseAllowBuildsPolicy } = await import('../../src/desktop/yaml.mjs')
  // A pending key followed by a trailing comment and a sibling on the next line.
  const wrapped = "allowBuilds: {\n  'review-pkg': 'set this to true or false', # review decision\n  done: false\n}\n"
  const parsed = parseAllowBuildsPolicy(wrapped)
  assert.deepEqual(parsed.keys, ['review-pkg', 'done'], JSON.stringify(parsed))
  const approved = applyBuildApprovals(wrapped, ['review-pkg'])
  assert.equal(approved.ok, true, JSON.stringify(approved))
  assert.match(approved.text, /'review-pkg': true/)
  assert.match(approved.text, /done: false/)
  assert.doesNotMatch(approved.text, /set this to true or false/)
  // Adding a key to a wrapped flow inserts it, not a no-op success.
  const added = applyBuildApprovals(wrapped, ['new-pkg'], { allowAdd: true })
  assert.equal(added.ok, true, JSON.stringify(added))
  const reparsed = parseAllowBuildsPolicy(added.text)
  assert.ok(reparsed.keys.includes('new-pkg'), added.text)
  assert.ok(reparsed.keys.includes('review-pkg'), added.text)
  assert.ok(reparsed.keys.includes('done'), added.text)
  assert.equal(reparsed.duplicates, false)
  assert.equal(reparsed.entries.find((entry) => entry.key === 'done').value, 'false', added.text)
  // Adding to an empty wrapped flow inserts the key.
  const empty = applyBuildApprovals('allowBuilds: {\n}\n', ['new-pkg'], { allowAdd: true })
  assert.ok(parseAllowBuildsPolicy(empty.text).keys.includes('new-pkg'), empty.text)
})

test('R11-5 a local file at a deferred destination keeps the pending identity and reports a structured conflict', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    for (const entry of host.entries) {
      if (entry.options.id === 'conflict-row' && !inventory.rows.some((row) => row.id === entry.options.id)) {
        inventory.rows.push({ id: entry.options.id, entryId: entry.entryId, slot: 'dsh-new-bundle', name: entry.options.name, disabled: false, config: JSON.parse(JSON.stringify(entry.options.config)) })
      }
    }
    return inventory
  }
  const tx = await createTransaction(fixture, { host })
  const data = '# deferred\n'
  const applied = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
    rows: [{ row: { id: 'conflict-row', name: 'dsh-new-bundle', config: {} }, change: { id: 'conflict-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] },
  }))
  assert.equal(applied.status, 'activation-deferred', JSON.stringify(applied))
  host.entries.push({ options: { id: 'conflict-row', name: 'dsh-new-bundle', config: {} }, entryId: 'entry:conflict-row', fiber: {} })
  host.bootId = 'boot-conflict'
  // A legitimate local file appeared at the previously empty destination.
  await writeFile(join(fixture.agentsHome, 'AGENTS.md'), '# local edit\n')
  const recovered = await tx.recover({ bootId: 'boot-conflict' })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'deferred-conflict', JSON.stringify(recovered))
  assert.equal(recovered.phase, 'files', JSON.stringify(recovered))
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'restart-pending', 'the pending identity must survive the conflict')
  assert.equal(await readFile(join(fixture.agentsHome, 'AGENTS.md'), 'utf8'), '# local edit\n')
  // The status identity issued before the conflict still binds.
  const status = await tx.status()
  assert.equal(status.transaction.state, 'restart-pending')
  assert.equal(status.transaction.reason, 'row-not-yet-addressable')
})

test('R11-6 rebased lockfile matches pnpm emission grammar for spaced and comma paths', async () => {
  const { absolutizeStagedLockfile } = await import('../../src/desktop/stage.mjs')
  const { resolve, relative } = await import('node:path')
  const stage = '/base/state/acceptance-stage/stage-x'
  const comma = resolve(stage, '../../../run, local/pkg.tgz')
  const spaced = resolve(stage, '../../../run local/pkg.tgz')
  const text = `  a@file:${relative(stage, comma)}:\n    resolution: {tarball: 'file:${relative(stage, comma)}'}\n    version: 1.0.0\n\n  a@file:${relative(stage, comma)}: {}\n`
  const rewritten = absolutizeStagedLockfile(text, stage)
  // Keys stay pnpm's unquoted plain scalars; comma values get single quotes.
  assert.match(rewritten, new RegExp(`a@file:${escapeRegExp(comma)}:\\n`), rewritten)
  assert.match(rewritten, new RegExp(`tarball: 'file:${escapeRegExp(comma)}'\\}`), rewritten)
  assert.doesNotMatch(rewritten, /file:"/, 'double quotes are not pnpm grammar')
  const spacedText = `  b@file:${relative(stage, spaced)}:\n    resolution: {tarball: 'file:${relative(stage, spaced)}'}\n    version: 1.0.0\n`
  const rewrittenSpaced = absolutizeStagedLockfile(spacedText, stage)
  assert.match(rewrittenSpaced, new RegExp(`b@file:${escapeRegExp(spaced)}:\\n`), rewrittenSpaced)
})

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

test('R11-P2 restart recovery of a pending undo still proves created-row absence', async () => {
  const fixture = await makeFixture()
  await rm(join(fixture.profileDir, 'cordis.patch.yml'), { force: true })
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const applied = await tx.apply(requestWith({
    rows: [{ row: { id: 'restart-created-row', name: 'dsh-new-bundle', config: { enabled: true } }, change: { id: 'restart-created-row', name: 'dsh-new-bundle', changed: true, patch: 'create' } }],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  // Reconstruct the restart-pending undo journal the no-verifyNow route would
  // have persisted, so recovery must re-verify the created-row absence.
  const committedRecord = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-undo.json'), 'utf8'))
  const undoJournal = {
    ...committedRecord,
    state: 'restart-pending', pendingAt: '2026-11-28T02:00:00.000Z', reason: 'packaged-no-restart',
    effects: { ...committedRecord.effects, undoTarget: { before: committedRecord.before, after: committedRecord.after } },
  }
  await (await import('node:fs/promises')).rename(join(fixture.profileDir, '.dshsync', 'last-undo.json'), join(fixture.profileDir, '.dshsync', 'undo-removed.json'))
  await (await import('node:fs/promises')).writeFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), `${JSON.stringify(undoJournal, null, 2)}
`, { mode: 0o600 })
  // A later observation still reporting the created row with unrelated config.
  const later = await createTransaction(fixture, {
    verifyNow: async () => {
      const inventory = await fixture.inventory()
      inventory.rows.push({ id: 'restart-created-row', entryId: 'entry:restart-created-row', name: 'dsh-new-bundle', disabled: false, config: { injected: 'still-here' } })
      return inventory
    },
  })
  const observationInventory = await fixture.inventory()
  observationInventory.rows.push({ id: 'restart-created-row', entryId: 'entry:restart-created-row', name: 'dsh-new-bundle', disabled: false, config: { injected: 'still-here' } })
  const recovered = await later.recover({
    runningHost: { pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-undo-restart', inventory: observationInventory },
  })
  assert.equal(recovered.ok, false, JSON.stringify(recovered))
  assert.equal(recovered.code, 'undo-verify-failed', JSON.stringify(recovered))
  assert.ok((recovered.verification?.mismatches ?? []).some((mismatch) => mismatch.code === 'row-still-present'), JSON.stringify(recovered.verification))
})
