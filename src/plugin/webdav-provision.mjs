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
 *
 * The collection name is handled **decoded** here: it is validated, then
 * handed to the transport, which percent-encodes it once on the wire. A name
 * is therefore encoded exactly once across resolve → provision → transport,
 * and a name that legitimately contains `%` is not decoded twice.
 * @module dshsync/plugin/webdav-provision
 */

import { normalizeCollectionName } from './webdav-collection.mjs'
import { verifyRequestedCollection } from '../vault/index.mjs'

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

/** Whether a status is a redirect this call must reason about, never follow. */
function isRedirectStatus(status) {
  return status >= 300 && status < 400
}

/** The Location header of one response, or null. */
function locationOf(response) {
  const headers = response?.headers
  if (headers === null || headers === undefined) return null
  if (typeof headers.get === 'function') return headers.get('location')
  return null
}

/** Compare equivalent unreserved bytes without decoding path separators. */
function canonicalRedirectPath(path) {
  if (typeof path !== 'string') return path
  const trimmed = path.replace(/\/+$/u, '').replace(/%[0-9a-f]{2}/giu, triplet => {
    const character = String.fromCharCode(Number.parseInt(triplet.slice(1), 16))
    return /^[A-Za-z0-9._~-]$/u.test(character) ? character : triplet.toUpperCase()
  })
  return trimmed === '' ? '/' : trimmed
}

/**
 * Whether a redirect addresses the very same collection.
 *
 * The redirect is never followed. It is accepted only as evidence that the
 * collection already exists at its canonical address: the target must stay on
 * the approved origin, carry no credentials, and name the same path. A server
 * may add the canonical trailing slash, so the two are compared without it.
 *
 * @param {string|null} location - the Location header of the response.
 * @param {string} origin - the approved server origin.
 * @param {string} path - the canonical path of the selected collection.
 * @returns {boolean} true when the redirect stays on the selected collection.
 */
function redirectStaysOnCollection(location, origin, path) {
  if (typeof location !== 'string' || location.length === 0) return false
  if (typeof origin !== 'string' || origin.length === 0) return false
  let target
  try {
    target = new URL(location, `${origin}${path}`)
  } catch {
    return false
  }
  if (target.username !== '' || target.password !== '') return false
  if (target.origin !== origin) return false
  if (target.search !== '' || target.hash !== '') return false
  return canonicalRedirectPath(target.pathname) === canonicalRedirectPath(path)
}

/**
 * Whether a depth-0 PROPFIND body proves that the requested resource is a
 * collection.
 *
 * The decision is delegated to the vault's own discovery parser, so the plugin
 * and the rest of the vault agree on what a DAV collection is: exactly one
 * usable entry for the requested path, proven by a `DAV:collection` child of
 * `DAV:resourcetype`, with the trailing slash and percent encoding normalized.
 * @param {Buffer} bytes - the PROPFIND response body.
 * @param {string} [requestedPath] - the requested path, relative to the base.
 * @param {string} [basePath] - the transport base path, the resource's parent.
 * @param {string} [origin] - the server origin, needed to resolve a relative
 *   DAV href and to check that an absolute href names the same server.
 * @returns {boolean} true when the response proves a collection.
 */
export function describesCollection(bytes, requestedPath = null, basePath = null, origin = null) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return false
  const text = Buffer.from(bytes).toString('utf8')
  if (text.length === 0) return false
  let result
  try {
    result = verifyRequestedCollection(text, {
      basePath: typeof basePath === 'string' && basePath.length > 0 ? basePath : '/',
      ...(typeof origin === 'string' && origin.length > 0 ? { origin } : {}),
      ...(requestedPath === null ? {} : { requestedPath }),
    })
  } catch {
    return false
  }
  return result.collection === true
}

/**
 * Provision exactly one collection.
 * @param {{
 *   transport: { mkcol: Function, propfind: Function },
 *   collection: string,
 * }} input
 * @returns {Promise<{ created: boolean, alreadyExisted: boolean, collection: boolean }>}
 */
