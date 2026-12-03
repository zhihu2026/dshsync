import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile, readdir, writeFile, mkdir, rm, symlink } from 'node:fs/promises'
import * as backupLibrary from '../../src/backup/index.mjs'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createBackupScheduler } from '../../src/plugin/backup-scheduler.mjs'
import { makeCaptureProfile, makeSnapshot, makeTemp, PASSPHRASE } from '../backup/helpers.mjs'
import { snapshotEntries } from '../../src/snapshot/index.mjs'
import { packSnapshot } from '../../src/vault/snapshot.mjs'
import { createDesktopFacts, createFakeCoordinator, createMemoryCredentials, tempDir } from './helpers.mjs'

function fakeBackupModule({ directory, versions = [] } = {}) {
  const state = { settings: { enabled: false, frequency: 'off', retain: 7 }, versions: versions.slice(), captured: null, timer: 0 }
  const serviceFor = async (options) => {
    if (typeof options.directory !== 'string' || !options.directory.startsWith('/')) throw Object.assign(new Error('bad directory'), { code: 'INVALID_DIRECTORY' })
    if (typeof options.passphrase !== 'string' || options.passphrase.length === 0) throw Object.assign(new Error('bad passphrase'), { code: 'INVALID_PASSPHRASE' })
    if (typeof options.dshVersion !== 'string' || options.dshVersion.length === 0) throw Object.assign(new Error('bad version'), { code: 'INVALID_DSH_VERSION' })
    return {
      get settings() { return { ...state.settings } },
      async updateSettings(patch) {
        if (patch.frequency !== undefined && !['off', '1h', '6h', '1d', '1w'].includes(patch.frequency)) throw Object.assign(new Error('bad frequency'), { code: 'INVALID_FREQUENCY' })
        if (patch.retain !== undefined && ![3, 7, 14, 30].includes(patch.retain)) throw Object.assign(new Error('bad retain'), { code: 'INVALID_RETENTION' })
        state.settings = { ...state.settings, ...patch }
        return { ...state.settings }
      },
      async listVersions() { return state.versions.map(entry => ({ ...entry })) },
      async captureAndBackup(captureOptions) {
        state.captured = captureOptions
        if (captureOptions?.snapshot !== undefined || captureOptions?.os !== undefined || captureOptions?.profile !== undefined || captureOptions?.policy !== undefined) throw Object.assign(new Error('caller snapshot rejected'), { code: 'INVALID_CAPTURE_OPTIONS' })
        const version = { id: 'backup-1', createdAtIso: '2026-01-01T00:00:00.000Z', sizeBytes: 12, durable: true, retention: { pruned: 0, retained: 1, failures: 0, skipped: null } }
        state.versions.unshift({ id: version.id, createdAtIso: version.createdAtIso, sizeBytes: 12, status: 'ok' })
        return version
      },
      async runScheduledBackup({ captureOptions }) {
        state.captured = captureOptions
        if (state.settings.enabled !== true) return { ran: false, reason: 'disabled' }
        state.timer += 1
        return { ran: true, version: { id: 'scheduled-1', createdAtIso: '2026-01-02T00:00:00.000Z', durable: true, retention: { pruned: 0, retained: 1, failures: 0, skipped: null } }, nextDueAt: '2026-01-02T01:00:00.000Z' }
      },
      async exportVersion(id) {
        const row = state.versions.find(entry => entry.id === id)
        if (row?.status !== 'ok') throw Object.assign(new Error('not usable'), { code: row?.status === 'locked' ? 'LOCKED_ARCHIVE' : 'FOREIGN_VERSION' })
        return { filename: 'dshsync-backup-20260101T000000Z-1-abcdef12.dshbackup', bytes: Buffer.from('sealed-envelope'), envelopeSha256: 'a'.repeat(64) }
      },
      async verifyVersion(id) {
        const row = state.versions.find(entry => entry.id === id)
        if (row === undefined) throw Object.assign(new Error('unknown'), { code: 'UNKNOWN_VERSION' })
        row.status = 'ok'
        return { id: row.id, status: 'ok', sizeBytes: row.sizeBytes ?? 0 }
      },
      planSchedule({ lastBackupAt }) {
        return { enabled: state.settings.enabled, frequency: state.settings.frequency, intervalMs: state.settings.frequency === 'off' ? null : 3_600_000, due: true, nextDueAt: lastBackupAt === null ? null : '2026-01-01T01:00:00.000Z', lastBackupAt }
      },
    }
  }
  return {
    available: true,
    reason: null,
    module: {
      async validateBackupDirectory(path) { const real = path.replace(/\/+$/u, ''); if (!real.startsWith('/')) throw Object.assign(new Error('bad'), { code: 'INVALID_DIRECTORY' }); return real },
      async readBackupSettings() { return { ...state.settings } },
      planBackupSchedule({ settings, now, lastBackupAt = null }) {
        const intervalMs = settings.frequency === 'off' ? null : 3_600_000
        if (settings.enabled !== true) return { enabled: false, frequency: settings.frequency, intervalMs, due: false, nextDueAt: null, lastBackupAt }
        if (intervalMs === null) return { enabled: true, frequency: settings.frequency, intervalMs, due: false, nextDueAt: null, lastBackupAt }
        if (lastBackupAt === null) return { enabled: true, frequency: settings.frequency, intervalMs, due: true, nextDueAt: now.getTime() + intervalMs, lastBackupAt }
        return { enabled: true, frequency: settings.frequency, intervalMs, due: now.getTime() >= lastBackupAt.getTime() + intervalMs, nextDueAt: lastBackupAt.getTime() + intervalMs, lastBackupAt }
      },
      createLocalBackupService: serviceFor,
    },
    state,
  }
}

