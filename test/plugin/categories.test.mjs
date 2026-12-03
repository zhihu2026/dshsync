import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { categoriesFromSettings, coordinatorSettingsOf } from '../../src/plugin/settings.mjs'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createDesktopFacts, createFakeCoordinator, createMemoryCredentials, tempDir } from './helpers.mjs'

test('M7 flags map to the exact M6 ordered category array, including intentionally empty', () => {
  assert.deepEqual(categoriesFromSettings({ plugins: true, instructions: true, skills: true }), ['plugin', 'instruction', 'skill'])
  assert.deepEqual(categoriesFromSettings({ plugins: false, instructions: false, skills: false }), [])
  assert.deepEqual(categoriesFromSettings({ plugins: false, instructions: true, skills: true }), ['instruction', 'skill'])
  assert.deepEqual(categoriesFromSettings({ plugins: true, instructions: true, skills: false }), ['plugin', 'instruction'])
  assert.deepEqual(coordinatorSettingsOf({ mode: 'follow-server', follow: true, autoIntervalMinutes: 3, categories: { plugins: true, instructions: true, skills: true } }), {
    mode: 'follow-server', follow: true, intervalMinutes: 3, categories: ['plugin', 'instruction', 'skill'],
  })
})

test('the Remote preview boundary receives an array and honors an all-false [] selection', async () => {
  const dir = await tempDir(); const settings = createLocalSettings({ file: join(dir, 'settings.json') }); await settings.load()
  await settings.update({ categories: { plugins: false, instructions: false, skills: false } })
  const seen = []
  const coordinator = createFakeCoordinator({
    async preview(input) { seen.push(input); return { schemaVersion: 1, status: 'blocked', operation: 'preview', code: 'unsupported-effect', message: 'fixture' } },
  })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.preview({ silent: true })
  assert.equal(seen[0].mode, 'bidirectional', 'M7 forwards the product default mode unchanged')
  assert.deepEqual(seen[0].categories, [], 'all false must be [] and never undefined/default')
  assert.equal(typeof seen[0].categories, 'object')

  await settings.update({ categories: { plugins: true, instructions: true, skills: false } })
  await service.preview({ silent: true, categories: { skills: false } })
  assert.deepEqual(seen[1].categories, ['plugin', 'instruction'])
})

test('changing UI flags pushes the mapped array into the M6 settings mirror', async () => {
  const dir = await tempDir(); const settings = createLocalSettings({ file: join(dir, 'settings.json') }); await settings.load()
  const seen = []
  const coordinator = createFakeCoordinator({
    async updateSettings(input) { seen.push(input); return { status: 'configured' } },
    async follow(input) { this.calls.push(['follow', input]); return { enabled: input.enabled, intervalMinutes: input.intervalMinutes, mode: input.mode } },
  })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  await service.updateSettings({ categories: { plugins: false } })
  assert.deepEqual(seen[0].categories, ['instruction', 'skill'])
  await service.updateSettings({ categories: { plugins: false, instructions: false, skills: false } })
  assert.deepEqual(seen[1].categories, [])
})
