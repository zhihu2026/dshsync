import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createDesktopFacts, createMemoryCredentials, tempDir, createFakeCoordinator } from './helpers.mjs'

const { normalizePlainHttpEndpoint, isPrivateLanEndpoint, requiresPlainHttpPermission, plainHttpPolicy } = await import('../../src/plugin/insecure-http.mjs')

test('private-LAN HTTP endpoints are canonicalized while public/unsafe shapes are refused', () => {
  for (const value of ['http://192.168.233.200:8080/', 'http://192.168.233.200:8080/dav', 'http://10.0.0.5:8080/a/b/', 'http://172.16.4.9:81/x']) {
    const endpoint = normalizePlainHttpEndpoint(value)
    assert.equal(endpoint.endsWith('/') && endpoint.length > 1, false, `${value} canonical form has no trailing slash`)
    assert.equal(isPrivateLanEndpoint(endpoint), true)
    assert.equal(requiresPlainHttpPermission(endpoint), true)
  }
  for (const value of [
    'http://example.com/dav', 'http://8.8.8.8:8080/', 'http://172.32.0.1:8080/',
    'http://192.168.233.200:8080/a/%2e%2e/b',
    'http://192.168.233.200:8080/?x=1', 'http://u:p@192.168.233.200:8080/', 'https://192.168.233.200:8080/',
    'http://127.0.0.1:8080/', 'http://localhost:8080/',
  ]) {
    assert.throws(() => normalizePlainHttpEndpoint(value), undefined, value)
  }
})

test('plain-HTTP permissions are device-local, per endpoint, default off, and never carried implicitly', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [], 'legacy/default records start off')
  await assert.rejects(
    () => settings.update({ allowPlainHttpEndpoints: ['http://example.com/dav'] }),
    (error) => error.code === 'DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT',
  )
  const saved = await settings.update({ allowPlainHttpEndpoints: ['http://192.168.233.200:8080/', 'http://192.168.233.200:8080/dav'] })
  assert.deepEqual(saved.allowPlainHttpEndpoints, ['http://192.168.233.200:8080', 'http://192.168.233.200:8080/dav'])
  const reloaded = createLocalSettings({ file: join(dir, 'settings.json') })
  await reloaded.load()
  assert.deepEqual(reloaded.get().allowPlainHttpEndpoints, ['http://192.168.233.200:8080', 'http://192.168.233.200:8080/dav'])
  assert.equal((await settings.update({ allowPlainHttpEndpoints: [] })).allowPlainHttpEndpoints.length, 0)
})

test('the secret provider stores allowInsecureHttp only when the service authorised the exact endpoint', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator: createFakeCoordinator() },
  })
  const endpoint = 'http://192.168.233.200:8080/'
  await assert.rejects(
    () => service.saveWebDav({ baseUrl: endpoint, username: 'magpie', password: 'synthetic-pass-1', vaultId: 'default' }),
    (error) => error.code === 'DSHSYNC_INSECURE_HTTP_NOT_ALLOWED',
  )
  assert.equal((await secrets.readWebDav()), undefined, 'an unapproved endpoint never stores the password')
  await settings.update({ allowPlainHttpEndpoints: [endpoint] })
  const saved = await service.saveWebDav({ baseUrl: endpoint, username: 'magpie', password: 'synthetic-pass-2', vaultId: 'default' })
  assert.equal(saved.allowInsecureHttp, true)
  const stored = await secrets.readWebDav()
  assert.equal(stored.allowInsecureHttp, true)
  assert.equal(stored.password, 'synthetic-pass-2')
  const described = await secrets.describe()
  assert.equal(described.webdav.allowInsecureHttp, true)
  assert.equal(JSON.stringify(described).includes('synthetic-pass-2'), false)
})

test('HTTPS and loopback stay allowed without permission; changed endpoint needs its own permission and password', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator: createFakeCoordinator() },
  })
  const https = await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: 'synthetic-pass-3' })
  assert.equal(https.allowInsecureHttp ?? false, false)
  const loopback = await service.saveWebDav({ baseUrl: 'http://127.0.0.1:8080/dav', username: 'alice', password: 'synthetic-pass-4' })
  assert.equal(loopback.allowInsecureHttp ?? false, false)
  await settings.update({ allowPlainHttpEndpoints: ['http://192.168.233.200:8080'] })
  await service.saveWebDav({ baseUrl: 'http://192.168.233.200:8080/', username: 'magpie', password: 'synthetic-pass-5' })
  await assert.rejects(
    () => service.saveWebDav({ baseUrl: 'http://192.168.233.201:8080/', username: 'magpie', password: 'synthetic-pass-6' }),
    (error) => error.code === 'DSHSYNC_INSECURE_HTTP_NOT_ALLOWED',
    'approval for one endpoint never covers another',
  )
  await assert.rejects(
    () => service.saveWebDav({ baseUrl: 'http://192.168.233.200:8080/', username: 'other-user' }),
    (error) => error.code === 'DSHSYNC_CONNECTION_REENTRY_REQUIRED',
    'changing the user never reuses the old password',
  )
})

