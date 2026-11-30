/**
 * Runtime seam between the Desktop UI service and the sync coordinator.
 *
 * M7 owns the Desktop entry, credentials, device-local settings and the UI; the
 * coordinator owns staging, WebDAV I/O, conflict execution and peer records.
 * The coordinator is loaded only when its module exists in the installed
 * package, so the plugin stays installable and testable before M6 lands.
 * @module dshsync/plugin/coordinator
 */

/** Module path, relative to this file, that a packaged coordinator must expose. */
export const COORDINATOR_MODULE = '../sync/index.mjs'

/**
 * Load the sync coordinator when the package carries one.
 * @param {object} input - host facts, settings, secrets and logger handed to the coordinator.
 * @param {object} [options] - test seam with an optional importModule function.
 * @returns {Promise<{ available: boolean, reason: string | null, coordinator: object | null }>}
 */
export async function loadCoordinator(input, { importModule = (url) => import(url) } = {}) {
  const url = new URL(COORDINATOR_MODULE, import.meta.url).href
  let module
  try {
    module = await importModule(url)
  } catch (error) {
    const missing = error && error.code === 'ERR_MODULE_NOT_FOUND'
      && typeof error.message === 'string' && error.message.includes('sync/index.mjs')
    if (missing) return { available: false, reason: 'not-installed', coordinator: null }
    return { available: false, reason: 'load-failed', coordinator: null, error }
  }
  if (typeof module.createSyncCoordinator !== 'function') {
    return { available: false, reason: 'missing-factory', coordinator: null }
  }
  try {
    return { available: true, reason: null, coordinator: await module.createSyncCoordinator(input) }
  } catch (error) {
    return { available: false, reason: 'factory-failed', coordinator: null, error }
  }
}
