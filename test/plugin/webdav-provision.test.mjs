import test from 'node:test'
import assert from 'node:assert/strict'
import { describesCollection, provisionCollection } from '../../src/plugin/webdav-provision.mjs'

function recordingTransport(responses, { basePath = '/owned', origin = 'http://dav.example.test:8080' } = {}) {
  const calls = []
  return {
    calls,
    basePath,
    origin,
    async mkcol(path) {
      calls.push({ method: 'MKCOL', path })
      const next = responses.shift()
      if (next === undefined) throw new Error('unexpected MKCOL')
      if (next instanceof Error) throw next
      return next
    },
    async propfind(path, depth) {
      calls.push({ method: 'PROPFIND', path, depth })
      const next = responses.shift()
      if (next === undefined) throw new Error('unexpected PROPFIND')
      if (next instanceof Error) throw next
      return next
    },
  }
}

const COLLECTION = 'dsh备份'
const HREF = encodeURIComponent(COLLECTION)
const COLLECTION_BODY = Buffer.from(
  `<?xml version="1.0" encoding="utf-8"?>`
  + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/${HREF}/</D:href>`
  + `<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype>`
  + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
  'utf8',
)
// A plain file, in the typical Apache shape: an explicitly closed, empty
// resourcetype with no DAV:collection child.
const FILE_BODY = Buffer.from(
  `<?xml version="1.0" encoding="utf-8"?>`
  + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/${HREF}</D:href>`
  + '<D:propstat><D:prop><D:resourcetype></D:resourcetype>'
  + '<D:getcontentlength>12</D:getcontentlength></D:prop>'
  + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
  'utf8',
)
// A resource with a populated but childless resourcetype: still not a collection.
const NOT_COLLECTION_BODY = Buffer.from(
  `<?xml version="1.0" encoding="utf-8"?>`
  + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/${HREF}</D:href>`
  + '<D:propstat><D:prop><D:resourcetype><D:something/></D:resourcetype></D:prop>'
  + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
  'utf8',
)
// A failed property status: not a usable collection proof.
const FAILED_PROPSTAT_BODY = Buffer.from(
  `<?xml version="1.0" encoding="utf-8"?>`
  + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/${HREF}</D:href>`
  + '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>'
  + '<D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response></D:multistatus>',
  'utf8',
)

test('provisioning creates the selected collection and verifies it', async () => {
  const transport = recordingTransport([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: COLLECTION_BODY },
  ])
  const result = await provisionCollection({ transport, collection: 'dsh备份' })
  assert.deepEqual(result, { created: true, alreadyExisted: false, collection: true })
  assert.deepEqual(transport.calls, [
    { method: 'MKCOL', path: '/dsh备份' },
    { method: 'PROPFIND', path: '/dsh备份', depth: '0' },
  ])
})

test('provisioning is idempotent for an existing collection', async () => {
  const transport = recordingTransport([
    { status: 405, ok: false },
    { status: 207, ok: true, bytes: COLLECTION_BODY },
  ])
  const result = await provisionCollection({ transport, collection: 'dsh备份' })
  assert.deepEqual(result, { created: false, alreadyExisted: true, collection: true })
  assert.equal(transport.calls.length, 2, 'an existing collection is verified, not recreated')
})

test('provisioning refuses an ordinary file at the collection path', async () => {
  const transport = recordingTransport([
    { status: 405, ok: false },
    { status: 207, ok: true, bytes: FILE_BODY },
  ])
  await assert.rejects(
    () => provisionCollection({ transport, collection: 'dsh备份' }),
    (error) => error.code === 'DSHSYNC_WEBDAV_NOT_A_COLLECTION',
  )
  assert.deepEqual(transport.calls.map(call => call.method), ['MKCOL', 'PROPFIND'])
})

