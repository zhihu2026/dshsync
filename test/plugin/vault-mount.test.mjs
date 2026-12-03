import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { createHash } from 'node:crypto'
import { createServer, request } from 'node:http'
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryCredentials } from './helpers.mjs'
import { startLoopbackDav } from '../sync/helpers/loopback-dav.mjs'
import { fileItem } from '../sync/helpers/items.mjs'
import { DOCUMENTS_PORT } from '../sync/helpers/world.mjs'
import { decodeSyncArchive } from '../../src/sync/documents.mjs'
import { packSnapshot, unpackSnapshot } from '../../src/vault/snapshot.mjs'

// The DSH Typert protocol is installed by the Desktop app, not by this
// package. Resolving it to a stub lets the real mount path run here.
register('./helpers/typert-protocol-hook.mjs', import.meta.url)

const COLLECTION = 'dsh备份'
const ENCODED = encodeURIComponent(COLLECTION)
const OWNED = '/owned'
const USERNAME = 'owner'
const PASSWORD = 'pw-fixture-only'
const AUTHORIZATION = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`

/** The ordinary Apache multistatus for a collection. */
function collectionBody(href) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:">',
    '<D:response>',
    `<D:href>${href}</D:href>`,
    '<D:propstat><D:prop>',
    '<D:resourcetype><D:collection/></D:resourcetype>',
    '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>',
    '</D:response>',
    '</D:multistatus>',
  ].join('')
}

/**
 * An in-process WebDAV endpoint that records every request it receives and
 * answers from a per-request behaviour. The behaviour returns the status, the
 * headers and the body for one request.
 */
async function startDav(behaviour) {
  const requests = []
  const server = createServer((req, res) => {
    const authenticated = req.headers.authorization === AUTHORIZATION
    requests.push({ method: req.method, url: req.url, depth: req.headers.depth ?? null, authenticated })
    if (!authenticated) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' })
      res.end()
      return
    }
    const answer = behaviour(req) ?? { status: 500 }
    res.writeHead(answer.status, answer.headers ?? {})
    res.end(answer.body ?? '')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    requests,
    origin: `http://127.0.0.1:${port}`,
    async close() { await new Promise((resolve) => server.close(resolve)) },
  }
}

/** Mount the plugin the way the Desktop host does. */
async function mountPlugin({ portableFiles = false } = {}) {
  const { apply } = await import('../../src/plugin/index.mjs')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshsync-mount-')))
  const stateDir = join(root, 'state')
  const profileDir = join(root, 'profile')
  const home = join(root, 'home')
  const agentsHome = join(root, 'agents')
  const installAnchor = join(root, 'install')
  await mkdir(stateDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(installAnchor, { recursive: true })
  const runtime = join(root, 'desktop-runtime.json')
  await writeFile(runtime, JSON.stringify({ release: { version: '0.2.2-rc.5', hostProtocolVersion: 4 } }))
  const disposers = []
  const services = new Map()
  const hostServices = portableFiles ? {
    pluginManager: {
      async listPlugins() { return [] },
      async listBundles() { return [] },
      async installBundle() { assert.fail('the file-only fixture must not install a bundle') },
    },
    configEditor: {
      entries() { return [] },
      async edit() { assert.fail('the file-only fixture must not edit a plugin row') },
    },
    pluginInventory: { async list() { return { entries: [] } } },
    pluginPackages: { packageOf() { return undefined } },
  } : {}
  if (portableFiles) {
    await mkdir(join(home, 'skills'), { recursive: true })
    await mkdir(agentsHome)
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dshsync-fixture-profile',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [] } },
    }))
  }
  const ctx = {
    invocation: { peer: { principal: { kind: 'owner' } } },
    credentials: createMemoryCredentials(),
    logger: { info() {}, warn() {}, error() {} },
    // The plugin registers its disposal effect on mount; a test must run it
    // so the host schedulers do not keep the process alive.
    effect(factory) { disposers.push(factory()) },
    reflect: { provide(name, instance) { services.set(name, instance) }, props: {} },
    get(key) {
      if (key === 'profileContext') {
        return { name: 'desktop', home, dir: profileDir, installAnchor, ...(portableFiles ? { packageManager: { command: '/usr/bin/false' } } : {}) }
      }
      return hostServices[key]
    },
  }
  const previousAgentsHome = process.env.DSH_AGENTS_HOME
  if (portableFiles) process.env.DSH_AGENTS_HOME = agentsHome
  try {
    await apply(ctx, { stateDir, desktopRuntime: runtime, runtimeVersion: '0.2.2-rc.5', hostProtocolVersion: 4 })
  } finally {
    if (portableFiles) {
      if (previousAgentsHome === undefined) delete process.env.DSH_AGENTS_HOME
      else process.env.DSH_AGENTS_HOME = previousAgentsHome
    }
  }
  const service = services.get('dshSync')
  return {
    service,
    ctx,
    root,
    home,
    async dispose() { for (const dispose of disposers) await dispose() },
  }
}

