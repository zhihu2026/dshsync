import test from 'node:test'
import assert from 'node:assert/strict'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createMemoryCredentials, tempDir } from './helpers.mjs'
import { projectForAction } from '../../src/plugin/redact.mjs'

const PASSWORD = 'pw-secret-value'
const COLLECTION = 'dsh备份'
const ENCODED = encodeURIComponent(COLLECTION)
// The approval covers the effective child URL, not the parent.
const CHILD_ENDPOINT = `http://192.168.1.10:8080/owned/${ENCODED}`

const COLLECTION_BODY = Buffer.from(
  '<?xml version="1.0" encoding="utf-8"?>'
  + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/${encodeURIComponent(COLLECTION)}/</D:href>`
  + '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype>'
  + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
  'utf8',
)
const FILE_BODY = Buffer.from(
  '<?xml version="1.0" encoding="utf-8"?>'
  + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/${encodeURIComponent(COLLECTION)}</D:href>`
  + '<D:propstat><D:prop><D:resourcetype/></D:prop>'
  + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
  'utf8',
)

function fakeVault(responses) {
  const calls = []
  return {
    calls,
    module: {
      createWebDavTransport(options) {
        calls.push({ kind: 'transport', options })
        const baseUrl = options.baseUrl
        return {
          baseUrl,
          basePath: new URL(baseUrl).pathname,
          urlFor(path) { return `${baseUrl}/${encodeURIComponent(path.slice(1))}` },
          async mkcol(path) {
            calls.push({ kind: 'MKCOL', path, baseUrl })
            const next = responses.shift()
            if (next === undefined) throw new Error('unexpected MKCOL')
            if (next instanceof Error) throw next
            return next
          },
          async propfind(path, depth) {
            calls.push({ kind: 'PROPFIND', path, depth, baseUrl })
            const next = responses.shift()
            if (next === undefined) throw new Error('unexpected PROPFIND')
            if (next instanceof Error) throw next
            return next
          },
        }
      },
    },
  }
}

async function harness({ vault, baseUrl = 'http://192.168.1.10:8080/owned', approve = true } = {}) {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: `${dir}/settings.json` })
  await settings.load()
  if (approve) await settings.update({ allowPlainHttpEndpoints: [CHILD_ENDPOINT] })
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  await secrets.saveWebDav({ baseUrl: `${baseUrl}/${encodeURIComponent(COLLECTION)}`, username: 'owner', password: PASSWORD })
  const service = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings,
    secrets,
    desktop: { profile: 'desktop', platform: 'darwin', version: '0.2.2-rc.5', hostProtocolVersion: 4 },
    coordinator: { available: false, reason: 'not-installed', coordinator: null },
    backupModule: { available: false, reason: 'not-installed' },
    vaultModule: vault === undefined ? { available: false, reason: 'not-installed' } : { available: true, reason: null, module: vault.module },
    dshVersion: '0.2.2-rc.5',
  })
  return { service, settings, secrets }
}

test('provisioning creates the selected collection through the vault transport', async () => {
  const vault = fakeVault([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: COLLECTION_BODY },
  ])
  const { service } = await harness({ vault })
  const result = await service.provisionWebDavCollection({ collection: COLLECTION })
  assert.equal(result.collection, COLLECTION)
  assert.equal(result.created, true)
  assert.equal(result.alreadyExisted, false)
  const transport = vault.calls.find(call => call.kind === 'transport')
  assert.equal(transport.options.baseUrl, 'http://192.168.1.10:8080/owned', 'the transport base is the collection parent')
  assert.equal(transport.options.username, 'owner')
  assert.equal(transport.options.allowInsecureHttp, true)
  const requests = vault.calls.filter(call => call.kind === 'MKCOL' || call.kind === 'PROPFIND')
  assert.equal(requests.length, 2)
  assert.equal(requests[0].kind, 'MKCOL')
  assert.equal(requests[0].path, `/${COLLECTION}`)
  assert.equal(requests[1].kind, 'PROPFIND')
  assert.equal(requests[1].path, `/${COLLECTION}`)
  assert.equal(requests[1].depth, '0')
  // The owner must see the actual effective destination, so the collection URL
  // is intentional; the credential never is.
  assert.equal(result.collectionUrl, CHILD_ENDPOINT)
  assert.equal(result.parentUrl, 'http://192.168.1.10:8080/owned')
  const json = JSON.stringify(result)
  assert.equal(json.includes(PASSWORD), false, 'the owner result exposes no credential')
})

test('provisioning refuses an unapproved plain-HTTP endpoint', async () => {
  const vault = fakeVault([])
  const { service } = await harness({ vault: vault.module, approve: false })
  await assert.rejects(
    () => service.provisionWebDavCollection({ collection: COLLECTION }),
    (error) => error.code === 'DSHSYNC_INSECURE_HTTP_NOT_ALLOWED',
  )
  assert.equal(vault.calls.length, 0, 'an unapproved endpoint reaches no request')
})

test('provisioning refuses a plain file at the collection path', async () => {
  const vault = fakeVault([
    { status: 405, ok: false },
    { status: 207, ok: true, bytes: FILE_BODY },
  ])
  const { service } = await harness({ vault })
  await assert.rejects(
    () => service.provisionWebDavCollection({ collection: COLLECTION }),
    (error) => error.code === 'DSHSYNC_WEBDAV_NOT_A_COLLECTION',
  )
})

