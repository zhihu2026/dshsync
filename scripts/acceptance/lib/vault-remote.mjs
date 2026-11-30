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
