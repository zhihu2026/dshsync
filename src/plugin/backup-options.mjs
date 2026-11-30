/**
 * Backup UI seams for the M11 local encrypted backup service.
 *
 * Pure option/projection helpers only: no file or backup writes, no passphrase,
 * no snapshot object and no apply path. The native page can render these safe
 * summaries once the M11 final contract is available.
 * @module dshsync/plugin/backup-options
 */

export const BACKUP_FREQUENCIES = Object.freeze(['off', '1h', '6h', '1d', '1w'])
export const BACKUP_RETENTION_OPTIONS = Object.freeze([3, 7, 14, 30])
export const DEFAULT_BACKUP_SETTINGS = Object.freeze({ enabled: false, frequency: 'off', retain: 7 })
/** M11 version statuses; only `ok` may be opened/exported. */
export const BACKUP_VERSION_STATUSES = Object.freeze(['ok', 'locked', 'foreign', 'corrupt', 'unclassified'])

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** Bounded version row projection: no paths, no raw names, no counts beyond metadata. */
export function projectBackupVersionRows(rows) {
  if (!Array.isArray(rows)) return []
  return rows.filter(isObject).slice(0, 200).map((row) => {
    const out = {
      id: typeof row.id === 'string' ? row.id : null,
      createdAtIso: typeof row.createdAtIso === 'string' ? row.createdAtIso : null,
      sizeBytes: count(row.sizeBytes),
      status: BACKUP_VERSION_STATUSES.includes(row.status) ? row.status : 'unclassified',
      durable: row.durable === true,
    }
    if (Number.isSafeInteger(row.sequence) && row.sequence >= 0) out.sequence = row.sequence
    if (typeof row.dshVersion === 'string' && row.dshVersion.length <= 32) out.dshVersion = row.dshVersion
    return out
  })
}

/** Import validation preview summary; the private snapshot and apply plan never cross. */
export function projectBackupImportValidation(result) {
  if (!isObject(result)) return { ok: false, code: 'MALFORMED_ARCHIVE', issues: [], preview: null }
  const preview = isObject(result.preview)
    ? {
      source: typeof result.preview.source === 'string' ? result.preview.source : null,
      schema: typeof result.preview.schema === 'string' ? result.preview.schema : null,
      itemCount: count(result.preview.itemCount),
      fileCount: count(result.preview.fileCount),
      entriesCount: Array.isArray(result.preview.entries) ? result.preview.entries.length : 0,
    }
    : null
  const issues = Array.isArray(result.issues)
    ? result.issues.slice(0, 20).filter(issue => typeof issue === 'string').map(issue => issue.slice(0, 200))
    : []
  return {
    ok: result.ok === true,
    code: typeof result.code === 'string' ? result.code : null,
    issues,
    preview,
  }
}

/** Retention/durability summary for one capture/backup result; no archive bytes. */
export function projectBackupRunSummary(result) {
  if (!isObject(result)) return null
  return {
    id: typeof result.id === 'string' ? result.id : null,
    createdAtIso: typeof result.createdAtIso === 'string' ? result.createdAtIso : null,
    durable: result.durable === true,
    retention: isObject(result.retention)
      ? {
        pruned: Array.isArray(result.retention.pruned) ? result.retention.pruned.length : count(result.retention.pruned),
        retained: Array.isArray(result.retention.retained) ? result.retention.retained.length : count(result.retention.retained),
        failures: Array.isArray(result.retention.failures) ? result.retention.failures.length : count(result.retention.failures),
        skipped: typeof result.retention.skipped === 'string' ? result.retention.skipped.slice(0, 64) : null,
      }
      : null,
  }
}
