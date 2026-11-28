/**
 * Device-local DSHSYNC settings.
 *
 * These values are personal to one Desktop installation: they never enter a
 * snapshot, a sealed archive, or a remote revision. The file lives beside the
 * profile state, is written atomically with owner-only permissions, and holds
 * no credential value — passphrases and WebDAV logins live in `ctx.credentials`.
 * @module dshsync/plugin/settings
 */

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { normalizePlainHttpEndpoints } from './insecure-http.mjs'

/** Polling intervals the UI offers. `0` means automatic polling is off. */
export const AUTO_INTERVALS = Object.freeze([0, 3, 15, 30, 60])

/** Merge categories, matching the snapshot categories. */
export const CATEGORIES = Object.freeze(['plugins', 'instructions', 'skills'])

/** Exact M7 flag -> M6 canonical category mapping. */
export const CATEGORY_SETTING_KEYS = Object.freeze({ plugins: 'plugin', instructions: 'instruction', skills: 'skill' })

/**
 * Map device-local category flags to M6's canonical ordered array.
 * All false maps to `[]`, which M6 honors as "sync nothing".
 * @param {object} flags - M7 boolean flags.
 * @returns {string[]} enabled M6 category names.
 */
export function categoriesFromSettings(flags = {}) {
  const categories = []
  for (const [setting, category] of Object.entries(CATEGORY_SETTING_KEYS)) {
    if (flags?.[setting] === true) categories.push(category)
  }
  return categories
}

/**
 * M7 settings object -> M6 coordinator settings shape.
 * @param {object} settings - device-local settings.
 * @returns {{ mode: string, follow: boolean, intervalMinutes: number, categories: string[] }}
 */
export function coordinatorSettingsOf(settings) {
  return {
    mode: settings.mode,
    follow: settings.follow,
    intervalMinutes: settings.autoIntervalMinutes,
    categories: categoriesFromSettings(settings.categories),
  }
}

/** Sync modes. Follow mode converges to the server and never publishes. */
export const MODES = Object.freeze(['follow-server', 'bidirectional'])

/** Defaults: follow the server, all categories, every 3 minutes. */
export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  mode: 'follow-server',
  follow: true,
  autoIntervalMinutes: 3,
  categories: Object.freeze({ plugins: true, instructions: true, skills: true }),
  lastResult: null,
  lastRestore: null,
  undoRevision: null,
  approvedSourceRoots: Object.freeze([]),
  allowPlainHttpEndpoints: Object.freeze([]),
  backupDirectory: '',
})

