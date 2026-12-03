import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { captureReplica } from '../../src/plan/replica.mjs'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs'
import { createSnapshotDocumentCodec } from '../../src/sync/documents.mjs'
import { createFileStateStore } from '../../src/sync/state.mjs'
import { SNAPSHOT_SCHEMA, captureSnapshot, itemFingerprint, projectSnapshot, snapshotEntries, snapshotFromEntries } from '../../src/snapshot/index.mjs'
import { packSnapshot } from '../../src/vault/snapshot.mjs'
import { createTransaction, makeFixture } from '../desktop/helpers.mjs'
import { DSH_VERSION, makeBackupService, makeCaptureProfile, makeSnapshot, PASSPHRASE } from '../backup/helpers.mjs'
import { createDesktopFacts, createMemoryCredentials } from './helpers.mjs'

const sealedPassphrase = 'temporary seal passphrase for the file import fixture'
const importedText = '# Instructions in the archive\n'

async function importFixture(t, fixtureOptions) {
  const fixture = await makeFixture(fixtureOptions)
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const stateDir = join(fixture.root, 'sync-state')
  const settings = createLocalSettings({ file: join(stateDir, 'settings.json') })
  await settings.load()
  await settings.update({ categories: { plugins: false, instructions: true, skills: false } })
  const credentials = createMemoryCredentials()
  const secrets = createSecretStore({ credentials })
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) }
  const localFile = join(fixture.agentsHome, 'AGENTS.md')
  const localOnlyFile = join(fixture.dshHome, 'AGENTS.md')
  const skillFile = join(fixture.agentsHome, 'skills', 'keep.md')
  await writeFile(localFile, '# Before import\n')
  await writeFile(localOnlyFile, '# Local-only instructions\n')
  await writeFile(fixture.credentialsPath, 'local private fixture\n')
  await mkdir(join(fixture.agentsHome, 'skills'))
  await writeFile(skillFile, '# Keep this skill\n')

  const ctx = { invocation: undefined, logger: { info() {}, warn() {}, error() {} } }
  async function openService({ defer = false, loseApplyReply = false, deferredReceiptShape = false, bootId = 'file-import-fixture', coordinator, captureLimits } = {}) {
    const transaction = await createTransaction(fixture, {
      bootId,
      scanProcesses: async () => [],
      ...(defer ? {} : { verifyNow: fixture.inventory }),
    })
    const desktopPort = buildDesktopPort({
      profileDir: fixture.profileDir,
      dshVersion: DSH_VERSION,
      captureSnapshot,
      projectSnapshot,
      transaction,
      capture: async () => {
        const inventory = await fixture.inventory()
        return { roots, dshHome: fixture.dshHome, agentsHome: fixture.agentsHome, inventory, pluginConfigs: inventory.rows, limits: captureLimits }
      },
      target: async () => {
        const { plugins, rows, bundleOrder, rowOrder } = await fixture.inventory()
        return { roots, installed: plugins, rows, bundleOrder, rowOrder }
      },
    })
    if (loseApplyReply) {
      const apply = desktopPort.apply
      desktopPort.apply = async request => {
        const result = await apply(request)
        assert.equal(result.status, 'committed', JSON.stringify(result))
        throw new Error('fixture dropped the committed Desktop reply')
      }
    }
    if (deferredReceiptShape) {
      const status = desktopPort.status
      desktopPort.status = async () => {
        const observed = await status()
        if (observed.lastCommitted?.proof?.verificationState !== 'verified') return observed
        const { proof, ...committed } = observed.lastCommitted
        const { rawBeforeDigest, ...receipt } = proof
        return { ...observed, lastCommitted: { ...committed, receipt } }
      }
    }
    return new DshSyncService(ctx, {
      settings, secrets, stateDir, desktopPort, desktop: createDesktopFacts(), dshVersion: DSH_VERSION,
      coordinator: coordinator ?? { available: false, reason: 'offline-fixture' },
      runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId, inventory: await fixture.inventory() }),
    })
  }

  async function archive({ filename = 'download.dshbackup', passphrase = PASSPHRASE, snapshot = makeSnapshot({ agentsText: importedText }), entries = snapshotEntries(snapshot) } = {}) {
    const path = join(fixture.root, filename)
    await writeFile(path, packSnapshot(entries, passphrase), { mode: 0o600 })
    return path
  }

  return { fixture, stateDir, settings, secrets, credentials, ctx, localFile, localOnlyFile, skillFile, openService, archive }
}

