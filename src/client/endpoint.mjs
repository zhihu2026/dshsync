export function createEndpointTools() {
  const DEFAULT_BACKUP_COLLECTION = 'dsh备份'
  const MAX_COLLECTION_LENGTH = 64

  class CollectionError extends Error {
    constructor(code, message) {
      super(message)
      this.name = 'CollectionError'
      this.code = code
    }
  }

  function normalizeCollectionName(value) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'A backup collection name is required')
    }
    if (value.length > MAX_COLLECTION_LENGTH) {
      throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name is too long')
    }
    if (value === '.' || value === '..' || value.includes('/') || value.includes('\\') || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name must be a safe single folder name')
    }
    try { encodeURIComponent(value) } catch {
      throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name is not valid URL text')
    }
    return value
  }

  function encodeCollectionSegment(value) {
    return encodeURIComponent(normalizeCollectionName(value))
  }

  function canonicalEndpoint(value) {
    if (typeof value !== 'string' || value.length === 0 || value !== value.trim()
      || /[\\\u0000-\u001f\u007f?#]/u.test(value)) {
      throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address must be a complete URL without whitespace, credentials, query or fragment')
    }
    const match = /^(https?):\/\/([^/?#\\]+)(\/[^?#]*)?$/iu.exec(value)
    if (match === null) throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address must use http or https')
    if (match[2].includes('@')) throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address must not embed credentials')
    const rawPath = match[3] ?? ''
    const segments = rawPath === '' || rawPath === '/' ? [] : rawPath.slice(1).split('/')
    if (segments.at(-1) === '') segments.pop()
    for (const segment of segments) {
      let text
      try { text = decodeURIComponent(segment) } catch {
        throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV path is not valid URL text')
      }
      if (text.length === 0 || text === '.' || text === '..' || /[/\\\u0000-\u001f\u007f]/u.test(text)) {
        throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV path contains an unsafe segment')
      }
    }
    let url
    try { url = new URL(value) } catch {
      throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address is not a valid URL')
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address must not carry credentials, query or fragment')
    }
    const path = url.pathname.replace(/\/$/u, '').replace(/%[0-9a-f]{2}/giu, triplet => triplet.toUpperCase())
    return `${url.origin}${path}`
  }

  function splitCollectionUrl(baseUrl) {
    const canonical = canonicalEndpoint(baseUrl)
    const url = new URL(canonical)
    const path = url.pathname === '/' ? '' : url.pathname
    if (path === '') throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The WebDAV address must name the backup collection')
    const index = path.lastIndexOf('/')
    const child = path.slice(index + 1)
    const collection = normalizeCollectionName(decodeURIComponent(child))
    if (encodeCollectionSegment(collection) !== child) {
      throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The backup folder cannot be represented without changing its path')
    }
    const parentUrl = `${url.origin}${path.slice(0, index)}`
    return { parentUrl, collection, collectionUrl: canonical }
  }

  function resolveCollection(input) {
    const baseUrl = canonicalEndpoint(input?.baseUrl)
    const explicit = input?.collection
    if (explicit === undefined || explicit === null || explicit === '') {
      const split = splitCollectionUrl(baseUrl)
      return { baseUrl: split.collectionUrl, ...split }
    }
    const collection = normalizeCollectionName(explicit)
    const url = new URL(baseUrl)
    const path = url.pathname === '/' ? '' : url.pathname
    const last = path === '' ? null : decodeURIComponent(path.slice(path.lastIndexOf('/') + 1))
    const split = splitCollectionUrl(last === collection ? baseUrl : `${baseUrl}/${encodeCollectionSegment(collection)}`)
    return { baseUrl: split.collectionUrl, ...split }
  }

  return { CollectionError, DEFAULT_BACKUP_COLLECTION, MAX_COLLECTION_LENGTH, normalizeCollectionName, encodeCollectionSegment, canonicalEndpoint, splitCollectionUrl, resolveCollection }
}