/** A refused device-local settings operation. */
export class SettingsError extends Error {
  /**
   * @param {string} code - stable failure code for the UI.
   * @param {string} message - human diagnostic without secret values.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SettingsError'
    this.code = code
  }
}

const SECRET_FIELD = /pass(word|phrase)?|secret|token|credential|apikey|api_key/i
const UPDATE_KEYS = new Set(['mode', 'follow', 'autoIntervalMinutes', 'categories', 'approvedSourceRoots', 'allowPlainHttpEndpoints', 'backupDirectory'])
const RESULT_KEYS = new Set(['at', 'status', 'summary', 'replacement', 'undoRevision', 'revision', 'restartRequired', 'transaction', 'code', 'message'])
const RESTORE_KEYS = new Set(['at', 'status', 'revision', 'undoRevision', 'restoreRevision'])

function clone(value) {
  return structuredClone(value)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertNoSecretFields(value, path = 'settings') {
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) assertNoSecretFields(entry, `${path}[${index}]`)
    return
  }
  if (!isPlainObject(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) throw new SettingsError('DSHSYNC_UNKNOWN_SETTING', `${path}.${key} is not a device-local setting; secrets belong in the credential store`)
    assertNoSecretFields(entry, `${path}.${key}`)
  }
}

function normalizeCategories(input, base) {
  if (!isPlainObject(input)) throw new SettingsError('DSHSYNC_INVALID_CATEGORY', 'categories must be an object of booleans')
  const next = { ...base }
  for (const [key, value] of Object.entries(input)) {
    if (!CATEGORIES.includes(key)) throw new SettingsError('DSHSYNC_INVALID_CATEGORY', `unknown category: ${key}`)
    if (typeof value !== 'boolean') throw new SettingsError('DSHSYNC_INVALID_CATEGORY', `category ${key} must be a boolean`)
    next[key] = value
  }
  return next
}

function normalizeSummary(value) {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'summary must be an object')
  const summary = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9]*$/i.test(key)) throw new SettingsError('DSHSYNC_INVALID_RESULT', `invalid summary field: ${key}`)
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0) throw new SettingsError('DSHSYNC_INVALID_RESULT', `summary ${key} must be a non-negative number`)
    summary[key] = Math.trunc(entry)
  }
  return summary
}

function normalizeReplacement(value) {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'replacement must be an object')
  const replacement = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'keys') {
      if (!Array.isArray(entry) || entry.length > 200 || entry.some(item => typeof item !== 'string')) {
        throw new SettingsError('DSHSYNC_INVALID_RESULT', 'replacement keys must be a bounded array of strings')
      }
      replacement.keys = [...entry]
      continue
    }
    if (key !== 'local' && key !== 'remote' && key !== 'localCount' && key !== 'remoteCount') {
      throw new SettingsError('DSHSYNC_INVALID_RESULT', `invalid replacement field: ${key}`)
    }
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0) throw new SettingsError('DSHSYNC_INVALID_RESULT', `replacement ${key} must be a non-negative number`)
    replacement[key] = Math.trunc(entry)
  }
  return replacement
}

function normalizeResult(entry, keys) {
  if (!isPlainObject(entry)) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'result entry must be an object')
  assertNoSecretFields(entry, 'result')
  for (const key of Object.keys(entry)) {
    if (!keys.has(key)) throw new SettingsError('DSHSYNC_INVALID_RESULT', `unknown result field: ${key}`)
  }
  if (typeof entry.status !== 'string' || entry.status.length === 0 || entry.status.length > 64) {
    throw new SettingsError('DSHSYNC_INVALID_RESULT', 'result status must be a short string')
  }
  const at = entry.at ?? new Date().toISOString()
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'result at must be an ISO timestamp')
  const result = { at, status: entry.status }
  if (entry.revision !== undefined) {
    if (typeof entry.revision !== 'string') throw new SettingsError('DSHSYNC_INVALID_RESULT', 'revision must be a string')
    result.revision = entry.revision
  }
  if (entry.undoRevision !== undefined) {
    if (typeof entry.undoRevision !== 'string') throw new SettingsError('DSHSYNC_INVALID_RESULT', 'undoRevision must be a string')
    result.undoRevision = entry.undoRevision
  }
  if (entry.restoreRevision !== undefined) {
    if (typeof entry.restoreRevision !== 'string' || entry.restoreRevision.length === 0) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'restoreRevision must be a non-empty string')
    result.restoreRevision = entry.restoreRevision
  }
  const summary = normalizeSummary(entry.summary)
  if (summary !== undefined) result.summary = summary
  const replacement = normalizeReplacement(entry.replacement)
  if (replacement !== undefined) result.replacement = replacement
  if (entry.code !== undefined) {
    if (typeof entry.code !== 'string' || entry.code.length === 0 || entry.code.length > 100) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'result code must be a short string')
    result.code = entry.code
  }
  if (entry.message !== undefined) {
    if (typeof entry.message !== 'string' || entry.message.length > 1000) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'result message must be a bounded string')
    result.message = entry.message
  }
  if (entry.restartRequired !== undefined && entry.restartRequired !== null) {
    if (typeof entry.restartRequired !== 'boolean') throw new SettingsError('DSHSYNC_INVALID_RESULT', 'restartRequired must be a boolean')
    result.restartRequired = entry.restartRequired
  }
  if (entry.transaction !== undefined && entry.transaction !== null) {
    if (!isPlainObject(entry.transaction)) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'transaction must be an object')
    const transaction = {}
    for (const [key, value] of Object.entries(entry.transaction)) {
      if (typeof value !== 'string' && typeof value !== 'boolean' && value !== null) {
        throw new SettingsError('DSHSYNC_INVALID_RESULT', `transaction ${key} must be a scalar`)
      }
      transaction[key] = value
    }
    result.transaction = transaction
  }
  return result
}

function normalizeLoaded(input) {
  if (!isPlainObject(input)) throw new SettingsError('DSHSYNC_INVALID_SETTINGS_FILE', 'settings document must be an object')
  assertNoSecretFields(input)
  const mode = input.mode ?? DEFAULT_SETTINGS.mode
  if (!MODES.includes(mode)) throw new SettingsError('DSHSYNC_INVALID_MODE', `unknown mode: ${mode}`)
  const autoIntervalMinutes = input.autoIntervalMinutes ?? DEFAULT_SETTINGS.autoIntervalMinutes
  if (!AUTO_INTERVALS.includes(autoIntervalMinutes)) throw new SettingsError('DSHSYNC_INVALID_INTERVAL', `unsupported interval: ${autoIntervalMinutes}`)
  const follow = input.follow ?? DEFAULT_SETTINGS.follow
  if (typeof follow !== 'boolean') throw new SettingsError('DSHSYNC_INVALID_SETTINGS_FILE', 'follow must be a boolean')
  const categories = input.categories === undefined
    ? clone(DEFAULT_SETTINGS.categories)
    : normalizeCategories(input.categories, DEFAULT_SETTINGS.categories)
  return {
    version: 1,
    mode,
    follow,
    autoIntervalMinutes,
    categories,
    lastResult: input.lastResult === undefined || input.lastResult === null
      ? null
      : normalizeResult(input.lastResult, RESULT_KEYS),
    lastRestore: input.lastRestore === undefined || input.lastRestore === null
      ? null
      : normalizeResult(input.lastRestore, RESTORE_KEYS),
    undoRevision: typeof input.undoRevision === 'string' && input.undoRevision.length > 0 ? input.undoRevision : null,
    approvedSourceRoots: Array.isArray(input.approvedSourceRoots)
      ? input.approvedSourceRoots.filter(path => typeof path === 'string' && path.length > 0)
      : [],
    allowPlainHttpEndpoints: Array.isArray(input.allowPlainHttpEndpoints)
      ? normalizePlainHttpEndpoints(input.allowPlainHttpEndpoints)
      : [],
    backupDirectory: typeof input.backupDirectory === 'string' && input.backupDirectory.length <= 4096 ? input.backupDirectory : '',
  }
}

function normalizeSourceRoots(value) {
  if (!Array.isArray(value) || value.length > 16 || value.some(path => typeof path !== 'string' || path.length === 0)) {
    throw new SettingsError('DSHSYNC_INVALID_SOURCE_ROOT', 'approvedSourceRoots must be at most 16 non-empty path strings')
  }
  return [...new Set(value)]
}

function applyPatch(base, patch) {
  if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
    throw new SettingsError('DSHSYNC_INVALID_SETTINGS', 'update needs at least one setting')
  }
  for (const key of Object.keys(patch)) {
    if (!UPDATE_KEYS.has(key)) throw new SettingsError('DSHSYNC_UNKNOWN_SETTING', `unknown device-local setting: ${key}`)
  }
  const candidate = clone(base)
  if (patch.mode !== undefined) {
    if (!MODES.includes(patch.mode)) throw new SettingsError('DSHSYNC_INVALID_MODE', `unknown mode: ${patch.mode}`)
    candidate.mode = patch.mode
  }
  if (patch.follow !== undefined) {
    if (typeof patch.follow !== 'boolean') throw new SettingsError('DSHSYNC_INVALID_SETTINGS', 'follow must be a boolean')
    candidate.follow = patch.follow
  }
  if (patch.autoIntervalMinutes !== undefined) {
    if (!AUTO_INTERVALS.includes(patch.autoIntervalMinutes)) {
      throw new SettingsError('DSHSYNC_INVALID_INTERVAL', `interval must be one of ${AUTO_INTERVALS.join(', ')}`)
    }
    candidate.autoIntervalMinutes = patch.autoIntervalMinutes
    if (patch.autoIntervalMinutes === 0 && patch.follow === undefined) candidate.follow = false
  }
  if (patch.categories !== undefined) candidate.categories = normalizeCategories(patch.categories, candidate.categories)
  if (patch.approvedSourceRoots !== undefined) candidate.approvedSourceRoots = normalizeSourceRoots(patch.approvedSourceRoots)
  if (patch.allowPlainHttpEndpoints !== undefined) {
    try {
      candidate.allowPlainHttpEndpoints = normalizePlainHttpEndpoints(patch.allowPlainHttpEndpoints)
    } catch (error) {
      throw new SettingsError(error?.code ?? 'DSHSYNC_INVALID_PLAIN_HTTP_ENDPOINT', error?.message ?? 'invalid plain-HTTP endpoint')
    }
  }
  if (patch.backupDirectory !== undefined) {
    if (typeof patch.backupDirectory !== 'string' || patch.backupDirectory.length > 4096) {
      throw new SettingsError('DSHSYNC_INVALID_BACKUP_DIRECTORY', 'backupDirectory must be a bounded string')
    }
    candidate.backupDirectory = patch.backupDirectory
  }
  if (candidate.follow && candidate.autoIntervalMinutes === 0) {
    throw new SettingsError('DSHSYNC_INVALID_FOLLOW_INTERVAL', 'follow needs a non-zero interval')
  }
  return candidate
}

/** Map one coordinator settings mirror patch back to M7's device-local shape. */
export function localSettingsPatchFromCoordinator(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return {}
  const local = {}
  if (patch.mode !== undefined) local.mode = patch.mode
  if (patch.follow !== undefined) local.follow = patch.follow
  if (patch.intervalMinutes !== undefined) local.autoIntervalMinutes = patch.intervalMinutes
  if (Array.isArray(patch.categories)) {
    local.categories = {
      plugins: patch.categories.includes('plugin'),
      instructions: patch.categories.includes('instruction'),
      skills: patch.categories.includes('skill'),
    }
  }
  return local
}

/**
 * Create the device-local settings store.
 * @param {object} options - absolute settings file path as file.
 * @returns {object} the store.
 */
export function createLocalSettings({ file }) {
  if (typeof file !== 'string' || file.length === 0) throw new TypeError('createLocalSettings: file must be a non-empty path')
  let current = clone(DEFAULT_SETTINGS)
  let loaded = false
  let writes = Promise.resolve()

  async function persist(next) {
    const dir = dirname(file)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      await rename(temporary, file)
      await chmod(file, 0o600)
      await chmod(dir, 0o700)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  function enqueue(operation) {
    const next = writes.then(operation, operation)
    writes = next.then(() => undefined, () => undefined)
    return next
  }

  return {
    file,

    async load() {
      try {
        const text = await readFile(file, 'utf8')
        current = normalizeLoaded(JSON.parse(text))
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          current = clone(DEFAULT_SETTINGS)
        } else if (error instanceof SettingsError) {
          throw error
        } else {
          throw new SettingsError('DSHSYNC_INVALID_SETTINGS_FILE', `cannot read device-local settings: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      loaded = true
      return clone(current)
    },

    get() {
      if (!loaded) throw new SettingsError('DSHSYNC_SETTINGS_NOT_LOADED', 'load() must run before get()')
      return clone(current)
    },

    async update(patch) {
      await enqueue(async () => {
        const candidate = applyPatch(current, patch)
        await persist(candidate)
        current = candidate
      })
      return clone(current)
    },

    async recordLastResult(entry) {
      const result = normalizeResult(entry, RESULT_KEYS)
      await enqueue(async () => {
        const next = { ...clone(current), lastResult: result }
        await persist(next)
        current = next
      })
      return clone(current)
    },

    async setUndoRevision(revision) {
      if (typeof revision !== 'string' || revision.length === 0) throw new SettingsError('DSHSYNC_INVALID_RESULT', 'undo revision must be a non-empty string')
      await enqueue(async () => {
        const next = { ...clone(current), undoRevision: revision }
        await persist(next)
        current = next
      })
      return clone(current)
    },

    async clearUndoRevision() {
      await enqueue(async () => {
        const next = { ...clone(current), undoRevision: null }
        await persist(next)
        current = next
      })
      return clone(current)
    },

    async clearLastResult() {
      await enqueue(async () => {
        const next = { ...clone(current), lastResult: null }
        await persist(next)
        current = next
      })
      return clone(current)
    },

    async recordLastRestore(entry) {
      const result = normalizeResult(entry, RESTORE_KEYS)
      await enqueue(async () => {
        const next = { ...clone(current), lastRestore: result }
        await persist(next)
        current = next
      })
      return clone(current)
    },

    async clearLastRestore() {
      await enqueue(async () => {
        const next = { ...clone(current), lastRestore: null }
        await persist(next)
        current = next
      })
      return clone(current)
    },
  }
}
