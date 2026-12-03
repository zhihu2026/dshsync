import { setTimeout as delayMs } from 'node:timers/promises'
import { mintBrowserCookie } from './credentials.mjs'

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * The packaged Host admits `POST /api/<namespace>/<method>` from a peer whose cookie
 * is signed by this instance's own browser-session credential; that peer is the owner.
 */
export function createOwnerClient({ instance, now = Date.now() }) {
  if (instance.credentialsSecret === undefined) throw new Error('instance has no browser-session credential')
  const authority = `127.0.0.1:${instance.hostPort}`
  const cookie = mintBrowserCookie({ secret: instance.credentialsSecret, authority, now })
  let counter = 0

  const call = async (endpoint, args = {}, { timeoutMs = DEFAULT_TIMEOUT_MS, payload = { args } } = {}) => {
    if (typeof endpoint !== 'string' || !endpoint.includes('/')) throw new Error('endpoint must be namespace/method')
    const rpcId = `acc-${String((counter += 1))}`
    const response = await fetch(`http://${authority}/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookie.header },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    let body = null
    try { body = JSON.parse(text) } catch { body = null }
    return { endpoint, status: response.status, text, body }
  }

  /** Single unary call that must succeed and answer with `{ok:true, value}`. */
  const callValue = async (endpoint, args = {}, options) => {
    const response = await call(endpoint, args, options)
    if (response.status !== 200 || response.body?.result?.ok !== true) {
      throw new Error(`${endpoint} failed: HTTP ${String(response.status)} ${response.body?.result?.error?.code ?? response.text.slice(0, 200)}`)
    }
    return response.body.result.value
  }

  /** Probe candidate endpoints without assuming a product surface exists yet. */
  const probe = async endpoints => {
    const results = {}
    for (const endpoint of endpoints) {
      const response = await call(endpoint, {})
      results[endpoint] = { status: response.status, ok: response.body?.result?.ok === true, code: response.body?.result?.error?.code ?? null }
    }
    return results
  }

  return { authority, cookie, call, callValue, probe }
}

/** The plugin inventory is a shipped rc.5 owner RPC; using it proves the transport. */
export async function readPluginInventory(client) {
  return client.callValue('pluginInventory/list')
}

export async function waitForProductStatus({ hostId, read, timeoutMs = 20_000, now = () => performance.now(), delay = delayMs }) {
  const deadline = now() + timeoutMs
  let error
  do {
    try {
      return await read(Math.max(1, Math.min(3_000, Math.floor(deadline - now()))))
    } catch (failure) {
      const code = failure?.code ?? failure?.cause?.code ?? failure?.name
      if (!['rpc/http-404', 'old-service-running', 'ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'TimeoutError'].includes(code)) throw failure
      error = failure
    }
    const remaining = deadline - now()
    if (remaining > 0) await delay(Math.min(200, remaining))
  } while (now() < deadline)
  throw new Error(`${hostId} dshSync/status did not become ready (${error?.code ?? error?.cause?.code ?? error?.name})`, { cause: error })
}