/** Save the WebDAV binding the owner would enter for this endpoint. */
async function bind(service, origin) {
  await service.saveWebDav({
    baseUrl: `${origin}${OWNED}/${ENCODED}`,
    username: USERNAME,
    password: PASSWORD,
    vaultId: 'default',
  })
}

test('provisioning sends MKCOL to the exact saved and asserted encoded child', async (t) => {
  const cases = [
    { name: 'full URL with trailing space', root: '/owned/Team%20', collection: undefined, target: '/owned/Team%20' },
    { name: 'explicit child with surrounding spaces', root: '/owned', collection: ' Team ', target: '/owned/%20Team%20' },
    { name: 'encoded parent boundary', root: '/Owned%20Group', collection: 'Team', target: '/Owned%20Group/Team' },
    { name: 'encoded parent byte stays encoded', root: '/Owned%41', collection: 'Team', target: '/Owned%41/Team' },
    { name: 'literal percent in parent', root: '/a%252Fb', collection: 'Team', target: '/a%252Fb/Team' },
  ]
  for (const entry of cases) {
    await t.test(entry.name, async (subtest) => {
      const dav = await startDav(req => req.method === 'MKCOL'
        ? { status: 201 }
        : { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: collectionBody(`${entry.target}/`) })
      subtest.after(() => dav.close())
      const { service, root, dispose } = await mountPlugin()
      subtest.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
      const saved = await service.saveWebDav({ baseUrl: `${dav.origin}${entry.root}`, collection: entry.collection, username: USERNAME, password: PASSWORD })
      const result = await service.provisionWebDavCollection({ expectedUrl: `${dav.origin}${entry.target}`, collection: entry.collection }).catch(error => error)
      assert.equal(dav.requests[0]?.url, entry.target, 'the actual MKCOL is the owner-asserted child')
      assert.equal(saved.baseUrl, `${dav.origin}${entry.target}`, 'the saved binding names the same child')
      assert.equal(result.collectionUrl, `${dav.origin}${entry.target}`)
      assert.ok(dav.requests.every(request => request.authenticated))
    })
  }
})

test('unrepresentable collection paths are refused before any WebDAV request', async (t) => {
  const dav = await startDav(() => ({ status: 201 }))
  t.after(() => dav.close())
  const { service, ctx, root, dispose } = await mountPlugin()
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  for (const path of ['/owned//Team', '/owned/a%2Fb/Team', '/owned/a%5Cb/Team', '/owned/%2e%2e/Team', '/owned/%ZZ/Team', '/owned/Team%41']) {
    await t.test(path, async () => {
      const baseUrl = `${dav.origin}${path}`
      await assert.rejects(() => service.saveWebDav({ baseUrl, username: USERNAME, password: PASSWORD }))
      if (!path.endsWith('Team%41')) {
        await assert.rejects(() => service.saveWebDav({ baseUrl, collection: 'child', username: USERNAME, password: PASSWORD }))
      }
      await ctx.credentials.modifyRecord('dshsync/webdav', async () => ({ kind: 'grant', payload: { baseUrl, username: USERNAME, password: PASSWORD, vaultId: 'default' } }))
      await assert.rejects(() => service.provisionWebDavCollection({ expectedUrl: baseUrl }))
      assert.deepEqual(dav.requests, [])
    })
  }
})