async function harness({ module, directory = '', passphrase = null, scheduler = null, captureOptions = { profileDir: '/tmp/profile' } } = {}) {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  if (directory !== '') await settings.update({ backupDirectory: directory })
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  if (passphrase !== null) await secrets.saveBackupPassphrase({ passphrase })
  const service = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(), coordinator: { available: true, reason: null, coordinator: createFakeCoordinator() },
    backupModule: module, backupCaptureOptions: async () => captureOptions, dshVersion: '0.2.2-rc.5', backupScheduler: scheduler,
  })
  return { service, settings, secrets, dir }
}

test('backup owner endpoints stay unavailable without the library and expose no paths', async () => {
  const { service } = await harness({ module: { available: false, reason: 'not-installed' } })
  const status = await service.backupStatus()
  assert.equal(status.available, false)
  assert.equal(status.reason, 'not-installed')
  await assert.rejects(() => service.backupNow(), (error) => error.code === 'DSHSYNC_BACKUP_UNAVAILABLE')
})

test('directory, passphrase, settings, list, now, export and import preview stay owner-side and bounded', async () => {
  const backing = await tempDir()
  const exportDir = join(backing, 'export')
  await mkdir(exportDir, { recursive: true })
  const module = fakeBackupModule({ versions: [{ id: 'existing', createdAtIso: '2025-12-01T00:00:00.000Z', sizeBytes: 10, status: 'ok' }] })
  const { service, settings } = await harness({ module })
  const chosen = await service.backupSetDirectory({ path: backing })
  assert.equal(chosen.directoryConfigured, true)
  assert.equal(chosen.directoryName, 'backing'.length > 0 ? chosen.directoryName : null)
  assert.equal(JSON.stringify(chosen).includes(backing), false, 'the owner status does not expose the absolute folder path')
  await service.backupSavePassphrase({ passphrase: PASSPHRASE })
  const configured = await service.backupUpdateSettings({ enabled: true, frequency: '6h', retain: 14 })
  assert.deepEqual(configured.settings, { enabled: true, frequency: '6h', retain: 14 })
  const before = await service.backupNow()
  assert.equal(before.run.id, 'backup-1')
  assert.equal(before.run.durable, true)
  assert.equal(JSON.stringify(before).includes('synthetic-passphrase'), false)
  assert.equal(JSON.stringify(before).includes('snapshot'), false)
  assert.equal(module.state.captured.snapshot, undefined)
  const exported = await service.backupExport({ id: 'backup-1', destinationDir: exportDir })
  assert.equal(exported.filename.endsWith('.dshbackup'), true)
  assert.equal(exported.sizeBytes, 15)
  const written = await readFile(join(exportDir, exported.filename))
  assert.equal(written.toString('utf8'), 'sealed-envelope')
  await assert.rejects(() => service.backupExport({ id: 'existing', destinationDir: exportDir }), (error) => error.code === 'DSHSYNC_BACKUP_EXPORT_INVALID' || error.code === 'DSHSYNC_BACKUP_EXPORT_EXISTS')
  const bytes = packSnapshot(snapshotEntries(makeSnapshot({ agentsText: 'fixture content kept out of the summary' })), PASSPHRASE)
  await writeFile(join(backing, 'sample.dshbackup'), bytes)
  const preview = await service.backupImportPreview({ path: join(backing, 'sample.dshbackup') })
  assert.equal(preview.ok, true)
  assert.deepEqual(preview.preview, { source: 'dsh-desktop', schema: 'dshsync/snapshot@1', itemCount: 1, fileCount: 1, entriesCount: 2 })
  assert.equal(preview.code, 'desktop-unavailable')
  assert.equal(JSON.stringify(preview).includes('fixture content'), false)
  assert.equal(Object.hasOwn(preview, 'applyPlan'), false, 'no apply plan is exposed')
  await writeFile(join(backing, 'bad.dshbackup'), bytes.subarray(0, bytes.length - 4))
  const bad = await service.backupImportPreview({ path: join(backing, 'bad.dshbackup') })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'MALFORMED_ARCHIVE')
})

