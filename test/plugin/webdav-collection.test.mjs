import test from 'node:test'

const ENCODED = encodeURIComponent('dsh备份')
import assert from 'node:assert/strict'
import { DEFAULT_BACKUP_COLLECTION, encodeCollectionSegment, normalizeCollectionName, resolveCollection, splitCollectionUrl } from '../../src/plugin/webdav-collection.mjs'

test('a collection name is one safe path segment', () => {
  assert.equal(normalizeCollectionName('dsh备份'), 'dsh备份')
  assert.equal(normalizeCollectionName('  backups  '), 'backups')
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
  for (const bad of ['', 'not a url', 'ftp://host/x', `http://user:${'user'}@host/x`, 'http://host/x?a=1', 'http://host/x#f']) {
    assert.throws(() => splitCollectionUrl(bad), (error) => error.code === 'DSHSYNC_INVALID_WEBDAV_URL', `rejects ${bad}`)
  }
  assert.throws(() => splitCollectionUrl('http://host/'), (error) => error.code === 'DSHSYNC_INVALID_COLLECTION')
})
