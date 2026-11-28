/**
 * Explicit owner provisioning of one WebDAV backup collection.
 *
 * The call is deliberately narrow: it provisions exactly the selected
 * collection, never its parent or any sibling. It issues at most two
 * requests, both against the selected child:
 *
 *   1. `MKCOL` on the child, and
 *   2. a depth-0 `PROPFIND` on that same child, to confirm the target is a
 *      collection rather than an ordinary file.
 *
 * The transport is created with the collection's immediate parent as its
 * base, so the wire URL for the child is exactly the effective approved child
 * URL. Redirects are never followed, the credentials are used for this call
 * only, and an existing collection is verified rather than recreated.
 * @module dshsync/plugin/webdav-provision
 */

export class ProvisionError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'ProvisionError'
    this.code = code
    Object.assign(this, details)
  }
}

/** HTTP status classes this call treats as a definite outcome. */
const CREATED = 201
const OK = 200
const NO_CONTENT = 204
const MULTI_STATUS = 207
const METHOD_NOT_ALLOWED = 405
const CONFLICT = 409

/**
 * Whether a PROPFIND response body describes a collection rather than a file.
 * The depth-0 body lists the resource itself; a collection carries a
 * `resourcetype` child element, a plain file does not.
 * @param {Buffer} bytes - the PROPFIND response body.
 * @returns {boolean} true when the response describes a collection.
 */
export function describesCollection(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return false
  const text = Buffer.from(bytes).toString('utf8')
  if (text.length === 0) return false
  if (/<[A-Za-z0-9]*:?resourcetype\s*\/?>/iu.test(text) === false) return false
  // An empty resourcetype element means a non-collection resource.
  const empty = /<[A-Za-z0-9]*:?resourcetype\s*\/\s*>/iu.test(text)
  return empty === false
}

/**
 * Provision exactly one collection.
 * @param {{
 *   transport: { mkcol: Function, propfind: Function },
 *   collectionPath: string,
 *   fetchImpl?: Function,
 * }} input
 * @returns {Promise<{ created: boolean, alreadyExisted: boolean, collection: boolean }>}
 */
export async function provisionCollection({ transport, collectionPath }) {
  if (transport === null || typeof transport !== 'object') {
    throw new ProvisionError('DSHSYNC_WEBDAV_UNAVAILABLE', 'The WebDAV transport is unavailable')
  }
  if (typeof transport.mkcol !== 'function' || typeof transport.propfind !== 'function') {
    throw new ProvisionError('DSHSYNC_WEBDAV_UNAVAILABLE', 'The WebDAV transport cannot provision a collection')
  }
  if (typeof collectionPath !== 'string' || !collectionPath.startsWith('/') || collectionPath.includes('//')) {
    throw new ProvisionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection path is not a single collection path')
  }
  const segments = collectionPath.split('/').slice(1)
  if (segments.length !== 1 || segments[0] === '' || segments[0] === '.' || segments[0] === '..') {
    throw new ProvisionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection path is not a single collection path')
  }
  let decoded
  try {
    decoded = decodeURIComponent(segments[0])
  } catch {
    throw new ProvisionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection path is not valid URL text')
  }
  if (decoded.length === 0 || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
    throw new ProvisionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection path is not a single collection path')
  }
  // The transport percent-encodes the path itself, so hand it the decoded
  // single segment; passing an encoded segment would double-encode it.
  const targetPath = `/${decoded}`

  let created = false
  let mkcol
  try {
    mkcol = await transport.mkcol(targetPath)
  } catch (error) {
    throw new ProvisionError(
      typeof error?.code === 'string' ? error.code : 'DSHSYNC_WEBDAV_REQUEST_FAILED',
      error instanceof Error ? error.message : 'The backup collection could not be created',
      { status: typeof error?.status === 'number' ? error.status : null },
    )
  }
  const mkcolStatus = typeof mkcol?.status === 'number' ? mkcol.status : 0
  if (mkcolStatus === CREATED) created = true
  else if (mkcolStatus === OK || mkcolStatus === NO_CONTENT || mkcolStatus === METHOD_NOT_ALLOWED || mkcolStatus === CONFLICT) {
    // The collection already exists, or the server refuses MKCOL here; the
    // PROPFIND below decides whether the target is usable.
    created = false
  } else {
    throw new ProvisionError('DSHSYNC_WEBDAV_REQUEST_FAILED', `The backup collection could not be created (HTTP ${mkcolStatus})`, { status: mkcolStatus })
  }

  let probe
  try {
    probe = await transport.propfind(targetPath, '0')
  } catch (error) {
    throw new ProvisionError(
      typeof error?.code === 'string' ? error.code : 'DSHSYNC_WEBDAV_REQUEST_FAILED',
      error instanceof Error ? error.message : 'The backup collection could not be verified',
      { status: typeof error?.status === 'number' ? error.status : null },
    )
  }
  const probeStatus = typeof probe?.status === 'number' ? probe.status : 0
  if (probeStatus !== OK && probeStatus !== MULTI_STATUS) {
    throw new ProvisionError('DSHSYNC_WEBDAV_REQUEST_FAILED', `The backup collection could not be verified (HTTP ${probeStatus})`, { status: probeStatus })
  }
  if (!describesCollection(probe?.bytes)) {
    throw new ProvisionError('DSHSYNC_WEBDAV_NOT_A_COLLECTION', 'The backup path exists but is not a collection')
  }
  return { created, alreadyExisted: created === false, collection: true }
}