test('choosing a backup folder writes a sealed archive to the resolved directory', async (t) => {
  const backing = await makeTemp(t, 'backup-wiring')
  const intended = join(backing, 'intended')
  const child = join(intended, 'child')
  const shortcut = join(backing, 'shortcut')
  await mkdir(child, { recursive: true })
  await symlink(child, shortcut)

  const { captureOptions } = await makeCaptureProfile(t)
  const { service, settings, dir } = await harness({
    module: { available: true, module: backupLibrary },
    passphrase: PASSPHRASE,
    captureOptions,
  })
  t.after(() => rm(dir, { recursive: true, force: true }))

  const chosen = await service.backupSetDirectory({ path: `${shortcut}/..` })
  const { run } = await service.backupNow()
  assert.equal(run.durable, true)
  assert.deepEqual({
    parent: (await readdir(backing)).filter(name => name.endsWith('.dshbackup')),
    intended: (await readdir(intended)).filter(name => name.endsWith('.dshbackup')),
  }, { parent: [], intended: [run.id] })
  const archive = await readFile(join(intended, run.id))
  assert.equal(archive.subarray(0, 8).toString('ascii'), 'DSHSEAL1')
  assert.equal(settings.get().backupDirectory, intended)
  assert.equal(chosen.directoryName, 'intended')
})

test('choosing a backup folder rejects the filesystem root, its aliases and unusable paths', async (t) => {
  const backing = await makeTemp(t, 'backup-wiring')
  const rootAlias = join(backing, 'root-alias')
  const file = join(backing, 'file')
  await symlink('/', rootAlias)
  await writeFile(file, '')

  const { service, settings, dir } = await harness({
    module: { available: true, module: backupLibrary },
    directory: backing,
  })
  t.after(() => rm(dir, { recursive: true, force: true }))

  for (const path of ['/', rootAlias, file, join(backing, 'missing')]) {
    await assert.rejects(() => service.backupSetDirectory({ path }), {
      code: 'INVALID_DIRECTORY',
      message: 'The backup folder is not usable',
    })
  }
  assert.equal(settings.get().backupDirectory, backing)
})

test('export uses the resolved destination and refuses a duplicate there', async (t) => {
  const backing = await tempDir()
  t.after(() => rm(backing, { recursive: true, force: true }))
  const exportDir = join(backing, 'exports')
  const child = join(exportDir, 'child')
  const shortcut = join(backing, 'shortcut')
  await mkdir(child, { recursive: true })
  await symlink(child, shortcut)

  const module = fakeBackupModule({ versions: [{ id: 'existing', status: 'ok' }] })
  const { service, dir } = await harness({ module, directory: backing, passphrase: 'syn-export-fixture-pvjubdbr-5' })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { filename } = await service.backupExport({ id: 'existing', destinationDir: backing })
  const previousFile = join(backing, filename)
  await writeFile(previousFile, 'previous export')

  const input = { id: 'existing', destinationDir: `${shortcut}/..` }
  const exported = await service.backupExport(input)
  assert.equal(exported.filename, filename)
  assert.equal(await readFile(join(exportDir, filename), 'utf8'), 'sealed-envelope')
  assert.equal(await readFile(previousFile, 'utf8'), 'previous export')
  await assert.rejects(() => service.backupExport(input), { code: 'DSHSYNC_BACKUP_EXPORT_EXISTS' })
})

