/**
 * Plain-HTTP private-LAN endpoint policy for DSHSYNC.
 *
 * A device-local, per-endpoint approval is required before the secret provider
 * can mark an HTTP WebDAV binding as allowInsecureHttp. HTTPS and loopback are
 * governed by the existing transport rules; public HTTP is never approvable and
 * redirects/hostnames are not followed by this policy.
 * @module dshsync/plugin/insecure-http
 */

const MAX_ENDPOINT = 2048
const MAX_ENDPOINTS = 8

export class PlainHttpError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PlainHttpError'
    this.code = code
  }
}

function octets(hostname) {
  if (!/^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$/u.test(hostname)) return null
  const parts = hostname.split('.').map(Number)
  return parts.every(part => part <= 255) ? parts : null
}

/** Whether one IPv4 literal is in a private LAN range (not loopback/public). */
export function isPrivateLanHost(hostname) {
  const parts = octets(hostname)
  if (parts === null) return false
  const [a, b] = parts
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

export function isLoopbackHost(hostname) {
  return hostname === 'localhost' || /^127\./u.test(hostname)
}

function parse(value) {
  if (typeof value === 'string' && /\/%(?:2e|2f|5c)/iu.test(value)) {
    throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', 'WebDAV subfolder contains encoded path characters')
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PlainHttpError('DSHSYNC_INVALID_WEBDAV_URL', 'WebDAV base URL is required')
  }
  let url
  try {
    url = new URL(value.trim())
  } catch {
    throw new PlainHttpError('DSHSYNC_INVALID_WEBDAV_URL', 'WebDAV base URL is not a valid URL')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new PlainHttpError('DSHSYNC_INVALID_WEBDAV_URL', 'WebDAV base URL must not carry credentials, query or fragment')
  }
  return url
}

function canonicalPath(pathname) {
  const path = pathname.replace(/\/+$/u, '')
  if (path === '' || path === '/') return ''
  const segments = path.slice(1).split('/')
  if (segments.length > 16) throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', 'WebDAV subfolder is too deep')
  for (const segment of segments) {
    let decoded
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', 'WebDAV subfolder is not valid URL text')
    }
    if (decoded.length === 0 || decoded === '.' || decoded === '..'
      || decoded.includes('/') || decoded.includes('\\')
      || /[\u0000-\u001f\u007f]/u.test(decoded)) {
      throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', 'WebDAV subfolder contains an unsafe segment')
    }
  }
  return path
}

/** Canonical approval key for one plain-HTTP private-LAN endpoint. */
export function normalizePlainHttpEndpoint(value) {
  const url = parse(value)
  if (url.protocol !== 'http:') throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', 'Plain-HTTP approvals are only for http endpoints')
  if (!isPrivateLanHost(url.hostname)) throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', 'Plain-HTTP approvals are only for private LAN IPv4 addresses, not loopback, hostnames or public addresses')
  if (url.port !== '') {
    const port = Number(url.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', 'WebDAV port is invalid')
  }
  const endpoint = `${url.origin}${canonicalPath(url.pathname)}`
  if (endpoint.length > MAX_ENDPOINT) throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', 'WebDAV endpoint is too long')
  return endpoint
}

export function isPrivateLanEndpoint(value) {
  try {
    const endpoint = normalizePlainHttpEndpoint(value)
    return endpoint.length > 0
  } catch {
    return false
  }
}

/** True when this binding needs an explicit plain-HTTP private-LAN approval. */
export function requiresPlainHttpPermission(value) {
  const url = parse(value)
  return url.protocol === 'http:' && !isLoopbackHost(url.hostname)
}

/** Validate and de-duplicate the device-local approval list. */
export function normalizePlainHttpEndpoints(value) {
  if (!Array.isArray(value) || value.length > MAX_ENDPOINTS) {
    throw new PlainHttpError('DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', `allowPlainHttpEndpoints must be at most ${String(MAX_ENDPOINTS)} endpoints`)
  }
  const endpoints = value.map(entry => normalizePlainHttpEndpoint(entry))
  return [...new Set(endpoints)]
}

/**
 * Classify one concrete WebDAV base URL against the current approval list.
 * @returns {{allowInsecureHttp: boolean, endpoint: string | null, code?: string, message?: string}}
 */
export function plainHttpPolicy(value, allowed = []) {
  const url = parse(value)
  if (url.protocol === 'https:') return { allowInsecureHttp: false, endpoint: null }
  if (url.protocol !== 'http:') throw new PlainHttpError('DSHSYNC_INVALID_WEBDAV_URL', 'WebDAV base URL must use http or https')
  if (isLoopbackHost(url.hostname)) return { allowInsecureHttp: false, endpoint: null }
  if (!isPrivateLanHost(url.hostname)) {
    return {
      allowInsecureHttp: false,
      endpoint: null,
      code: 'DSHSYNC_PUBLIC_HTTP_FORBIDDEN',
      message: 'Public plain-HTTP WebDAV is not allowed; use HTTPS or a private LAN address',
    }
  }
  let endpoint
  try {
    endpoint = normalizePlainHttpEndpoint(value)
  } catch (error) {
    return { allowInsecureHttp: false, endpoint: null, code: error.code ?? 'DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', message: error.message }
  }
  if (!Array.isArray(allowed) || !allowed.includes(endpoint)) {
    return {
      allowInsecureHttp: false,
      endpoint,
      code: 'DSHSYNC_INSECURE_HTTP_NOT_ALLOWED',
      message: 'Plain-HTTP private-LAN WebDAV needs explicit per-device approval for this exact endpoint',
    }
  }
  return { allowInsecureHttp: true, endpoint }
}
