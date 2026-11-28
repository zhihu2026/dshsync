/**
 * Disposable merged-M11 cadence proof for the M7 backup owner surface.
 *
 * It exercises the real merged backup library (src/backup) and the real M7
 * owner service (src/plugin/service.mjs) over synthetic temporary folders:
 *
 * - a manual backup is durable and the status shows it;
 * - a folder whose newest rows cannot be classified makes the cadence
 *   inconclusive, and the owner status then shows verification-needed with
 *   no deadline and no false due;
 * - the tick defers with `classification-inconclusive` instead of publishing;
 * - a settings change written by another service is reflected immediately;
 * - verifying the capped row updates the exact row, and the status never
 *   shows a false deadline.
 *
 * No real user data, no live service, no network.
 */
import assert from 'node:assert/strict'
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { loadBackupModule } from '../../src/plugin/backup.mjs'

const DSH_VERSION = '0.2.2-rc.5'
const PASSPHRASE = 'merged cadence proof passphrase 7c1d'

const root = await mkdtemp(join(tmpdir(), 'm7-merged-cadence-'))
const backupDir = join(root, 'backups')
const profileDir = join(root, 'profile')
const dshHome = join(root, 'home')
const agentsHome = join(root, 'agents')
for (const dir of [backupDir, profileDir, dshHome, agentsHome]) await mkdir(dir)
await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'synthetic-desktop', dsh: { profile: { bundles: [] } } }, null, 2))
await writeFile(join(agentsHome, 'AGENTS.md'), '# synthetic instructions\n')

const credentials = {
  records: new Map(),
  async readRecord(key) { return this.records.get(key) },
  async modifyRecord(key, callback) { const next = await callback(this.records.get(key)); this.records.set(key, next); return next },
  async deleteRecord(key) { this.records.delete(key) },
}
const settings = createLocalSettings({ file: join(root, 'settings.json') })
await settings.load()
const secrets = createSecretStore({ credentials })
const backupModule = await loadBackupModule({ importModule: async url => import(url) })
const captureOptions = { profileDir, dshHome, agentsHome, approvedSourceRoots: [], hostCwd: root, hostHome: dshHome, excludePackages: [/dshsync/i] }

