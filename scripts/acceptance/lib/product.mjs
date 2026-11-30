/**
 * The owner RPC surface the Desktop plugin is contracted to expose (M7→M6 seam).
 * Every call goes through the instance's own authenticated owner transport; nothing
 * is simulated in-process.
 */
export const PRODUCT_ENDPOINTS = [
  'status', 'connect', 'preview', 'apply', 'follow', 'undo', 'restore', 'restoreUndo',
  'repairRemote', 'devices', 'savePassphrase', 'forgetPassphrase', 'saveWebDav', 'forgetWebDav',
  'updateSettings', 'clearLastResult',
]

/** Probe which product endpoints exist without assuming the bundle is installed yet. */
export async function probeProductSurface(client) {
  const results = {}
  for (const method of PRODUCT_ENDPOINTS) {
    const response = await client.call(`dshSync/${method}`, {})
    results[method] = {
      status: response.status,
      present: response.status !== 404,
      ok: response.body?.result?.ok === true,
      code: response.body?.result?.error?.code ?? null,
    }
  }
  return results
}

/** True only when at least one contracted endpoint answered as a live owner RPC. */
export function surfaceInstalled(surface) {
  return Object.values(surface).some(entry => entry.present)
}

/**
 * One driver over the real owner transport. Argument shape is discovered once:
 * Typert named args are tried first, then the positional form, and the winning
 * shape is recorded in evidence instead of guessed silently.
 */
export function createProductDriver({ client }) {
  let argumentShape = null

  const invoke = async (method, args = {}) => {
    const attempts = argumentShape === 'positional'
      ? [{ args: Object.values(args) }]
      : argumentShape === 'named'
        ? [{ args }]
        : [{ args }, { args: Object.values(args) }]
    let last
    for (const payload of attempts) {
      last = await client.call(`dshSync/${method}`, {}, { payload })
      if (last.status === 200 && last.body?.result?.ok === true) {
        argumentShape = Array.isArray(payload.args) ? 'positional' : 'named'
        return last.body.result.value
      }
      if (last.status !== 200 && last.status !== 400) break
      if (last.body?.result?.error?.code !== 'gateway/bad-request') {
        argumentShape = Array.isArray(payload.args) ? 'positional' : 'named'
        throw new Error(`${method} failed: ${String(last.body?.result?.error?.code ?? last.text.slice(0, 200))}`)
      }
    }
    throw new Error(`${method} failed: HTTP ${String(last?.status)} ${String(last?.body?.result?.error?.code ?? last?.text?.slice(0, 200))}`)
  }

  const raw = async (method, args = {}) => client.call(`dshSync/${method}`, {}, { payload: { args } })

  return {
    get argumentShape() { return argumentShape },
    probe: () => probeProductSurface(client),
    status: () => invoke('status'),
    connect: options => invoke('connect', options),
    preview: options => invoke('preview', options),
    apply: options => invoke('apply', options),
    follow: options => invoke('follow', options),
    undo: options => invoke('undo', options),
    restore: options => invoke('restore', options),
    restoreUndo: options => invoke('restoreUndo'),
    repairRemote: options => invoke('repairRemote', options),
    devices: () => invoke('devices'),
    savePassphrase: options => invoke('savePassphrase', options),
    forgetPassphrase: () => invoke('forgetPassphrase'),
    saveWebDav: options => invoke('saveWebDav', options),
    forgetWebDav: () => invoke('forgetWebDav'),
    updateSettings: options => invoke('updateSettings', options),
    clearLastResult: () => invoke('clearLastResult'),
    raw,
  }
}
