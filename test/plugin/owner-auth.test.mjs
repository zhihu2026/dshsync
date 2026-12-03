import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DshSyncService, REMOTE_ENDPOINTS } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import {
  createDesktopFacts,
  createFakeCoordinator,
  createMemoryCredentials,
  tempDir,
} from './helpers.mjs'

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const PASSPHRASE = 'pass-owner-7f31c9'
const DAV_PASSWORD = 'dav-owner-2e48aa'

async function makeService({ invocation, coordinator = createFakeCoordinator() } = {}) {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const ctx = {
    invocation,
    get: () => undefined,
    logger: { info() {}, warn() {}, error() {} },
  }
  const service = new DshSyncService(ctx, {
    settings,
    secrets,
    desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  return { service, ctx, settings, secrets, coordinator, dir }
}

test('every public action is a declared Remote endpoint with an owner-only surface', async () => {
  await makeService()
  const descriptor = DshSyncService.prototype[REMOTE_METHOD_DESCRIPTOR]
  assert.equal(descriptor.version, 1)
  assert.deepEqual(descriptor.methods.map(marker => marker.method), REMOTE_ENDPOINTS)
  assert.deepEqual(REMOTE_ENDPOINTS, [
    'status',
    'connect',
    'preview',
    'apply',
    'follow',
    'undo',
    'restore',
    'restoreUndo',
    'repairRemote',
    'recover',
    'resumeFollow',
    'devices',
    'savePassphrase',
    'forgetPassphrase',
    'saveWebDav',
    'forgetWebDav',
    'provisionWebDavCollection',
    'updateSettings',
    'clearLastResult',
    'backupStatus',
    'backupSetDirectory',
    'backupSavePassphrase',
    'backupForgetPassphrase',
    'backupUpdateSettings',
    'backupNow',
    'backupList',
    'backupExport',
    'backupImportPreview',
    'backupImportApply',
    'backupImportUndo',
    'backupVerifyVersion',
  ])
  for (const marker of descriptor.methods) {
    assert.deepEqual(marker.invocation, { kind: 'direct' })
  }

  const source = await readFile(new URL('../../src/plugin/service.mjs', import.meta.url), 'utf8')
  assert.equal(/remoteAccess\s*\.\s*(register|allow)/.test(source), false, 'the plugin must not widen the default-deny policy')
})

test('a non-owner remote caller is refused on every declared endpoint before any coordinator work', async () => {
  const { service, coordinator } = await makeService({
    invocation: { peer: { principal: { kind: 'agent' } } },
  })
  for (const method of REMOTE_ENDPOINTS) {
    await assert.rejects(() => service[method]({}), { code: 'dshsync/owner-only' }, method)
  }
  assert.deepEqual(coordinator.calls, [])
})

test('owner and local in-process calls proceed', async () => {
  const owner = await makeService({ invocation: { peer: { principal: { kind: 'owner' } } } })
  assert.equal((await owner.service.status()).coordinator.available, true)

  const local = await makeService()
  assert.equal((await local.service.status()).desktop.profile, 'desktop')
})

test('status exposes desktop identity, redacted secrets and device version guidance', async () => {
  const { service } = await makeService()
  await service.savePassphrase({ passphrase: PASSPHRASE })
  const saved = await service.saveWebDav({ baseUrl: 'https://dav.example.test', collection: 'dav', username: 'alice', password: DAV_PASSWORD })
  assert.equal(saved.baseUrl, 'https://dav.example.test/dav')
  assert.equal(saved.namespace, 'dshsync.seal')

  const status = await service.status()
  assert.equal(status.desktop.profile, 'desktop')
  assert.equal(status.desktop.platform, 'darwin')
  assert.equal(status.desktop.supported, true)
  assert.equal(status.desktop.version, '0.2.2-rc.5')
  assert.equal(status.desktop.hostProtocolVersion, 4)
  const { bindingId, ...webdav } = status.secrets.webdav
  assert.ok(Array.isArray(bindingId) && bindingId.length === 16 && bindingId.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))
  assert.deepEqual({ ...status.secrets, webdav }, {
    passphrase: { configured: true },
    webdav: { configured: true, baseUrl: 'https://dav.example.test/dav', username: 'alice', vaultId: 'default', namespace: 'dshsync.seal' },
  })
  assert.equal(status.sync.devices.length, 2)
  assert.equal(status.sync.upgradeFirst, null)
  const serialized = JSON.stringify(status)
  assert.equal(serialized.includes(PASSPHRASE), false)
  assert.equal(serialized.includes(DAV_PASSWORD), false)
})
