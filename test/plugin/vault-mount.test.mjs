import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryCredentials } from './helpers.mjs'

// The DSH Typert protocol is installed by the Desktop app, not by this
// package. Resolving it to a stub lets the real mount path run here.
register('./helpers/typert-protocol-hook.mjs', import.meta.url)

const COLLECTION = 'dsh备份'
const ENCODED = encodeURIComponent(COLLECTION)
const OWNED = '/owned'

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
    requests.push({ method: req.method, url: req.url, depth: req.headers.depth ?? null })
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
    root,
    async dispose() { for (const dispose of disposers) await dispose() },
  }
}

/** Save the WebDAV binding the owner would enter for this endpoint. */
async function bind(service, origin) {
  await service.saveWebDav({
    baseUrl: `${origin}${OWNED}/${ENCODED}`,
    username: 'owner',
    password: 'pw-fixture-only',
    vaultId: 'default',
  })
}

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
  assert.equal(dav.requests.some(request => request.method === 'PROPFIND'), true, 'the collection is proven after the redirect')
  for (const request of dav.requests) {
    assert.ok(request.url.startsWith(`${OWNED}/${ENCODED}`), `every request stays on the selected collection, saw ${request.url}`)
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
