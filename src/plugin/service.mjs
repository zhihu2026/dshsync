/**
 * DSHSYNC host service: the owner-authenticated surface the native Plugins page
 * calls. It validates and forwards every sync action to the coordinator and
 * owns the Desktop-only facts, device-local settings, secret storage and error
 * redaction. It performs no synchronization itself.
 * @module dshsync/plugin/service
 */

import { AUTO_INTERVALS, CATEGORIES, MODES } from './settings.mjs'
import { mountDecision } from './desktop.mjs'

let protocol = null
try {
  protocol = await import('@deepseek-ai/dsh-typert-protocol')
} catch {
  protocol = null
}

/** Minimal Cordis Service base used by bare Node tests without the runtime tree. */
class FallbackService {
  constructor(ctx, name) {
    this.ctx = ctx
    this.name = name
  }
}

/** Minimal RemoteError with the same structural marker the Gateway recognizes. */
class FallbackRemoteError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'RemoteError'
    this.code = code
    this.details = details
    this.isDSHRemoteError = true
  }
}

const ServiceBase = protocol?.TypertRemoteService ?? FallbackService
const RemoteError = protocol?.RemoteError ?? FallbackRemoteError

/** Whether the DSH Typert protocol resolved; production mounts fail loud without it. */
export const typertProtocolAvailable = protocol !== null

/** Wire namespace and Cordis service key. */
export const SERVICE_KEY = 'dshSync'

/** Every endpoint the native page may call, in declaration order. */
export const REMOTE_ENDPOINTS = Object.freeze([
  'status',
  'connect',
  'preview',
  'apply',
  'follow',
  'undo',
  'restore',
  'restoreUndo',
  'repairRemote',
  'devices',
  'savePassphrase',
  'forgetPassphrase',
  'saveWebDav',
  'forgetWebDav',
  'updateSettings',
  'clearLastResult',
])

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const CONFLICT_CHOICES = new Set(['local', 'remote', 'delete'])
const ACTIONS = new Set(REMOTE_ENDPOINTS)

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value, code, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RemoteError(code, `${field} is required`, {})
  }
  return value
}

function validateCategories(input, fallback) {
  if (input === undefined) return { ...fallback }
  if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_CATEGORY', 'categories must be an object of booleans', {})
  const next = { ...fallback }
  for (const [key, value] of Object.entries(input)) {
    if (!CATEGORIES.includes(key)) throw new RemoteError('DSHSYNC_INVALID_CATEGORY', `unknown category: ${key}`, {})
    if (typeof value !== 'boolean') throw new RemoteError('DSHSYNC_INVALID_CATEGORY', `category ${key} must be a boolean`, {})
    next[key] = value
  }
  return next
}

function validateChoices(choices) {
  if (choices === undefined) return []
  if (!Array.isArray(choices)) throw new RemoteError('DSHSYNC_INVALID_CHOICE', 'choices must be an array', {})
  return choices.map((entry) => {
    if (!isPlainObject(entry) || typeof entry.key !== 'string' || entry.key.length === 0) {
      throw new RemoteError('DSHSYNC_INVALID_CHOICE', 'each conflict choice needs a key', {})
    }
    if (!CONFLICT_CHOICES.has(entry.choice)) {
      throw new RemoteError('DSHSYNC_INVALID_CHOICE', `conflict choice must be local, remote or delete (got ${String(entry.choice)})`, {})
    }
    return { key: entry.key, choice: entry.choice }
  })
}

function validateInterval(value) {
  if (!AUTO_INTERVALS.includes(value)) {
    throw new RemoteError('DSHSYNC_INVALID_INTERVAL', `interval must be one of ${AUTO_INTERVALS.join(', ')}`, {})
  }
  return value
}

function validateMode(value) {
  if (!MODES.includes(value)) throw new RemoteError('DSHSYNC_INVALID_MODE', `mode must be one of ${MODES.join(', ')}`, {})
  return value
}

/**
 * The DSHSYNC service.
 */