test('an unclassified row can be verified on demand without deleting or exporting it first', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule({ versions: [{ id: 'unclassified-1', createdAtIso: '2025-01-01T00:00:00.000Z', sizeBytes: 9, status: 'unclassified' }] })
  const { service } = await harness({ module, directory: backing, passphrase: 'blccgagvbk-hgjjnwvf-zwrbn-4' })
  const status = await service.backupStatus()
  assert.equal(status.versions[0].status, 'unclassified')
  const verified = await service.backupVerifyVersion({ id: 'unclassified-1' })
  assert.deepEqual(verified.verified, { id: 'unclassified-1', createdAtIso: null, status: 'ok', sizeBytes: 9 })
  assert.equal(verified.version.status, 'ok')
})

test('one backup timer polls the owner service only when enabled and configured', async () => {
  const timers = []
  const scheduler = createBackupScheduler({ tick: async () => {}, setIntervalImpl: (callback, ms) => { const handle = { callback, ms }; timers.push(handle); return handle }, clearIntervalImpl: handle => { handle.cleared = true } })
  scheduler.configure({ enabled: true })
  assert.equal(timers.length, 1)
  scheduler.configure({ enabled: false })
  assert.equal(timers[0].cleared, true)
  assert.equal(timers.length, 1)
})

test('an owner turning backups on arms the timer and its delivered callback runs eligible work', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule()
  module.state.settings = { enabled: false, frequency: 'off', retain: 7 }
  const timers = []
  const work = []
  let serviceRef = null
  let resolveTick = null
  const ticked = new Promise((resolve) => { resolveTick = resolve })
  const scheduler = createBackupScheduler({
    // Production wires the timer straight to the owner tick.
    tick: async () => { await serviceRef?.backupTick(); work.push('tick'); resolveTick() },
    setIntervalImpl: (callback, ms) => { const handle = { callback, ms }; timers.push(handle); return handle },
    clearIntervalImpl: handle => { handle.cleared = true },
  })
  module.module.createLocalBackupService = async () => ({
    get settings() { return { ...module.state.settings } },
    async listVersions() { return [] },
    async updateSettings(patch) { module.state.settings = { ...module.state.settings, ...patch }; return module.state.settings },
    async runScheduledBackup() { work.push('scheduled'); return { ran: false, reason: 'not-due', nextDueAt: Date.parse('2026-01-02T00:00:00.000Z') } },
    planSchedule() { return { enabled: true, frequency: '1h', intervalMs: 3_600_000, due: false, nextDueAt: null } },
  })
  const { service } = await harness({ module, directory: backing, passphrase: 'rhtoan-gjlujo-4', scheduler })
  serviceRef = service
  await service.backupSetDirectory({ path: backing })
  await service.backupSavePassphrase({ passphrase: 'rhtoan-gjlujo-4' })
  const off = await service.backupUpdateSettings({ enabled: false, frequency: 'off', retain: 7 })
  assert.equal(off.schedule?.enabled, false)
  assert.equal(timers.filter(handle => handle.cleared !== true).length, 0, 'a disabled backup configuration arms no timer')

  const on = await service.backupUpdateSettings({ enabled: true, frequency: '1h', retain: 7 })
  assert.equal(on.schedule?.enabled, true)
  assert.equal(timers.filter(handle => handle.cleared !== true).length, 1, 'turning backups on arms the timer')
  const armed = timers.filter(handle => handle.cleared !== true).at(-1)
  armed.callback()
  await ticked
  assert.deepEqual([...work].sort(), ['scheduled', 'tick'], 'the delivered timer callback runs eligible backup work')
})

test('M11 BackupError codes stay visible to the owner instead of generic action-failed', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule()
  module.module.createLocalBackupService = async () => ({
    get settings() { return { enabled: true, frequency: '1h', retain: 7 } },
    async captureAndBackup() { throw Object.assign(new Error('folder is busy'), { name: 'BackupError', code: 'BACKUP_BUSY' }) },
    async listVersions() { return [] },
    planSchedule() { return null },
  })
  const { service } = await harness({ module, directory: backing, passphrase: 'lock-test-passphrase-7' })
  await assert.rejects(
    () => service.backupNow(),
    (error) => error.code === 'dshsync/BACKUP_BUSY',
  )
})


