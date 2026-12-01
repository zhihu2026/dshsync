import test from 'node:test'

const ENCODED = encodeURIComponent('dsh备份')
import assert from 'node:assert/strict'
import { DEFAULT_BACKUP_COLLECTION, encodeCollectionSegment, normalizeCollectionName, resolveCollection, splitCollectionUrl } from '../../src/plugin/webdav-collection.mjs'

test('a collection name is one safe path segment', () => {
  assert.equal(normalizeCollectionName('dsh备份'), 'dsh备份')
  assert.equal(normalizeCollectionName('  backups  '), '  backups  ')
  assert.equal(encodeCollectionSegment('dsh备份'), ENCODED)
  for (const bad of ['', '   ', 'a/b', 'a\\b', '.', '..', 'a\u0000b', 'a\nb', 'x'.repeat(65)]) {
    assert.throws(() => normalizeCollectionName(bad), (error) => error.code === 'DSHSYNC_INVALID_COLLECTION', `rejects ${JSON.stringify(bad)}`)
  }
  assert.throws(() => normalizeCollectionName(42), (error) => error.code === 'DSHSYNC_INVALID_COLLECTION')
})

test('the effective base URL is the server root plus the collection segment', () => {
  const resolved = resolveCollection({ baseUrl: 'http://192.168.1.10:8080/owned', collection: DEFAULT_BACKUP_COLLECTION })
  assert.equal(resolved.collection, DEFAULT_BACKUP_COLLECTION)
  assert.equal(resolved.baseUrl, `http://192.168.1.10:8080/owned/${ENCODED}`)
  assert.equal(resolved.parentUrl, 'http://192.168.1.10:8080/owned')
  assert.equal(resolved.collectionUrl, `http://192.168.1.10:8080/owned/${ENCODED}`)
  const named = resolveCollection({ baseUrl: 'http://192.168.1.10:8080/owned', collection: 'my backups' })
  assert.equal(named.baseUrl, 'http://192.168.1.10:8080/owned/my%20backups')
  assert.equal(named.parentUrl, 'http://192.168.1.10:8080/owned')
  const rootOnly = resolveCollection({ baseUrl: 'http://192.168.1.10:8080', collection: DEFAULT_BACKUP_COLLECTION })
  assert.equal(rootOnly.baseUrl, `http://192.168.1.10:8080/${ENCODED}`)
  assert.equal(rootOnly.parentUrl, 'http://192.168.1.10:8080')
  // Without an explicit collection the URL is kept verbatim, never rewritten.
  const verbatim = resolveCollection({ baseUrl: 'http://192.168.1.10:8080/owned' })
  assert.equal(verbatim.baseUrl, 'http://192.168.1.10:8080/owned')
  assert.equal(verbatim.collection, 'owned')
})

test('an explicit full base URL keeps its collection and is never rewritten', () => {
  const split = splitCollectionUrl(`http://192.168.1.10:8080/owned/${ENCODED}`)
  assert.equal(split.collection, 'dsh备份')
  assert.equal(split.parentUrl, 'http://192.168.1.10:8080/owned')
  assert.equal(split.collectionUrl, `http://192.168.1.10:8080/owned/${ENCODED}`)
  const resolved = resolveCollection({ baseUrl: `http://192.168.1.10:8080/owned/${ENCODED}` })
  assert.equal(resolved.baseUrl, `http://192.168.1.10:8080/owned/${ENCODED}`)
  assert.equal(resolved.collection, DEFAULT_BACKUP_COLLECTION)
})

test('collection URLs refuse unsafe or unusable input', () => {
  for (const bad of ['', 'not a url', 'ftp://host/x', `http://user:${'user'}@host/x`, 'http://@host/x', 'http://host/x?a=1', 'http://host/x#f']) {
    assert.throws(() => splitCollectionUrl(bad), (error) => error.code === 'DSHSYNC_INVALID_WEBDAV_URL', `rejects ${bad}`)
  }
  assert.throws(() => splitCollectionUrl('http://host/'), (error) => error.code === 'DSHSYNC_INVALID_COLLECTION')
})

test('a name containing a percent sign is encoded exactly once and round-trips', () => {
  const resolved = resolveCollection({ baseUrl: 'http://192.168.1.10:8080/owned', collection: 'a%b' })
  assert.equal(resolved.collection, 'a%b')
  assert.equal(resolved.baseUrl, 'http://192.168.1.10:8080/owned/a%25b')
  const split = splitCollectionUrl(resolved.baseUrl)
  assert.equal(split.collection, 'a%b')
  assert.equal(split.collectionUrl, 'http://192.168.1.10:8080/owned/a%25b')
})

test('the collection name is carried decoded into the provisioning layer', async () => {
  const { provisionCollection } = await import('../../src/plugin/webdav-provision.mjs')
  const requests = []
  const transport = {
    basePath: '/owned',
    async mkcol(path) { requests.push(path); return { status: 201 } },
    async propfind(path) {
      requests.push(path)
      return {
        status: 207,
        bytes: Buffer.from(
          '<?xml version="1.0" encoding="utf-8"?>'
          + `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/${encodeURIComponent('a%b')}/</D:href>`
          + '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>'
          + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
          'utf8',
        ),
      }
    },
  }
  const result = await provisionCollection({ transport, collection: 'a%b' })
  assert.equal(result.created, true)
  assert.deepEqual(requests, ['/a%b', '/a%b'], 'the transport receives the decoded name and encodes it once')
})

test('an address that already names the collection is not given a second child', () => {
  const enc = encodeURIComponent('dsh备份')
  const resolved = resolveCollection({ baseUrl: `http://192.168.233.200:8080/${enc}`, collection: 'dsh备份' })
  assert.equal(resolved.baseUrl, `http://192.168.233.200:8080/${enc}`)
  assert.equal(resolved.collection, 'dsh备份')
  assert.equal(resolved.parentUrl, 'http://192.168.233.200:8080')
  assert.equal(resolved.collectionUrl.includes(`/${enc}/${enc}`), false, 'the collection is never doubled')
})

test('a plain root still gains exactly one collection', () => {
  const resolved = resolveCollection({ baseUrl: 'http://192.168.233.200:8080/', collection: 'dsh备份' })
  assert.equal(resolved.baseUrl, `http://192.168.233.200:8080/${encodeURIComponent('dsh备份')}`)
  assert.equal(resolved.parentUrl, 'http://192.168.233.200:8080')
})

test('a custom existing folder keeps its own name', () => {
  const resolved = resolveCollection({ baseUrl: 'http://192.168.233.200:8080/my-own-folder', collection: 'my-own-folder' })
  assert.equal(resolved.baseUrl, 'http://192.168.233.200:8080/my-own-folder')
  assert.equal(resolved.collection, 'my-own-folder')
})
