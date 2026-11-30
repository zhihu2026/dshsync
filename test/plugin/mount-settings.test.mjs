import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createSettingsPort } from '../../src/plugin/index.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createDesktopFacts, createMemoryCredentials, tempDir } from './helpers.mjs'

test('the mounted settings port accepts the exact M6 Follow mirror patch and persists it', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const port = createSettingsPort(settings)
  await port.update({ mode: 'bidirectional', follow: true, intervalMinutes: 15, categories: ['plugin', 'instruction'] })
  assert.equal(settings.get().mode, 'bidirectional')
  assert.equal(settings.get().autoIntervalMinutes, 15)
  assert.equal(settings.get().follow, true)
  assert.deepEqual(settings.get().categories, { plugins: true, instructions: true, skills: false })
  assert.deepEqual(port.get(), {
    mode: 'bidirectional', follow: true, intervalMinutes: 15, categories: ['plugin', 'instruction'],
  })
})

test('a healthy scheduler reconciles through the mount port once, then ticks without clearing the preview', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const port = createSettingsPort(settings)
  let credentials = false
  const calls = []
  const coordinator = {
    async updateSettings(patch) {
      calls.push(['updateSettings', patch])
      if (!credentials) throw Object.assign(new Error('passphrase missing'), { code: 'passphrase' })
      await port.update(patch)
      return { settings: port.get() }
    },
    async automaticTick() { calls.push(['automaticTick', {}]); return { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })

  await settings.update({ mode: 'bidirectional', autoIntervalMinutes: 15, follow: true, categories: { plugins: true, instructions: true, skills: false } })
  const blocked = await service.pollScheduled()
  assert.equal(blocked.code, 'settings-reconcile-failed')
  assert.equal(calls.some(([method]) => method === 'automaticTick'), false)
  assert.equal(settings.get().mode, 'bidirectional', 'the local edit survived the credential outage')

  credentials = true
  calls.length = 0
  const healthy = await service.pollScheduled()
  assert.equal(healthy.status, 'noop')
  assert.deepEqual(calls.at(-2), ['updateSettings', {
    mode: 'bidirectional', follow: true, intervalMinutes: 15, categories: ['plugin', 'instruction'],
  }])
  assert.deepEqual(calls.at(-1), ['automaticTick', {}])

  await service.pollScheduled()
  assert.equal(calls.filter(([method]) => method === 'updateSettings').length, 1, 'an unchanged healthy tick does not reconfigure M6 and cannot clear the foreground preview')
  assert.equal(calls.filter(([method]) => method === 'automaticTick').length, 2)

  await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: 'dav-secret-value' })
  await service.pollScheduled()
  assert.equal(calls.filter(([method]) => method === 'updateSettings').length, 2, 'a changed connection binding reconciles before the next automatic effect')
})


