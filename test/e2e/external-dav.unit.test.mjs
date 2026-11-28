import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { createExternalDav } from '../../scripts/acceptance/lib/external-dav.mjs'

function fakeDav() {
  const entries = new Map()
  const calls = []
  const fetch = async (url, options) => {
    calls.push({ url: String(url), ...options })
    const path = new URL(url).pathname
    const exists = entries.has(path)
    let status = 200
    let body = null
    if (options.method === 'MKCOL') {
      status = exists ? 405 : 201
      if (!exists) entries.set(path, Buffer.alloc(0))
    } else if (options.method === 'PUT') {
      status = exists ? 412 : 201
      if (!exists) entries.set(path, Buffer.from(options.body))
    } else if (options.method === 'GET') {
      status = exists ? 200 : 404
      body = exists ? entries.get(path) : null
    } else if (options.method === 'PROPFIND') {
      status = exists ? 207 : 404
    } else if (options.method === 'DELETE') {
      status = 204
      for (const key of entries.keys()) if (key === path || key.startsWith(path + '/')) entries.delete(key)
    }
    return new Response(body, { status })
  }
  return { entries, calls, fetch }
}

test('creates a unique owned collection and deletes only after marker verification', async () => {
  const fake = fakeDav()
  const dav = await createExternalDav({ origin: 'http://example.test:8080', username: 'test', password: 'synthetic', fetchImpl: fake.fetch })
  assert.match(dav.namespace, /^dshsync-acc-[a-f0-9]{32}$/)
  assert.equal(fake.entries.size, 2)
  await dav.stop()
  assert.equal(fake.entries.size, 0)
  assert.equal(fake.calls.at(-2).method, 'DELETE')
  assert.equal(fake.calls.at(-2).url, `http://example.test:8080/${dav.namespace}`)
  assert.equal(fake.calls.at(-1).method, 'PROPFIND')
})

test('does not delete if ownership marker changes', async () => {
  const fake = fakeDav()
  const dav = await createExternalDav({ origin: 'http://example.test', username: 'test', password: 'synthetic', fetchImpl: fake.fetch })
  fake.entries.set(`/${dav.namespace}/.dshsync-acceptance-owner`, Buffer.from('other'))
  await assert.rejects(dav.stop(), /ownership/)
  assert.equal(fake.calls.some(call => call.method === 'DELETE'), false)
})