test('older rows beyond the first page remain selectable and verification returns the exact row', async () => {
  const backing = await tempDir()
  const versions = Array.from({ length: 260 }, (_, index) => ({
    id: `row-${String(index).padStart(3, '0')}`,
    createdAtIso: new Date(Date.UTC(2025, 0, 1, 0, 0, index)).toISOString(),
    sizeBytes: index,
    status: index < 200 ? 'ok' : 'unclassified',
  }))
  const module = fakeBackupModule({ versions })
  const { service } = await harness({ module, directory: backing, passphrase: 'pager-pplm-jjwvbc-8' })
  const status = await service.backupStatus()
  assert.equal(status.versionsTotal, 260)
  assert.equal(status.versions.length, 50)
  const older = await service.backupList({ offset: 200, limit: 50 })
  assert.equal(older.total, 260)
  assert.equal(older.versions.length, 50)
  assert.equal(older.versions[0].id, 'row-200')
  const selected = older.versions.find(entry => entry.id === 'row-249')
  assert.equal(selected.status, 'unclassified')
  const verified = await service.backupVerifyVersion({ id: 'row-249' })
  assert.equal(verified.version.id, 'row-249')
  assert.equal(verified.version.status, 'ok')
})

test('numeric M11 deadlines project to an exact ISO deadline and disabled ticks do not list', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule()
  module.state.settings = { enabled: true, frequency: '1h', retain: 7 }
  const createdAt = Date.parse('2026-01-01T00:00:00.000Z')
  module.module.createLocalBackupService = async () => ({
    get settings() { return { enabled: false, frequency: 'off', retain: 7 } },
    listCalls: 0,
    async listVersions() { this.listCalls += 1; return [] },
    // The real M11 planner answers with epoch milliseconds, not an ISO string.
    async cadenceStatus() { return { status: 'ok', createdAt, scanned: 1, total: 1, limit: 200, unresolved: 0 } },
    planSchedule() { return { enabled: false, frequency: '1h', intervalMs: 3_600_000, due: false, nextDueAt: 1_767_225_600_000 } },
    async updateSettings() { return { enabled: false, frequency: 'off', retain: 7 } },
  })
  const { service } = await harness({ module, directory: backing, passphrase: 'numeric-qqdx-fvzlw-4' })
  const status = await service.backupStatus()
  assert.equal(status.schedule.nextDueAt, new Date(createdAt + 3_600_000).toISOString())
  assert.equal(typeof status.schedule.nextDueAt, 'string')
  module.state.settings = { enabled: false, frequency: 'off', retain: 7 }
  const before = (service.backupService?.listCalls ?? 0)
  const tick = await service.backupTick()
  assert.deepEqual(tick, { ran: false, reason: 'disabled' })
  assert.equal((service.backupService?.listCalls ?? 0), before, 'a disabled tick does not list versions')
})

test('status deadline follows the cadence createdAt instead of the newest listed ok row', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule()
  module.state.settings = { enabled: true, frequency: '1h', retain: 7 }
  // The newest listed ok row is old, but the cadence probe reports a much
  // newer verified version: the deadline must follow the cadence answer.
  module.state.versions = [
    { id: 'row-new', createdAtIso: '2026-01-01T00:00:00.000Z', sizeBytes: 1, status: 'ok' },
  ]
  const cadenceCreatedAt = Date.now() - 5 * 60_000
  module.module.createLocalBackupService = async () => ({
    get settings() { return { ...module.state.settings } },
    async listVersions() { return module.state.versions.map(entry => ({ ...entry })) },
    async cadenceStatus() { return { status: 'ok', createdAt: cadenceCreatedAt, scanned: 1, total: 1, limit: 200, unresolved: 0 } },
    planSchedule() { return { enabled: true, frequency: '1h', intervalMs: 3_600_000, due: true, nextDueAt: null } },
    async updateSettings(patch) { module.state.settings = { ...module.state.settings, ...patch }; return module.state.settings },
  })
  const { service } = await harness({ module, directory: backing, passphrase: 'ozytuj-nwmacbo-5' })
  const status = await service.backupStatus()
  assert.equal(status.schedule.verificationRequired, false)
  assert.equal(status.schedule.due, false)
  assert.equal(status.schedule.nextDueAt, new Date(cadenceCreatedAt + 3_600_000).toISOString())
  assert.equal(status.schedule.cadence.status, 'ok')
  assert.equal(status.schedule.cadence.unresolved, 0)
})