export class DshSyncService extends ServiceBase {
  /**
   * @param {object} ctx - Cordis context.
   * @param {object} options
   */
  constructor(ctx, options) {
    super(ctx, SERVICE_KEY)
    this.ctx = ctx
    this.settings = options.settings
    this.secrets = options.secrets
    this.desktop = options.desktop
    this.coordinator = options.coordinator
    this.stateDir = options.stateDir
    this.scheduler = options.scheduler ?? null
    this.lastPreview = null
  }

  /** Refuse every non-owner remote principal; in-process local calls have no invocation. */
  owner() {
    let invocation
    try {
      invocation = this.ctx?.invocation
    } catch {
      invocation = undefined
    }
    if (invocation !== undefined && invocation?.peer?.principal?.kind !== 'owner') {
      throw new RemoteError('dshsync/owner-only', 'DSHSYNC actions are available only to the Desktop owner', {})
    }
  }

  async redact(error) {
    let values = []
    try {
      values = await this.secrets.secretValues()
    } catch {
      values = []
    }
    const raw = error instanceof Error ? error.message : String(error)
    let message = raw
    for (const value of values) {
      if (typeof value === 'string' && value.length > 0) message = message.split(value).join('[redacted]')
    }
    return message
  }

  async run(action, operation) {
    if (!ACTIONS.has(action)) throw new RemoteError('dshsync/unknown-action', `unknown action: ${action}`, {})
    try {
      return await operation()
    } catch (error) {
      if (error?.isDSHRemoteError === true) throw error
      if (typeof error?.code === 'string' && error.code.startsWith('DSHSYNC_')) {
        throw new RemoteError(error.code, await this.redact(error), {})
      }
      throw new RemoteError('dshsync/action-failed', await this.redact(error), { action })
    }
  }

  coordinatorOrThrow(action) {
    if (this.coordinator?.available !== true || this.coordinator?.coordinator === null || this.coordinator?.coordinator === undefined) {
      const reason = this.coordinator?.reason ?? 'not-installed'
      throw new RemoteError(
        'DSHSYNC_COORDINATOR_UNAVAILABLE',
        `The sync coordinator is unavailable (${reason}); install the package that provides src/sync`,
        { action, reason },
      )
    }
    return this.coordinator.coordinator
  }

  async syncStatus() {
    if (this.coordinator?.available !== true || this.coordinator?.coordinator == null) return null
    const status = await this.coordinator.coordinator.status()
    return { mode: this.settings.get().mode, ...status }
  }

  async status() {
    this.owner()
    return await this.run('status', async () => {
      const settings = this.settings.get()
      const decision = mountDecision({ profileName: this.desktop?.profile, platform: this.desktop?.platform })
      const secrets = await this.secrets.describe()
      const sync = await this.syncStatus()
      return {
        desktop: {
          profile: this.desktop?.profile ?? null,
          platform: this.desktop?.platform ?? null,
          version: this.desktop?.version ?? null,
          hostProtocolVersion: this.desktop?.hostProtocolVersion ?? null,
          supported: decision.mount,
        },
        mode: settings.mode,
        settings,
        secrets,
        coordinator: {
          available: this.coordinator?.available === true,
          reason: this.coordinator?.reason ?? null,
        },
        sync,
        lastResult: settings.lastResult,
        lastRestore: settings.lastRestore,
        transaction: sync?.transaction ?? { state: 'confirmed', reason: null, restartRequired: false },
      }
    })
  }

  async connect(input = {}) {
    this.owner()
    return await this.run('connect', async () => {
      const coordinator = this.coordinatorOrThrow('connect')
      if (input !== undefined && !isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'connect input must be an object', {})
      const payload = {}
      if (input?.pairWith !== undefined) {
        if (!Array.isArray(input.pairWith) || input.pairWith.length === 0
          || input.pairWith.some(id => typeof id !== 'string' || id.trim().length === 0)) {
          throw new RemoteError('DSHSYNC_INVALID_INPUT', 'pairWith must be a non-empty array of locally retained device IDs', {})
        }
        payload.pairWith = input.pairWith.map(id => id.trim())
      }
      return await coordinator.connect(payload)
    })
  }