test('rejects redirects and requests outside the owned namespace', async () => {
  const fake = fakeDav()
  const dav = await createExternalDav({ origin: 'http://example.test', username: 'test', password: 'synthetic', fetchImpl: fake.fetch })
  await assert.rejects(dav.request({ method: 'GET', path: '/unowned' }), /scope/)
  assert.equal(fake.calls.every(call => call.redirect === 'manual'), true)
  await assert.rejects(createExternalDav({ origin: 'http://example.test', username: 'test', password: 'synthetic', fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://other.test/' } }) }), /redirect/)
})

test('does not claim or delete an existing collection', async () => {
  let deleted = false
  await assert.rejects(createExternalDav({ origin: 'http://example.test', username: 'test', password: 'synthetic', fetchImpl: async (_url, options) => { if (options.method === 'DELETE') deleted = true; return new Response(null, { status: 405 }) } }), /create/)
  assert.equal(deleted, false)
})

test('external runner refuses unsafe settings before contacting the server and does not print credentials', () => {
  const env = { ...process.env, DSH_ACCEPTANCE_DAV_ORIGIN: 'http://example.test:8080', DSH_ACCEPTANCE_DAV_USERNAME: 'fake-user', DSH_ACCEPTANCE_DAV_PASSWORD: '{{SECRET_5n84xyax}}' }
  for (const args of [
    ['--layers=desktop,product', '--drivers=F0', '--keep'],
    ['--layers=desktop,product', '--drivers=unknown'],
    ['--layers=desktop,product,apache', '--drivers=F0'],
  ]) {
    const result = spawnSync(process.execPath, ['scripts/acceptance/run-acceptance.mjs', '--external-dav', '--tarball=synthetic.tgz', ...args], { env, encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /external DAV requires/)
    assert.equal((result.stdout + result.stderr).includes('{{SECRET_5n84xyax}}'), false)
  }
})

test('deferred collection does not contact server until product preflight completes', async () => {
  const fake = fakeDav()
  const dav = await createExternalDav({ origin: 'http://example.test', username: 'test', password: 'dummy', fetchImpl: fake.fetch, deferAcquire: true })
  assert.equal(fake.calls.length, 0)
  await dav.acquire()
  assert.equal(fake.entries.size, 2)
  await dav.stop()
})

test('oversized DAV response is rejected without buffering the whole stream', async () => {
  const fake = fakeDav()
  const dav = await createExternalDav({ origin: 'http://example.test', username: 'test', password: 'dummy', fetchImpl: fake.fetch })
  const oversized = await createExternalDav({ origin: 'http://example.test', username: 'test', password: 'dummy', deferAcquire: true, fetchImpl: async () => new Response(new Uint8Array(2048)) , maxResponseBytes: 1024 })
  await assert.rejects(oversized.request({ method: 'GET', path: `/${oversized.namespace}/item` }), /response.*limit/)
  await dav.stop()
})

test('failed marker creation reports only the generated collection name and never deletes', async () => {
  let count = 0
  let deleted = false
  await assert.rejects(createExternalDav({ origin: 'http://example.test', username: 'fake', password: 'dummy', fetchImpl: async (_url, options) => {
    if (options.method === 'DELETE') deleted = true
    count++
    return new Response(null, { status: count === 1 ? 201 : 500 })
  } }), error => /^dshsync-acc-[a-f0-9]{32}$/.test(error.namespace) && !error.message.includes('dummy'))
  assert.equal(deleted, false)
})

test('private HTTP approval is scoped to the owned endpoint on both owners', async () => {
  const { approveExternalHttp } = await import('../../scripts/acceptance/lib/external-dav.mjs')
  const patches = []
  const owners = [0, 1].map(index => ({ updateSettings: async patch => { patches.push({ index, patch }); return { settings: patch } } }))
  await approveExternalHttp(owners, 'http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef')
  assert.equal(patches.length, 2)
  assert.deepEqual(patches[0].patch, { allowPlainHttpEndpoints: ['http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef'] })
  await assert.rejects(approveExternalHttp([{ updateSettings: async () => ({ settings: { allowPlainHttpEndpoints: [] } }) }], 'http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef'), /approval/)
})

test('transient external auth is consumed before launching child processes', async () => {
  const { consumeExternalInput } = await import('../../scripts/acceptance/lib/external-dav.mjs')
  const env = { DSH_ACCEPTANCE_DAV_ORIGIN: 'http://example.test', DSH_ACCEPTANCE_DAV_USERNAME: 'fake', DSH_ACCEPTANCE_DAV_PASSWORD: 'dummy', OTHER: 'kept' }
  assert.deepEqual(consumeExternalInput(env), { origin: 'http://example.test', username: 'fake', password: 'dummy' })
  assert.deepEqual(env, { OTHER: 'kept' })
})

test('partial desktop launch stops the owned instances before surfacing failure', async () => {
  const { launchIsolatedDesktops } = await import('../../scripts/acceptance/lib/desktop.mjs')
  const instances = [{ id: 'A' }, { id: 'B' }]
  const stopped = []
  await assert.rejects(launchIsolatedDesktops({
    makeInstance: ({ id }) => instances[id === 'A' ? 0 : 1],
    launch: instance => { if (instance.id === 'B') throw new Error('synthetic launch failure') },
    wait: async () => {},
    stop: async targets => { stopped.push(...targets) },
  }), /synthetic launch failure/)
  assert.deepEqual(stopped, instances)
})

test('finished isolated root retains only sanitized reports', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { retainExternalReports } = await import('../../scripts/acceptance/lib/external-dav.mjs')
  const root = mkdtempSync(join(tmpdir(), 'synthetic-external-'))
  try {
    mkdirSync(join(root, 'instances'))
    writeFileSync(join(root, 'instances', 'synthetic.txt'), 'dummy local input')
    writeFileSync(join(root, 'report.json'), '{"safe":true}')
    writeFileSync(join(root, 'report.md'), 'safe')
    retainExternalReports(root)
    assert.deepEqual(readdirSync(root).sort(), ['report.json', 'report.md'])
    assert.equal(readFileSync(join(root, 'report.md'), 'utf8'), 'safe')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('external report removes raw, encoded and basic-auth forms of transient inputs', async () => {
  const { sanitizeExternalReport } = await import('../../scripts/acceptance/lib/external-dav.mjs')
  const input = { origin: 'http://example.test', username: 'fake', password: 'one word' }
  const report = { notes: ['http://example.test/a fake one word one%20word ZmFrZTpvbmUgd29yZA=='] }
  const text = JSON.stringify(sanitizeExternalReport(report, input))
  for (const value of ['http://example.test', 'fake', 'one word', 'one%20word', 'ZmFrZTpvbmUgd29yZA==']) assert.equal(text.includes(value), false)
})

test('external privacy scenario rejects unsafe order before accessing package or server', () => {
  const env = { ...process.env, DSH_ACCEPTANCE_DAV_ORIGIN: 'http://example.test', DSH_ACCEPTANCE_DAV_USERNAME: 'fake', DSH_ACCEPTANCE_DAV_PASSWORD: 'dummy', DSH_ACCEPTANCE_PACKAGE_SHA256: 'a'.repeat(64) }
  for (const drivers of ['F0,F1,P21,P2', 'F0,P21']) {
    const result = spawnSync(process.execPath, ['scripts/acceptance/run-acceptance.mjs', '--external-dav', '--layers=desktop,product', '--tarball=absent.tgz', `--drivers=${drivers}`], { env, encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /external P(12 and P21|21)/)
    assert.doesNotMatch(result.stderr, /ENOENT/)
  }
})