export async function provisionCollection({ transport, collection }) {
  if (transport === null || typeof transport !== 'object') {
    throw new ProvisionError('DSHSYNC_WEBDAV_UNAVAILABLE', 'The WebDAV transport is unavailable')
  }
  if (typeof transport.mkcol !== 'function' || typeof transport.propfind !== 'function') {
    throw new ProvisionError('DSHSYNC_WEBDAV_UNAVAILABLE', 'The WebDAV transport cannot provision a collection')
  }
  let name
  try {
    name = normalizeCollectionName(collection)
  } catch (error) {
    throw new ProvisionError('DSHSYNC_INVALID_COLLECTION', error instanceof Error ? error.message : 'The backup collection is not a single folder name', {})
  }
  // The transport percent-encodes the path itself, so it receives the decoded
  // name and encodes it exactly once on the wire.
  const targetPath = `/${name}`
  // A collection is canonically addressed with a trailing slash; some servers
  // redirect the address without it. The trailing-slash form is the same
  // collection on the same approved origin, never another resource.
  const targetPathSlash = `/${name}/`
  // The vault compares the requested path in its canonical encoded form, so
  // the name is encoded here exactly as the transport will encode it.
  const requestedPath = `/${encodeURIComponent(name)}`
  const requestedPathSlash = `/${encodeURIComponent(name)}/`
  const basePath = typeof transport.basePath === 'string' && transport.basePath.length > 0 ? transport.basePath : '/'
  const basePrefix = basePath.endsWith('/') ? basePath : `${basePath}/`
  const origin = typeof transport.origin === 'string' ? transport.origin : null
  // The canonical path of the selected collection on the approved origin.
  const canonicalPath = `${basePrefix}${encodeURIComponent(name)}`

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
  } else if (isRedirectStatus(mkcolStatus)) {
    // A server that already has the collection answers MKCOL with a redirect
    // to the collection's canonical address. The redirect is not followed; it
    // is only accepted when it names this same collection on this same
    // approved origin.
    if (!redirectStaysOnCollection(locationOf(mkcol), origin, canonicalPath)) {
      throw new ProvisionError('DSHSYNC_WEBDAV_UNSAFE_REDIRECT', 'The server redirected the backup collection to another location', { status: mkcolStatus })
    }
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
  let probeStatus = typeof probe?.status === 'number' ? probe.status : 0
  let probePath = requestedPath
  if (isRedirectStatus(probeStatus)) {
    // The collection is canonically addressed with a trailing slash; address
    // that same collection explicitly rather than following the redirect.
    if (!redirectStaysOnCollection(locationOf(probe), origin, canonicalPath)) {
      throw new ProvisionError('DSHSYNC_WEBDAV_UNSAFE_REDIRECT', 'The server redirected the backup collection to another location', { status: probeStatus })
    }
    try {
      probe = await transport.propfind(targetPathSlash, '0')
    } catch (error) {
      throw new ProvisionError(
        typeof error?.code === 'string' ? error.code : 'DSHSYNC_WEBDAV_REQUEST_FAILED',
        error instanceof Error ? error.message : 'The backup collection could not be verified',
        { status: typeof error?.status === 'number' ? error.status : null },
      )
    }
    probeStatus = typeof probe?.status === 'number' ? probe.status : 0
    probePath = requestedPathSlash
    if (isRedirectStatus(probeStatus)) {
      throw new ProvisionError('DSHSYNC_WEBDAV_UNSAFE_REDIRECT', 'The server redirected the backup collection to another location', { status: probeStatus })
    }
  }
  if (probeStatus !== OK && probeStatus !== MULTI_STATUS) {
    throw new ProvisionError('DSHSYNC_WEBDAV_REQUEST_FAILED', `The backup collection could not be verified (HTTP ${probeStatus})`, { status: probeStatus })
  }
  if (!describesCollection(probe?.bytes, probePath, transport.basePath ?? null, transport.origin ?? null)) {
    throw new ProvisionError('DSHSYNC_WEBDAV_NOT_A_COLLECTION', 'The backup path exists but is not a collection')
  }
  return { created, alreadyExisted: created === false, collection: true }
}