test('provisioning never touches the parent or a sibling', async () => {
  const transport = recordingTransport([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: COLLECTION_BODY },
  ])
  await provisionCollection({ transport, collection: 'dsh备份' })
  for (const call of transport.calls) {
    assert.equal(call.path, '/dsh备份', 'every request targets the selected collection')
    assert.notEqual(call.path, '/')
    assert.notEqual(call.path, '')
  }
  assert.equal(transport.calls.some(call => call.depth !== undefined && call.depth !== '0'), false, 'the probe is depth-0')
})

test('provisioning reports a refused or failed request without claiming success', async () => {
  const refused = recordingTransport([{ status: 403, ok: false }])
  await assert.rejects(
    () => provisionCollection({ transport: refused, collection: 'dsh备份' }),
    (error) => error.code === 'DSHSYNC_WEBDAV_REQUEST_FAILED' && error.status === 403,
  )
  const failed = recordingTransport([Object.assign(new Error('network down'), { code: 'NETWORK' })])
  await assert.rejects(
    () => provisionCollection({ transport: failed, collection: 'dsh备份' }),
    (error) => error.code === 'NETWORK',
  )
})

test('provisioning refuses a name that is not a single collection folder', async () => {
  const transport = recordingTransport([])
  for (const bad of ['', 'a/b', '/a', '..', 'x'.repeat(65)]) {
    await assert.rejects(
      () => provisionCollection({ transport, collection: bad }),
      (error) => error.code === 'DSHSYNC_INVALID_COLLECTION',
      `rejects ${JSON.stringify(bad)}`,
    )
  }
  assert.equal(transport.calls.length, 0, 'an invalid path reaches no request')
})

test('a PROPFIND body without a DAV collection resourcetype is not a collection', () => {
  const base = '/owned'
  const requested = `/${HREF}`
  assert.equal(describesCollection(COLLECTION_BODY, requested, base), true)
  assert.equal(describesCollection(FILE_BODY, requested, base), false)
  assert.equal(describesCollection(NOT_COLLECTION_BODY, requested, base), false)
  assert.equal(describesCollection(FAILED_PROPSTAT_BODY, requested, base), false)
  assert.equal(describesCollection(Buffer.alloc(0), requested, base), false)
})

test('provisioning accepts a relative collection href through the real transport shape', async () => {
  const relative = Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:multistatus xmlns:D="DAV:"><D:response><D:href>dsh备份/</D:href>'
    + '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>'
    + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
    'utf8',
  )
  const transport = recordingTransport([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: relative },
  ])
  const result = await provisionCollection({ transport, collection: 'dsh备份' })
  assert.equal(result.created, true)
})

test('provisioning accepts a same-origin absolute collection href', async () => {
  const absolute = Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>'
    + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>http://dav.example.test:8080/owned/${HREF}/</D:href>`
    + '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>'
    + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
    'utf8',
  )
  const transport = recordingTransport([
    { status: 405, ok: false },
    { status: 207, ok: true, bytes: absolute },
  ])
  const result = await provisionCollection({ transport, collection: 'dsh备份' })
  assert.equal(result.created, false)
  assert.equal(result.alreadyExisted, true)
})

test('provisioning refuses a collection href for another server', async () => {
  const foreign = Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>'
    + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>http://other.example.test:8080/owned/${HREF}/</D:href>`
    + '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>'
    + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
    'utf8',
  )
  const transport = recordingTransport([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: foreign },
  ])
  await assert.rejects(
    () => provisionCollection({ transport, collection: 'dsh备份' }),
    (error) => error.code === 'DSHSYNC_WEBDAV_NOT_A_COLLECTION',
  )
})

test('provisioning refuses a response about another resource through the real transport shape', async () => {
  const other = Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:multistatus xmlns:D="DAV:"><D:response><D:href>other/</D:href>'
    + '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>'
    + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
    'utf8',
  )
  const transport = recordingTransport([
    { status: 201, ok: true },
    { status: 207, ok: true, bytes: other },
  ])
  await assert.rejects(
    () => provisionCollection({ transport, collection: 'dsh备份' }),
    (error) => error.code === 'DSHSYNC_WEBDAV_NOT_A_COLLECTION',
  )
})