test('a standalone backup replaces the selected contents and can be undone after reopening the service', async (t) => {
  const { fixture, stateDir, settings, credentials, localFile, localOnlyFile, skillFile, openService } = await importFixture(t)
  const onlineState = await createFileStateStore({ directory: stateDir })
  await onlineState.write({ ...await onlineState.read(), deviceId: 'dev-before-import', vaultId: 'existing-vault', baseRevisionId: 'sha256:old-online-baseline' })
  const originalBaseline = await readFile(onlineState.file)
  const source = await makeCaptureProfile(t, 'complete-archive-source')
  await source.setAgents(importedText)
  await mkdir(join(source.agentsHome, 'skills'))
  await writeFile(join(source.agentsHome, 'skills', 'never-selected.md'), 'archive-only skill')
  const { service: backup } = await makeBackupService(t)
  const { path } = await backup.captureAndBackup(source.captureOptions)
  const service = await openService()
  const preview = await service.backupImportPreview({ path, passphrase: PASSPHRASE })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.equal(preview.status, 'ready')
  assert.deepEqual(preview.preview.categories, ['instruction'])
  assert.deepEqual(preview.summary, { added: 0, replaced: 1, removed: 1, skipped: 0 })
  assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
  assert.equal(JSON.stringify(preview).includes(fixture.root), false)
  assert.equal(JSON.stringify(preview).includes(importedText.trim()), false)
  const applied = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
  assert.equal(applied.status, 'applied', JSON.stringify(applied))
  assert.equal(typeof applied.undoTag, 'string')
  assert.equal(await readFile(localFile, 'utf8'), importedText)
  await assert.rejects(readFile(localOnlyFile), { code: 'ENOENT' })
  assert.equal(await readFile(skillFile, 'utf8'), '# Keep this skill\n')
  assert.equal(await readFile(fixture.credentialsPath, 'utf8'), 'local private fixture\n')
  assert.equal(settings.get().backupDirectory, '')
  assert.equal(credentials.records.size, 0, 'the one-time key is never saved')

  await writeFile(skillFile, '# A newer edit outside the import\n')
  await rm(path)
  const reopened = await openService()
  assert.equal((await reopened.backupStatus()).import.undoTag, applied.undoTag)
  const undone = await reopened.backupImportUndo({ undoTag: applied.undoTag })
  assert.equal(undone.status, 'undone', JSON.stringify(undone))
  assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
  assert.equal(await readFile(localOnlyFile, 'utf8'), '# Local-only instructions\n')
  assert.equal(await readFile(skillFile, 'utf8'), '# A newer edit outside the import\n')
  assert.deepEqual(await readFile(onlineState.file), originalBaseline)
})

test('import confirmation refuses a replaced archive even when its payload is identical', async (t) => {
  const { localFile, openService, archive } = await importFixture(t)
  const service = await openService()
  const path = await archive()
  const preview = await service.backupImportPreview({ path, passphrase: PASSPHRASE })
  await archive()
  const out = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
  assert.equal(out.status, 'stale-preview')
  assert.equal(out.code, 'import-file-changed')
  assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
})

test('import confirmation refuses local changes made after preview', async (t) => {
  const { localFile, openService, archive } = await importFixture(t)
  const service = await openService()
  const preview = await service.backupImportPreview({ path: await archive(), passphrase: PASSPHRASE })
  await writeFile(localFile, '# New local edit\n')
  const out = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
  assert.equal(out.status, 'stale-preview')
  assert.equal(out.code, 'local-changed-after-approval')
  assert.equal(await readFile(localFile, 'utf8'), '# New local edit\n')
})