test('the mounted plugin provisions the backup collection over a real WebDAV request', async (t) => {
  const dav = await startDav((req) => {
    if (req.method === 'MKCOL') return { status: 201 }
    if (req.method === 'PROPFIND') return { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: collectionBody(`${OWNED}/${ENCODED}/`) }
    return { status: 405 }
  })
  t.after(() => dav.close())
  const { service, root, dispose } = await mountPlugin()
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  assert.ok(service !== undefined, 'the plugin mounts on the desktop profile')
  await bind(service, dav.origin)

  const result = await service.provisionWebDavCollection({})

  assert.equal(result.collection, COLLECTION)
  assert.equal(result.created, true)
  assert.equal(result.collectionUrl, `${dav.origin}${OWNED}/${ENCODED}`)
  const mkcol = dav.requests.find(request => request.method === 'MKCOL')
  assert.ok(mkcol !== undefined, 'the mounted plugin must send MKCOL over the wire')
  assert.equal(mkcol.url, `${OWNED}/${ENCODED}`)
  const probe = dav.requests.find(request => request.method === 'PROPFIND')
  assert.ok(probe !== undefined, 'the mounted plugin must verify the collection over the wire')
  assert.equal(probe.depth, '0', 'the verification is a depth-0 probe of the selected child')
  assert.equal(dav.requests.length, 2, 'only the selected collection is touched')
  assert.ok(dav.requests.every(request => request.authenticated), 'each request uses the saved WebDAV credentials')
})

test('the mounted plugin rejects a non-owner before provisioning can reach WebDAV', async (t) => {
  const dav = await startDav(() => ({ status: 201 }))
  t.after(() => dav.close())
  const { service, ctx, root, dispose } = await mountPlugin()
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  await bind(service, dav.origin)
  ctx.invocation = { peer: { principal: { kind: 'agent' } } }

  await assert.rejects(() => service.provisionWebDavCollection({}), error => error.code === 'dshsync/owner-only')
  assert.deepEqual(dav.requests, [])
})

test('an existing Apache collection answered with a redirect is verified instead of failed', async (t) => {
  // Apache answers MKCOL on an existing collection with a redirect to the
  // canonical trailing-slash address of that same collection.
  const dav = await startDav((req) => {
    const canonical = `${OWNED}/${ENCODED}/`
    if (req.method === 'MKCOL') return { status: 301, headers: { Location: canonical } }
    if (req.method === 'PROPFIND') {
      if (req.url.endsWith('/')) return { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: collectionBody(canonical) }
      return { status: 301, headers: { Location: canonical } }
    }
    return { status: 405 }
  })
  t.after(() => dav.close())
  const { service, root, dispose } = await mountPlugin()
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  await bind(service, dav.origin)

  const result = await service.provisionWebDavCollection({})

  assert.equal(result.created, false)
  assert.equal(result.alreadyExisted, true)
  assert.equal(result.collection, COLLECTION)
  assert.deepEqual(dav.requests, [
    { method: 'MKCOL', url: `${OWNED}/${ENCODED}`, depth: null, authenticated: true },
    { method: 'PROPFIND', url: `${OWNED}/${ENCODED}`, depth: '0', authenticated: true },
    { method: 'PROPFIND', url: `${OWNED}/${ENCODED}/`, depth: '0', authenticated: true },
  ], 'the authenticated requests stay on the same collection, including its canonical slash form')
})

test('Apache redirects with lowercase percent escapes still name the selected Unicode collection', async (t) => {
  for (const firstStatus of [201, 301]) {
    await t.test(`MKCOL ${firstStatus}`, async (subtest) => {
      const canonical = `${OWNED}/${ENCODED.replace(/%[0-9A-F]{2}/gu, triplet => triplet.toLowerCase())}/`
      const dav = await startDav((req) => {
        if (req.method === 'MKCOL') return firstStatus === 201 ? { status: 201 } : { status: 301, headers: { Location: canonical } }
        if (req.method === 'PROPFIND') {
          if (req.url.endsWith('/')) return { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: collectionBody(canonical) }
          return { status: 301, headers: { Location: canonical } }
        }
        return { status: 405 }
      })
      subtest.after(() => dav.close())
      const { service, root, dispose } = await mountPlugin()
      subtest.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
      await bind(service, dav.origin)
      const result = await service.provisionWebDavCollection({})
      assert.equal(result.created, firstStatus === 201)
      assert.deepEqual(dav.requests, [
        { method: 'MKCOL', url: `${OWNED}/${ENCODED}`, depth: null, authenticated: true },
        { method: 'PROPFIND', url: `${OWNED}/${ENCODED}`, depth: '0', authenticated: true },
        { method: 'PROPFIND', url: `${OWNED}/${ENCODED}/`, depth: '0', authenticated: true },
      ])
    })
  }
})

