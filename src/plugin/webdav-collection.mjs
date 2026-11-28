/**
 * WebDAV backup collection naming for DSHSYNC.
 *
 * The named collection is the last path segment of the effective WebDAV base
 * URL. An owner may give a server root plus a collection name (default
 * `dsh备份`); the effective base URL is the root with that single segment
 * appended. An owner caller that already sends an explicit full base URL keeps
 * it verbatim: nothing here rewrites an existing connection.
 *
 * The segment is validated before it reaches the wire: one path segment, no
 * separators, no traversal, no control characters. Only the segment is
 * encoded, so a non-ASCII name such as `dsh备份` travels percent-encoded.
 * @module dshsync/plugin/webdav-collection
 */

export const DEFAULT_BACKUP_COLLECTION = 'dsh备份'
export const MAX_COLLECTION_LENGTH = 64

export class CollectionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CollectionError'
    this.code = code
  }
}

/**
 * Validate one collection name and return it unchanged.
 * @param {unknown} value - the owner supplied collection name.
 * @returns {string} the validated collection name.
 */
export function normalizeCollectionName(value) {
  if (typeof value !== 'string') {
    throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'A backup collection name is required')
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'A backup collection name is required')
  }
  if (trimmed.length > MAX_COLLECTION_LENGTH) {
    throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name is too long')
  }
  if (trimmed === '.' || trimmed === '..') {
    throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name is not a usable folder name')
  }
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name must be a single folder name')
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name contains an unsupported character')
  }
  return trimmed
}

/** One path segment, percent-encoded for the wire. */
export function encodeCollectionSegment(value) {
  return encodeURIComponent(normalizeCollectionName(value))
}

/**
 * Split an effective base URL into its parent collection path and the
 * collection name that is the last segment.
 * @param {string} baseUrl - the effective WebDAV base URL.
 * @returns {{ parentUrl: string, collection: string, collectionUrl: string }}
 */
export function splitCollectionUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'A WebDAV base URL is required')
  }
  let url
  try {
    url = new URL(baseUrl.trim())
  } catch {
    throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV base URL is not a valid URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV base URL must use http or https')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV base URL must not carry credentials, a query or a fragment')
  }
  const segments = url.pathname.split('/').filter(segment => segment.length > 0)
  const decoded = segments.map(segment => {
    try {
      return decodeURIComponent(segment)
    } catch {
      throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV base URL is not valid URL text')
    }
  })
  if (decoded.length === 0) {
    throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The WebDAV base URL must name the backup collection')
  }
  const collection = normalizeCollectionName(decoded.at(-1))
  const parentSegments = decoded.slice(0, -1)
  const parentPath = parentSegments.length === 0 ? '' : `/${parentSegments.map(segment => encodeURIComponent(segment)).join('/')}`
  const parentUrl = `${url.origin}${parentPath}`
  return {
    parentUrl,
    collection,
    collectionUrl: `${parentUrl}/${encodeCollectionSegment(collection)}`,
  }
}

/**
 * Compose the effective base URL for a server root plus a collection name.
 *
 * When `collection` is supplied the base URL is treated as a server root and
 * the single segment is appended. When it is omitted the base URL is used
 * verbatim and the collection is derived from its last segment, so an owner
 * caller that already sends a full base URL is never rewritten.
 * @param {{ baseUrl?: string, collection?: string }} input
 * @returns {{ baseUrl: string, collection: string, collectionUrl: string, parentUrl: string }}
 */
export function resolveCollection(input) {
  const baseUrl = typeof input?.baseUrl === 'string' ? input.baseUrl.trim() : ''
  if (baseUrl.length === 0) {
    throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'A WebDAV server address is required')
  }
  let url
  try {
    url = new URL(baseUrl)
  } catch {
    throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV server address is not a valid URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV server address must use http or https')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV server address must not carry credentials, a query or a fragment')
  }
  const explicit = input?.collection
  if (explicit === undefined || explicit === null || explicit === '') {
    const split = splitCollectionUrl(baseUrl)
    return { baseUrl: split.collectionUrl, collection: split.collection, collectionUrl: split.collectionUrl, parentUrl: split.parentUrl }
  }
  const collection = normalizeCollectionName(explicit)
  const rootPath = url.pathname.replace(/\/+$/u, '')
  // An address that already names the collection is used as it is: a saved
  // connection stores the effective base URL, so appending the name again
  // would produce a doubled path that names a different resource.
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0)
  const last = segments.at(-1)
  let decodedLast = ''
  if (last !== undefined) {
    try {
      decodedLast = decodeURIComponent(last)
    } catch {
      decodedLast = last
    }
  }
  if (decodedLast === collection) {
    const split = splitCollectionUrl(baseUrl)
    return { baseUrl: split.collectionUrl, collection: split.collection, collectionUrl: split.collectionUrl, parentUrl: split.parentUrl }
  }
  const effective = `${url.origin}${rootPath}/${encodeCollectionSegment(collection)}`
  const split = splitCollectionUrl(effective)
  return { baseUrl: effective, collection: split.collection, collectionUrl: split.collectionUrl, parentUrl: split.parentUrl }
}