test('import confirmation binds the device category selection', async (t) => {
  const { settings, localFile, openService, archive } = await importFixture(t)
  const service = await openService()
  const preview = await service.backupImportPreview({ path: await archive(), passphrase: PASSPHRASE })
  await settings.update({ categories: { instructions: false } })
  const out = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
  assert.equal(out.status, 'stale-preview')
  assert.equal(out.code, 'import-scope-changed')
  assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
})

test('a legacy seal uses the saved seal key and preserves absent items whose coverage is unknown', async (t) => {
  const { localFile, localOnlyFile, secrets, openService, archive } = await importFixture(t)
  await secrets.saveBackupPassphrase({ passphrase: PASSPHRASE })
  await secrets.savePassphrase({ passphrase: sealedPassphrase })
  const service = await openService()
  const path = await archive({ filename: 'download.seal', passphrase: sealedPassphrase })
  const wrong = await service.backupImportPreview({ path, passphrase: PASSPHRASE })
  assert.equal(wrong.code, 'WRONG_PASSPHRASE')
  assert.equal(wrong.confirmationTag ?? null, null)
  const preview = await service.backupImportPreview({ path })
  assert.equal(preview.ok, true)
  assert.equal(preview.preview.formatVersion, 1)
  assert.equal(preview.summary.removed, 0)
  const applied = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
  assert.equal(applied.status, 'applied', JSON.stringify(applied))
  assert.equal(await readFile(localFile, 'utf8'), importedText)
  assert.equal(await readFile(localOnlyFile, 'utf8'), '# Local-only instructions\n')
})

test('a legacy seal cannot disable an unreported local package through its bundle order', async (t) => {
  const { fixture, settings, openService, archive } = await importFixture(t, { patch: '[]\n' })
  await settings.update({ categories: { plugins: true, instructions: false } })
  const snapshot = makeSnapshot({ agentsText: null })
  const value = fixture.builtins
  snapshot.items.push({ key: 'order:bundles', kind: 'order', category: 'plugin', value, fingerprint: itemFingerprint('order', value) })
  snapshot.stats.itemCount = 1
  const service = await openService()
  const path = await archive({ filename: 'partial-order.seal', snapshot, passphrase: sealedPassphrase })
  const preview = await service.backupImportPreview({ path, passphrase: sealedPassphrase })
  assert.equal(preview.status, 'noop', JSON.stringify(preview))
  assert.equal(preview.confirmationTag ?? null, null)
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.deepEqual(manifest.dsh.profile.bundles, [...fixture.builtins, 'dsh-old-bundle'])
})

test('a sealed file with an unsupported replica version is refused by the shared decoder', async (t) => {
  const { localFile, openService, archive } = await importFixture(t)
  const service = await openService()
  const entries = snapshotEntries(makeSnapshot({ agentsText: importedText }))
  entries.push({ path: 'replica.json', data: Buffer.from(JSON.stringify({ formatVersion: 3, replica: {}, categories: ['instruction'] })), mode: 0o644 })
  const path = await archive({ filename: 'download.seal', passphrase: sealedPassphrase, entries })
  const out = await service.backupImportPreview({ path, passphrase: sealedPassphrase })
  assert.equal(out.code, 'MALFORMED_ARCHIVE')
  assert.deepEqual(out.issues, ['INVALID_REPLICA_MANIFEST'])
  assert.equal(out.confirmationTag ?? null, null)
  assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
})

test('a backup omission preserves the affected local item', async (t) => {
  const { localFile, localOnlyFile, openService, archive } = await importFixture(t)
  const service = await openService()
  const snapshot = makeSnapshot({ agentsText: importedText })
  snapshot.omissions.push({ category: 'instruction', scope: 'dsh-home', path: 'AGENTS.md', reason: 'broken-symlink' })
  snapshot.stats.omissionCount = 1
  const preview = await service.backupImportPreview({ path: await archive({ snapshot }), passphrase: PASSPHRASE })
  assert.equal(preview.status, 'ready')
  assert.deepEqual(preview.summary, { added: 0, replaced: 1, removed: 0, skipped: 1 })
  assert.equal((await service.backupImportApply({ confirmationTag: preview.confirmationTag })).status, 'applied')
  assert.equal(await readFile(localFile, 'utf8'), importedText)
  assert.equal(await readFile(localOnlyFile, 'utf8'), '# Local-only instructions\n')
})