const out = {}
try {
  assert.equal(backupModule.available, true, 'the merged backup library must be present')

  // A separate service seeds the folder, so M7's own service instance has
  // never classified these rows and the cadence probe is honest.
  const seeder = await backupModule.module.createLocalBackupService({ directory: backupDir, passphrase: PASSPHRASE, dshVersion: DSH_VERSION })
  await seeder.updateSettings({ enabled: true, frequency: '1h', retain: 3 })
  const seeded = await seeder.captureAndBackup(captureOptions)
  const original = seeded.id
  assert.match(original, /^dshsync-backup-\d{8}T\d{6}Z-\d{4}-[0-9a-f]{8}\.dshbackup$/u)
  out.seeded = { id: original, durable: seeded.durable === true }

  const service = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings,
    secrets,
    desktop: { profile: 'desktop', platform: 'darwin', version: DSH_VERSION, hostProtocolVersion: 4 },
    coordinator: { available: false, reason: 'not-installed', coordinator: null },
    backupModule,
    dshVersion: DSH_VERSION,
    backupCaptureOptions: async () => captureOptions,
  })
  await service.backupSetDirectory({ path: backupDir })
  await service.backupSavePassphrase({ passphrase: PASSPHRASE })

  const initial = await service.backupStatus()
  const cadenceCreatedAt = await service.backupService.cadenceStatus()
  out.initial = {
    total: initial.versionsTotal,
    schedule: initial.schedule,
    cadenceCreatedAt: cadenceCreatedAt.createdAt ?? null,
    versions: initial.versions.map(entry => ({ id: entry.id, status: entry.status })),
  }
  assert.equal(initial.versionsTotal, 1)
  assert.equal(initial.schedule.verificationRequired, false)
  assert.equal(typeof initial.schedule.nextDueAt, 'string', 'a usable version yields an ISO deadline')
  // The deadline follows the cadence probe's createdAt, not the row list.
  assert.equal(
    initial.schedule.nextDueAt,
    new Date(cadenceCreatedAt.createdAt + 3_600_000).toISOString(),
    'the deadline is the cadence createdAt plus one interval',
  )

  // Newer rows that cannot be read are genuinely unresolved: the cadence
  // cannot know whether the newest usable version is behind them, so it
  // reports inconclusive and counts them.
  const sourceFile = join(backupDir, original)
  for (let index = 0; index < 201; index += 1) {
    const stamp = `20270101T${String(Math.floor(index / 3600)).padStart(2, '0')}${String(Math.floor(index / 60) % 60).padStart(2, '0')}${String(index % 60).padStart(2, '0')}Z`
    const path = join(backupDir, `dshsync-backup-${stamp}-${String(index + 1).padStart(4, '0')}-deadbeef.dshbackup`)
    await copyFile(sourceFile, path)
    await chmod(path, 0o000)
  }

  const inconclusive = await service.backupStatus()
  out.inconclusive = {
    total: inconclusive.versionsTotal,
    verificationRequired: inconclusive.schedule?.verificationRequired,
    due: inconclusive.schedule?.due,
    nextDueAt: inconclusive.schedule?.nextDueAt ?? null,
    cadence: inconclusive.schedule?.cadence ?? null,
  }
  assert.equal(inconclusive.versionsTotal, 202)
  assert.equal(inconclusive.schedule.verificationRequired, true, 'an inconclusive cadence shows verification-needed')
  assert.equal(inconclusive.schedule.due, false, 'an inconclusive cadence is never due')
  assert.equal(inconclusive.schedule.nextDueAt, null, 'an inconclusive cadence shows no deadline')
  assert.equal(inconclusive.schedule.cadence.status, 'inconclusive')
  assert.equal(inconclusive.schedule.cadence.unresolved, 201, 'the unresolved rows are counted')

  const tick = await service.backupTick()
  out.tick = tick
  assert.equal(tick.ran, false)
  assert.equal(tick.reason, 'classification-inconclusive')
  assert.equal(tick.verificationRequired, true)
  assert.equal(tick.nextDueAt, null)
  assert.equal(tick.cadence?.status, 'inconclusive')

  const older = await service.backupList({ offset: 200, limit: 10 })
  const capped = older.versions.find(entry => entry.id === original)
  out.capped = { id: capped?.id ?? null, status: capped?.status ?? null, offset: older.versionsOffset, limit: older.versionsLimit }
  assert.equal(capped?.id, original, 'the usable row is reachable through the older page')
  assert.ok(['ok', 'unclassified'].includes(capped.status), 'the capped row reports a known status')

  const verified = await service.backupVerifyVersion({ id: original })
  out.verify = { id: verified.version.id, status: verified.version.status, sizeBytes: verified.version.sizeBytes }
  assert.equal(verified.version.id, original, 'Verify returns exactly the requested row')
  assert.equal(verified.version.status, 'ok')

  const afterVerify = await service.backupStatus()
  out.afterVerify = {
    verificationRequired: afterVerify.schedule?.verificationRequired,
    due: afterVerify.schedule?.due,
    nextDueAt: afterVerify.schedule?.nextDueAt ?? null,
    cadence: afterVerify.schedule?.cadence ?? null,
  }
  // Conservative contract: either verification-needed with no deadline, or a
  // real ISO deadline. Never a due state without a deadline.
  if (afterVerify.schedule?.verificationRequired === true) {
    assert.equal(afterVerify.schedule.due, false)
    assert.equal(afterVerify.schedule.nextDueAt, null)
  } else {
    assert.equal(typeof afterVerify.schedule.nextDueAt, 'string')
    assert.ok(Number.isFinite(Date.parse(afterVerify.schedule.nextDueAt)))
  }

  // The decisive case for the deadline source: the newest 200 rows are all
  // determined corrupt, and the only usable row sits behind the fresh
  // classification cap. A listing therefore finds no usable row at all, so a
  // deadline planned from the listing would be wrong; the cadence probe knows
  // the real timestamp once it has worked through the cap.
  for (let index = 0; index < 201; index += 1) {
    const stamp = `20270101T${String(Math.floor(index / 3600)).padStart(2, '0')}${String(Math.floor(index / 60) % 60).padStart(2, '0')}${String(index % 60).padStart(2, '0')}Z`
    await chmod(join(backupDir, `dshsync-backup-${stamp}-${String(index + 1).padStart(4, '0')}-deadbeef.dshbackup`), 0o644)
  }
  service.resetBackupService()
  const cappedFirst = await service.backupStatus()
  out.cappedFirst = { verificationRequired: cappedFirst.schedule?.verificationRequired, cadence: cappedFirst.schedule?.cadence ?? null }
  const cappedSecond = await service.backupStatus()
  const cappedCadence = await service.backupService.cadenceStatus()
  const listedOk = (await service.backupService.listVersions()).slice(0, 200).filter(entry => entry.status === 'ok')
  out.cappedDeadline = {
    cadence: cappedSecond.schedule?.cadence ?? null,
    cadenceCreatedAt: cappedCadence.createdAt ?? null,
    listedOkInFirstPage: listedOk.length,
    nextDueAt: cappedSecond.schedule?.nextDueAt ?? null,
    due: cappedSecond.schedule?.due,
    verificationRequired: cappedSecond.schedule?.verificationRequired,
  }
  assert.equal(listedOk.length, 0, 'the first classified page contains no usable row')
  assert.equal(cappedSecond.schedule.verificationRequired, false)
  assert.equal(cappedSecond.schedule.cadence.status, 'ok')
  assert.equal(
    cappedSecond.schedule.nextDueAt,
    new Date(cappedCadence.createdAt + 3_600_000).toISOString(),
    'the deadline follows the cadence createdAt, not the (empty) listed page',
  )
  assert.equal(cappedSecond.schedule.due, false, 'a usable row behind the cap is not a false due')

  // Another service owns the persisted settings; M7 must see them per call.
  const other = await backupModule.module.createLocalBackupService({ directory: backupDir, passphrase: PASSPHRASE, dshVersion: DSH_VERSION })
  await other.updateSettings({ enabled: false, frequency: 'off', retain: 30 })
  const changed = await service.backupStatus()
  out.settingsAuthority = { settings: changed.settings, scheduleEnabled: changed.schedule?.enabled }
  assert.deepEqual(changed.settings, { enabled: false, frequency: 'off', retain: 30 })
  assert.equal(changed.schedule?.enabled, false)
  const disabledTick = await service.backupTick()
  out.disabledTick = disabledTick
  assert.deepEqual(disabledTick, { ran: false, reason: 'disabled' })

  await other.updateSettings({ enabled: true, frequency: '1h', retain: 14 })
  const restored = await service.backupStatus()
  out.settingsRestored = restored.settings
  assert.deepEqual(restored.settings, { enabled: true, frequency: '1h', retain: 14 })

  const json = JSON.stringify(out)
  assert.equal(json.includes(backupDir), false, 'the owner output exposes no absolute folder path')
  assert.equal(json.includes(PASSPHRASE), false, 'the owner output exposes no passphrase')
  out.backupFiles = (await readdir(backupDir)).length
  console.log(JSON.stringify({ ok: true, out }, null, 2))
} finally {
  await rm(root, { recursive: true, force: true })
}
