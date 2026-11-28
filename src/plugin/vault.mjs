/**
 * Optional loader for the shared vault library (M2 `src/vault`).
 *
 * The vault is packaged separately and stays optional: a missing module
 * reports `not-installed`, never a fake successful connection. Only the DAV
 * transport is used here, and only for an explicit owner provisioning call.
 * @module dshsync/plugin/vault
 */

export const VAULT_MODULE = '../vault/index.mjs'

/**
 * Load the vault library when the package carries one.
 * @param {{ importModule?: (url: string) => Promise<object> }} [options]
 * @returns {Promise<{ available: boolean, reason: string | null, module: object | null }>}
 */
export async function loadVaultModule({ importModule = url => import(url) } = {}) {
  let module
  try {
    module = await importModule(new URL(VAULT_MODULE, import.meta.url).href)
  } catch (error) {
    const missing = error?.code === 'ERR_MODULE_NOT_FOUND'
      && typeof error.message === 'string' && error.message.includes('vault/index.mjs')
    return { available: false, reason: missing ? 'not-installed' : 'load-failed', error }
  }
  if (typeof module.createWebDavTransport !== 'function') {
    return { available: false, reason: 'missing-transport' }
  }
  return { available: true, reason: null, module }
}