test('v2 files can clear a declared empty category and preserve categories absent from the archive', async (t) => {
  for (const [extension, passphrase] of [['seal', sealedPassphrase], ['dshbackup', PASSPHRASE]]) {
    await t.test(extension, async (t) => {
      const { settings, localFile, localOnlyFile, skillFile, openService, archive } = await importFixture(t)
      await settings.update({ categories: { skills: true } })
      const snapshot = makeSnapshot({ agentsText: null })
      const categories = ['instruction']
      const replica = captureReplica({ items: snapshot.items, blobs: snapshot.blobs, deviceId: 'dev-fixture-archive', categories })
      const codec = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema: SNAPSHOT_SCHEMA })
      const entries = await codec.encode({ ...snapshot, categories, replica, readBlob: digest => snapshot.blobs.get(digest) })
      const service = await openService()
      const path = await archive({ filename: `download.${extension}`, passphrase, entries })
      const preview = await service.backupImportPreview({ path, passphrase })
      assert.equal(preview.status, 'ready', JSON.stringify(preview))
      assert.equal(preview.preview.formatVersion, 2)
      assert.deepEqual(preview.preview.categories, ['instruction'])
      assert.deepEqual(preview.summary, { added: 0, replaced: 0, removed: 2, skipped: 0 })
      const applied = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
      assert.equal(applied.status, 'applied', JSON.stringify(applied))
      await assert.rejects(readFile(localFile), { code: 'ENOENT' })
      await assert.rejects(readFile(localOnlyFile), { code: 'ENOENT' })
      assert.equal(await readFile(skillFile, 'utf8'), '# Keep this skill\n')
      assert.equal((await service.backupImportUndo({ undoTag: applied.undoTag })).status, 'undone')
    })
  }
})

test('an explicitly empty v2 plugin category clears the local managed package and restores it on undo', async (t) => {
  const { fixture, settings, openService, archive } = await importFixture(t, { patch: '[]\n' })
  await settings.update({ categories: { plugins: true, instructions: false } })
  const snapshot = makeSnapshot({ agentsText: null })
  const categories = ['plugin']
  const replica = captureReplica({ items: [], deviceId: 'dev-fixture-archive', categories })
  const codec = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema: SNAPSHOT_SCHEMA })
  const entries = await codec.encode({ ...snapshot, categories, replica })
  const service = await openService()
  const path = await archive({ filename: 'empty-plugin.seal', passphrase: sealedPassphrase, entries })
  const preview = await service.backupImportPreview({ path, passphrase: sealedPassphrase })
  assert.equal(preview.status, 'ready', JSON.stringify(preview))
  const applied = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
  assert.equal(applied.status, 'applied', JSON.stringify(applied))
  const dependencies = async () => JSON.parse(await fixture.file('package.json')).dependencies
  assert.equal((await dependencies())['dsh-old-bundle'], undefined)
  const undone = await service.backupImportUndo({ undoTag: applied.undoTag })
  assert.equal(undone.status, 'undone', JSON.stringify(undone))
  assert.equal((await dependencies())['dsh-old-bundle'], '1.0.0')
})

test('an unreadable archive skill marker cannot delete the rest of that local skill', async (t) => {
  const { fixture, settings, openService, archive } = await importFixture(t)
  await settings.update({ categories: { skills: true } })
  const directory = join(fixture.agentsHome, 'skills', 'tool')
  await mkdir(directory)
  await writeFile(join(directory, 'SKILL.md'), '---\nname: tool\ndescription: fixture\n---\n')
  await writeFile(join(directory, 'script.sh'), '# keep local skill bytes\n')
  const snapshot = makeSnapshot({ agentsText: importedText, skills: [{ path: 'keep.md', text: '# Keep this skill\n' }] })
  snapshot.omissions.push({ category: 'skill', scope: 'agents-home', path: 'tool/SKILL.md', reason: 'marker-unreadable' })
  const categories = ['instruction', 'skill']
  const replica = captureReplica({ ...snapshot, deviceId: 'dev-fixture-archive', categories })
  const codec = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema: SNAPSHOT_SCHEMA })
  const entries = await codec.encode({ ...snapshot, replica, categories })
  const service = await openService()
  const preview = await service.backupImportPreview({ path: await archive({ entries }), passphrase: PASSPHRASE })
  assert.equal(preview.status, 'ready', JSON.stringify(preview))
  assert.deepEqual(preview.summary, { added: 0, replaced: 1, removed: 1, skipped: 2 })
  assert.equal((await service.backupImportApply({ confirmationTag: preview.confirmationTag })).status, 'applied')
  assert.equal(await readFile(join(directory, 'script.sh'), 'utf8'), '# keep local skill bytes\n')
})