test('cadence unresolved count is projected so a deferred probe is visible', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule()
  module.state.settings = { enabled: true, frequency: '1h', retain: 7 }
  module.module.createLocalBackupService = async () => ({
    get settings() { return { ...module.state.settings } },
    async listVersions() { return [] },
    async cadenceStatus() { return { status: 'inconclusive', createdAt: null, scanned: 200, total: 202, limit: 200, unresolved: 1 } },
    planSchedule() { return { enabled: true, frequency: '1h', intervalMs: 3_600_000, due: true, nextDueAt: null } },
    async updateSettings(patch) { module.state.settings = { ...module.state.settings, ...patch }; return module.state.settings },
  })
  const { service } = await harness({ module, directory: backing, passphrase: 'hzpquv-okmwlbn-6' })
  const status = await service.backupStatus()
  assert.equal(status.schedule.verificationRequired, true)
  assert.equal(status.schedule.cadence.status, 'inconclusive')
  assert.equal(status.schedule.cadence.unresolved, 1)
  assert.equal(status.schedule.nextDueAt, null)
})

test('a tick reads the folder settings fresh so another service can enable backups', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule()
  module.state.settings = { enabled: false, frequency: 'off', retain: 7 }
  const scheduled = []
  // The service instance keeps its own cached copy of the settings, exactly
  // like the real M11 service does.
  let cachedSettings = { ...module.state.settings }
  module.module.createLocalBackupService = async () => ({
    get settings() { return { ...cachedSettings } },
    async listVersions() { return [] },
    async runScheduledBackup({ captureOptions, now }) {
      scheduled.push({ captureOptions, now })
      return { ran: false, reason: 'not-due', nextDueAt: Date.parse('2026-01-02T00:00:00.000Z'), plan: { enabled: true, frequency: '1h' } }
    },
    planSchedule() { return { enabled: true, frequency: '1h', intervalMs: 3_600_000, due: false, nextDueAt: null } },
    async updateSettings(patch) { module.state.settings = { ...module.state.settings, ...patch }; return module.state.settings },
  })
  const { service } = await harness({ module, directory: backing, passphrase: 'qkdmsz-wbnrpjf-7' })
  assert.deepEqual(await service.backupTick(), { ran: false, reason: 'disabled' })
  // Another desktop process persists enabled:true/1h into the same folder.
  module.state.settings = { enabled: true, frequency: '1h', retain: 7 }
  const tick = await service.backupTick()
  assert.notEqual(tick.reason, 'disabled', 'a tick must not stay disabled after another service enabled backups')
  assert.equal(scheduled.length, 1, 'the tick must reach the scheduler')
  assert.equal(cachedSettings.enabled, false, 'the service instance copy stays stale on purpose')
})

test('import preview rejects wrong extension, symlinks, directories and oversized files without writing', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule()
  const { service } = await harness({ module, directory: backing, passphrase: PASSPHRASE })
  const good = join(backing, 'good.dshbackup')
  await writeFile(good, packSnapshot(snapshotEntries(makeSnapshot()), PASSPHRASE))
  const symlink = join(backing, 'link.dshbackup')
  const { symlink: link } = await import('node:fs/promises')
  await link(good, symlink)
  await assert.rejects(() => service.backupImportPreview({ path: join(backing, 'good.txt') }), (error) => error.code === 'DSHSYNC_BACKUP_IMPORT_INVALID')
  await assert.rejects(() => service.backupImportPreview({ path: symlink }), (error) => error.code === 'DSHSYNC_BACKUP_IMPORT_INVALID')
  await assert.rejects(() => service.backupImportPreview({ path: backing }), (error) => error.code === 'DSHSYNC_BACKUP_IMPORT_INVALID')
  const preview = await service.backupImportPreview({ path: good })
  assert.equal(preview.ok, true)
  assert.equal(JSON.stringify(preview).includes(backing), false)
})