test('provisioning refuses a collection name that is not a single folder', async () => {
  const vault = fakeVault([])
  const { service } = await harness({ vault })
  for (const bad of ['a/b', '..', 'x'.repeat(65)]) {
    await assert.rejects(
      () => service.provisionWebDavCollection({ collection: bad }),
      (error) => error.code === 'DSHSYNC_INVALID_COLLECTION',
      `rejects ${JSON.stringify(bad)}`,
    )
  }
  assert.equal(vault.calls.length, 0, 'an invalid collection reaches no request')
})

test('provisioning needs a saved connection and the vault library', async () => {
  const vault = fakeVault([])
  const dir = await tempDir()
  const settings = createLocalSettings({ file: `${dir}/settings.json` })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings,
    secrets,
    desktop: { profile: 'desktop', platform: 'darwin', version: '0.2.2-rc.5', hostProtocolVersion: 4 },
    coordinator: { available: false, reason: 'not-installed', coordinator: null },
    backupModule: { available: false, reason: 'not-installed' },
    vaultModule: { available: false, reason: 'not-installed' },
    dshVersion: '0.2.2-rc.5',
  })
  await assert.rejects(
    () => service.provisionWebDavCollection({ collection: COLLECTION }),
    (error) => error.code === 'DSHSYNC_WEBDAV_UNAVAILABLE',
  )
})

test('the provisioned result never carries the connection credential', async () => {
  const vault = fakeVault([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: COLLECTION_BODY },
  ])
  const { service } = await harness({ vault })
  const projected = projectForAction('provisionWebDavCollection', await service.provisionWebDavCollection({ collection: COLLECTION }), [PASSWORD])
  assert.equal(JSON.stringify(projected).includes(PASSWORD), false)
  assert.equal(Object.hasOwn(projected, 'password'), false)
  assert.equal(Object.hasOwn(projected, 'username'), false)
  assert.equal(projected.collection, COLLECTION)
  assert.equal(projected.created, true)
})

test('a requested collection that is not the saved binding is refused before any transport', async () => {
  const vault = fakeVault([])
  const { service } = await harness({ vault })
  await assert.rejects(
    () => service.provisionWebDavCollection({ collection: 'other-folder' }),
    (error) => error.code === 'DSHSYNC_WEBDAV_COLLECTION_MISMATCH',
  )
  assert.equal(vault.calls.length, 0, 'a mismatch creates no transport and issues no request')
})

test('a requested base URL that differs from the saved binding is not a second destination', async () => {
  const vault = fakeVault([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: COLLECTION_BODY },
  ])
  const { service } = await harness({ vault })
  // The saved binding names the collection; a different base URL in the
  // request cannot move the target.
  const result = await service.provisionWebDavCollection({ baseUrl: 'http://192.168.1.10:8080/elsewhere', collection: COLLECTION })
  assert.equal(result.collectionUrl, CHILD_ENDPOINT)
  const transport = vault.calls.find(call => call.kind === 'transport')
  assert.equal(transport.options.baseUrl, 'http://192.168.1.10:8080/owned')
})

test('an expected destination that no longer matches the saved binding is refused', async () => {
  const vault = fakeVault([])
  const { service } = await harness({ vault })
  await assert.rejects(
    () => service.provisionWebDavCollection({ collection: COLLECTION, expectedUrl: 'http://192.168.1.10:8080/elsewhere/other' }),
    (error) => error.code === 'DSHSYNC_WEBDAV_COLLECTION_MISMATCH',
  )
  assert.equal(vault.calls.length, 0, 'a stale page cannot provision a changed binding')
})

test('the expected destination may match the saved binding exactly', async () => {
  const vault = fakeVault([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: COLLECTION_BODY },
  ])
  const { service } = await harness({ vault })
  const result = await service.provisionWebDavCollection({ collection: COLLECTION, expectedUrl: CHILD_ENDPOINT })
  assert.equal(result.collectionUrl, CHILD_ENDPOINT)
  assert.equal(result.created, true)
})


test('provisioning refuses a transport whose concrete URL differs from the saved child', async () => {
  const writes = []
  const vault = { module: { createWebDavTransport() {
    return {
      urlFor: () => 'http://192.168.1.10:8080/owned/sibling',
      async mkcol(path) { writes.push(path); return { status: 201 } },
      async propfind() { throw new Error('must not probe') },
    }
  } } }
  const { service } = await harness({ vault })
  await assert.rejects(() => service.provisionWebDavCollection({ expectedUrl: CHILD_ENDPOINT }), error => error.code === 'DSHSYNC_WEBDAV_COLLECTION_MISMATCH')
  assert.deepEqual(writes, [])
})

test('an explicitly malformed expected destination is rejected before constructing a transport', async () => {
  for (const expectedUrl of ['', null, 42]) {
    const vault = fakeVault([{ status: 201 }, { status: 207, bytes: COLLECTION_BODY }])
    const { service } = await harness({ vault })
    await assert.rejects(() => service.provisionWebDavCollection({ expectedUrl }), error => error.code === 'DSHSYNC_INVALID_WEBDAV_URL')
    assert.deepEqual(vault.calls, [])
  }
})