test('the mount exposes the secret provider flag to M6 without any raw secrets', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const endpoint = 'http://192.168.233.200:8080'
  await settings.update({ allowPlainHttpEndpoints: [endpoint] })
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  await secrets.saveWebDav({ baseUrl: endpoint, username: 'magpie', password: 'synthetic-pass-7', allowInsecureHttp: true })
  const webdav = await secrets.readWebDav()
  assert.equal(webdav.allowInsecureHttp, true)
  assert.equal(Object.hasOwn(webdav, 'password'), true)
  const described = JSON.stringify(await secrets.describe())
  assert.equal(described.includes('synthetic-pass-7'), false)
  assert.equal(described.includes('password'), false)
})

test('public HTTP is refused and an in-use endpoint permission cannot be revoked without removing the connection', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator: createFakeCoordinator() },
  })
  await assert.rejects(
    () => service.saveWebDav({ baseUrl: 'http://198.51.100.7:8080/dav', username: 'alice', password: 'opwnjqjcv-mzjp-2' }),
    (error) => error.code === 'DSHSYNC_PUBLIC_HTTP_FORBIDDEN',
  )
  const endpoint = 'http://192.168.233.200:8080'
  await settings.update({ allowPlainHttpEndpoints: ['http://192.168.233.200:8080', 'http://192.168.233.201:8080'] })
  await service.saveWebDav({ baseUrl: endpoint, username: 'magpie', password: 'vtwvpcmxx-tcdg-8' })
  await assert.rejects(
    () => service.updateSettings({ allowPlainHttpEndpoints: ['http://192.168.233.201:8080'] }),
    (error) => error.code === 'DSHSYNC_INSECURE_HTTP_IN_USE',
  )
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, ['http://192.168.233.200:8080', 'http://192.168.233.201:8080'])
  await service.forgetWebDav()
  const removed = await service.updateSettings({ allowPlainHttpEndpoints: ['http://192.168.233.201:8080'] })
  assert.deepEqual(removed.settings.allowPlainHttpEndpoints, ['http://192.168.233.201:8080'])
})


test('legacy lowercase escapes match only the same canonical LAN endpoint and credential binding', async () => {
  const lower = 'http://192.168.1.10:8080/Owned/dsh%e5%a4%87%e4%bb%bd'
  const canonical = 'http://192.168.1.10:8080/Owned/dsh%E5%A4%87%E4%BB%BD'
  assert.equal(normalizePlainHttpEndpoint(lower), canonical)
  assert.equal(plainHttpPolicy(canonical, [lower]).allowInsecureHttp, true)
  assert.equal(plainHttpPolicy(canonical.replace('/Owned/', '/owned/'), [lower]).allowInsecureHttp, false)
  assert.equal(plainHttpPolicy(canonical.replace('/Owned/', '/Owne%64/'), [lower]).allowInsecureHttp, false)

  const dir = await tempDir()
  const file = join(dir, 'settings.json')
  await writeFile(file, JSON.stringify({ version: 1, allowPlainHttpEndpoints: [lower] }))
  const settings = createLocalSettings({ file })
  await settings.load()
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [canonical])
  const credentials = createMemoryCredentials()
  const fakePassword = 'fixture' + '-password'
  credentials.records.set('dshsync/webdav', { kind: 'grant', payload: { baseUrl: lower, username: 'owner', password: fakePassword, vaultId: 'default' } })
  const secrets = createSecretStore({ credentials })
  const saved = await secrets.saveWebDav({ baseUrl: canonical, username: 'owner' })
  assert.equal(saved.baseUrl, canonical)
  assert.equal(saved.password, fakePassword)
  assert.equal((await secrets.readWebDav()).baseUrl, canonical)
  assert.equal(credentials.records.get('dshsync/webdav').payload.baseUrl, lower, 'the legacy coordinator identity remains stable')
  await assert.rejects(() => secrets.saveWebDav({ baseUrl: canonical.replace('/Owned/', '/owned/'), username: 'owner' }), error => error.code === 'DSHSYNC_CONNECTION_REENTRY_REQUIRED')
})