test('Apache may unescape an unreserved byte in the parent redirect without changing the write target', async (t) => {
  for (const firstStatus of [201, 301]) {
    await t.test(`MKCOL ${firstStatus}`, async (subtest) => {
      const dav = await startDav(req => {
        if (req.method === 'MKCOL') return firstStatus === 201 ? { status: 201 } : { status: 301, headers: { Location: '/OwnedA/Team/' } }
        if (req.method === 'PROPFIND' && !req.url.endsWith('/')) return { status: 301, headers: { Location: '/OwnedA/Team/' } }
        return { status: 207, headers: { 'Content-Type': 'application/xml' }, body: collectionBody('/OwnedA/Team/') }
      })
      subtest.after(() => dav.close())
      const { service, root, dispose } = await mountPlugin()
      subtest.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
      const target = `${dav.origin}/Owned%41/Team`
      await service.saveWebDav({ baseUrl: `${dav.origin}/Owned%41`, collection: 'Team', username: USERNAME, password: PASSWORD })
      const result = await service.provisionWebDavCollection({ expectedUrl: target })
      assert.equal(result.collectionUrl, target)
      assert.equal(result.created, firstStatus === 201)
      assert.deepEqual(dav.requests.map(request => request.url), ['/Owned%41/Team', '/Owned%41/Team', '/Owned%41/Team/'])
    })
  }
})

test('an existing Apache collection answered with 405 is verified instead of failed', async (t) => {
  const dav = await startDav((req) => {
    if (req.method === 'MKCOL') return { status: 405 }
    if (req.method === 'PROPFIND') return { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: collectionBody(`${OWNED}/${ENCODED}/`) }
    return { status: 405 }
  })
  t.after(() => dav.close())
  const { service, root, dispose } = await mountPlugin()
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  await bind(service, dav.origin)

  const result = await service.provisionWebDavCollection({})

  assert.equal(result.created, false)
  assert.equal(result.alreadyExisted, true)
})

test('a redirect to another server is refused and never followed', async (t) => {
  const dav = await startDav((req) => {
    if (req.method === 'MKCOL') return { status: 301, headers: { Location: 'http://elsewhere.invalid/other/' } }
    return { status: 405 }
  })
  t.after(() => dav.close())
  const { service, root, dispose } = await mountPlugin()
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  await bind(service, dav.origin)

  await assert.rejects(
    () => service.provisionWebDavCollection({}),
    (error) => error.code === 'DSHSYNC_WEBDAV_UNSAFE_REDIRECT',
  )
  assert.equal(dav.requests.some(request => request.method === 'PROPFIND'), false, 'an unsafe redirect stops before any verification')
  for (const request of dav.requests) {
    assert.ok(request.url.startsWith(`${OWNED}/${ENCODED}`), `no request leaves the approved collection, saw ${request.url}`)
  }
})

