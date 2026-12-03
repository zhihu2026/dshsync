import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { makeTemp } from '../backup/helpers.mjs'
import { createDesktopFacts, createMemoryCredentials } from './helpers.mjs'

async function serviceFor(t, coordinator) {
  const directory = await makeTemp(t, 'owner-sync-contract')
  const settings = createLocalSettings({ file: join(directory, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  return { service: new DshSyncService({ invocation: undefined }, {
    settings, secrets, desktop: createDesktopFacts(), coordinator: { available: true, coordinator },
  }), secrets }
}

test('the owner connection returns the coordinator connection without forwarding manual device IDs', async (t) => {
  let connectedWith
  const { service } = await serviceFor(t, {
    async status() { return { connected: false } },
    async connect(input) {
      connectedWith = input
      return { connected: true, formatVersion: 2, internalKey: 'unused content' }
    },
  })
  const connected = await service.connect({ pairWith: ['legacy-text-from-a-page'] })
  assert.deepEqual(connectedWith, {})
  assert.equal(connected.connected, true)
  assert.equal(connected.formatVersion, 2)
  assert.equal(Object.hasOwn(connected, 'internalKey'), false)
})

test('the owner receives only the sync phase and revision facts from coordinator progress', async (t) => {
  const storedSecret = 'secret-value-fixture-3821'
  const expected = { phase: 'pending-local', remoteRevision: 'sha256:published-revision', appliedRevision: 'sha256:last-adopted', code: 'local-write-pending' }
  const progress = { ...expected, privateSetting: { value: storedSecret } }
  const { service, secrets } = await serviceFor(t, {
    async status() { return { connected: true, syncProgress: progress } },
    async preview() { return { status: 'ready', syncProgress: progress } },
    async apply() { return { status: 'pending', syncProgress: { ...progress, remoteRevision: storedSecret } } },
  })
  await secrets.savePassphrase({ passphrase: storedSecret })
  assert.deepEqual((await service.status()).sync.syncProgress, expected)
  const preview = await service.preview({ silent: true })
  assert.deepEqual(preview.syncProgress, expected)
  const pending = await service.apply({ revision: 'ready-fixture', expectedObservationId: preview.observationId })
  assert.equal(pending.status, 'pending')
  assert.equal(pending.syncProgress.phase, 'pending-local')
  assert.equal(JSON.stringify(pending).includes(storedSecret), false)
  assert.equal(Object.hasOwn(pending.syncProgress, 'privateSetting'), false)
})
