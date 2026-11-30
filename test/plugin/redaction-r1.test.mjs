import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createDesktopFacts, createFakeCoordinator, createMemoryCredentials, tempDir } from './helpers.mjs'

async function harness(coordinator) {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, { settings, secrets, desktop: createDesktopFacts(), coordinator: { available: true, reason: null, coordinator } })
  return { service, settings, secrets }
}

test('marked coordinator errors are redacted in both message and details', async () => {
  const secret = 'dav-marked-secret-31'
  const coordinator = createFakeCoordinator({
    async preview() {
      const error = new Error(`remote rejected ${secret}`)
      error.isDSHRemoteError = true
      error.code = 'dshsync/remote-failure'
      error.details = { password: secret, message: `again ${secret}` }
      throw error
    },
  })
  const { service, secrets } = await harness(coordinator)
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: secret })
  await assert.rejects(
    () => service.preview({ silent: true }),
    (error) => {
      assert.equal(error.code, 'dshsync/remote-failure')
      assert.equal(error.message.includes(secret), false)
      assert.equal(JSON.stringify(error.details).includes(secret), false)
      assert.match(error.message, /\[redacted\]/)
      return true
    },
  )
})

test('newly submitted drafts are redacted when a credential write fails', async () => {
  const password = 'dav-draft-secret-x1'
  const credentials = {
    async readRecord() { return undefined },
    async modifyRecord() { throw new Error(`cannot store ${password}`) },
    async deleteRecord() {},
    async describeRecord() { return { configured: false, writable: true } },
    async listRecords() { return [] },
  }
  const { service } = await harness(createFakeCoordinator())
  const draftStore = createSecretStore({ credentials })
    // The service under test owns its own store; replace it with the failing one.
  service.secrets = draftStore
  await assert.rejects(
    () => service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password }),
    (error) => error.message.includes(password) === false && error.message.includes('[redacted]'),
  )
})

test('coordinator DTOs are whitelisted and cannot smuggle credentials or unknown fields', async () => {
  const secret = 'pass-status-secret-42'
  const coordinator = createFakeCoordinator({
    async status() {
      return {
        passphrase: secret,
        rawConfig: { apiKey: secret },
        devices: [],
        transaction: { state: 'confirmed' },
        sync: { raw: { token: secret } },
      }
    },
    async preview() {
      return {
        plan: { status: 'ready', revision: 'rev-1', rawConfig: { secret }, items: [] },
        raw: { password: secret },
        localOnly: [],
      }
    },
  })
  const { service, secrets } = await harness(coordinator)
  await secrets.savePassphrase({ passphrase: secret })
  const status = await service.status()
  const preview = await service.preview({ silent: true })
  const serialized = JSON.stringify({ status, preview })
  assert.equal(serialized.includes(secret), false)
  assert.equal('passphrase' in status, false, 'unknown top-level fields are dropped')
  assert.equal('rawConfig' in preview.plan, false, 'unknown plan fields are dropped')
})

test('coordinator SyncError codes remain actionable instead of becoming action-failed', async () => {
  const coordinator = createFakeCoordinator({
    async preview() {
      const error = new Error('口令缺失')
      error.name = 'SyncError'
      error.code = 'passphrase'
      error.details = {}
      throw error
    },
  })
  const { service } = await harness(coordinator)
  await assert.rejects(
    () => service.preview({ silent: true }),
    (error) => error.code === 'dshsync/passphrase',
  )
})
