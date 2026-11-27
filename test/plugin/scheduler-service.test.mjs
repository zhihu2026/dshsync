import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DshSyncService, REMOTE_ENDPOINTS } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createDesktopFacts, createMemoryCredentials, tempDir } from './helpers.mjs'

async function harness(coordinator) {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const ctx = { invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }
  const service = new DshSyncService(ctx, { settings, secrets, desktop: createDesktopFacts(), coordinator: { available: true, reason: null, coordinator } })
  return { service, settings, secrets, coordinator }
}

function automaticCoordinator(overrides = {}) {
  const calls = []
  return {
    calls,
    async automaticTick(input) { calls.push(['automaticTick', input]); return { status: 'noop' } },
    async followOnce(input) { calls.push(['followOnce', input]); return { status: 'noop' } },
    async status() { return { schemaVersion: 1, devices: [], transaction: { state: 'confirmed' } } },
    async undo(input) { calls.push(['undo', input]); return { status: 'undone' } },
    ...overrides,
  }
}

test('the scheduler calls M6 automaticTick, never the manual followOnce', async () => {
  const coordinator = automaticCoordinator()
  const { service } = await harness(coordinator)
  const result = await service.pollScheduled()
  assert.equal(result.status, 'noop')
  assert.deepEqual(coordinator.calls[0], ['automaticTick', {}])
  assert.equal(coordinator.calls.some(([method]) => method === 'followOnce'), false, 'followOnce is the explicit manual pull, not the timer')
})

test('a missing automatic tick and a thrown tick are recorded as visible failures', async () => {
  const missing = { calls: [], async followOnce() { return { status: 'noop' } } }
  const { service: first, settings: firstSettings } = await harness(missing)
  await first.pollScheduled()
  assert.equal(firstSettings.get().lastResult.code, 'automatic-sync-unavailable')

  const failing = automaticCoordinator({ async automaticTick() { throw new Error('dav down for dav-secret-value') } })
  const { service: second, settings: secondSettings, secrets } = await harness(failing)
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: 'dav-secret-value' })
  const result = await second.pollScheduled()
  assert.equal(result.status, 'failed')
  assert.equal(secondSettings.get().lastResult.status, 'failed')
  assert.equal(JSON.stringify(secondSettings.get()).includes('dav-secret-value'), false, 'failure text is redacted')
})

test('undo history survives noop polls and blocked undo, clears only on confirmed undo', async () => {
  const coordinator = automaticCoordinator({
    async apply(input) { return { status: 'applied', undoRevision: 'undo-1' } },
    async automaticTick() { return { status: 'noop' } },
    async undo() { return { status: 'blocked', code: 'newer-local-edits' } },
  })
  const { service, settings } = await harness(coordinator)
  await service.apply({ revision: 'rev-1', choices: [] })
  assert.equal(settings.get().undoRevision, 'undo-1')

  await service.pollScheduled()
  assert.equal(settings.get().undoRevision, 'undo-1', 'a noop poll must not clear undo')
  await service.undo({})
  assert.equal(settings.get().undoRevision, 'undo-1', 'a blocked undo must not clear undo')

  coordinator.undo = async () => ({ status: 'undone' })
  await service.undo({})
  assert.equal(settings.get().undoRevision, null)
  const status = await service.status()
  assert.equal(status.undoAvailable, false)
})

test('resumeFollow is a field-level Remote action and forwards key(s)', async () => {
  assert.equal(REMOTE_ENDPOINTS.length, 17)
  assert.ok(REMOTE_ENDPOINTS.includes('resumeFollow'))
  const coordinator = automaticCoordinator({ async resumeFollow(input) { return { status: 'noop', released: input.keys ?? [input.key], code: 'resume-follow-queued' } } })
  const { service } = await harness(coordinator)
  const result = await service.resumeFollow({ key: 'plugin-config:alpha#theme' })
  assert.equal(result.status, 'noop')
  assert.deepEqual(result.released, ['plugin-config:alpha#theme'])
  await assert.rejects(
    () => service.resumeFollow({ key: '' }),
    (error) => error.code === 'DSHSYNC_INVALID_INPUT',
  )
})

test('a coordinator status failure degrades the status DTO instead of failing the RPC', async () => {
  const coordinator = automaticCoordinator({ async status() { const error = new Error('not configured'); error.code = 'not-configured'; throw error } })
  const { service } = await harness(coordinator)
  const status = await service.status()
  assert.equal(status.sync.code, 'not-configured')
  assert.equal(status.sync.connected, false)
  assert.equal(status.sync.devices.length, 0)
})
