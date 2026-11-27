import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import {
  createDesktopFacts,
  createFakeCoordinator,
  createMemoryCredentials,
  tempDir,
} from './helpers.mjs'

async function harness(coordinator = createFakeCoordinator()) {
  const dir = await tempDir()
  const file = join(dir, 'settings.json')
  const settings = createLocalSettings({ file })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const ctx = { invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }
  const service = new DshSyncService(ctx, {
    settings,
    secrets,
    desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  return { service, settings, secrets, coordinator, file, dir, ctx }
}

test('preview is a silent read-only plan that never writes device settings', async () => {
  const { service, coordinator, file } = await harness()
  const result = await service.preview({ silent: true })
  assert.equal(result.plan.revision, 'rev-1')
  assert.deepEqual(coordinator.calls[0], ['preview', {
    silent: true,
    mode: 'follow-server',
    categories: ['plugin', 'instruction', 'skill'],
    planRevision: null,
    expectedHeadGeneration: null,
  }])
  assert.deepEqual(result.localOnly, [{ key: 'plugin-config:llm#apiKey', label: 'API key', reason: 'device-local-field' }])
  await assert.rejects(() => readFile(file, 'utf8'), { code: 'ENOENT' })
})

test('apply forwards the preview revision, conflict choices and explicit seed, then records a summary', async () => {
  const { service, coordinator, settings } = await harness()
  const result = await service.apply({
    revision: 'rev-1',
    choices: [{ key: 'plugin:alpha', choice: 'remote' }],
    seed: true,
  })
  assert.equal(result.status, 'applied')
  assert.deepEqual(coordinator.calls[0], ['apply', {
    revision: 'rev-1',
    choices: [{ key: 'plugin:alpha', choice: 'remote' }],
    seed: true,
    confirmFirstPull: false,
  }])
  const last = settings.get().lastResult
  assert.equal(last.status, 'applied')
  assert.equal(last.undoRevision, 'undo-1')
  assert.deepEqual(last.replacement, { local: 1, remote: 0 })
  assert.equal(typeof last.at, 'string')
})

test('apply refuses a missing revision and an unknown conflict choice before the coordinator runs', async () => {
  const { service, coordinator } = await harness()
  await assert.rejects(
    () => service.apply({ choices: [] }),
    (error) => error.code === 'DSHSYNC_PLAN_REVISION_REQUIRED',
  )
  await assert.rejects(
    () => service.apply({ revision: 'rev-1', choices: [{ key: 'k', choice: 'mine' }] }),
    (error) => error.code === 'DSHSYNC_INVALID_CHOICE',
  )
  assert.deepEqual(coordinator.calls, [])
})

test('pending and unknown application outcomes are not reported as success', async () => {
  const { service, settings } = await harness(createFakeCoordinator({
    async apply(input) {
      this.calls.push(['apply', input])
      return { status: 'unknown', transaction: { state: 'unknown', reason: 'network', restartRequired: true } }
    },
  }))
  const result = await service.apply({ revision: 'rev-1', choices: [] })
  assert.equal(result.status, 'unknown')
  assert.equal(settings.get().lastResult.status, 'unknown')
})

test('follow persists the device-local interval and forwards it; 0 turns polling off', async () => {
  const { service, coordinator, settings } = await harness()
  const followed = await service.follow({ enabled: true, intervalMinutes: 15 })
  assert.equal(followed.intervalMinutes, 15)
  assert.deepEqual(coordinator.calls[0], ['follow', { enabled: true, intervalMinutes: 15, mode: 'follow-server' }])
  assert.equal(settings.get().follow, true)
  assert.equal(settings.get().autoIntervalMinutes, 15)

  await service.follow({ enabled: true, intervalMinutes: 0 })
  assert.equal(settings.get().follow, false)
  assert.equal(settings.get().autoIntervalMinutes, 0)

  await assert.rejects(
    () => service.follow({ enabled: true, intervalMinutes: 7 }),
    (error) => error.code === 'DSHSYNC_INVALID_INTERVAL',
  )
})

test('restore, restore undo and repair require the validated preview binding, not a bare confirm', async () => {
  const { service, coordinator } = await harness()
  await assert.rejects(
    () => service.restore({}),
    (error) => error.code === 'DSHSYNC_CONFIRMATION_REQUIRED',
  )
  await assert.rejects(
    () => service.repairRemote({ confirm: true }),
    (error) => error.code === 'DSHSYNC_CONFIRMATION_REQUIRED',
  )
  assert.deepEqual(coordinator.calls, [])

  const restore = await service.restore({ expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' })
  assert.equal(restore.status, 'restored')
  assert.deepEqual(coordinator.calls[0], ['restore', { expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' }])

  const repair = await service.repairRemote({ expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' })
  assert.equal(repair.status, 'repaired')
  assert.deepEqual(coordinator.calls[1], ['repairRemote', { expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' }])

  const undoRestore = await service.restoreUndo({ restoreRevision: restore.revision })
  assert.equal(undoRestore.status, 'undone')
  assert.deepEqual(coordinator.calls[2], ['restoreUndo', { restoreRevision: 'rev-restore' }])
})

test('undo uses the recorded undo revision and records the outcome', async () => {
  const { service, coordinator, settings } = await harness()
  await service.apply({ revision: 'rev-1', choices: [] })
  await service.undo({ revision: settings.get().lastResult.undoRevision })
  assert.deepEqual(coordinator.calls[1], ['undo', { revision: 'undo-1' }])
})

test('device settings updates validate and re-arm the follow loop, and categories persist', async () => {
  const { service, coordinator, settings } = await harness()
  const updated = await service.updateSettings({ categories: { skills: false }, autoIntervalMinutes: 30, mode: 'bidirectional' })
  assert.equal(updated.settings.categories.skills, false)
  assert.equal(updated.settings.autoIntervalMinutes, 30)
  assert.equal(updated.settings.mode, 'bidirectional')
  assert.deepEqual(coordinator.calls[0], ['follow', { enabled: true, intervalMinutes: 30, mode: 'bidirectional' }])
  assert.equal(settings.get().mode, 'bidirectional')

  await assert.rejects(
    () => service.updateSettings({ categories: { plugins: 'off' } }),
    (error) => error.code === 'DSHSYNC_INVALID_CATEGORY',
  )
})

test('a missing coordinator is reported, not faked, and actions fail with an actionable code', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings,
    secrets,
    desktop: createDesktopFacts(),
    coordinator: { available: false, reason: 'not-installed', coordinator: null },
  })
  const status = await service.status()
  assert.deepEqual(status.coordinator, { available: false, reason: 'not-installed' })
  assert.equal(status.sync, null)
  await assert.rejects(
    () => service.preview({ silent: true }),
    (error) => error.code === 'DSHSYNC_COORDINATOR_UNAVAILABLE',
  )
})

test('errors are redacted for known secret values', async () => {
  const davPassword = 'dav-leak-77'
  const coordinator = createFakeCoordinator({
    async preview() {
      throw new Error(`WebDAV rejected password ${davPassword} and passphrase ph-leak-77`)
    },
  })
  const { service, secrets } = await harness(coordinator)
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: davPassword })
  await secrets.savePassphrase({ passphrase: 'ph-leak-77' })

  await assert.rejects(
    () => service.preview({ silent: true }),
    (error) => {
      assert.equal(error.code, 'dshsync/action-failed')
      assert.equal(error.message.includes(davPassword), false)
      assert.equal(error.message.includes('ph-leak-77'), false)
      assert.match(error.message, /\[redacted\]/)
      return true
    },
  )
  assert.equal(coordinator.calls.length, 0)
})

test('settings and status surfaces never contain stored secret values', async () => {
  const { service, settings, dir } = await harness()
  const davPassword = 'dav-still-secret-91'
  const passphrase = 'pass-still-secret-91'
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: davPassword })
  await service.savePassphrase({ passphrase })
  const serialized = JSON.stringify({ status: await service.status(), settings: settings.get() })
  assert.equal(serialized.includes(davPassword), false)
  assert.equal(serialized.includes(passphrase), false)
  const raw = JSON.stringify(settings.get())
  assert.equal(raw.includes(davPassword), false)
  assert.equal(raw.includes(passphrase), false)
})

test('a WebDAV/vault change requires a fresh preview before apply', async () => {
  const { service } = await harness()
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: 'dav-epoch-secret-1', vaultId: 'team-alpha' })
  await assert.rejects(
    () => service.apply({ revision: 'old-revision', choices: [] }),
    (error) => error.code === 'DSHSYNC_RECONNECT_REQUIRED',
  )
})

test('a sync-settings change requires a fresh preview before apply', async () => {
  const { service } = await harness()
  await service.updateSettings({ categories: { skills: false } })
  await assert.rejects(
    () => service.apply({ revision: 'old-revision', choices: [] }),
    (error) => error.code === 'DSHSYNC_RECONNECT_REQUIRED',
  )
})

test('the default preview sends follow-server mode and all three M6 categories', async () => {
  const { service, coordinator } = await harness()
  await service.preview({ silent: true })
  assert.equal(coordinator.calls[0][1].mode, 'follow-server')
  assert.deepEqual(coordinator.calls[0][1].categories, ['plugin', 'instruction', 'skill'])
})
