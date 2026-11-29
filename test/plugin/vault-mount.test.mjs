import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { createServer, request } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryCredentials } from './helpers.mjs'
import { startLoopbackDav } from '../sync/helpers/loopback-dav.mjs'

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
async function mountPlugin() {
  const { apply } = await import('../../src/plugin/index.mjs')
  const root = await mkdtemp(join(tmpdir(), 'dshsync-mount-'))
  const stateDir = join(root, 'state')
  const profileDir = join(root, 'profile')
  const installAnchor = join(root, 'install')
  await mkdir(stateDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(installAnchor, { recursive: true })
  const runtime = join(root, 'desktop-runtime.json')
  await writeFile(runtime, JSON.stringify({ release: { version: '0.2.2-rc.5', hostProtocolVersion: 4 } }))
  const disposers = []
  const services = new Map()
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
        return { name: 'desktop', home: join(root, 'home'), dir: profileDir, installAnchor }
      }
      return undefined
    },
  }
  await apply(ctx, { stateDir, desktopRuntime: runtime, runtimeVersion: '0.2.2-rc.5', hostProtocolVersion: 4 })
  const service = services.get('dshSync')
  return {
    service,
    ctx,
    root,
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


test('two mounted owners create the folder before A–B–A pairing', async (t) => {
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
  const first = await mountPlugin()
  const second = await mountPlugin()
  t.after(async () => {
    await first.dispose(); await second.dispose()
    await rm(first.root, { recursive: true, force: true }); await rm(second.root, { recursive: true, force: true })
  })
  for (const device of [first, second]) {
    await device.service.saveWebDav({ baseUrl: origin, collection: COLLECTION, username: USERNAME, password: PASSWORD })
    await device.service.savePassphrase({ passphrase: 'two-owner-fixture-seal-phrase' })
  }
  const legacyUrl = `${origin}/${ENCODED.replace(/%[0-9A-F]{2}/gu, triplet => triplet.toLowerCase())}`
  await first.ctx.credentials.modifyRecord('dshsync/webdav', async record => ({ ...record, payload: { ...record.payload, baseUrl: legacyUrl } }))
  const idA = (await first.service.status()).sync.deviceId
  const idB = (await second.service.status()).sync.deviceId
  assert.notEqual(idA, idB)
  await assert.rejects(() => first.service.connect({ pairWith: [idA, idB] }), error => error.code === 'dshsync/connection')
  const folder = await first.service.provisionWebDavCollection({ collection: COLLECTION, expectedUrl: `${origin}/${ENCODED}` })
  assert.equal(folder.created, true)
  const existingFolder = await second.service.provisionWebDavCollection({ collection: COLLECTION, expectedUrl: `${origin}/${ENCODED}` })
  assert.equal(existingFolder.alreadyExisted, true)
  const aFirst = await first.service.connect({ pairWith: [idA, idB] })
  const b = await second.service.connect({ pairWith: [idA, idB] })
  const aAgain = await first.service.connect({ pairWith: [idA, idB] })
  assert.equal(aFirst.paired, false)
  assert.equal(b.paired, true)
  assert.equal(aAgain.paired, true)
  assert.equal((await second.service.status()).sync.paired, true)
  await first.service.saveWebDav({ baseUrl: `${origin}/${ENCODED}`, username: USERNAME })
  const afterEquivalentSave = await first.service.status()
  assert.notEqual(afterEquivalentSave.sync.code, 'connection-changed', 'an equivalent encoding does not change the coordinator connection')
  assert.equal(afterEquivalentSave.sync.paired, true)
})
