import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export async function createExternalDav({ origin, username, password, fetchImpl = fetch, deferAcquire = false, maxResponseBytes = 64 * 1024 * 1024 }) {
  let parsed
  try { parsed = new URL(origin) } catch { throw new Error('invalid external DAV origin') }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || parsed.pathname !== '/' || parsed.search || parsed.hash || !username || !password) {
    throw new Error('external DAV requires an origin and ephemeral credentials')
  }
  const base = parsed.origin
  const namespace = `dshsync-acc-${randomBytes(16).toString('hex')}`
  const collection = `/${namespace}`
  const marker = `${collection}/.dshsync-acceptance-owner`
  const proof = randomBytes(32)
  const authorization = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) throw new Error('invalid external DAV response limit')
  let owned = false
  let created = false
  let attempted = false
  let stopped = false

  async function request({ method, path, body, headers = {} }) {
    if (typeof path !== 'string' || (path !== collection && !path.startsWith(collection + '/'))
        || /[?#\\]/u.test(path) || path.split('/').some(part => part === '.' || part === '..' || /%/u.test(part))) {
      throw new Error('external DAV request is outside owned scope')
    }
    const encoded = path.split('/').map(part => encodeURIComponent(part)).join('/')
    let response
    try {
      response = await fetchImpl(base + encoded, {
        method, body, headers: { ...headers, authorization }, redirect: 'manual', signal: AbortSignal.timeout(30_000),
      })
    } catch { throw new Error('external DAV request failed') }
    if (response.status >= 300 && response.status < 400) throw new Error('external DAV redirect refused')
    let bytes = method === 'HEAD' ? null : Buffer.alloc(0)
    if (bytes !== null && response.body) {
      const chunks = []
      let size = 0
      const reader = response.body.getReader()
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          size += part.value.byteLength
          if (size > maxResponseBytes) {
            await reader.cancel().catch(() => {})
            throw new Error('external DAV response exceeds limit')
          }
          chunks.push(Buffer.from(part.value))
        }
      } finally { reader.releaseLock() }
      bytes = Buffer.concat(chunks, size)
    }
    return { status: response.status, headers: response.headers, etag: response.headers.get('etag'), bytes }
  }

  async function acquire() {
    if (attempted) throw new Error('external DAV collection acquisition already attempted')
    attempted = true
    try {
      const result = await request({ method: 'MKCOL', path: collection })
      if (result.status !== 201) throw new Error('external DAV collection create was not confirmed')
      created = true
      const written = await request({ method: 'PUT', path: marker, body: proof, headers: { 'if-none-match': '*' } })
      if (![200, 201, 204].includes(written.status)) throw new Error('external DAV ownership marker write was not confirmed')
      const check = await request({ method: 'GET', path: marker })
      if (check.status !== 200 || check.bytes.length !== proof.length || !timingSafeEqual(check.bytes, proof)) {
        throw new Error('external DAV ownership marker verification failed')
      }
      owned = true
    } catch (error) {
      error.namespace = namespace
      throw error
    }
  }
  const dav = {
    origin: base, username, password, namespace, mode: 'external', request, acquire,
    get acquisitionAttempted() { return attempted },
    async stop() {
      if (stopped || !attempted) return
      if (!owned) throw new Error(`external DAV ownership not established; retained collection ${namespace}`)
      const current = await request({ method: 'GET', path: marker })
      if (current.status !== 200 || current.bytes.length !== proof.length || !timingSafeEqual(current.bytes, proof)) {
        throw new Error('external DAV ownership marker mismatch; collection retained')
      }
      const deleted = await request({ method: 'DELETE', path: collection })
      if (![200, 204].includes(deleted.status)) throw new Error('external DAV collection cleanup failed')
      const absent = await request({ method: 'PROPFIND', path: collection, headers: { depth: '0' } })
      if (absent.status !== 404) throw new Error('external DAV collection deletion was not confirmed')
      stopped = true
    },
  }
  if (!deferAcquire) await acquire()
  return dav
}

export async function approveExternalHttp(owners, endpoint) {
  if (new URL(endpoint).protocol !== 'http:') return
  for (const owner of owners) {
    const result = await owner.updateSettings({ allowPlainHttpEndpoints: [endpoint] })
    const approved = result?.settings?.allowPlainHttpEndpoints
    if (!Array.isArray(approved) || approved.length !== 1 || approved[0] !== endpoint) {
      throw new Error('external DAV endpoint approval was not confirmed')
    }
  }
}

export function consumeExternalInput(env) {
  const input = { origin: env.DSH_ACCEPTANCE_DAV_ORIGIN, username: env.DSH_ACCEPTANCE_DAV_USERNAME, password: env.DSH_ACCEPTANCE_DAV_PASSWORD }
  delete env.DSH_ACCEPTANCE_DAV_ORIGIN
  delete env.DSH_ACCEPTANCE_DAV_USERNAME
  delete env.DSH_ACCEPTANCE_DAV_PASSWORD
  return input
}

export function retainExternalReports(root) {
  for (const name of readdirSync(root)) {
    if (name !== 'report.json' && name !== 'report.md') rmSync(join(root, name), { recursive: true, force: true })
  }
}

export function sanitizeExternalReport(report, input) {
  const values = [input.origin, input.username, input.password].filter(Boolean)
  const secrets = [...new Set(values.flatMap(value => [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]).concat(
    Buffer.from(`${input.username}:${input.password}`).toString('base64'),
  ))].sort((a, b) => b.length - a.length)
  const sanitize = value => {
    if (typeof value === 'string') return secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), value)
    if (Array.isArray(value)) return value.map(sanitize)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)]))
    return value
  }
  return sanitize(report)
}