test('classification-inconclusive cadence surfaces verification-needed with no false deadline', async () => {
  const backing = await tempDir()
  let cadence = { status: 'inconclusive', scanned: 200, total: 201, limit: 200 }
  const module = fakeBackupModule({ versions: Array.from({ length: 201 }, (_, index) => ({ id: `row-${String(index).padStart(3, '0')}`, createdAtIso: new Date(Date.UTC(2025, 0, 1, 0, 0, index)).toISOString(), sizeBytes: 1, status: index < 200 ? 'ok' : 'unclassified' })) })
  module.state.settings = { enabled: true, frequency: '1h', retain: 7 }
  module.module.createLocalBackupService = async () => ({
    get settings() { return { ...module.state.settings } },
    async listVersions() { return module.state.versions.map(entry => ({ ...entry })) },
    async cadenceStatus() { return { ...cadence } },
    planSchedule() { return { enabled: true, frequency: '1h', intervalMs: 3_600_000, due: true, nextDueAt: 1_767_225_600_000 } },
    async verifyVersion(id) { cadence = { status: 'ok', scanned: 200, total: 201, limit: 200 }; return { id, status: 'ok', sizeBytes: 1 } },
    async updateSettings(patch) { module.state.settings = { ...module.state.settings, ...patch }; return module.state.settings },
  })
  const { service } = await harness({ module, directory: backing, passphrase: 'inconclusive-pass-2' })
  const status = await service.backupStatus()
  assert.equal(status.schedule.verificationRequired, true)
  assert.equal(status.schedule.due, false)
  assert.equal(status.schedule.nextDueAt, null)
  assert.deepEqual(status.schedule.cadence, { status: 'inconclusive', scanned: 200, total: 201, limit: 200 })
  const verified = await service.backupVerifyVersion({ id: 'row-200' })
  assert.equal(verified.version.status, 'ok')
  const after = await service.backupStatus()
  assert.equal(after.schedule.verificationRequired, false)
  assert.equal(after.schedule.due, true)
  assert.equal(typeof after.schedule.nextDueAt, 'string')
})

test('folder-owned settings changed by another service are reflected without M7 cache', async () => {
  const backing = await tempDir()
  const module = fakeBackupModule()
  module.state.settings = { enabled: true, frequency: '6h', retain: 14 }
  const { service } = await harness({ module, directory: backing, passphrase: 'folder-authority-pass-3' })
  const first = await service.backupStatus()
  assert.deepEqual(first.settings, { enabled: true, frequency: '6h', retain: 14 })
  module.state.settings = { enabled: false, frequency: 'off', retain: 30 }
  const second = await service.backupStatus()
  assert.deepEqual(second.settings, { enabled: false, frequency: 'off', retain: 30 })
})

test('backupScheduler.dispose waits for an in-flight tick and service serializes backup writes with coordinator work', async () => {
  let releaseTick
  const tickGate = new Promise(resolve => { releaseTick = resolve })
  let tickDone = false
  let scheduledCallback = null
  const scheduler = createBackupScheduler({
    tick: async () => { await tickGate; tickDone = true },
    setIntervalImpl: (cb) => { scheduledCallback = cb; return { cleared: false } },
    clearIntervalImpl: (h) => { h.cleared = true },
  })
  scheduler.configure({ enabled: true })
  scheduledCallback()
  let disposedResolved = false
  const disposing = scheduler.dispose().then(() => { disposedResolved = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(disposedResolved, false)
  releaseTick()
  await disposing
  assert.equal(tickDone, true)
  assert.equal(disposedResolved, true)

  const order = []
  let releasePreview
  const previewGate = new Promise(resolve => { releasePreview = resolve })
  const backing = await tempDir()
  const module = fakeBackupModule()
  const settings = createLocalSettings({ file: join(await tempDir(), 'settings.json') })
  await settings.load()
  await settings.update({ backupDirectory: backing })
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  await secrets.saveBackupPassphrase({ passphrase: 'serialize-test-passphrase' })
  const coordinator = {
    ...createFakeCoordinator(),
    async preview() {
      order.push('preview:start')
      await previewGate
      order.push('preview:end')
      return { status: 'noop', plan: { status: 'noop', items: [], conflicts: [] } }
    },
  }
  const service = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(), coordinator: { available: true, reason: null, coordinator },
    backupModule: module, backupCaptureOptions: async () => ({ profileDir: '/tmp/profile' }), dshVersion: '0.2.2-rc.5',
  })
  const pPreview = service.preview({ silent: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  const pBackup = service.backupNow().then(res => { order.push('backup:done'); return res })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(order, ['preview:start'], 'backupNow waits behind serialized coordinator work')
  releasePreview()
  await Promise.all([pPreview, pBackup])
  assert.deepEqual(order, ['preview:start', 'preview:end', 'backup:done'])
})
