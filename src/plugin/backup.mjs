/**
 * Optional loader for the local encrypted backup library (M11 `src/backup`).
 * The library is packaged separately and stays optional: a missing module
 * reports `not-installed`, never a fake successful backup.
 * @module dshsync/plugin/backup
 */

export const BACKUP_MODULE = '../backup/index.mjs'

export async function loadBackupModule({ importModule = url => import(url) } = {}) {
  let module
  try {
    module = await importModule(new URL(BACKUP_MODULE, import.meta.url).href)
  } catch (error) {
    const missing = error?.code === 'ERR_MODULE_NOT_FOUND'
      && typeof error.message === 'string' && error.message.includes('backup/index.mjs')
    return { available: false, reason: missing ? 'not-installed' : 'load-failed', error }
  }
  if (typeof module.validateBackupDirectory !== 'function'
    || typeof module.createLocalBackupService !== 'function'
    || typeof module.readBackupSettings !== 'function') {
    return { available: false, reason: 'missing-factory' }
  }
  return { available: true, reason: null, module }
}
