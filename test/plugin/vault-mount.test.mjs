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

/** An in-process WebDAV endpoint that records every request it receives. */
async function startDav() {
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, depth: req.headers.depth ?? null })
    if (req.method === 'MKCOL') {
      res.writeHead(201)
      res.end()
      return
    }
    if (req.method === 'PROPFIND') {
      const href = req.url.endsWith('/') ? req.url : `${req.url}/`
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' })
      res.end([
        '<?xml version="1.0" encoding="utf-8"?>',
        '<D:multistatus xmlns:D="DAV:">',
        '<D:response>',
        `<D:href>${href}</D:href>`,
        '<D:propstat><D:prop>',
        '<D:resourcetype><D:collection/></D:resourcetype>',
        '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>',
        '</D:response>',
        '</D:multistatus>',
      ].join(''))
      return
    }
    res.writeHead(405)
    res.end()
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

test('the mounted plugin provisions the backup collection over a real WebDAV request', async (t) => {
  const dav = await startDav()
  t.after(() => dav.close())
  const { service, root, dispose } = await mountPlugin()
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  assert.ok(service !== undefined, 'the plugin mounts on the desktop profile')

  const baseUrl = `${dav.origin}/owned`
  await service.saveWebDav({
    baseUrl: `${baseUrl}/${ENCODED}`,
    username: 'owner',
    password: 'pw-fixture-only',
    vaultId: 'default',
  })

  const result = await service.provisionWebDavCollection({})

  assert.equal(result.collection, COLLECTION)
  assert.equal(result.created, true)
  assert.equal(result.collectionUrl, `${baseUrl}/${ENCODED}`)

  const mkcol = dav.requests.find(request => request.method === 'MKCOL')
  assert.ok(mkcol !== undefined, 'the mounted plugin must send MKCOL over the wire')
  assert.equal(mkcol.url, `/owned/${ENCODED}`)
  const probe = dav.requests.find(request => request.method === 'PROPFIND')
  assert.ok(probe !== undefined, 'the mounted plugin must verify the collection over the wire')
  assert.equal(probe.url, `/owned/${ENCODED}`)
  assert.equal(probe.depth, '0', 'the verification is a depth-0 probe of the selected child')
  assert.equal(dav.requests.length, 2, 'only the selected collection is touched')
})
