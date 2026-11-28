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
 * A minimal, namespace-aware XML reader for one DAV multistatus body.
 *
 * It resolves prefixes through the document's `xmlns` declarations, because a
 * `DAV:collection` element is written with whatever prefix the server chose
 * (`D:collection` in a typical Apache response) while its namespace URI is
 * always `DAV:`.
 */
function parseDavXml(xml) {
  const namespaces = new Map([['xml', 'http://www.w3.org/XML/1998/namespace']])
  const declarations = /xmlns(?::([A-Za-z0-9_.-]+))?\s*=\s*("[^"]*"|'[^']*')/gu
  for (const match of xml.matchAll(declarations)) {
    namespaces.set(match[1] === undefined ? '' : match[1], match[2].slice(1, -1))
  }
  const root = { ns: '', local: '#document', children: [], text: '' }
  const stack = [root]
  const tags = /<(?:"[^"]*"|'[^']*'|[^>"'])*>/gu
  let cursor = 0
  let match
  while ((match = tags.exec(xml)) !== null) {
    const text = xml.slice(cursor, match.index)
    if (text.length > 0) stack.at(-1).text += text
    cursor = tags.lastIndex
    const raw = match[0].slice(1, -1)
    if (raw.startsWith('?') || (raw.startsWith('!') && !/^!DOCTYPE/iu.test(raw))) continue
    if (raw.startsWith('/')) {
      if (stack.length > 1) stack.pop()
      continue
    }
    const selfClosing = raw.endsWith('/')
    const content = selfClosing ? raw.slice(0, -1) : raw
    const space = content.search(/\s/u)
    const qname = (space === -1 ? content : content.slice(0, space)).trim()
    const colon = qname.indexOf(':')
    const prefix = colon === -1 ? '' : qname.slice(0, colon)
    const node = {
      ns: namespaces.get(prefix) ?? '',
      local: colon === -1 ? qname : qname.slice(colon + 1),
      children: [],
      text: '',
    }
    stack.at(-1).children.push(node)
    if (!selfClosing) stack.push(node)
  }
  return root
}

/** The direct DAV children of one node with the given local name. */
function davChildren(node, local) {
  return node.children.filter(child => child.ns === 'DAV:' && child.local === local)
}

/**
 * Whether a depth-0 PROPFIND body proves that the requested resource is a
 * DAV collection.
 *
 * The proof must be a successful (`2xx`) property status on the requested
 * resource whose `resourcetype` carries a `DAV:collection` child element. A
 * populated but childless `resourcetype`, an explicitly closed empty
 * `resourcetype`, a missing property, a failed property status or a response
 * for a different resource all mean the resource is not a collection.
 * @param {Buffer} bytes - the PROPFIND response body.
 * @param {string} [requestedPath] - the requested path, when the caller
 *   knows it, so only that resource can prove the result.
 * @returns {boolean} true when the response proves a collection.
 */
export function describesCollection(bytes, requestedPath = null, basePath = null) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return false
  const text = Buffer.from(bytes).toString('utf8')
  if (text.length === 0) return false
  let document
  try {
    document = parseDavXml(text)
  } catch {
    return false
  }
  const root = document.children.find(node => node.ns === 'DAV:' && node.local === 'multistatus')
  if (root === undefined) return false
  // The server href is absolute from the server root, while the requested
  // path is relative to the transport base, so the base is prepended before
  // the two are compared.
  let wanted = null
  if (requestedPath !== null) {
    const prefix = basePath === null || basePath === '' || basePath === '/' ? '' : canonicalResourcePath(basePath)
    wanted = canonicalResourcePath(`${prefix}${requestedPath}`)
  }
  for (const response of davChildren(root, 'response')) {
    const hrefNode = davChildren(response, 'href')[0]
    if (hrefNode === undefined) continue
    const href = hrefNode.text.trim()
    if (wanted !== null && canonicalResourcePath(href) !== wanted) continue
    for (const propstat of davChildren(response, 'propstat')) {
      const statusNode = davChildren(propstat, 'status')[0]
      const matched = statusNode === undefined ? null : /^HTTP\/\d\.\d\s+(\d{3})/u.exec(statusNode.text.trim())
      if (matched === null) continue
      const code = Number(matched[1])
      if (code < 200 || code >= 300) continue
      const propNode = davChildren(propstat, 'prop')[0]
      if (propNode === undefined) continue
      const resourcetype = davChildren(propNode, 'resourcetype')[0]
      if (resourcetype === undefined) continue
      if (resourcetype.children.some(child => child.ns === 'DAV:' && child.local === 'collection')) return true
    }
  }
  return false
}

/**
 * The comparable form of one DAV href: percent-decoded, without a trailing
 * slash, so `/owned/dsh` and `/owned/dsh/` name the same resource.
 * @param {string} href - the href or requested path.
 * @returns {string} the canonical comparable path.
 */
function canonicalResourcePath(href) {
  const path = href.split(/[?#]/u)[0]
  let decoded = path
  try {
    decoded = decodeURIComponent(path)
  } catch {
    decoded = path
  }
  return decoded.replace(/\/+$/u, '') || '/'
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
  if (!describesCollection(probe?.bytes, targetPath, transport.basePath ?? null)) {
    throw new ProvisionError('DSHSYNC_WEBDAV_NOT_A_COLLECTION', 'The backup path exists but is not a collection')
  }
  return { created, alreadyExisted: created === false, collection: true }
}