test('redirects never send saved WebDAV credentials to another target', async (t) => {
  const canary = await startDav(() => ({ status: 500 }))
  t.after(() => canary.close())
  const cases = [
    { name: 'different origin', method: 'MKCOL', location: () => `${canary.origin}/stolen/` },
    { name: 'different path', method: 'MKCOL', location: () => `${OWNED}/sibling/` },
    { name: 'encoded separator is not a boundary', method: 'MKCOL', location: () => `/owned%2F${ENCODED}/` },
    { name: 'path letters differ in case', method: 'MKCOL', location: () => `${OWNED}/Dsh${ENCODED.slice(3)}/` },
    { name: 'credentials in location', method: 'MKCOL', location: origin => `${origin.replace('http://', 'http://other@')}${OWNED}/${ENCODED}/` },
    { name: 'query in location', method: 'MKCOL', location: () => `${OWNED}/${ENCODED}/?other=1` },
    { name: 'fragment in location', method: 'MKCOL', location: () => `${OWNED}/${ENCODED}/#other` },
    { name: 'missing location', method: 'MKCOL', location: () => null },
    { name: 'verification redirects to another origin', method: 'PROPFIND', location: () => `${canary.origin}/stolen/` },
  ]
  for (const entry of cases) {
    await t.test(entry.name, async (subtest) => {
      const dav = await startDav((req) => {
        if (req.method === entry.method) {
          const location = entry.location(dav.origin)
          return { status: 301, headers: location === null ? {} : { Location: location } }
        }
        if (req.method === 'MKCOL') return { status: 201 }
        return { status: 500 }
      })
      subtest.after(() => dav.close())
      const { service, root, dispose } = await mountPlugin()
      subtest.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
      await bind(service, dav.origin)
      await assert.rejects(() => service.provisionWebDavCollection({}), error => error.code === 'DSHSYNC_WEBDAV_UNSAFE_REDIRECT')
      assert.deepEqual(dav.requests.map(({ method, url, authenticated }) => ({ method, url, authenticated })),
        (entry.method === 'MKCOL' ? ['MKCOL'] : ['MKCOL', 'PROPFIND'])
          .map(method => ({ method, url: `${OWNED}/${ENCODED}`, authenticated: true })))
      assert.equal(canary.requests.length, 0)
    })
  }
})

test('a collection proof for another resource is refused', async (t) => {
  const dav = await startDav((req) => {
    if (req.method === 'MKCOL') return { status: 201 }
    if (req.method === 'PROPFIND') {
      // The server answers about a sibling, not the requested collection.
      return { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: collectionBody(`${OWNED}/other-folder/`) }
    }
    return { status: 405 }
  })
  t.after(() => dav.close())
  const { service, root, dispose } = await mountPlugin()
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  await bind(service, dav.origin)

  await assert.rejects(
    () => service.provisionWebDavCollection({}),
    (error) => error.code === 'DSHSYNC_WEBDAV_NOT_A_COLLECTION',
  )
})


