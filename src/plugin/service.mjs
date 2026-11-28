/**
 * DSHSYNC host service: the owner-authenticated surface the native Plugins page
 * calls. It validates and forwards every sync action to the coordinator and
 * owns the Desktop-only facts, device-local settings, secret storage and error
 * redaction. It performs no synchronization itself.
 * @module dshsync/plugin/service
 */

import { AUTO_INTERVALS, CATEGORIES, MODES, categoriesFromSettings, coordinatorSettingsOf } from './settings.mjs'
import { mountDecision } from './desktop.mjs'
import { firstSeedOf } from './first-seed.mjs'
import { plainHttpPolicy, normalizePlainHttpEndpoint } from './insecure-http.mjs'
import { projectForAction, redactText, sanitizeValue } from './redact.mjs'
import { normalizeApprovedSourceRoots } from './sources.mjs'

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
  'recover',
  'resumeFollow',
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
    this.runningHost = options.runningHost ?? null
    this.runningHostProvider = options.runningHostProvider ?? null
    this.roots = options.roots ?? null
    this.profileDir = options.profileDir ?? null
    this.lastPreview = null
    this.stateEpoch = 0
    this.lastPreviewEpoch = 0
    this.queue = Promise.resolve()
    this.settingsEpoch = 0
    this.reconciled = null
  }

  /** Mark a cached owner preview non-actionable without changing settings. */
  invalidatePreview() {
    if (this.lastPreview === null) return
    this.lastPreview = null
    this.previewInvalidated = true
    this.lastPreviewSilent = null
    this.lastPreviewSignature = null
    this.lastPreviewEpoch = this.stateEpoch + 1
  }

  /** One source of truth: a consumed/invalidated observation disarms the page view. */
  markObservationConsumed() {
    this.lastPreview = null
    this.lastPreviewSilent = null
    this.lastPreviewSignature = null
    this.previewInvalidated = true
    this.lastPreviewEpoch = this.stateEpoch + 1
  }

  /** A changed vault/connection binding invalidates previews and cached receipts. */
  async invalidateBindingState() {
    this.stateEpoch += 1
    this.settingsEpoch += 1
    this.lastPreview = null
    this.lastPreviewSilent = null
    this.lastPreviewSignature = null
    this.previewInvalidated = true
    this.reconciled = null
    try {
      await this.settings.clearUndoRevision()
      await this.settings.clearLastRestore()
    } catch {
      // Cache clearing is advisory; authoritative status reconciles again.
    }
  }

  /** Signature of everything M6 must mirror before an automatic effect. */
  reconcileSignature() {
    return JSON.stringify({ settings: coordinatorSettingsOf(this.settings.get()), binding: this.settingsEpoch })
  }

  /** Serialize settings-affecting work with automatic effects. */
  serialize(work) {
    const run = this.queue.then(work, work)
    this.queue = run.then(() => undefined, () => undefined)
    return run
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

  async secretValues(extra = []) {
    let values = []
    try {
      values = await this.secrets.secretValues()
    } catch {
      values = []
    }
    return [...values, ...extra].filter(value => typeof value === 'string' && value.length > 0)
  }

  async redact(error, extra = []) {
    return redactText(error instanceof Error ? error.message : String(error), await this.secretValues(extra))
  }

  async run(action, operation, extraSecrets = []) {
    if (!ACTIONS.has(action)) throw new RemoteError('dshsync/unknown-action', `unknown action: ${action}`, {})
    const submitted = extraSecrets.filter(value => typeof value === 'string' && value.length > 0)
    const values = await this.secretValues(submitted)
    try {
      const value = await operation()
      return projectForAction(action, value, values)
    } catch (error) {
      if (error?.isDSHRemoteError === true) {
        throw new RemoteError(
          error.code,
          redactText(error.message, values),
          sanitizeValue(isPlainObject(error.details) ? error.details : {}, values),
        )
      }
      if (typeof error?.code === 'string' && error.code.startsWith('DSHSYNC_')) {
        throw new RemoteError(error.code, redactText(error.message, values), {})
      }
      if (typeof error?.code === 'string' && error.code.length > 0 && (error?.name === 'SyncError' || error?.details !== undefined)) {
        const code = error.code.startsWith('dshsync/') ? error.code : `dshsync/${error.code}`
        throw new RemoteError(code, redactText(error.message, values), sanitizeValue(isPlainObject(error.details) ? error.details : {}, values))
      }
      throw new RemoteError('dshsync/action-failed', redactText(error instanceof Error ? error.message : String(error), values), { action })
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
    try {
      const status = await this.coordinator.coordinator.status()
      return { mode: this.settings.get().mode, ...status }
    } catch (error) {
      return {
        schemaVersion: 1,
        mode: this.settings.get().mode,
        connected: false,
        paired: false,
        devices: [],
        version: { local: this.desktop?.version ?? null, remote: null, comparison: null, equal: false, lowerDevice: null },
        remote: { valid: false, headGeneration: null },
        transaction: { state: 'confirmed', reason: null, restartRequired: false },
        follow: { enabled: this.settings.get().follow, intervalMinutes: this.settings.get().autoIntervalMinutes },
        code: typeof error?.code === 'string' ? error.code : 'status-unavailable',
      }
    }
  }

  async status() {
    this.owner()
    return await this.run('status', async () => {
      let settings = this.settings.get()
      const decision = mountDecision({ profileName: this.desktop?.profile, platform: this.desktop?.platform })
      const secrets = await this.secrets.describe()
      const sync = await this.syncStatus()
      if (isPlainObject(sync) && (sync.connectionChanged === true || sync.code === 'connection-changed')) {
        try {
          if (settings.undoRevision !== null) await this.settings.clearUndoRevision()
          if (settings.lastRestore !== null) await this.settings.clearLastRestore()
          settings = this.settings.get()
        } catch {
          // Status stays readable; a mismatched binding never exposes old action handles.
        }
      }
      if (isPlainObject(sync) && Object.hasOwn(sync, 'undoAvailable')) {
        try {
          if (sync.undoAvailable === false) {
            if (settings.undoRevision !== null) await this.settings.clearUndoRevision()
          } else if (typeof sync.undoRevision === 'string' && sync.undoRevision.length > 0 && sync.undoRevision !== settings.undoRevision) {
            await this.settings.setUndoRevision(sync.undoRevision)
          }
          settings = this.settings.get()
        } catch {
          // Status stays readable; cache reconciliation is advisory.
        }
      }
      if (isPlainObject(sync) && Object.hasOwn(sync, 'restoreAvailable')) {
        try {
          if (sync.restoreAvailable === false) {
            if (settings.lastRestore !== null) await this.settings.clearLastRestore()
          } else if (typeof sync.restoreRevision === 'string' && sync.restoreRevision.length > 0
            && sync.restoreRevision !== settings.lastRestore?.restoreRevision) {
            await this.settings.recordLastRestore({ status: settings.lastRestore?.status ?? 'restored', restoreRevision: sync.restoreRevision })
          }
          settings = this.settings.get()
        } catch {
          // Status stays readable; cache reconciliation is advisory.
        }
      }
      return {
        desktop: {
          profile: this.desktop?.profile ?? null,
          platform: this.desktop?.platform ?? null,
          version: this.desktop?.version ?? null,
          hostProtocolVersion: this.desktop?.hostProtocolVersion ?? null,
          hostAdapterAvailable: this.desktop?.hostAdapterAvailable ?? null,
          hostAdapterReason: this.desktop?.hostAdapterReason ?? null,
          hostAdapterError: this.desktop?.hostAdapterError ?? null,
          supported: decision.mount,
        },
        mode: settings.mode,
        settings,
        secrets,
        coordinator: {
          available: this.coordinator?.available === true,
          reason: this.coordinator?.reason ?? null,
          message: typeof this.coordinator?.error?.message === 'string' ? this.coordinator.error.message : (typeof this.coordinator?.error === 'string' ? this.coordinator.error : null),
        },
        sync,
        lastResult: settings.lastResult,
        lastRestore: settings.lastRestore,
        undoRevision: settings.undoRevision,
        undoAvailable: typeof settings.undoRevision === 'string' && settings.undoRevision.length > 0,
        restoreAvailable: typeof settings.lastRestore?.revision === 'string',
        preview: {
          invalidated: this.previewInvalidated === true,
          valid: this.lastPreview !== null && this.lastPreviewEpoch === this.stateEpoch,
          planRevision: this.lastPreview?.observation?.planRevision ?? null,
          headGeneration: this.lastPreview?.observation?.headGeneration ?? null,
        },
        transaction: sync?.transaction ?? { state: 'confirmed', reason: null, restartRequired: false },
      }
    })
  }

  async connect(input) {
    this.owner()
    return await this.run('connect', async () => {
      const coordinator = this.coordinatorOrThrow('connect')
      const request = input === undefined ? {} : input
      if (!isPlainObject(request)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'connect input must be an object', {})
      const payload = {}
      if (request.pairWith !== undefined) {
        if (!Array.isArray(request.pairWith) || request.pairWith.length === 0
          || request.pairWith.some(id => typeof id !== 'string' || id.trim().length === 0)) {
          throw new RemoteError('DSHSYNC_INVALID_INPUT', 'pairWith must be a non-empty array of locally retained device IDs', {})
        }
        payload.pairWith = request.pairWith.map(id => id.trim())
      }
      let before = null
      try { before = await coordinator.status() } catch { before = null }
      const result = await coordinator.connect(payload)
      const beforeVault = typeof before?.vaultId === 'string' ? before.vaultId : null
      const afterVault = typeof result?.vaultId === 'string' ? result.vaultId : null
      const bindingChanged = beforeVault !== null && afterVault !== null && beforeVault !== afterVault
      if (bindingChanged) {
        await this.invalidateBindingState()
      } else {
        this.stateEpoch += 1
        this.lastPreview = null
        this.lastPreviewSilent = null
        this.lastPreviewSignature = null
        this.previewInvalidated = true
      }
      return result
    })
  }

  async preview(input) {
    this.owner()
    return await this.run('preview', async () => {
      const coordinator = this.coordinatorOrThrow('preview')
      const settings = this.settings.get()
      const request = input === undefined ? {} : input
      if (!isPlainObject(request)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'preview input must be an object', {})
      const categories = categoriesFromSettings(validateCategories(request.categories, settings.categories))
      const payload = {
        silent: request.silent === true,
        mode: settings.mode,
        categories,
      }
      for (const field of ['planRevision', 'expectedHeadGeneration']) {
        if (!Object.hasOwn(request, field) || request[field] === undefined) continue
        const supplied = request[field]
        if (typeof supplied !== 'string' || supplied.trim().length === 0) {
          throw new RemoteError('DSHSYNC_INVALID_INPUT', `${field} must be a non-empty string when supplied; omit it for a plain preview`, { field })
        }
        payload[field] = supplied
      }
      const result = await coordinator.preview(payload)
      const withFirstSeed = typeof result === 'object' && result !== null
        ? { ...result, firstSeed: firstSeedOf(result, settings.mode) }
        : result
      this.lastPreview = withFirstSeed
      this.lastPreviewEpoch = this.stateEpoch
      this.lastPreviewSilent = request.silent === true
      this.lastPreviewSignature = this.reconcileSignature()
      this.previewInvalidated = false
      return withFirstSeed
    })
  }

  async apply(input) {
    this.owner()
    return await this.run('apply', async () => {
      const coordinator = this.coordinatorOrThrow('apply')
      if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'apply input must be an object', {})
      if (this.lastPreviewEpoch !== this.stateEpoch) {
        throw new RemoteError('DSHSYNC_RECONNECT_REQUIRED', 'The WebDAV connection, vault or sync settings changed; run Preview again before syncing', {})
      }
      const revision = nonEmptyString(input.revision, 'DSHSYNC_PLAN_REVISION_REQUIRED', 'revision')
      if (input.seed === true && this.settings.get().mode !== 'bidirectional') {
        throw new RemoteError(
          'DSHSYNC_SEED_REQUIRES_BIDIRECTIONAL',
          'First publication writes to the server and requires Two-way mode; Follow server only reads. Switch Mode to Two-way, preview again, then confirm the seed.',
          {},
        )
      }
      const result = await coordinator.apply({
        revision,
        choices: validateChoices(input.choices),
        seed: input.seed === true,
        confirmFirstPull: input.confirmFirstPull === true,
      })
      await this.recordOutcome(result, { revision })
      if (isPlainObject(result)
        && ['applied', 'noop', 'pending', 'unknown', 'stale-preview', 'failed'].includes(result.status)) {
        this.markObservationConsumed()
      }
      return result
    })
  }

  async follow(input) {
    this.owner()
    return await this.serialize(() => this.run('follow', async () => {
      const coordinator = this.coordinatorOrThrow('follow')
      if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'follow input must be an object', {})
      if (typeof input.enabled !== 'boolean') throw new RemoteError('DSHSYNC_INVALID_INPUT', 'enabled must be a boolean', {})
      const intervalMinutes = validateInterval(input.intervalMinutes)
      const enabled = input.enabled && intervalMinutes !== 0
      const settings = await this.settings.update({ follow: enabled, autoIntervalMinutes: intervalMinutes })
      this.stateEpoch += 1
      this.markObservationConsumed()
      this.configureScheduler(settings)
      return await coordinator.follow({ enabled, intervalMinutes, mode: settings.mode })
    }))
  }

  async undo(input) {
    this.owner()
    return await this.run('undo', async () => {
      const coordinator = this.coordinatorOrThrow('undo')
      const request = input === undefined ? {} : input
      const stored = this.settings.get()
      const revision = typeof request.revision === 'string' && request.revision.length > 0
        ? request.revision
        : stored.undoRevision
      if (typeof revision !== 'string' || revision.length === 0) {
        throw new RemoteError('DSHSYNC_UNDO_UNAVAILABLE', 'There is no recorded change to undo', {})
      }
      const result = await coordinator.undo({ revision })
      if (isPlainObject(result) && (result.status === 'undone' || result.status === 'applied')) this.markObservationConsumed()
      if (isPlainObject(result)) {
        try {
          if (result.status === 'undone') {
            await this.settings.clearUndoRevision()
            await this.settings.recordLastResult({ status: 'undone', revision })
          } else {
            await this.settings.recordLastResult({
              status: typeof result.status === 'string' ? result.status : 'blocked',
              code: typeof result.code === 'string' ? result.code : undefined,
              message: typeof result.message === 'string' ? result.message : undefined,
              revision,
            })
          }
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

  async restore(input) {
    this.owner()
    return await this.run('restore', async () => {
      const coordinator = this.coordinatorOrThrow('restore')
      const binding = this.confirmation(input === undefined ? {} : input, 'restore')
      const result = await coordinator.restore(binding)
      if (isPlainObject(result)
        && ['restored', 'noop', 'stale-preview', 'pending', 'unknown', 'failed', 'blocked'].includes(result.status)) {
        this.markObservationConsumed()
      }
      if (isPlainObject(result) && result.status === 'restored') {
        try {
          const receipt = typeof result.restoreRevision === 'string' && result.restoreRevision.length > 0
            ? result.restoreRevision
            : (typeof result.undoRevision === 'string' && result.undoRevision.length > 0 ? result.undoRevision : undefined)
          await this.settings.recordLastRestore({
            status: 'restored',
            revision: typeof result.revision === 'string' ? result.revision : undefined,
            undoRevision: typeof result.undoRevision === 'string' ? result.undoRevision : undefined,
            restoreRevision: receipt,
          })
        } catch {
          // Advisory summary only; a failed/noop restore never replaces the last successful receipt.
        }
      }
      return result
    })
  }

  async restoreUndo(input) {
    this.owner()
    return await this.run('restoreUndo', async () => {
      const coordinator = this.coordinatorOrThrow('restoreUndo')
      const request = input === undefined ? {} : input
      let restoreRevision = typeof request.restoreRevision === 'string' && request.restoreRevision.length > 0
        ? request.restoreRevision
        : null
      if (restoreRevision === null) {
        try {
          const status = await coordinator.status()
          if (typeof status?.restoreRevision === 'string' && status.restoreRevision.length > 0) restoreRevision = status.restoreRevision
        } catch {
          // Fall back to the retained local receipt below.
        }
      }
      const stored = this.settings.get().lastRestore
      restoreRevision = restoreRevision
        ?? (typeof stored?.restoreRevision === 'string' && stored.restoreRevision.length > 0 ? stored.restoreRevision : null)
        ?? (typeof stored?.undoRevision === 'string' && stored.undoRevision.length > 0 ? stored.undoRevision : null)
      const result = await coordinator.restoreUndo(restoreRevision === null ? {} : { restoreRevision })
      if (isPlainObject(result) && result.status === 'undone') this.markObservationConsumed()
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

  async repairRemote(input) {
    this.owner()
    return await this.run('repairRemote', async () => {
      const coordinator = this.coordinatorOrThrow('repairRemote')
      const binding = this.confirmation(input === undefined ? {} : input, 'repairRemote')
      const result = await coordinator.repairRemote(binding)
      if (isPlainObject(result)
        && ['repaired', 'pending', 'unknown', 'stale-preview', 'blocked', 'failed'].includes(result.status)) {
        this.markObservationConsumed()
      }
      return result
    })
  }

  /**
   * Owner-only, explicit recovery of one durable pending/unknown operation.
   * M6 owns every safety check (vault/device, head, peer version, journal); M7
   * never retries an ambiguous write automatically and refuses to call recover
   * when no operation is pending.
   */
  async recover() {
    this.owner()
    return await this.run('recover', async () => {
      const coordinator = this.coordinatorOrThrow('recover')
      if (typeof coordinator.recover !== 'function') {
        throw new RemoteError('DSHSYNC_ACTION_UNSUPPORTED', 'The coordinator does not support recover', {})
      }
      const before = await coordinator.status()
      const state = before?.transaction?.state
      if (state === 'confirmed' || state === undefined) {
        return { status: 'noop', operation: 'recover', code: 'nothing-to-recover', transaction: before?.transaction ?? { state: 'confirmed', reason: null, restartRequired: false } }
      }
      let recoverOptions = {}
      const provider = this.runningHostProvider ?? this.runningHost
      if (before?.transaction?.restartRequired === true && typeof provider === 'function') {
        try {
          const runningHost = await provider()
          if (isPlainObject(runningHost)
            && Number.isSafeInteger(runningHost.pid) && runningHost.pid > 0
            && typeof runningHost.bootId === 'string' && runningHost.bootId.length > 0
            && typeof runningHost.profileDir === 'string' && runningHost.profileDir.startsWith('/')
            && isPlainObject(runningHost.inventory)) {
            recoverOptions = { runningHost }
          }
        } catch {
          recoverOptions = {}
        }
      }
      const result = Object.keys(recoverOptions).length > 0
        ? await coordinator.recover(recoverOptions)
        : await coordinator.recover()
      let status = null
      try {
        status = await coordinator.status()
      } catch {
        status = null
      }
      if (isPlainObject(result)) {
        try {
          if (isPlainObject(status) && Object.hasOwn(status, 'undoRevision')) {
            if (typeof status.undoRevision === 'string' && status.undoRevision.length > 0) await this.settings.setUndoRevision(status.undoRevision)
            else if (status.undoRevision === null) await this.settings.clearUndoRevision()
          }
          if (isPlainObject(status) && Object.hasOwn(status, 'restoreRevision')) {
            if (typeof status.restoreRevision === 'string' && status.restoreRevision.length > 0) {
              await this.settings.recordLastRestore({ status: 'recovered', restoreRevision: status.restoreRevision })
            } else if (status.restoreRevision === null) {
              await this.settings.clearLastRestore()
            }
          }
        } catch {
          // The recovery outcome is already decided; receipt persistence is advisory.
        }
        await this.recordOutcome(result)
        if (['applied', 'noop', 'stale-preview'].includes(result.status)) this.markObservationConsumed()
      }
      return { ...result, ...(typeof status?.restoreRevision === 'string' ? { restoreRevision: status.restoreRevision } : {}) }
    })
  }

  async resumeFollow(input) {
    this.owner()
    return await this.run('resumeFollow', async () => {
      const coordinator = this.coordinatorOrThrow('resumeFollow')
      if (typeof coordinator.resumeFollow !== 'function') {
        throw new RemoteError('DSHSYNC_ACTION_UNSUPPORTED', 'The coordinator does not support resumeFollow', {})
      }
      const request = input === undefined ? {} : input
      if (!isPlainObject(request)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'resumeFollow input must be an object', {})
      const keys = Array.isArray(request.keys) ? request.keys : (typeof request.key === 'string' ? [request.key] : null)
      if (keys === null || keys.length === 0 || keys.some(key => typeof key !== 'string' || key.trim().length === 0)) {
        throw new RemoteError('DSHSYNC_INVALID_INPUT', 'resumeFollow needs a non-empty key or keys', {})
      }
      return await coordinator.resumeFollow(request.key === undefined ? { keys: keys.map(key => key.trim()) } : { key: request.key.trim() })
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
    return await this.serialize(() => this.run('updateSettings', async () => {
      if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_SETTINGS', 'settings input must be an object', {})
      if (input.mode !== undefined) validateMode(input.mode)
      const patch = { ...input }
      if (input.allowPlainHttpEndpoints !== undefined) {
        const next = Array.isArray(input.allowPlainHttpEndpoints) ? input.allowPlainHttpEndpoints : []
        let webdav = null
        try { webdav = (await this.secrets.describe()).webdav } catch { webdav = null }
        if (webdav?.configured === true && webdav.allowInsecureHttp === true) {
          let currentEndpoint = null
          try { currentEndpoint = normalizePlainHttpEndpoint(webdav.baseUrl) } catch { currentEndpoint = null }
          if (currentEndpoint !== null && !next.includes(currentEndpoint)) {
            throw new RemoteError(
              'DSHSYNC_INSECURE_HTTP_IN_USE',
              'This endpoint is the saved plain-HTTP connection; remove the connection before revoking its permission',
              { endpoint: currentEndpoint },
            )
          }
        }
      }
      if (input.approvedSourceRoots !== undefined) {
        patch.approvedSourceRoots = await normalizeApprovedSourceRoots(input.approvedSourceRoots, {
          home: this.roots?.['dsh-home'],
          agentsHome: this.roots?.['agents-home'],
          profileDir: this.profileDir,
        })
      }
      const settings = await this.settings.update(patch)
      this.stateEpoch += 1
      this.markObservationConsumed()
      this.configureScheduler(settings)
      let followError = null
      if (this.coordinator?.available === true && this.coordinator?.coordinator != null && typeof this.coordinator.coordinator.updateSettings === 'function') {
        try {
          await this.coordinator.coordinator.updateSettings(coordinatorSettingsOf(settings))
          this.reconciled = this.reconcileSignature()
        } catch (error) {
          followError = typeof error?.code === 'string' ? error.code : 'settings-not-configured'
        }
      }
      if (this.coordinator?.available === true && this.coordinator?.coordinator != null) {
        try {
          await this.coordinator.coordinator.follow({
            enabled: settings.follow,
            intervalMinutes: settings.autoIntervalMinutes,
            mode: settings.mode,
          })
        } catch (error) {
          followError = typeof error?.code === 'string' ? error.code : 'follow-not-configured'
        }
      }
      return { settings, status: await this.status(), ...(followError === null ? {} : { followError }) }
    }))
  }

  /** Align the poll timer with the device-local follow settings. */
  configureScheduler(settings) {
    this.scheduler?.configure({ enabled: settings.follow, intervalMinutes: settings.autoIntervalMinutes })
  }

  /** Record one apply-like outcome without ever clearing undo history. */
  async recordOutcome(result, extra = {}) {
    if (!isPlainObject(result)) return
    try {
      const values = await this.secretValues()
      const safe = sanitizeValue(result, values)
      if (safe.status === 'applied' && typeof safe.undoRevision === 'string' && safe.undoRevision.length > 0) {
        await this.settings.setUndoRevision(safe.undoRevision)
      }
      await this.settings.recordLastResult({
        status: typeof safe.status === 'string' ? safe.status : 'unknown',
        summary: isPlainObject(safe.changed) ? safe.changed : undefined,
        replacement: isPlainObject(safe.replacement) ? safe.replacement : undefined,
        undoRevision: typeof safe.undoRevision === 'string' ? safe.undoRevision : undefined,
        revision: typeof safe.planRevision === 'string' ? safe.planRevision : extra.revision,
        code: typeof safe.code === 'string' ? safe.code : (typeof safe.pending?.kind === 'string' ? safe.pending.kind : undefined),
        message: typeof safe.message === 'string' ? safe.message : (typeof safe.pending?.reason === 'string' ? safe.pending.reason : undefined),
        restartRequired: typeof safe.restartRequired === 'boolean' ? safe.restartRequired : undefined,
        transaction: isPlainObject(safe.transaction) ? safe.transaction : undefined,
      })
    } catch {
      // A summary that cannot be stored must not turn a confirmed outcome into a failed one.
    }
  }

  /**
   * One scheduler-driven automatic tick. M6 owns the mode-aware decision and
   * serializes duplicate ticks; this method only records the outcome and turns
   * a thrown failure into a visible, redacted result.
   * @returns {Promise<unknown>} the coordinator result or a failed outcome.
   */
  async pollScheduled() {
    return await this.serialize(() => this.pollOnce())
  }

  async pollOnce() {
    if (this.coordinator?.available !== true || this.coordinator?.coordinator == null) {
      const result = { status: 'blocked', code: 'coordinator-unavailable', message: 'The sync coordinator is unavailable' }
      await this.recordOutcome(result)
      return result
    }
    const coordinator = this.coordinator.coordinator
    if (typeof coordinator.automaticTick !== 'function' && typeof coordinator.autoSyncTick !== 'function') {
      const result = { status: 'blocked', code: 'automatic-sync-unavailable', message: 'The coordinator does not provide an automatic tick' }
      await this.recordOutcome(result)
      return result
    }
    const signature = this.reconcileSignature()
    if (typeof coordinator.updateSettings === 'function' && signature !== this.reconciled) {
      try {
        await coordinator.updateSettings(coordinatorSettingsOf(this.settings.get()))
        this.reconciled = signature
        if (this.lastPreview !== null && signature !== this.lastPreviewSignature) this.invalidatePreview()
      } catch (error) {
        const message = await this.redact(error)
        const code = typeof error?.code === 'string' ? error.code : 'settings-reconcile-failed'
        const result = { status: 'blocked', code: 'settings-reconcile-failed', message, cause: code }
        await this.recordOutcome(result)
        return result
      }
    }
    try {
      const tick = typeof coordinator.automaticTick === 'function' ? coordinator.automaticTick : coordinator.autoSyncTick
      const result = await tick.call(coordinator, {})
      await this.recordOutcome(result)
      if (this.lastPreview !== null) {
        const status = typeof result?.status === 'string' ? result.status : null
        const previewHead = this.lastPreview.observation?.headGeneration
        const resultHead = result?.headGeneration
        const headChanged = typeof previewHead === 'string' && typeof resultHead === 'string' && previewHead !== resultHead
        if (status === 'applied' || status === 'pending' || status === 'unknown' || headChanged) this.invalidatePreview()
      }
      return result
    } catch (error) {
      const message = await this.redact(error)
      const code = typeof error?.code === 'string' ? error.code : 'automatic-tick-failed'
      const result = { status: 'failed', code, message }
      await this.recordOutcome(result)
      return result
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
      this.settingsEpoch += 1
      this.markObservationConsumed()
      return await this.secrets.describe()
    }, [input?.passphrase])
  }

  async forgetPassphrase() {
    this.owner()
    return await this.run('forgetPassphrase', async () => {
      await this.secrets.forgetPassphrase()
      this.settingsEpoch += 1
      this.markObservationConsumed()
      return await this.secrets.describe()
    })
  }

  async saveWebDav(input) {
    this.owner()
    return await this.run('saveWebDav', async () => {
      let before = null
      try { before = await this.secrets.describe() } catch { before = null }
      const policy = plainHttpPolicy(input?.baseUrl, this.settings.get().allowPlainHttpEndpoints)
      if (policy.code !== undefined) {
        throw new RemoteError(policy.code, policy.message ?? 'this plain-HTTP endpoint is not allowed', {})
      }
      const connection = await this.secrets.saveWebDav({ ...input, allowInsecureHttp: policy.allowInsecureHttp })
      const old = before?.webdav
      const changed = old?.configured === true
        && (old.baseUrl !== connection.baseUrl || old.username !== connection.username || (old.vaultId ?? 'default') !== (connection.vaultId ?? 'default'))
      if (changed) await this.invalidateBindingState()
      else this.settingsEpoch += 1
      this.stateEpoch += 1
      this.markObservationConsumed()
      return {
        baseUrl: connection.baseUrl,
        username: connection.username,
        vaultId: connection.vaultId,
        namespace: connection.namespace,
        ...(connection.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}),
      }
    }, [input?.password])
  }

  async forgetWebDav() {
    this.owner()
    return await this.run('forgetWebDav', async () => {
      await this.secrets.forgetWebDav()
      await this.invalidateBindingState()
      return await this.secrets.describe()
    })
  }
}

const methods = REMOTE_ENDPOINTS.map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }))
Object.defineProperty(DshSyncService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({ version: 1, methods: Object.freeze(methods) }),
})