test('a single archive must match the exact Desktop version before confirmation', async (t) => {
  const { localFile, openService, archive } = await importFixture(t)
  const service = await openService()
  const path = await archive({ snapshot: makeSnapshot({ dshVersion: '0.2.2-rc.4' }) })
  const out = await service.backupImportPreview({ path, passphrase: PASSPHRASE })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'DSH_VERSION_MISMATCH')
  assert.equal(out.confirmationTag ?? null, null)
  assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
})

test('an oversized archive is refused before buffering', async (t) => {
  const { openService, archive } = await importFixture(t)
  const service = await openService()
  const path = await archive()
  await truncate(path, 536_870_982)
  await assert.rejects(service.backupImportPreview({ path, passphrase: PASSPHRASE }), { code: 'DSHSYNC_BACKUP_IMPORT_TOO_LARGE' })
})

test('undo preserves newer edits in an affected item', async (t) => {
  const { localFile, openService, archive } = await importFixture(t)
  const service = await openService()
  const preview = await service.backupImportPreview({ path: await archive(), passphrase: PASSPHRASE })
  const applied = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
  await writeFile(localFile, '# Edited after import\n')
  const out = await service.backupImportUndo({ undoTag: applied.undoTag })
  assert.equal(out.status, 'blocked')
  assert.equal(out.code, 'newer-local-edits')
  assert.equal(await readFile(localFile, 'utf8'), '# Edited after import\n')
})

test('pending offline import is recovered through the owner service after a restart without the source file', async (t) => {
  const { localFile, openService, archive } = await importFixture(t)
  const service = await openService({ defer: true })
  const path = await archive()
  const preview = await service.backupImportPreview({ path, passphrase: PASSPHRASE })
  const pending = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
  assert.equal(pending.status, 'pending', JSON.stringify(pending))
  assert.equal(pending.transaction.restartRequired, true)
  assert.equal(pending.undoTag ?? null, null)
  await rm(path)
  const reopened = await openService({
    bootId: 'file-import-restarted-fixture',
    coordinator: { available: true, coordinator: {
      apply() { assert.fail('an online apply cannot supersede the local transaction') },
      automaticTick() { assert.fail('an online tick cannot supersede the local transaction') },
      recover() { assert.fail('file recovery must go through the bound Desktop transaction') },
    } },
  })
  assert.equal((await reopened.backupStatus()).import.transaction.restartRequired, true)
  assert.equal((await reopened.pollScheduled()).code, 'file-import-pending')
  assert.equal((await reopened.apply({ revision: 'stale-online-revision' })).code, 'file-import-pending')
  const restored = await reopened.recover()
  assert.equal(restored.status, 'applied', JSON.stringify(restored))
  assert.equal(await readFile(localFile, 'utf8'), importedText)
  const { undoTag } = (await reopened.backupStatus()).import
  assert.equal(typeof undoTag, 'string')
  assert.equal((await reopened.backupImportUndo({ undoTag })).status, 'undone')
  assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
})