test('mounted owners publish, conditionally overwrite, and restore a single WebDAV backup without exchanging IDs', async (t) => {
  const backend = await startLoopbackDav({ auth: { username: USERNAME, password: PASSWORD } })
  t.after(() => backend.close())
  const proxy = createServer((req, res) => {
    if (req.method === 'PROPFIND' && req.url === `/${ENCODED}`) {
      res.writeHead(301, { Location: `/${ENCODED}/` })
      res.end()
      return
    }
    const upstream = request(new URL(req.url, backend.url), { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    })
    upstream.on('error', error => res.destroy(error))
    req.pipe(upstream)
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => proxy.close(resolve)))
  const origin = `http://127.0.0.1:${proxy.address().port}`
  const first = await mountPlugin({ portableFiles: true })
  t.after(async () => { await first.dispose(); await rm(first.root, { recursive: true, force: true }) })
  const second = await mountPlugin({ portableFiles: true })
  t.after(async () => { await second.dispose(); await rm(second.root, { recursive: true, force: true }) })

  const endpoint = `${origin}/${ENCODED}`
  const path = `/${COLLECTION}/dshsync.seal`
  async function assertFolderFiles(files) {
    const response = await fetch(`${endpoint}/`, { method: 'PROPFIND', headers: { Authorization: AUTHORIZATION, Depth: '1' } })
    assert.equal(response.status, 207)
    const hrefs = [...(await response.text()).matchAll(/<D:href>([^<]+)<\/D:href>/gu)].map(([, href]) => href)
    assert.deepEqual(hrefs, [`/${ENCODED}/`, ...files.map(name => `/${ENCODED}/${name}`)])
  }
  const passphrase = 'two-owner-fixture-seal-phrase'
  const publishedText = '# Owner A instructions\n'
  const previousText = '# Owner B instructions\n'
  const previousSkill = join(second.home, 'skills', 'only-on-b.md')
  await writeFile(join(first.home, 'AGENTS.md'), publishedText)
  await writeFile(join(first.home, 'skills', 'shared.md'), '# Initial skill\n')
  await writeFile(join(second.home, 'AGENTS.md'), previousText)
  await writeFile(previousSkill, '# Keep in the undo copy\n')

  for (const device of [first, second]) {
    await device.service.saveWebDav({ baseUrl: origin, collection: COLLECTION, username: USERNAME, password: PASSWORD })
    await device.service.savePassphrase({ passphrase })
    const { desktop, settings } = await device.service.status()
    assert.equal(desktop.hostAdapterAvailable, true, JSON.stringify(desktop))
    assert.equal(settings.mode, 'bidirectional')
    assert.equal(settings.follow, true)
    assert.equal(settings.autoIntervalMinutes, 3)
  }
  const legacyUrl = `${origin}/${ENCODED.replace(/%[0-9A-F]{2}/gu, triplet => triplet.toLowerCase())}`
  await first.ctx.credentials.modifyRecord('dshsync/webdav', async record => ({
    ...record, payload: { ...record.payload, baseUrl: legacyUrl, namespace: 'dshsync/v1/default/' },
  }))
  const originalBinding = (await first.service.status()).secrets.webdav.bindingId
  await assert.rejects(() => first.service.connect({}), { code: 'dshsync/connection' })
  const folder = await first.service.provisionWebDavCollection({ collection: COLLECTION, expectedUrl: endpoint })
  assert.equal(folder.created, true)
  assert.equal(folder.collectionUrl, endpoint)
  const existingFolder = await second.service.provisionWebDavCollection({ collection: COLLECTION, expectedUrl: endpoint })
  assert.equal(existingFolder.alreadyExisted, true)
  assert.equal(existingFolder.collectionUrl, endpoint)

  const firstConfig = await first.service.updateSettings({ follow: false, autoIntervalMinutes: 0, categories: { plugins: false } })
  const secondConfig = await second.service.updateSettings({ mode: 'follow-server', follow: false, autoIntervalMinutes: 0, categories: { plugins: false } })
  assert.equal(firstConfig.settings.mode, 'bidirectional')
  assert.equal(secondConfig.settings.mode, 'follow-server')
  const a = await first.service.connect({})
  assert.equal(a.connected, true)
  assert.equal(a.formatVersion, 2)
  assert.equal(a.namespace, 'dshsync.seal')
  await assertFolderFiles([])

  const publishStart = backend.requests.length
  const seed = await first.service.preview({ silent: true })
  assert.equal(seed.status, 'ready', JSON.stringify(seed))
  assert.equal(seed.confirmation.requiredInput, 'seed')
  const seedRequest = { revision: seed.observation.planRevision, expectedObservationId: seed.observationId }
  const withoutConsent = await first.service.apply(seedRequest)
  assert.equal(withoutConsent.code, 'confirmation-required', JSON.stringify(withoutConsent))
  await assertFolderFiles([])
  const published = await first.service.apply({ ...seedRequest, seed: true })
  assert.equal(published.status, 'applied', JSON.stringify(published))
  await assertFolderFiles(['dshsync.seal'])
  const initialBytes = backend.read(path)
  const initialEtag = backend.files.get(path).etag
  const initialRevision = createHash('sha256').update(initialBytes).digest('hex')
  const snapshot = await decodeSyncArchive(unpackSnapshot(initialBytes, passphrase))
  assert.deepEqual(snapshot.publication, { vaultId: 'default', deviceId: a.deviceId, parentRevision: null })
  assert.deepEqual(snapshot.categories, ['instruction', 'skill'])
  assert.deepEqual(snapshot.items.map(item => item.key), [
    'file:instruction/dsh-home/AGENTS.md',
    'file:skill/dsh-home/shared.md',
  ])
  assert.equal(snapshot.blobs.get(snapshot.items[0].value.contentDigest).toString('utf8'), publishedText)

  const latestText = '# Owner A updated instructions\n'
  await writeFile(join(first.home, 'AGENTS.md'), latestText)
  const update = await first.service.preview({ silent: true })
  assert.equal(update.status, 'ready', JSON.stringify(update))
  const overwritten = await first.service.apply({ revision: update.observation.planRevision, expectedObservationId: update.observationId })
  assert.equal(overwritten.status, 'applied', JSON.stringify(overwritten))
  await assertFolderFiles(['dshsync.seal'])
  const latestBytes = backend.read(path)
  assert.notDeepEqual(latestBytes, initialBytes)
  const latest = await decodeSyncArchive(unpackSnapshot(latestBytes, passphrase))
  assert.deepEqual(latest.publication, { vaultId: 'default', deviceId: a.deviceId, parentRevision: initialRevision })
  assert.deepEqual(latest.items.map(item => item.key), snapshot.items.map(item => item.key))
  assert.equal(latest.blobs.get(latest.items[0].value.contentDigest).toString('utf8'), latestText)
  const revision = createHash('sha256').update(latestBytes).digest('hex')
  const publicationRequests = backend.requests.slice(publishStart)
  const readMethods = ['GET', 'HEAD', 'OPTIONS', 'PROPFIND']
  const publicationWrites = publicationRequests.filter(({ method, path }) => !readMethods.includes(method)
    && !(['PUT', 'DELETE'].includes(method) && /^\/[^/]+\/\.dshsync-probe-[0-9a-f-]+\.probe$/u.test(path)))
  assert.deepEqual(publicationWrites.map(({ method, path, status, headers }) => [method, path, status, headers['if-none-match'], headers['if-match']]), [
    ['PUT', path, 201, '*', undefined],
    ['PUT', path, 204, undefined, initialEtag],
  ])

  const adoptionStart = backend.requests.length
  const b = await second.service.connect({})
  assert.equal(b.connected, true)
  assert.equal(b.formatVersion, 2)
  assert.notEqual(a.deviceId, b.deviceId)
  const adoption = await second.service.preview({ silent: true })
  assert.equal(adoption.status, 'ready', JSON.stringify(adoption))
  assert.equal(adoption.confirmation.requiredInput, 'confirmFirstPull')
  assert.deepEqual(adoption.plan.items.filter(item => item.action !== 'keep').map(item => [item.key, item.action]), [
    ['file:instruction/dsh-home/AGENTS.md', 'pull'],
    ['file:skill/dsh-home/only-on-b.md', 'delete-local'],
    ['file:skill/dsh-home/shared.md', 'pull'],
  ])
  const imported = await second.service.apply({
    revision: adoption.observation.planRevision, expectedObservationId: adoption.observationId, confirmFirstPull: true,
  })
  assert.equal(imported.status, 'applied', JSON.stringify(imported))
  assert.equal(await readFile(join(second.home, 'AGENTS.md'), 'utf8'), latestText)
  assert.equal(await readFile(join(second.home, 'skills', 'shared.md'), 'utf8'), '# Initial skill\n')
  await assert.rejects(readFile(previousSkill), { code: 'ENOENT' })
  const status = await second.service.status()
  assert.equal(status.sync.syncProgress.appliedRevision, revision)
  assert.equal(typeof imported.undoRevision, 'string')
  const undone = await second.service.undo({ revision: imported.undoRevision })
  assert.equal(undone.status, 'undone', JSON.stringify(undone))
  assert.equal(await readFile(join(second.home, 'AGENTS.md'), 'utf8'), previousText)
  assert.equal(await readFile(previousSkill, 'utf8'), '# Keep in the undo copy\n')
  await assert.rejects(readFile(join(second.home, 'skills', 'shared.md')), { code: 'ENOENT' })

  const restorePlan = await second.service.preview({ silent: true })
  await assertFolderFiles(['dshsync.seal'])
  const restored = await second.service.restore({
    expectedHeadGeneration: restorePlan.observation.headGeneration,
    confirmationTag: restorePlan.observation.confirmationTag,
    expectedObservationId: restorePlan.observationId,
  })
  assert.equal(restored.status, 'applied', JSON.stringify(restored))
  assert.equal(await readFile(join(second.home, 'AGENTS.md'), 'utf8'), latestText)
  assert.equal(await readFile(join(second.home, 'skills', 'shared.md'), 'utf8'), '# Initial skill\n')
  await assert.rejects(readFile(previousSkill), { code: 'ENOENT' })
  await assertFolderFiles(['dshsync.seal'])
  assert.equal(typeof restored.restoreRevision, 'string')
  const restoreUndone = await second.service.restoreUndo({ restoreRevision: restored.restoreRevision })
  assert.equal(restoreUndone.status, 'undone', JSON.stringify(restoreUndone))
  assert.equal(await readFile(join(second.home, 'AGENTS.md'), 'utf8'), previousText)
  assert.equal(await readFile(previousSkill, 'utf8'), '# Keep in the undo copy\n')
  await assert.rejects(readFile(join(second.home, 'skills', 'shared.md')), { code: 'ENOENT' })

  const saved = await first.service.saveWebDav({ baseUrl: endpoint, username: USERNAME })
  assert.deepEqual(saved.bindingId, originalBinding)
  assert.equal(saved.namespace, 'dshsync.seal')
  const afterEquivalentSave = await first.service.status()
  assert.equal(afterEquivalentSave.sync.connected, true)
  assert.notEqual(afterEquivalentSave.sync.code, 'connection-changed')
  assert.equal(afterEquivalentSave.sync.syncProgress.appliedRevision, revision)
  assert.equal((await first.service.connect({})).connected, true)
  await second.service.saveWebDav({ baseUrl: endpoint, username: USERNAME, vaultId: 'other-space' })
  await assert.rejects(() => second.service.connect({}), { code: 'dshsync/snapshot-vault-mismatch' })
  const adoptedRequests = backend.requests.slice(adoptionStart)
  assert.ok(adoptedRequests.some(({ method, path: requestedPath }) => method === 'GET' && requestedPath === path))
  assert.deepEqual(adoptedRequests.filter(({ method }) => !readMethods.includes(method)), [])
  assert.ok(backend.requests.every(({ path }) => !path.includes('/peers/')))
  assert.deepEqual(backend.read(path), latestBytes)
  await assertFolderFiles(['dshsync.seal'])
})

