import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  AUTO_INTERVALS,
  CATEGORIES,
  DEFAULT_SETTINGS,
  createLocalSettings,
  SettingsError,
} from '../../src/plugin/settings.mjs'
import { tempDir } from './helpers.mjs'

test('device-local defaults follow the server every 3 minutes with all categories on', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  assert.equal(DEFAULT_SETTINGS.mode, 'follow-server')
  assert.equal(DEFAULT_SETTINGS.follow, true)
  assert.equal(DEFAULT_SETTINGS.autoIntervalMinutes, 3)
  assert.deepEqual(DEFAULT_SETTINGS.categories, { plugins: true, instructions: true, skills: true })
  assert.deepEqual(settings.get(), DEFAULT_SETTINGS)
  assert.deepEqual(AUTO_INTERVALS, [0, 3, 15, 30, 60])
  assert.deepEqual(CATEGORIES, ['plugins', 'instructions', 'skills'])
})

test('settings persist atomically with owner-only permissions and survive reload', async () => {
  const dir = await tempDir()
  const file = join(dir, 'state', 'settings.json')
  const settings = createLocalSettings({ file })
  await settings.load()
  await settings.update({ autoIntervalMinutes: 15, categories: { skills: false } })
  await settings.update({ mode: 'bidirectional', follow: false })

  const raw = await readFile(file, 'utf8')
  const parsed = JSON.parse(raw)
  assert.equal(parsed.autoIntervalMinutes, 15)
  assert.equal(parsed.mode, 'bidirectional')
  assert.equal(parsed.follow, false)
  assert.deepEqual(parsed.categories, { plugins: true, instructions: true, skills: false })
  assert.equal(raw.includes('passphrase'), false)
  assert.equal(raw.includes('password'), false)
  assert.equal(raw.includes('secret'), false)

  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(join(dir, 'state'))).mode & 0o777, 0o700)
  }

  const reloaded = createLocalSettings({ file })
  await reloaded.load()
  assert.deepEqual(reloaded.get(), settings.get())
})

test('invalid intervals, categories, modes and unknown keys are refused without writing', async () => {
  const dir = await tempDir()
  const file = join(dir, 'settings.json')
  const settings = createLocalSettings({ file })
  await settings.load()

  await assert.rejects(
    () => settings.update({ autoIntervalMinutes: 5 }),
    (error) => error instanceof SettingsError && error.code === 'DSHSYNC_INVALID_INTERVAL',
  )
  await assert.rejects(
    () => settings.update({ categories: { plugins: 'yes' } }),
    (error) => error instanceof SettingsError && error.code === 'DSHSYNC_INVALID_CATEGORY',
  )
  await assert.rejects(
    () => settings.update({ mode: 'push-only' }),
    (error) => error instanceof SettingsError && error.code === 'DSHSYNC_INVALID_MODE',
  )
  await assert.rejects(
    () => settings.update({ passphrase: 'nope' }),
    (error) => error instanceof SettingsError && error.code === 'DSHSYNC_UNKNOWN_SETTING',
  )
  await assert.rejects(
    () => settings.update({ follow: true, autoIntervalMinutes: 0 }),
    (error) => error instanceof SettingsError && error.code === 'DSHSYNC_INVALID_FOLLOW_INTERVAL',
  )
  await assert.rejects(() => readFile(file, 'utf8'), { code: 'ENOENT' })
})

test('turning the interval off turns follow off; categories can all be off', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  await settings.update({ autoIntervalMinutes: 0 })
  assert.equal(settings.get().follow, false)
  assert.equal(settings.get().autoIntervalMinutes, 0)

  await settings.update({ categories: { plugins: false, instructions: false, skills: false } })
  assert.deepEqual(settings.get().categories, { plugins: false, instructions: false, skills: false })
})

test('last result and last restore are redacted summaries with an explicit clear', async () => {
  const dir = await tempDir()
  const file = join(dir, 'settings.json')
  const settings = createLocalSettings({ file })
  await settings.load()

  await settings.recordLastResult({
    status: 'applied',
    summary: { applied: 2, skipped: 1, conflicts: 0 },
    replacement: { local: 1, remote: 0 },
    undoRevision: 'undo-1',
  })
  const result = settings.get().lastResult
  assert.equal(result.status, 'applied')
  assert.equal(result.undoRevision, 'undo-1')
  assert.equal(typeof result.at, 'string')

  await settings.recordLastRestore({ status: 'restored', revision: 'rev-restore', undoRevision: 'undo-restore' })
  assert.equal(settings.get().lastRestore.revision, 'rev-restore')

  await settings.clearLastResult()
  assert.equal(settings.get().lastResult, null)
  const parsed = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(parsed.lastResult, null)
  assert.equal(parsed.lastRestore.revision, 'rev-restore')
  assert.equal(JSON.stringify(parsed).includes('secret'), false)
})

test('the coordinator settings mirror maps back to the device-local shape', async () => {
  const { localSettingsPatchFromCoordinator } = await import('../../src/plugin/settings.mjs')
  assert.deepEqual(localSettingsPatchFromCoordinator({
    mode: 'bidirectional', follow: false, intervalMinutes: 15, categories: ['plugin', 'instruction'],
  }), {
    mode: 'bidirectional', follow: false, autoIntervalMinutes: 15,
    categories: { plugins: true, instructions: true, skills: false },
  })
  assert.deepEqual(localSettingsPatchFromCoordinator({ categories: [] }), {
    categories: { plugins: false, instructions: false, skills: false },
  })
  assert.deepEqual(localSettingsPatchFromCoordinator({ unknown: true }), {})
})