test('an import with a lost commit reply settles through the bound Desktop proof', async (t) => {
  for (const deferredReceiptShape of [false, true]) {
    await t.test(deferredReceiptShape ? 'deferred receipt shape' : 'ordinary commit proof', async (t) => {
      const { localFile, openService, archive } = await importFixture(t)
      const service = await openService({ loseApplyReply: true })
      const path = await archive()
      const preview = await service.backupImportPreview({ path, passphrase: PASSPHRASE })
      const unknown = await service.backupImportApply({ confirmationTag: preview.confirmationTag })
      assert.equal(unknown.status, 'unknown')
      assert.equal(await readFile(localFile, 'utf8'), importedText)
      await rm(path)
      const reopened = await openService({ deferredReceiptShape })
      const recovered = await reopened.recover()
      assert.equal(recovered.status, 'applied', JSON.stringify(recovered))
      const { undoTag } = (await reopened.backupStatus()).import
      assert.equal((await reopened.backupImportUndo({ undoTag })).status, 'undone')
      assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
    })
  }
})

test('file import endpoints require the Desktop owner before any path is read', async (t) => {
  const { ctx, openService } = await importFixture(t)
  const service = await openService()
  ctx.invocation = { peer: { principal: { kind: 'guest' } } }
  for (const method of ['backupImportPreview', 'backupImportApply', 'backupImportUndo']) {
    await assert.rejects(service[method]({}), { code: 'dshsync/owner-only' })
  }
})

const fileBudgetCases = [
  ['too-many-files', { maxFiles: 1 }],
  ['total-too-large', { maxTotalBytes: 80 }],
  ['omissions-truncated', { maxFiles: 1, maxOmissions: 1 }],
]

test('a .dshbackup with a truncated file scan preserves unscanned roots and categories', async t => {
  for (const [reason, limits] of [...fileBudgetCases, ['work-limit', { maxVisitedEntries: 2 }]]) {
    await t.test(reason, async t => {
      const { fixture, settings, localFile, localOnlyFile, skillFile, openService } = await importFixture(t)
      await settings.update({ categories: { skills: true } })
      const dshSkillRoot = join(fixture.dshHome, 'skills')
      const trigger = join(dshSkillRoot, 'a-budget.md')
      const later = join(dshSkillRoot, 'z-unscanned.md')
      const skipped = new Map([
        [trigger, '# Local triggering skill\n'], [later, '# Local skill after the trigger\n'],
        [localFile, '# Before import\n'], [skillFile, '# Keep this skill\n'],
      ])
      await mkdir(dshSkillRoot)
      await writeFile(trigger, skipped.get(trigger))
      await writeFile(later, skipped.get(later))

      const source = await makeCaptureProfile(t, 'bounded-archive-source')
      const sourceSkills = join(source.dshHome, 'skills')
      const archivedText = '# Verified archive instruction\n'
      await mkdir(sourceSkills)
      await writeFile(join(source.dshHome, 'AGENTS.md'), archivedText)
      await writeFile(join(sourceSkills, 'a-budget.md'), 'archive trigger\n'.repeat(10))
      await writeFile(join(sourceSkills, 'z-unscanned.md'), '# Later archive skill\n')
      await writeFile(join(sourceSkills, 'zz-unscanned.md'), '# Unvisited archive skill\n')
      const { service: backups } = await makeBackupService(t)
      const saved = await backups.captureAndBackup({ ...source.captureOptions, limits })
      assert.equal(saved.fileCount, 1)
      assert.match(saved.path, /\.dshbackup$/u)

      const service = await openService()
      const preview = await service.backupImportPreview({ path: saved.path, passphrase: PASSPHRASE })
      assert.equal(preview.status, 'ready', JSON.stringify(preview))
      assert.deepEqual(preview.summary, { added: 0, replaced: 1, removed: 0, skipped: 4 })
      assert.equal((await service.backupImportApply({ confirmationTag: preview.confirmationTag })).status, 'applied')
      assert.equal(await readFile(localOnlyFile, 'utf8'), archivedText)
      for (const [path, bytes] of skipped) assert.equal(await readFile(path, 'utf8'), bytes)
    })
  }
})

