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
  // The vault compares the requested path in its canonical encoded form, so
  // the name is encoded here exactly as the transport will encode it.
  const requestedPath = `/${encodeURIComponent(name)}`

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
  if (!describesCollection(probe?.bytes, requestedPath, transport.basePath ?? null, transport.origin ?? null)) {
    throw new ProvisionError('DSHSYNC_WEBDAV_NOT_A_COLLECTION', 'The backup path exists but is not a collection')
  }
  return { created, alreadyExisted: created === false, collection: true }
}
