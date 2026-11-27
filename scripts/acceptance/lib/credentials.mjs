import { createHash, createHmac } from 'node:crypto'

const RECORD_KEY = 'client-connection/browser-session'
const SECRET_BYTES = 32
const DOCUMENT_VERSION = 1
const RECORD_VERSION = 1

function base64url(value) {
  return Buffer.from(value).toString('base64url')
}

/**
 * Parse the one credential record the Desktop owner transport derives cookies from.
 * Returns `{ secret }` or `{ secret: null, reason }`; never returns other records.
 */
export function parseBrowserSessionSecret(text) {
  if (typeof text !== 'string') return { secret: null, reason: 'credential document is not text' }
  const lines = text.split(/\r?\n/u)
  const rootVersion = /^version:\s*(?<value>\S+)\s*$/u.exec(lines.find(line => line.startsWith('version:')) ?? '')
  if (rootVersion?.groups?.value !== String(DOCUMENT_VERSION)) {
    return { secret: null, reason: 'credential document does not declare version 1' }
  }
  const recordsAt = lines.findIndex(line => line === 'records:')
  if (recordsAt < 0) return { secret: null, reason: 'credential document has no records section' }
  let keyAt = -1
  for (let index = recordsAt + 1; index < lines.length; index += 1) {
    if (/^\S/u.test(lines[index]) && lines[index] !== '') break
    if (lines[index] === `  ${RECORD_KEY}:`) { keyAt = index; break }
  }
  if (keyAt < 0) return { secret: null, reason: 'no client-connection/browser-session record' }
  let kind = null
  let payloadVersion = null
  let encoded = null
  for (let index = keyAt + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line !== '' && !line.startsWith('    ')) break
    const kindMatch = /^\s{4}kind:\s*(\S+)\s*$/u.exec(line)
    if (kindMatch) kind = kindMatch[1]
    const versionMatch = /^\s{6}version:\s*(\S+)\s*$/u.exec(line)
    if (versionMatch) payloadVersion = versionMatch[1]
    const secretMatch = /^\s{6}secret:\s*(\S+)\s*$/u.exec(line)
    if (secretMatch) encoded = secretMatch[1]
  }
  if (kind !== 'grant') return { secret: null, reason: `record kind is ${JSON.stringify(kind)}` }
  if (payloadVersion !== String(RECORD_VERSION)) return { secret: null, reason: 'record payload version is not 1' }
  if (encoded === null) return { secret: null, reason: 'record carries no secret' }
  const secret = Buffer.from(encoded, 'base64')
  if (secret.length !== SECRET_BYTES) return { secret: null, reason: 'secret is not 32 bytes' }
  return { secret, reason: null }
}

/**
 * Mint the browser-session cookie the packaged Host accepts as its owner principal.
 * Name = dsh-auth-<sha256(authority)>, value = v1.<payload>.<HMAC-SHA256(secret, payload)>.
 */
export function mintBrowserCookie({ secret, authority, now = Date.now(), ttlMs = 24 * 60 * 60 * 1000 }) {
  if (!Buffer.isBuffer(secret) || secret.length !== SECRET_BYTES) throw new Error('owner secret must be 32 bytes')
  if (typeof authority !== 'string' || authority.length === 0) throw new Error('authority is required')
  const payload = base64url(JSON.stringify({
    version: 1, authority, issuedAt: now, expiresAt: now + ttlMs,
  }))
  const signature = base64url(createHmac('sha256', secret).update(payload).digest())
  const name = 'dsh-auth-' + base64url(createHash('sha256').update(authority).digest())
  return { name, value: `v1.${payload}.${signature}`, header: `${name}=v1.${payload}.${signature}` }
}

/** Replace every supplied secret with a fixed marker so reports stay publishable. */
export function redactSecrets(text, { secrets = [] } = {}) {
  let result = String(text)
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    result = result.split(secret).join('[redacted]')
  }
  return result.replace(/dsh-auth-[^\s"';]+/gu, 'dsh-auth-[redacted]')
}