test('a locally truncated capture preserves unverified targets while restoring observed files', async t => {
  for (const [reason, limits] of fileBudgetCases) {
    await t.test(reason, async t => {
      const { fixture, settings, localFile, localOnlyFile, skillFile, openService, archive } = await importFixture(t)
      await settings.update({ categories: { skills: true } })
      const dshSkillRoot = join(fixture.dshHome, 'skills')
      await mkdir(dshSkillRoot)
      await writeFile(join(dshSkillRoot, 'a-budget.md'), 'large local trigger\n'.repeat(10))
      const archivedText = '# Restore verified\n'
      const source = await makeCaptureProfile(t, 'unbounded-archive-source')
      await source.setAgents(importedText)
      await writeFile(join(source.dshHome, 'AGENTS.md'), archivedText)
      await mkdir(join(source.agentsHome, 'skills'))
      await writeFile(join(source.agentsHome, 'skills', 'keep.md'), '# Unverified replacement\n')
      const snapshot = await captureSnapshot({ ...source.captureOptions, dshVersion: DSH_VERSION })

      const service = await openService({ captureLimits: limits })
      const preview = await service.backupImportPreview({ path: await archive({ snapshot }), passphrase: PASSPHRASE })
      assert.deepEqual(preview.summary, { added: 0, replaced: 1, removed: 0, skipped: 2 })
      assert.equal(preview.status, 'ready', JSON.stringify(preview))
      assert.equal((await service.backupImportApply({ confirmationTag: preview.confirmationTag })).status, 'applied')
      assert.equal(await readFile(localOnlyFile, 'utf8'), archivedText)
      assert.equal(await readFile(localFile, 'utf8'), '# Before import\n')
      assert.equal(await readFile(skillFile, 'utf8'), '# Keep this skill\n')
    })
  }
})

test('a historical v1 archive with unknown scan coverage preserves local-only items under either filename', async t => {
  for (const extension of ['dshbackup', 'seal']) {
    await t.test(extension, async t => {
      const { settings, localFile, localOnlyFile, skillFile, openService, archive } = await importFixture(t)
      await settings.update({ categories: { skills: true } })
      const file = await archive({ filename: `legacy.${extension}` })
      const service = await openService()
      const preview = await service.backupImportPreview({ path: file, passphrase: PASSPHRASE })
      assert.equal(preview.status, 'ready', JSON.stringify(preview))
      assert.equal(preview.preview.formatVersion, 1)
      assert.deepEqual(preview.summary, { added: 0, replaced: 1, removed: 0, skipped: 2 })
      assert.equal((await service.backupImportApply({ confirmationTag: preview.confirmationTag })).status, 'applied')
      assert.equal(await readFile(localFile, 'utf8'), importedText)
      assert.equal(await readFile(localOnlyFile, 'utf8'), '# Local-only instructions\n')
      assert.equal(await readFile(skillFile, 'utf8'), '# Keep this skill\n')
    })
  }
})

test('a downloaded v2 seal with a work limit restores observed files and retains unknown ones', async t => {
  const { settings, localFile, localOnlyFile, skillFile, openService, archive } = await importFixture(t)
  await settings.update({ categories: { skills: true } })
  const snapshot = makeSnapshot({ agentsText: importedText })
  const categories = ['instruction', 'skill']
  const replica = captureReplica({ ...snapshot, categories, deviceId: 'dev-fixture-archive' })
  const codec = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries, schema: SNAPSHOT_SCHEMA })
  const entries = await codec.encode({
    ...snapshot, replica, categories,
    publication: { vaultId: 'fixture-vault', deviceId: 'dev-fixture-archive', parentRevision: null },
    omissions: [{ category: 'skill', scope: 'dsh-home', path: 'private-directory-fixture', reason: 'work-limit' }],
  })
  const service = await openService()
  const path = await archive({ filename: 'dshsync.seal', passphrase: sealedPassphrase, entries })
  const preview = await service.backupImportPreview({ path, passphrase: sealedPassphrase })
  assert.equal(preview.status, 'ready', JSON.stringify(preview))
  assert.deepEqual(preview.summary, { added: 0, replaced: 1, removed: 0, skipped: 2 })
  assert.equal((await service.backupImportApply({ confirmationTag: preview.confirmationTag })).status, 'applied')
  assert.equal(await readFile(localFile, 'utf8'), importedText)
  assert.equal(await readFile(localOnlyFile, 'utf8'), '# Local-only instructions\n')
  assert.equal(await readFile(skillFile, 'utf8'), '# Keep this skill\n')
})
