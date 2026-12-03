import { createHash } from 'node:crypto'

import { assertNoSensitiveMarkers, listZipEntries, unsealEnvelope } from './privacy.mjs'

const VAULT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/u
const REVISION = /^[a-f0-9]{64}$/u

/** Reject anything that could escape the namespace before it reaches a URL. */
export function validateVaultId(vaultId) {
  if (typeof vaultId !== 'string' || !VAULT_ID.test(vaultId) || vaultId.includes('..')) {
    throw new Error(`vault id ${JSON.stringify(vaultId)} is not namespace-safe`)
  }
  return vaultId
}

/** The namespace layout M2 publishes, derived independently of product code paths. */
export function vaultPaths(vaultId, basePrefix = '') {
  const id = validateVaultId(vaultId)
  const prefix = typeof basePrefix === 'string' ? basePrefix.replace(/\/+$/u, '') : ''
  const base = `${prefix}/dshsync/v1/${id}`
  return {
    base,
    head: `${base}/snapshots/head.json`,
    revisions: `${base}/snapshots/revisions/`,
    peers: `${base}/peers/`,
  }
}

/**
 * Read the remote head and the sealed revision bytes from a real DAV server with
 * Basic auth. Read-only: GET only, never a conditional write.
 */
export async function readRemoteSnapshot({ dav, vaultId, basePrefix = '' }) {
  const paths = vaultPaths(vaultId, basePrefix)
  const head = await dav.request({ method: 'GET', path: paths.head })
  if (head.status !== 200 || head.bytes === null) {
    return { status: head.status, paths, head: null, headBytes: head.bytes, revisionBytes: null }
  }
  let parsed = null
  try {
    parsed = JSON.parse(head.bytes.toString('utf8'))
  } catch {
    parsed = null
  }
  if (parsed === null || typeof parsed.revision !== 'string' || !REVISION.test(parsed.revision)) {
    return { status: 200, paths, head: parsed, headBytes: head.bytes, revisionBytes: null, invalid: 'head-unparseable' }
  }
  const revision = await dav.request({ method: 'GET', path: `${paths.revisions}${parsed.revision}.seal` })
  return {
    status: 200,
    paths,
    head: parsed,
    headBytes: head.bytes,
    revisionStatus: revision.status,
    revisionBytes: revision.status === 200 ? revision.bytes : null,
  }
}

async function listBackupMembers(dav, directory, timeoutMs) {
  const response = await dav.request({ method: 'PROPFIND', path: directory, headers: { depth: '1' }, timeoutMs })
  if (response.status !== 207 || !response.bytes) throw new Error(`cannot list ${directory}: HTTP ${response.status}`)
  const decodedDirectory = decodeURIComponent(directory)
  const members = new Set()
  let foundDirectory = false
  const resourceHref = /<(?:[\w.-]+:)?response\b[^>]*>\s*<(?:[\w.-]+:)?href\b[^>]*>([^<]+)<\/(?:[\w.-]+:)?href>/giu
  for (const [, href] of response.bytes.toString('utf8').matchAll(resourceHref)) {
    const observed = decodeURIComponent(new URL(href.trim().replaceAll('&amp;', '&'), `http://fixture.test${directory}`).pathname)
    if (observed === decodedDirectory || `${observed}/` === decodedDirectory) {
      foundDirectory = true
      continue
    }
    const member = observed.slice(decodedDirectory.length)
    if (!observed.startsWith(decodedDirectory) || !/^[^/]+\/?$/u.test(member)) throw new Error(`unexpected DAV listing member ${observed} for ${directory}`)
    members.add(member)
  }
  if (!foundDirectory) throw new Error(`PROPFIND did not include the requested directory ${directory}`)
  return [...members].sort()
}

export async function readRemoteSeal({ dav, basePrefix, includeListing = true, timeoutMs }) {
  const directory = `${basePrefix.replace(/\/+$/u, '')}/`
  const path = `${directory}dshsync.seal`
  const response = await dav.request({ method: 'GET', path, timeoutMs })
  const bytes = response.status === 200 ? response.bytes : null
  const result = { path, status: response.status, bytes, revision: bytes === null ? null : createHash('sha256').update(bytes).digest('hex') }
  if (!includeListing) return result
  return { ...result, members: await listBackupMembers(dav, directory, timeoutMs), puts: dav.putCounts(path) }
}

/**
 * Decrypt and inspect a remote snapshot independently: the product's seal and ZIP
 * implementations are not used, so a product bug cannot hide itself.
 */
export function inspectSnapshotArchive({ bytes, passphrase, markers }) {
  const { plaintext, header } = unsealEnvelope(bytes, passphrase)
  const entries = listZipEntries(plaintext)
  assertNoSensitiveMarkers(entries, markers)
  return {
    header,
    entryCount: entries.length,
    entryNames: entries.map(entry => entry.name),
    plaintextBytes: plaintext.length,
  }
}