test('a mounted owner can adopt a legacy WebDAV backup with read-only requests', async (t) => {
  const backend = await startLoopbackDav({ auth: { username: USERNAME, password: PASSWORD } })
  t.after(() => backend.close())
  const device = await mountPlugin({ portableFiles: true })
  t.after(async () => { await device.dispose(); await rm(device.root, { recursive: true, force: true }) })
  const passphrase = 'fixture passphrase for the legacy archive'
  const oldText = '# Legacy instructions\n'
  const { item, blob } = fileItem('instruction', 'dsh-home', 'AGENTS.md', oldText)
  const entries = await DOCUMENTS_PORT.encode({
    items: [item], source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'darwin', profile: 'legacy' }, readBlob: () => blob,
  })
  const sealed = packSnapshot(entries, passphrase)
  const revision = createHash('sha256').update(sealed).digest('hex')
  const legacySnapshots = '/dshsync/v1/default/snapshots'
  const headPath = `${legacySnapshots}/head.json`
  const revisionPath = `${legacySnapshots}/revisions/${revision}.seal`
  const head = Buffer.from(JSON.stringify({
    format: 'dshsync.head/1', generation: 'b82e7a74-165f-4ac0-9437-35b63b6fbd17', revision, parent: null,
    deviceId: 'dev-legacy', createdAt: '2026-01-01T00:00:00.000Z',
  }))
  backend.seedFile(headPath, head)
  backend.seedFile(revisionPath, sealed)
  const originalCollections = backend.collectionPaths()

  await device.service.saveWebDav({ baseUrl: backend.url, username: USERNAME, password: PASSWORD })
  await device.service.savePassphrase({ passphrase })
  await device.service.updateSettings({ mode: 'follow-server', follow: false, autoIntervalMinutes: 0, categories: { plugins: false, skills: false } })
  const connected = await device.service.connect({})
  assert.equal(connected.connected, true)
  const preview = await device.service.preview({ silent: true })
  assert.equal(preview.status, 'ready', JSON.stringify(preview))
  assert.equal(preview.confirmation.requiredInput, 'confirmFirstPull')
  const imported = await device.service.apply({ revision: preview.observation.planRevision, expectedObservationId: preview.observationId, confirmFirstPull: true })
  assert.equal(imported.status, 'applied', JSON.stringify(imported))
  assert.equal(await readFile(join(device.home, 'AGENTS.md'), 'utf8'), oldText)
  assert.ok(backend.requests.some(({ method, path }) => method === 'GET' && path === revisionPath))
  assert.deepEqual(backend.requests.filter(({ method }) => !['GET', 'HEAD', 'OPTIONS', 'PROPFIND'].includes(method)), [])
  assert.deepEqual(backend.filePaths(), [headPath, revisionPath])
  assert.deepEqual(backend.collectionPaths(), originalCollections)
  assert.deepEqual(backend.read(headPath), head)
  assert.deepEqual(backend.read(revisionPath), sealed)
})