test('a fresh mount never starts reconciled and fully mirrors persisted settings first', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  await settings.update({ mode: 'bidirectional', autoIntervalMinutes: 15, follow: true, categories: { plugins: true, instructions: false, skills: true } })
  const calls = []
  const coordinator = {
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async automaticTick() { calls.push(['automaticTick', {}]); return { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.pollScheduled()
  assert.deepEqual(calls, [
    ['updateSettings', { mode: 'bidirectional', follow: true, intervalMinutes: 15, categories: ['plugin', 'skill'] }],
    ['automaticTick', {}],
  ], 'credentials restored between Host instances still require a full mirror before the tick')
})

test('a successful partial Follow patch never counts as full reconciliation', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  await settings.update({ mode: 'bidirectional', autoIntervalMinutes: 15, follow: true, categories: { plugins: true, instructions: true, skills: false } })
  const calls = []
  const coordinator = {
    async follow(input) { calls.push(['follow', input]); return input },
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async automaticTick() { calls.push(['automaticTick', {}]); return { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.follow({ enabled: true, intervalMinutes: 15 })
  await service.pollScheduled()
  assert.equal(calls.filter(([method]) => method === 'updateSettings').length, 1, 'Follow alone is partial and does not sign the full settings')
  assert.deepEqual(calls.at(-2), ['updateSettings', { mode: 'bidirectional', follow: true, intervalMinutes: 15, categories: ['plugin', 'instruction'] }])
  assert.deepEqual(calls.at(-1), ['automaticTick', {}])
})

test('an explicit preview survives repeated nonmutating ticks without pausing scheduling', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  await settings.update({ mode: 'bidirectional', autoIntervalMinutes: 15, follow: true, categories: { plugins: true, instructions: false, skills: true } })
  const calls = []
  const coordinator = {
    async preview(input) { calls.push(['preview', input]); return { plan: { status: 'ready', revision: 'rev-owner', mode: input.mode, items: [], conflicts: [], summary: { total: 0 }, digests: { base: null, local: 'l', remote: 'r' } } } },
    async apply(input) { calls.push(['apply', input]); return { status: 'noop', transaction: null } },
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async automaticTick() { calls.push(['automaticTick', {}]); return { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.preview({ silent: false })
  await service.pollScheduled()
  assert.deepEqual(calls.slice(-2), [
    ['updateSettings', { mode: 'bidirectional', follow: true, intervalMinutes: 15, categories: ['plugin', 'skill'] }],
    ['automaticTick', {}],
  ], 'the first tick still mirrors fully and runs')
  await service.pollScheduled()
  assert.equal(calls.filter(([method]) => method === 'automaticTick').length, 2, 'a second nonmutating tick still runs')
  assert.equal(calls.filter(([method]) => method === 'updateSettings').length, 1, 'the unchanged mirror is not repeated')
  assert.notEqual(service.lastPreview, null, 'nonmutating ticks keep the owner preview actionable')
  await service.apply({ revision: 'rev-owner', choices: [], seed: false })
  assert.deepEqual(calls.at(-1), ['apply', { revision: 'rev-owner', choices: [], seed: false, confirmFirstPull: false }])
})

test('a settings change or a writing tick marks the open preview stale and refuses an outdated Apply', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const calls = []
  const coordinator = {
    async preview(input) { calls.push(['preview', input]); return { plan: { status: 'ready', revision: 'rev-stale', mode: input.mode, items: [], conflicts: [], summary: { total: 0 }, digests: { base: null, local: 'l', remote: 'r' } } } },
    async apply(input) { calls.push(['apply', input]); return { status: 'noop' } },
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async automaticTick() { calls.push(['automaticTick', {}]); return this.tickResult ?? { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.preview({ silent: true })
  await settings.update({ mode: 'bidirectional' })
  await service.pollScheduled()
  await assert.rejects(
    () => service.apply({ revision: 'rev-stale', choices: [], seed: false }),
    (error) => error.code === 'DSHSYNC_RECONNECT_REQUIRED',
    'a settings change invalidates the open preview',
  )

  await service.preview({ silent: false })
  coordinator.tickResult = { status: 'applied', transaction: null }
  await service.pollScheduled()
  await assert.rejects(
    () => service.apply({ revision: 'rev-stale', choices: [], seed: false }),
    (error) => error.code === 'DSHSYNC_RECONNECT_REQUIRED',
    'a writing tick invalidates the open preview instead of letting an outdated Apply through',
  )
})

test('a successful full settings RPC signs the mirror so the next tick does not repeat it', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const calls = []
  const coordinator = {
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async follow(input) { calls.push(['follow', input]); return input },
    async automaticTick() { calls.push(['automaticTick', {}]); return { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.updateSettings({ mode: 'bidirectional' })
  calls.length = 0
  await service.pollScheduled()
  assert.equal(calls.filter(([method]) => method === 'updateSettings').length, 0, 'the full RPC already mirrored the settings')
  assert.deepEqual(calls.at(-1), ['automaticTick', {}])
})

test('a successful partial Follow patch never counts as full reconciliation', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  await settings.update({ mode: 'bidirectional', autoIntervalMinutes: 15, follow: true, categories: { plugins: true, instructions: true, skills: false } })
  const calls = []
  const coordinator = {
    async follow(input) { calls.push(['follow', input]); return input },
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async automaticTick() { calls.push(['automaticTick', {}]); return { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.follow({ enabled: true, intervalMinutes: 15 })
  await service.pollScheduled()
  assert.equal(calls.filter(([method]) => method === 'updateSettings').length, 1, 'Follow alone is partial and does not sign the full settings')
  assert.deepEqual(calls.at(-2), ['updateSettings', { mode: 'bidirectional', follow: true, intervalMinutes: 15, categories: ['plugin', 'instruction'] }])
  assert.deepEqual(calls.at(-1), ['automaticTick', {}])
})

test('an explicit preview survives repeated nonmutating ticks without pausing scheduling', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  await settings.update({ mode: 'bidirectional', autoIntervalMinutes: 15, follow: true, categories: { plugins: true, instructions: false, skills: true } })
  const calls = []
  const coordinator = {
    async preview(input) { calls.push(['preview', input]); return { plan: { status: 'ready', revision: 'rev-owner', mode: input.mode, items: [], conflicts: [], summary: { total: 0 }, digests: { base: null, local: 'l', remote: 'r' } } } },
    async apply(input) { calls.push(['apply', input]); return { status: 'noop', transaction: null } },
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async automaticTick() { calls.push(['automaticTick', {}]); return { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.preview({ silent: false })
  await service.pollScheduled()
  assert.deepEqual(calls.slice(-2), [
    ['updateSettings', { mode: 'bidirectional', follow: true, intervalMinutes: 15, categories: ['plugin', 'skill'] }],
    ['automaticTick', {}],
  ], 'the first tick still mirrors fully and runs')
  await service.pollScheduled()
  assert.equal(calls.filter(([method]) => method === 'automaticTick').length, 2, 'a second nonmutating tick still runs')
  assert.equal(calls.filter(([method]) => method === 'updateSettings').length, 1, 'the unchanged mirror is not repeated')
  assert.notEqual(service.lastPreview, null, 'nonmutating ticks keep the owner preview actionable')
  await service.apply({ revision: 'rev-owner', choices: [], seed: false })
  assert.deepEqual(calls.at(-1), ['apply', { revision: 'rev-owner', choices: [], seed: false, confirmFirstPull: false }])
})

test('a settings change or a writing tick marks the open preview stale and refuses an outdated Apply', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const calls = []
  const coordinator = {
    async preview(input) { calls.push(['preview', input]); return { plan: { status: 'ready', revision: 'rev-stale', mode: input.mode, items: [], conflicts: [], summary: { total: 0 }, digests: { base: null, local: 'l', remote: 'r' } } } },
    async apply(input) { calls.push(['apply', input]); return { status: 'noop' } },
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async automaticTick() { calls.push(['automaticTick', {}]); return this.tickResult ?? { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.preview({ silent: true })
  await settings.update({ mode: 'bidirectional' })
  await service.pollScheduled()
  await assert.rejects(
    () => service.apply({ revision: 'rev-stale', choices: [], seed: false }),
    (error) => error.code === 'DSHSYNC_RECONNECT_REQUIRED',
    'a settings change invalidates the open preview',
  )

  await service.preview({ silent: false })
  coordinator.tickResult = { status: 'applied', transaction: null }
  await service.pollScheduled()
  await assert.rejects(
    () => service.apply({ revision: 'rev-stale', choices: [], seed: false }),
    (error) => error.code === 'DSHSYNC_RECONNECT_REQUIRED',
    'a writing tick invalidates the open preview instead of letting an outdated Apply through',
  )
})

test('a successful full settings RPC signs the mirror so the next tick does not repeat it', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const calls = []
  const coordinator = {
    async updateSettings(patch) { calls.push(['updateSettings', patch]); return patch },
    async follow(input) { calls.push(['follow', input]); return input },
    async automaticTick() { calls.push(['automaticTick', {}]); return { status: 'noop' } },
    async status() { return { transaction: { state: 'confirmed' }, devices: [] } },
  }
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.updateSettings({ mode: 'bidirectional' })
  calls.length = 0
  await service.pollScheduled()
  assert.equal(calls.filter(([method]) => method === 'updateSettings').length, 0, 'the full RPC already mirrored the settings')
  assert.deepEqual(calls.at(-1), ['automaticTick', {}])
})