  async preview(input = {}) {
    this.owner()
    return await this.run('preview', async () => {
      const coordinator = this.coordinatorOrThrow('preview')
      const settings = this.settings.get()
      if (input !== undefined && !isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'preview input must be an object', {})
      const categories = validateCategories(input?.categories, settings.categories)
      const result = await coordinator.preview({
        silent: input?.silent === true,
        mode: settings.mode,
        categories,
        planRevision: typeof input?.planRevision === 'string' ? input.planRevision : null,
        expectedHeadGeneration: typeof input?.expectedHeadGeneration === 'string' ? input.expectedHeadGeneration : null,
      })
      this.lastPreview = result
      return result
    })
  }

  async apply(input) {
    this.owner()
    return await this.run('apply', async () => {
      const coordinator = this.coordinatorOrThrow('apply')
      if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'apply input must be an object', {})
      const revision = nonEmptyString(input.revision, 'DSHSYNC_PLAN_REVISION_REQUIRED', 'revision')
      const result = await coordinator.apply({
        revision,
        choices: validateChoices(input.choices),
        seed: input.seed === true,
      })
      if (isPlainObject(result)) {
        try {
          await this.settings.recordLastResult({
            status: typeof result.status === 'string' ? result.status : 'unknown',
            summary: result.changed,
            replacement: result.replacement,
            undoRevision: typeof result.undoRevision === 'string' ? result.undoRevision : undefined,
            revision,
            restartRequired: result.restartRequired,
            transaction: result.transaction,
          })
        } catch {
          // A summary that cannot be stored must not turn a confirmed apply into a failed one.
        }
      }
      return result
    })
  }

  async follow(input) {
    this.owner()
    return await this.run('follow', async () => {
      const coordinator = this.coordinatorOrThrow('follow')
      if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'follow input must be an object', {})
      if (typeof input.enabled !== 'boolean') throw new RemoteError('DSHSYNC_INVALID_INPUT', 'enabled must be a boolean', {})
      const intervalMinutes = validateInterval(input.intervalMinutes)
      const enabled = input.enabled && intervalMinutes !== 0
      const settings = await this.settings.update({ follow: enabled, autoIntervalMinutes: intervalMinutes })
      this.configureScheduler(settings)
      return await coordinator.follow({ enabled, intervalMinutes, mode: settings.mode })
    })
  }

  async undo(input = {}) {
    this.owner()
    return await this.run('undo', async () => {
      const coordinator = this.coordinatorOrThrow('undo')
      const revision = typeof input?.revision === 'string' && input.revision.length > 0
        ? input.revision
        : this.settings.get().lastResult?.undoRevision
      if (typeof revision !== 'string' || revision.length === 0) {
        throw new RemoteError('DSHSYNC_UNDO_UNAVAILABLE', 'There is no recorded change to undo', {})
      }
      const result = await coordinator.undo({ revision })
      if (isPlainObject(result)) {
        try {
          await this.settings.recordLastResult({ status: typeof result.status === 'string' ? result.status : 'undone', revision })
        } catch {
          // The undo outcome is already decided; the summary is advisory.
        }
      }
      return result
    })
  }

  confirmation(input, action) {
    if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_CONFIRMATION_REQUIRED', `${action} needs the preview binding it was confirmed against`, { action })
    const expectedHeadGeneration = input.expectedHeadGeneration
    const confirmationTag = input.confirmationTag
    if (typeof expectedHeadGeneration !== 'string' || expectedHeadGeneration.length === 0
      || typeof confirmationTag !== 'string' || confirmationTag.length === 0) {
      throw new RemoteError(
        'DSHSYNC_CONFIRMATION_REQUIRED',
        `${action} needs the validated head generation and confirmation tag from the current preview`,
        { action },
      )
    }
    return { expectedHeadGeneration, confirmationTag }
  }

  async restore(input = {}) {
    this.owner()
    return await this.run('restore', async () => {
      const coordinator = this.coordinatorOrThrow('restore')
      const binding = this.confirmation(input, 'restore')
      const result = await coordinator.restore(binding)
      if (isPlainObject(result)) {
        try {
          await this.settings.recordLastRestore({
            status: typeof result.status === 'string' ? result.status : 'unknown',
            revision: typeof result.revision === 'string' ? result.revision : undefined,
            undoRevision: typeof result.undoRevision === 'string' ? result.undoRevision : undefined,
          })
        } catch {
          // Advisory summary only.
        }
      }
      return result
    })
  }

  async restoreUndo(input = {}) {
    this.owner()
    return await this.run('restoreUndo', async () => {
      const coordinator = this.coordinatorOrThrow('restoreUndo')
      const restoreRevision = typeof input?.restoreRevision === 'string' && input.restoreRevision.length > 0
        ? input.restoreRevision
        : this.settings.get().lastRestore?.revision
      const result = await coordinator.restoreUndo({ restoreRevision })
      if (isPlainObject(result) && result.status === 'undone') {
        try {
          await this.settings.clearLastRestore()
        } catch {
          // Advisory state only.
        }
      }
      return result
    })
  }

  async repairRemote(input = {}) {
    this.owner()
    return await this.run('repairRemote', async () => {
      const coordinator = this.coordinatorOrThrow('repairRemote')
      const binding = this.confirmation(input, 'repairRemote')
      return await coordinator.repairRemote(binding)
    })
  }

  async devices() {
    this.owner()
    return await this.run('devices', async () => {
      const coordinator = this.coordinatorOrThrow('devices')
      return await coordinator.devices()
    })
  }

  async updateSettings(input) {
    this.owner()
    return await this.run('updateSettings', async () => {
      if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_SETTINGS', 'settings input must be an object', {})
      if (input.mode !== undefined) validateMode(input.mode)
      const settings = await this.settings.update(input)
      this.configureScheduler(settings)
      if (this.coordinator?.available === true && this.coordinator?.coordinator != null) {
        await this.coordinator.coordinator.follow({
          enabled: settings.follow,
          intervalMinutes: settings.autoIntervalMinutes,
          mode: settings.mode,
        })
      }
      return { settings, status: await this.status() }
    })
  }

  /** Align the poll timer with the device-local follow settings. */
  configureScheduler(settings) {
    this.scheduler?.configure({ enabled: settings.follow, intervalMinutes: settings.autoIntervalMinutes })
  }

  /**
   * One scheduler-driven, pull-only follow poll. It never publishes; it records
   * the confirmed/pending outcome like any other apply result.
   * @returns {Promise<unknown>} the coordinator result, or undefined without a coordinator.
   */
  async pollFollowOnce() {
    if (this.coordinator?.available !== true || this.coordinator?.coordinator == null) return undefined
    try {
      const result = await this.coordinator.coordinator.followOnce()
      if (isPlainObject(result)) {
        try {
          await this.settings.recordLastResult({
            status: typeof result.status === 'string' ? result.status : 'unknown',
            summary: result.changed,
            replacement: result.replacement,
            undoRevision: typeof result.undoRevision === 'string' ? result.undoRevision : undefined,
            revision: typeof result.planRevision === 'string' ? result.planRevision : undefined,
            restartRequired: result.restartRequired,
            transaction: result.transaction,
          })
        } catch {
          // Advisory summary only.
        }
      }
      return result
    } catch (error) {
      throw new Error(await this.redact(error))
    }
  }

  async clearLastResult() {
    this.owner()
    return await this.run('clearLastResult', async () => {
      const settings = await this.settings.clearLastResult()
      return { lastResult: settings.lastResult }
    })
  }

  async savePassphrase(input) {
    this.owner()
    return await this.run('savePassphrase', async () => {
      await this.secrets.savePassphrase(input)
      return await this.secrets.describe()
    })
  }

  async forgetPassphrase() {
    this.owner()
    return await this.run('forgetPassphrase', async () => {
      await this.secrets.forgetPassphrase()
      return await this.secrets.describe()
    })
  }

  async saveWebDav(input) {
    this.owner()
    return await this.run('saveWebDav', async () => {
      const connection = await this.secrets.saveWebDav(input)
      return { baseUrl: connection.baseUrl, username: connection.username }
    })
  }

  async forgetWebDav() {
    this.owner()
    return await this.run('forgetWebDav', async () => {
      await this.secrets.forgetWebDav()
      return await this.secrets.describe()
    })
  }
}

const methods = REMOTE_ENDPOINTS.map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }))
Object.defineProperty(DshSyncService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({ version: 1, methods: Object.freeze(methods) }),
})
