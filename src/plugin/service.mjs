/**
 * DSHSYNC host service: the owner-authenticated surface the native Plugins page
 * calls. It validates and forwards every sync action to the coordinator and
 * owns the Desktop-only facts, device-local settings, secret storage and error
 * redaction. It performs no synchronization itself.
 * @module dshsync/plugin/service
 */

import { AUTO_INTERVALS, CATEGORIES, MODES, categoriesFromSettings, coordinatorSettingsOf } from './settings.mjs'
import { mountDecision } from './desktop.mjs'
import { realpath, writeFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { backupImportFormat } from '../backup/import.mjs'
import { createFileImport } from '../sync/import-file.mjs'
import { SYNC_BACKUP_PATH, SYNC_FORMAT_VERSION } from '../sync/defaults.mjs'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { isBindingId } from './secrets.mjs'
import { firstSeedOf } from './first-seed.mjs'
import { plainHttpPolicy, normalizePlainHttpEndpoint, normalizePlainHttpEndpoints } from './insecure-http.mjs'
import { canonicalEndpoint, normalizeCollectionName, resolveCollection, splitCollectionUrl } from './webdav-collection.mjs'
import { provisionCollection } from './webdav-provision.mjs'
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
  'provisionWebDavCollection',
  'updateSettings',
  'clearLastResult',
  'backupStatus',
  'backupSetDirectory',
  'backupSavePassphrase',
  'backupForgetPassphrase',
  'backupUpdateSettings',
  'backupNow',
  'backupList',
  'backupExport',
  'backupImportPreview',
  'backupImportApply',
  'backupImportUndo',
  'backupVerifyVersion',
])

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const CONFLICT_CHOICES = new Set(['local', 'remote', 'delete'])
const ACTIONS = new Set(REMOTE_ENDPOINTS)
const FILE_IMPORT_ACTIONS = new Set(['backupImportPreview', 'backupImportApply', 'backupImportUndo'])
const FILE_IMPORT_FENCED_ACTIONS = new Set(['apply', 'undo', 'restore', 'restoreUndo', 'repairRemote', 'resumeFollow'])
const SYNC_PROGRESS_PHASES = new Set(['first-import', 'offline', 'pending-local', 'install-failed', 'restart-pending', 'blocked', 'synced'])

function projectSyncProgress(value, secrets) {
  if (!isPlainObject(value) || !SYNC_PROGRESS_PHASES.has(value.phase)) return null
  const revision = id => typeof id === 'string' && /^[A-Za-z0-9:._-]{1,160}$/u.test(id) ? redactText(id, secrets) : null
  const code = typeof value.code === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(value.code) ? redactText(value.code, secrets) : null
  return {
    phase: value.phase,
    remoteRevision: revision(value.remoteRevision),
    appliedRevision: revision(value.appliedRevision),
    ...(code === null ? {} : { code }),
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameOpaqueId(left, right) {
  return isBindingId(left) && isBindingId(right) && timingSafeEqual(Buffer.from(left), Buffer.from(right))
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
    this.backupModule = options.backupModule ?? { available: false, reason: 'not-installed' }
    this.vaultModule = options.vaultModule ?? { available: false, reason: 'not-installed' }
    this.backupCaptureOptions = options.backupCaptureOptions ?? null
    this.backupScheduler = options.backupScheduler ?? null
    this.dshVersion = options.dshVersion ?? this.desktop?.version ?? null
    this.fileImport = createFileImport({
      desktop: options.desktopPort,
      stateDir: this.stateDir,
      dshVersion: this.dshVersion,
      selectedCategories: () => categoriesFromSettings(this.settings.get().categories),
      runningHostProvider: this.runningHostProvider ?? this.runningHost,
    })
    this.backupService = null
    this.backupServiceKey = ''
    this.roots = options.roots ?? null
    this.profileDir = options.profileDir ?? null
    this.lastPreview = null
    this.lastPreviewId = null
    this.stateEpoch = 0
    this.lastPreviewEpoch = 0
    this.queue = Promise.resolve()
    this.settingsEpoch = 0
    this.reconciled = null
    this.approvalKey = randomBytes(32)
  }

  approvalId(endpoint) {
    return [...createHmac('sha256', this.approvalKey).update('dshsync/lan-approval/v1\0').update(endpoint).digest().subarray(0, 16)]
  }

  /** Mark a cached owner preview non-actionable without changing settings. */
  invalidatePreview() {
    if (this.lastPreview === null) return
    this.lastPreview = null
    this.lastPreviewId = null
    this.previewInvalidated = true
    this.lastPreviewSilent = null
    this.lastPreviewSignature = null
    this.lastPreviewEpoch = this.stateEpoch + 1
  }

  /** One source of truth: a consumed/invalidated observation disarms the page view. */
  markObservationConsumed() {
    this.lastPreview = null
    this.lastPreviewId = null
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
    this.lastPreviewId = null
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

  requireObservation(input) {
    if (Object.hasOwn(input, 'expectedObservationId')
      && (!sameOpaqueId(input.expectedObservationId, this.lastPreviewId) || this.lastPreview === null || this.lastPreviewEpoch !== this.stateEpoch)) {
      throw new RemoteError('DSHSYNC_RECONNECT_REQUIRED', 'The preview observation changed; run Preview again', {})
    }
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
      if (FILE_IMPORT_FENCED_ACTIONS.has(action)) {
        const pending = await this.fileImportFence(action)
        if (pending) return projectForAction(action, pending, values)
      }
      const value = await operation()
      // The local importer constructs its own bounded summaries and opaque tags.
      if (FILE_IMPORT_ACTIONS.has(action)) return value
      const projected = projectForAction(action, value, values)
      if (action === 'backupStatus') return { ...projected, import: await this.fileImport.status() }
      if (isPlainObject(projected)) {
        const progress = projectSyncProgress(value?.syncProgress, values)
        if (progress) projected.syncProgress = progress
        const status = action === 'status' ? projected : action === 'updateSettings' ? projected.status : null
        const sync = projectSyncProgress((action === 'status' ? value : value?.status)?.sync?.syncProgress, values)
        if (sync && isPlainObject(status?.sync)) status.sync.syncProgress = sync
        if (action === 'connect') {
          if (typeof value?.connected === 'boolean') projected.connected = value.connected
          if (value?.formatVersion === 1 || value?.formatVersion === SYNC_FORMAT_VERSION) projected.formatVersion = value.formatVersion
          if (value?.formatVersion === SYNC_FORMAT_VERSION) projected.namespace = redactText(SYNC_BACKUP_PATH, values)
        }
      }
      return projected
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
      if (error?.name === 'BackupError' && typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.code)) {
        throw new RemoteError(`dshsync/${error.code}`, redactText(error.message, values), {})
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

  async fileImportFence(action) {
    const state = await this.fileImport.status()
    if (!['pending', 'unknown'].includes(state.status)) return null
    return { status: 'blocked', operation: action, code: 'file-import-pending', transaction: state.transaction }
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
      const fileImport = await this.fileImport.status()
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
      let activeEndpoint = null
      if (secrets.webdav?.configured === true && secrets.webdav.allowInsecureHttp === true) {
        try { activeEndpoint = normalizePlainHttpEndpoint(secrets.webdav.baseUrl) } catch { /* Invalid bindings have no active LAN approval. */ }
      }
      const endpoints = Array.isArray(settings.allowPlainHttpEndpoints) ? settings.allowPlainHttpEndpoints : []
      const lanApprovals = endpoints.map(endpoint => ({ endpoint, id: this.approvalId(endpoint), active: endpoint === activeEndpoint }))
      return {
        lanApprovals,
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
          observationId: this.lastPreviewId,
        },
        transaction: fileImport.transaction ?? sync?.transaction ?? { state: 'confirmed', reason: null, restartRequired: false },
      }
    })
  }

  async connect(input) {
    this.owner()
    return await this.serialize(() => this.run('connect', async () => {
      const coordinator = this.coordinatorOrThrow('connect')
      const request = input === undefined ? {} : input
      if (!isPlainObject(request)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'connect input must be an object', {})
      let before = null
      try { before = await coordinator.status() } catch { before = null }
      const result = await coordinator.connect({})
      const beforeVault = typeof before?.vaultId === 'string' ? before.vaultId : null
      const afterVault = typeof result?.vaultId === 'string' ? result.vaultId : null
      const bindingChanged = beforeVault !== null && afterVault !== null && beforeVault !== afterVault
      if (bindingChanged) {
        await this.invalidateBindingState()
      } else {
        this.stateEpoch += 1
        this.lastPreview = null
        this.lastPreviewId = null
        this.lastPreviewSilent = null
        this.lastPreviewSignature = null
        this.previewInvalidated = true
      }
      return result
    }))
  }

  async preview(input) {
    this.owner()
    return await this.serialize(() => this.run('preview', async () => {
      const coordinator = this.coordinatorOrThrow('preview')
      const settings = this.settings.get()
      const request = input === undefined ? {} : input
      if (!isPlainObject(request)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'preview input must be an object', {})
      const previewEpoch = this.stateEpoch
      if (Object.hasOwn(request, 'expectedBindingId') && !sameOpaqueId(request.expectedBindingId, (await this.secrets.readWebDav())?.bindingId)) {
        throw new RemoteError('DSHSYNC_RECONNECT_REQUIRED', 'The WebDAV connection changed; refresh before previewing', {})
      }
      if (this.stateEpoch !== previewEpoch) throw new RemoteError('DSHSYNC_RECONNECT_REQUIRED', 'The WebDAV connection or sync settings changed; preview again', {})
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
      if (this.stateEpoch !== previewEpoch) throw new RemoteError('DSHSYNC_RECONNECT_REQUIRED', 'The WebDAV connection or sync settings changed; preview again', {})
      const observationId = isPlainObject(result) ? [...randomBytes(16)] : null
      const withFirstSeed = isPlainObject(result)
        ? { ...result, firstSeed: firstSeedOf(result, settings.mode), observationId }
        : result
      this.lastPreview = withFirstSeed
      this.lastPreviewId = observationId
      this.lastPreviewEpoch = previewEpoch
      this.lastPreviewSilent = request.silent === true
      this.lastPreviewSignature = this.reconcileSignature()
      this.previewInvalidated = false
      return withFirstSeed
    }))
  }

  async apply(input) {
    this.owner()
    return await this.serialize(() => this.run('apply', async () => {
      const coordinator = this.coordinatorOrThrow('apply')
      if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_INVALID_INPUT', 'apply input must be an object', {})
      this.requireObservation(input)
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
    }))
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
      try {
        const synced = await coordinator.follow({ enabled, intervalMinutes, mode: settings.mode })
        if (isPlainObject(synced) && typeof synced.enabled === 'boolean') {
          return synced
        }
        return { ...(isPlainObject(synced) ? synced : {}), enabled, intervalMinutes, mode: settings.mode }
      } catch {
        return { enabled, intervalMinutes, mode: settings.mode }
      }
    }))
  }

  async undo(input) {
    this.owner()
    return await this.serialize(() => this.run('undo', async () => {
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
    }))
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
    return await this.serialize(() => this.run('restore', async () => {
      const coordinator = this.coordinatorOrThrow('restore')
      const request = input === undefined ? {} : input
      const binding = this.confirmation(request, 'restore')
      this.requireObservation(request)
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
    }))
  }

  async restoreUndo(input) {
    this.owner()
    return await this.serialize(() => this.run('restoreUndo', async () => {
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
    }))
  }

  async repairRemote(input) {
    this.owner()
    return await this.serialize(() => this.run('repairRemote', async () => {
      const coordinator = this.coordinatorOrThrow('repairRemote')
      const binding = this.confirmation(input === undefined ? {} : input, 'repairRemote')
      const result = await coordinator.repairRemote(binding)
      if (isPlainObject(result)
        && ['repaired', 'pending', 'unknown', 'stale-preview', 'blocked', 'failed'].includes(result.status)) {
        this.markObservationConsumed()
      }
      return result
    }))
  }

  /** Recover the pending file import or online sync transaction at the owner's request. */
  async recover() {
    this.owner()
    return await this.serialize(() => this.run('recover', async () => {
      if (await this.fileImportFence('recover')) {
        const result = await this.fileImport.recover()
        if (['applied', 'undone'].includes(result.status)) this.markObservationConsumed()
        return { ...result, operation: 'recover' }
      }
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
    }))
  }

  async resumeFollow(input) {
    this.owner()
    return await this.serialize(() => this.run('resumeFollow', async () => {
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
      const result = await coordinator.resumeFollow(request.key === undefined ? { keys: keys.map(key => key.trim()) } : { key: request.key.trim() })
      this.markObservationConsumed()
      return result
    }))
  }

  backupModuleOrThrow() {
    if (this.backupModule?.available !== true || this.backupModule.module === undefined) {
      throw new RemoteError('DSHSYNC_BACKUP_UNAVAILABLE', 'The local backup library is not installed in this package', { reason: this.backupModule?.reason ?? 'not-installed' })
    }
    return this.backupModule.module
  }

  async backupServiceOrThrow() {
    const module = this.backupModuleOrThrow()
    const directory = this.settings.get().backupDirectory
    if (typeof directory !== 'string' || directory.length === 0) throw new RemoteError('DSHSYNC_BACKUP_DIRECTORY_REQUIRED', 'Choose a local backup folder first', {})
    const passphrase = await this.secrets.readBackupPassphrase()
    if (typeof passphrase !== 'string' || passphrase.length === 0) throw new RemoteError('DSHSYNC_BACKUP_PASSPHRASE_REQUIRED', 'Save the independent backup passphrase first', {})
    if (typeof this.dshVersion !== 'string' || this.dshVersion.length === 0) throw new RemoteError('DSHSYNC_BACKUP_VERSION_REQUIRED', 'The Desktop version is unavailable for backups', {})
    const key = `${directory}\u0000${passphrase}\u0000${this.dshVersion}`
    if (this.backupService !== null && this.backupServiceKey === key) return this.backupService
    try {
      this.backupService = await module.createLocalBackupService({ directory, passphrase, dshVersion: this.dshVersion })
      this.backupServiceKey = key
      return this.backupService
    } catch (error) {
      this.backupService = null
      this.backupServiceKey = ''
      throw error
    }
  }

  resetBackupService() {
    this.backupService = null
    this.backupServiceKey = ''
  }

  projectVersions(versions, offset = 0, limit = 50) {
    if (!Array.isArray(versions)) return []
    const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
    const size = Number.isSafeInteger(limit) && limit >= 1 && limit <= 200 ? limit : 50
    return versions.slice(start, start + size).filter(entry => entry !== null && typeof entry === 'object').map(entry => ({
      id: typeof entry.id === 'string' ? entry.id : null,
      createdAtIso: typeof entry.createdAtIso === 'string' ? entry.createdAtIso : null,
      sizeBytes: Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes >= 0 ? entry.sizeBytes : 0,
      status: ['ok', 'locked', 'foreign', 'corrupt', 'unclassified'].includes(entry.status) ? entry.status : 'unclassified',
      ...(typeof entry.dshVersion === 'string' && entry.dshVersion.length <= 32 ? { dshVersion: entry.dshVersion } : {}),
    }))
  }

  deadlineIso(value) {
    if (typeof value === 'string') return value
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
    return null
  }

  async backupStatusValue() {
    const settings = this.settings.get()
    const directory = typeof settings.backupDirectory === 'string' ? settings.backupDirectory : ''
    const base = {
      available: this.backupModule?.available === true,
      reason: this.backupModule?.reason ?? null,
      directoryConfigured: directory.length > 0,
      directoryName: directory.length > 0 ? basename(directory) : null,
      passphraseConfigured: (await this.secrets.describe()).backupPassphrase?.configured === true,
      versions: [],
      schedule: null,
      run: null,
    }
    if (this.backupModule?.available !== true) return base
    const module = this.backupModule.module
    let backupSettings = null
    if (directory.length > 0) {
      try {
        backupSettings = await module.readBackupSettings(directory)
      } catch (error) {
        return { ...base, error: { code: typeof error?.code === 'string' ? error.code : 'backup-settings-unavailable', message: 'Backup settings cannot be read from this folder' } }
      }
    }
    base.settings = backupSettings
    if (!base.passphraseConfigured || directory.length === 0) return base
    try {
      const service = await this.backupServiceOrThrow()
      const versions = await service.listVersions()
      const safeVersions = this.projectVersions(versions, 0, 50)
      const lastOk = this.projectVersions(versions, 0, 200).find(entry => entry.status === 'ok')
      let cadence = null
      if (typeof service.cadenceStatus === 'function') {
        try { cadence = await service.cadenceStatus() } catch { cadence = null }
      }
      const projectedCadence = cadence === null ? null : {
        status: ['ok', 'empty', 'inconclusive'].includes(cadence.status) ? cadence.status : 'inconclusive',
        scanned: Number.isSafeInteger(cadence.scanned) ? cadence.scanned : null,
        total: Number.isSafeInteger(cadence.total) ? cadence.total : null,
        limit: Number.isSafeInteger(cadence.limit) ? cadence.limit : null,
        ...(Number.isSafeInteger(cadence.unresolved) ? { unresolved: cadence.unresolved } : {}),
      }
      if (projectedCadence?.status === 'inconclusive' && backupSettings?.enabled === true) {
        return {
          ...base,
          versions: safeVersions,
          versionsTotal: Array.isArray(versions) ? versions.length : 0,
          versionsOffset: 0,
          versionsLimit: 50,
          schedule: {
            enabled: true,
            frequency: typeof backupSettings.frequency === 'string' ? backupSettings.frequency : null,
            intervalMs: null,
            due: false,
            nextDueAt: null,
            verificationRequired: true,
            cadence: projectedCadence,
          },
        }
      }
      // The cadence probe is the authority on when the last usable version
      // was written; the listed rows are presentation only.
      const cadenceCreatedAt = projectedCadence?.status === 'ok'
        && Number.isFinite(cadence?.createdAt)
        ? new Date(cadence.createdAt)
        : null
      const lastBackupAt = cadenceCreatedAt ?? (lastOk?.createdAtIso ? new Date(lastOk.createdAtIso) : null)
      // Plan from the settings read out of the folder for this call: the
      // service instance caches its own copy and would ignore a change made
      // by another desktop process.
      const plan = typeof module.planBackupSchedule === 'function' && backupSettings !== null
        ? module.planBackupSchedule({ settings: backupSettings, now: new Date(), lastBackupAt })
        : null
      const schedule = plan ?? (typeof service.planSchedule === 'function'
        ? service.planSchedule({ now: new Date(), lastBackupAt })
        : null)
      return {
        ...base,
        versions: safeVersions,
        versionsTotal: Array.isArray(versions) ? versions.length : 0,
        versionsOffset: 0,
        versionsLimit: 50,
        schedule: schedule === null ? null : {
          enabled: schedule.enabled === true,
          frequency: typeof schedule.frequency === 'string' ? schedule.frequency : null,
          intervalMs: Number.isSafeInteger(schedule.intervalMs) ? schedule.intervalMs : null,
          due: schedule.due === true,
          nextDueAt: this.deadlineIso(schedule.nextDueAt),
          verificationRequired: false,
          cadence: projectedCadence,
        },
      }
    } catch (error) {
      return { ...base, error: { code: typeof error?.code === 'string' ? error.code : 'backup-unavailable', message: 'Backup folder or credentials are unavailable' } }
    }
  }

  async armBackupTimer() {
    if (this.backupScheduler === null || typeof this.backupScheduler.configure !== 'function') return
    try {
      if (this.backupModule?.available !== true) return this.backupScheduler.configure({ enabled: false })
      const directory = this.settings.get().backupDirectory
      if (typeof directory !== 'string' || directory.length === 0) return this.backupScheduler.configure({ enabled: false })
      const persisted = await this.backupModule.module.readBackupSettings(directory)
      if (persisted?.enabled !== true) return this.backupScheduler.configure({ enabled: false })
      const passphrase = await this.secrets.readBackupPassphrase()
      if (typeof passphrase !== 'string' || passphrase.length === 0) return this.backupScheduler.configure({ enabled: false })
      this.backupScheduler.configure({ enabled: true })
    } catch {
      this.backupScheduler.configure({ enabled: false })
    }
  }

  async backupStatus() {
    this.owner()
    return await this.run('backupStatus', async () => this.backupStatusValue())
  }

  async backupSetDirectory(input) {
    this.owner()
    return await this.serialize(() => this.run('backupSetDirectory', async () => {
      const module = this.backupModuleOrThrow()
      if (!isPlainObject(input) || typeof input.path !== 'string' || !isAbsolute(input.path)) {
        throw new RemoteError('DSHSYNC_BACKUP_DIRECTORY_REQUIRED', 'Choose an absolute existing backup folder', {})
      }
      let resolved
      try { resolved = await realpath(input.path) } catch {
        throw new RemoteError('INVALID_DIRECTORY', 'The backup folder is not usable', {})
      }
      let directory
      try { directory = await module.validateBackupDirectory(resolved) } catch (error) {
        throw new RemoteError(error?.code ?? 'DSHSYNC_BACKUP_DIRECTORY_INVALID', 'The backup folder is not usable', {})
      }
      await this.settings.update({ backupDirectory: directory })
      this.resetBackupService()
      await this.armBackupTimer()
      return await this.backupStatusValue()
    }))
  }

  async backupSavePassphrase(input) {
    this.owner()
    return await this.serialize(() => this.run('backupSavePassphrase', async () => {
      await this.secrets.saveBackupPassphrase(input)
      this.resetBackupService()
      await this.armBackupTimer()
      return await this.backupStatusValue()
    }, [input?.passphrase]))
  }

  async backupForgetPassphrase() {
    this.owner()
    return await this.serialize(() => this.run('backupForgetPassphrase', async () => {
      await this.secrets.forgetBackupPassphrase()
      this.resetBackupService()
      await this.armBackupTimer()
      return await this.backupStatusValue()
    }))
  }

  async backupUpdateSettings(input) {
    this.owner()
    return await this.serialize(() => this.run('backupUpdateSettings', async () => {
      const service = await this.backupServiceOrThrow()
      if (!isPlainObject(input)) throw new RemoteError('DSHSYNC_BACKUP_SETTINGS_INVALID', 'backup settings must be an object', {})
      const patch = {}
      for (const key of ['enabled', 'frequency', 'retain']) if (input[key] !== undefined) patch[key] = input[key]
      await service.updateSettings(patch)
      await this.armBackupTimer()
      return await this.backupStatusValue()
    }))
  }

  async backupNow() {
    this.owner()
    return await this.serialize(() => this.run('backupNow', async () => {
      const service = await this.backupServiceOrThrow()
      if (typeof this.backupCaptureOptions !== 'function') throw new RemoteError('DSHSYNC_BACKUP_CAPTURE_UNAVAILABLE', 'Trusted local capture facts are unavailable', {})
      const captureOptions = await this.backupCaptureOptions()
      const version = await service.captureAndBackup(captureOptions)
      const summary = {
        id: typeof version?.id === 'string' ? version.id : null,
        createdAtIso: typeof version?.createdAtIso === 'string' ? version.createdAtIso : null,
        durable: version?.durable === true,
        retention: isPlainObject(version?.retention)
          ? {
            pruned: Array.isArray(version.retention.pruned) ? version.retention.pruned.length : (Number.isSafeInteger(version.retention.pruned) ? version.retention.pruned : 0),
            retained: Array.isArray(version.retention.retained) ? version.retention.retained.length : (Number.isSafeInteger(version.retention.retained) ? version.retention.retained : 0),
            failures: Array.isArray(version.retention.failures) ? version.retention.failures.length : (Number.isSafeInteger(version.retention.failures) ? version.retention.failures : 0),
            skipped: version.retention.skipped ?? null,
          }
          : null,
      }
      const status = await this.backupStatusValue()
      return { ...status, run: summary }
    }))
  }

  async backupList(input) {
    this.owner()
    return await this.run('backupList', async () => {
      const request = isPlainObject(input) ? input : {}
      const offset = Number.isSafeInteger(request.offset) && request.offset >= 0 ? request.offset : 0
      const limit = Number.isSafeInteger(request.limit) && request.limit >= 1 && request.limit <= 200 ? request.limit : 50
      const service = await this.backupServiceOrThrow()
      const versions = await service.listVersions()
      return {
        versions: this.projectVersions(versions, offset, limit),
        total: Array.isArray(versions) ? versions.length : 0,
        offset,
        limit,
      }
    })
  }

  async backupVerifyVersion(input) {
    this.owner()
    return await this.run('backupVerifyVersion', async () => {
      const service = await this.backupServiceOrThrow()
      if (!isPlainObject(input) || typeof input.id !== 'string' || input.id.length === 0) {
        throw new RemoteError('DSHSYNC_BACKUP_VERSION_INVALID', 'A backup version id is required', {})
      }
      const result = await service.verifyVersion(input.id)
      const verified = {
        id: typeof result?.id === 'string' ? result.id : input.id,
        createdAtIso: typeof result?.createdAtIso === 'string' ? result.createdAtIso : null,
        status: typeof result?.status === 'string' ? result.status : 'unclassified',
        ...(typeof result?.reason === 'string' ? { reason: result.reason } : {}),
        sizeBytes: Number.isSafeInteger(result?.sizeBytes) ? result.sizeBytes : 0,
        ...(typeof result?.dshVersion === 'string' ? { dshVersion: result.dshVersion } : {}),
      }
      return { verified, version: verified }
    })
  }

  async backupExport(input) {
    this.owner()
    return await this.run('backupExport', async () => {
      const service = await this.backupServiceOrThrow()
      if (!isPlainObject(input) || typeof input.id !== 'string' || typeof input.destinationDir !== 'string' || !isAbsolute(input.destinationDir)) {
        throw new RemoteError('DSHSYNC_BACKUP_EXPORT_INVALID', 'Choose an export version and an absolute destination folder', {})
      }
      let destinationDir
      let destination
      try {
        destinationDir = await realpath(input.destinationDir)
        destination = await stat(destinationDir)
      } catch {
        throw new RemoteError('DSHSYNC_BACKUP_EXPORT_INVALID', 'The export destination folder is unavailable', {})
      }
      if (!destination.isDirectory()) throw new RemoteError('DSHSYNC_BACKUP_EXPORT_INVALID', 'The export destination is not a directory', {})
      const exported = await service.exportVersion(input.id)
      const filename = basename(exported.filename)
      const target = join(destinationDir, filename)
      try {
        await writeFile(target, exported.bytes, { flag: 'wx', mode: 0o600 })
      } catch (error) {
        if (error?.code === 'EEXIST') throw new RemoteError('DSHSYNC_BACKUP_EXPORT_EXISTS', 'The export file already exists', {})
        throw error
      }
      return { filename, sizeBytes: exported.bytes.length, envelopeSha256: exported.envelopeSha256 }
    })
  }

  async backupImportPreview(input) {
    this.owner()
    return await this.serialize(() => this.run('backupImportPreview', async () => {
      const format = backupImportFormat(input?.path)
      let passphrase = input.passphrase
      if (passphrase === undefined) {
        passphrase = format === 'seal' ? await this.secrets.readPassphrase() : await this.secrets.readBackupPassphrase()
      }
      if (typeof passphrase !== 'string' || passphrase.length === 0 || Buffer.byteLength(passphrase) > 1024) {
        throw new RemoteError('DSHSYNC_BACKUP_IMPORT_PASSPHRASE_REQUIRED', `Enter the ${format === 'seal' ? 'seal' : 'backup'} passphrase`, {})
      }
      return await this.fileImport.preview({ path: input.path, passphrase, format })
    }, [input?.passphrase]))
  }

  async backupImportApply(input) {
    this.owner()
    return await this.serialize(() => this.run('backupImportApply', async () => {
      const tag = nonEmptyString(input?.confirmationTag, 'DSHSYNC_CONFIRMATION_REQUIRED', 'confirmationTag')
      const result = await this.fileImport.apply(tag)
      if (['applied', 'pending', 'unknown'].includes(result.status)) this.markObservationConsumed()
      return result
    }))
  }

  async backupImportUndo(input) {
    this.owner()
    return await this.serialize(() => this.run('backupImportUndo', async () => {
      const tag = nonEmptyString(input?.undoTag, 'DSHSYNC_UNDO_UNAVAILABLE', 'undoTag')
      const result = await this.fileImport.undo(tag)
      if (['undone', 'pending', 'unknown'].includes(result.status)) this.markObservationConsumed()
      return result
    }))
  }

  async backupTick() {
    return await this.serialize(async () => {
      if (this.backupModule?.available !== true) return { ran: false, reason: 'backup-unavailable' }
      try {
        const service = await this.backupServiceOrThrow()
        const directory = this.settings.get().backupDirectory
        // Read the folder settings for this tick: the service instance caches
        // its own copy, so another desktop process enabling or disabling
        // backups would otherwise never be observed.
        let settings = null
        if (typeof directory === 'string' && directory.length > 0) {
          try { settings = await this.backupModule.module.readBackupSettings(directory) } catch { settings = null }
        }
        const effective = isPlainObject(settings) ? settings : (isPlainObject(service.settings) ? service.settings : null)
        if (effective?.enabled !== true) return { ran: false, reason: 'disabled' }
        if (typeof this.backupCaptureOptions !== 'function') return { ran: false, reason: 'capture-unavailable' }
        const captureOptions = await this.backupCaptureOptions()
        const result = await service.runScheduledBackup({ captureOptions, now: new Date() })
        if (result?.ran !== true) {
          const reason = typeof result?.reason === 'string' ? result.reason : 'not-due'
          const cadence = isPlainObject(result?.cadence)
            ? {
              status: ['ok', 'empty', 'inconclusive'].includes(result.cadence.status) ? result.cadence.status : 'inconclusive',
              scanned: Number.isSafeInteger(result.cadence.scanned) ? result.cadence.scanned : null,
              total: Number.isSafeInteger(result.cadence.total) ? result.cadence.total : null,
              limit: Number.isSafeInteger(result.cadence.limit) ? result.cadence.limit : null,
            }
            : null
          return { ran: false, reason, ...(reason === 'classification-inconclusive' ? { verificationRequired: true, nextDueAt: null } : {}), ...(cadence === null ? {} : { cadence }) }
        }
        return { ran: true, id: typeof result.version?.id === 'string' ? result.version.id : null, nextDueAt: this.deadlineIso(result.nextDueAt) }
      } catch {
        return { ran: false, reason: 'backup-failed' }
      }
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
      let approvalId = null
      const operations = ['approvePlainHttpEndpoint', 'revokePlainHttpEndpoint', 'revokePlainHttpApprovalId'].filter(key => input[key] !== undefined)
      if (operations.length > 0) {
        if (input.allowPlainHttpEndpoints !== undefined || operations.length !== 1) {
          throw new RemoteError('DSHSYNC_INVALID_SETTINGS', 'Change one endpoint or replace the list, not both', {})
        }
        const current = this.settings.get().allowPlainHttpEndpoints
        const operation = operations[0]
        const approving = operation === 'approvePlainHttpEndpoint'
        let endpoint
        if (operation === 'revokePlainHttpApprovalId') {
          endpoint = current.find(entry => sameOpaqueId(this.approvalId(entry), input.revokePlainHttpApprovalId))
        } else {
          endpoint = normalizePlainHttpEndpoint(input[operation])
        }
        if (!approving && (endpoint === undefined || !current.includes(endpoint))) {
          throw new RemoteError('DSHSYNC_INSECURE_HTTP_NOT_FOUND', 'The endpoint is not in the approval list', {})
        }
        patch.allowPlainHttpEndpoints = approving
          ? (current.includes(endpoint) ? current : [...current, endpoint])
          : current.filter(entry => entry !== endpoint)
        if (approving) approvalId = this.approvalId(endpoint)
        delete patch[operation]
      }
      if (patch.allowPlainHttpEndpoints !== undefined) {
        const next = normalizePlainHttpEndpoints(patch.allowPlainHttpEndpoints)
        patch.allowPlainHttpEndpoints = next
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
      return { settings, status: await this.status(), ...(approvalId === null ? {} : { approvalId }), ...(followError === null ? {} : { followError }) }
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
    const pendingImport = await this.fileImportFence('auto')
    if (pendingImport) return pendingImport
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
    return await this.serialize(() => this.run('savePassphrase', async () => {
      await this.secrets.savePassphrase(input)
      this.settingsEpoch += 1
      this.stateEpoch += 1
      this.markObservationConsumed()
      return await this.secrets.describe()
    }, [input?.passphrase]))
  }

  async forgetPassphrase() {
    this.owner()
    return await this.serialize(() => this.run('forgetPassphrase', async () => {
      await this.secrets.forgetPassphrase()
      this.settingsEpoch += 1
      this.stateEpoch += 1
      this.markObservationConsumed()
      return await this.secrets.describe()
    }))
  }

  async saveWebDav(input) {
    this.owner()
    return await this.serialize(() => this.run('saveWebDav', async () => {
      let before = null
      try { before = await this.secrets.describe() } catch { before = null }
      let effective
      let collection = null
      try {
        if (input?.collection !== undefined && input?.collection !== null && input?.collection !== '') {
          const resolved = resolveCollection({ baseUrl: input?.baseUrl, collection: input.collection })
          effective = resolved.baseUrl
          collection = resolved.collection
        } else {
          effective = canonicalEndpoint(input?.baseUrl)
          if (new URL(effective).pathname !== '/') splitCollectionUrl(effective)
        }
      } catch (error) {
        throw new RemoteError(error?.code ?? 'DSHSYNC_INVALID_WEBDAV_URL', error instanceof Error ? error.message : 'The WebDAV address is not usable', {})
      }
      const policy = plainHttpPolicy(effective, this.settings.get().allowPlainHttpEndpoints)
      if (policy.code !== undefined) {
        throw new RemoteError(policy.code, policy.message ?? 'this plain-HTTP endpoint is not allowed', {})
      }
      const connection = await this.secrets.saveWebDav({ ...input, baseUrl: effective, allowInsecureHttp: policy.allowInsecureHttp })
      const old = before?.webdav
      let oldEndpoint = old?.baseUrl
      try { oldEndpoint = canonicalEndpoint(oldEndpoint) } catch { /* Invalid legacy bindings are treated as changed. */ }
      const changed = old?.configured !== true
        || oldEndpoint !== connection.baseUrl || old.username !== connection.username || (old.vaultId ?? 'default') !== (connection.vaultId ?? 'default')
      if (changed) await this.invalidateBindingState()
      else this.settingsEpoch += 1
      this.stateEpoch += 1
      this.markObservationConsumed()
      return {
        baseUrl: connection.baseUrl,
        username: connection.username,
        vaultId: connection.vaultId,
        namespace: connection.namespace,
        bindingChanged: changed,
        bindingId: connection.bindingId,
        ...(collection === null ? {} : { collection }),
        ...(connection.allowInsecureHttp === true ? { allowInsecureHttp: true, activeApprovalId: this.approvalId(connection.baseUrl) } : {}),
      }
    }, [input?.password]))
  }

  async forgetWebDav() {
    this.owner()
    return await this.serialize(() => this.run('forgetWebDav', async () => {
      await this.secrets.forgetWebDav()
      await this.invalidateBindingState()
      return await this.secrets.describe()
    }))
  }

  /**
   * Provision exactly one WebDAV backup collection for the owner.
   *
   * The sole target is derived from the **saved** binding: the collection is
   * the last segment of the saved base URL. A requested collection is only a
   * consistency check against that binding, never a second destination, and a
   * request that does not match the saved binding is refused before any
   * transport is constructed. Scheme, origin and path all bind, so an ordinary
   * edit has to be saved first, with the credentials, as the existing rule
   * requires.
   *
   * The call issues a MKCOL and a depth-0 PROPFIND against that child only;
   * the parent and any sibling are never touched. The credentials stay
   * device-local and are used for this call alone.
   */
  async provisionWebDavCollection(input) {
    this.owner()
    return await this.serialize(() => this.run('provisionWebDavCollection', async () => {
      if (this.vaultModule?.available !== true) {
        throw new RemoteError('DSHSYNC_WEBDAV_UNAVAILABLE', 'The WebDAV library is not installed', {})
      }
      if (!isPlainObject(input)) {
        throw new RemoteError('DSHSYNC_INVALID_COLLECTION', 'A WebDAV collection is required', {})
      }
      const binding = await this.secrets.readWebDav()
      if (binding === undefined || typeof binding.baseUrl !== 'string' || binding.baseUrl.length === 0) {
        throw new RemoteError('DSHSYNC_WEBDAV_NOT_CONFIGURED', 'Save the WebDAV connection before provisioning a collection', {})
      }
      if (Object.hasOwn(input, 'expectedBindingId') && !sameOpaqueId(input.expectedBindingId, binding.bindingId)) {
        throw new RemoteError('DSHSYNC_WEBDAV_BINDING_MISMATCH', 'The saved WebDAV connection changed; save or refresh the connection before creating its folder', {})
      }
      // The saved binding is the only source of the destination.
      let saved
      try {
        saved = splitCollectionUrl(binding.baseUrl)
      } catch (error) {
        throw new RemoteError(error?.code ?? 'DSHSYNC_INVALID_WEBDAV_URL', error instanceof Error ? error.message : 'The saved WebDAV address is not usable', {})
      }
      // The caller may assert the canonical destination it expects, so a page
      // working from a stale view cannot provision a changed saved binding.
      if (input.expectedUrl !== undefined) {
        if (typeof input.expectedUrl !== 'string' || input.expectedUrl.length === 0) {
          throw new RemoteError('DSHSYNC_INVALID_WEBDAV_URL', 'The expected destination must be a non-empty URL', {})
        }
        let expected
        try {
          expected = splitCollectionUrl(input.expectedUrl)
        } catch (error) {
          throw new RemoteError(error?.code ?? 'DSHSYNC_INVALID_WEBDAV_URL', error instanceof Error ? error.message : 'The expected destination is not usable', {})
        }
        if (expected.collectionUrl !== saved.collectionUrl) {
          throw new RemoteError('DSHSYNC_WEBDAV_COLLECTION_MISMATCH', 'The saved connection no longer points at the expected destination; save the connection first', {})
        }
      }
      // A requested collection is a consistency check only.
      if (input.collection !== undefined && input.collection !== null && input.collection !== '') {
        let requested
        try {
          requested = normalizeCollectionName(input.collection)
        } catch (error) {
          throw new RemoteError(error?.code ?? 'DSHSYNC_INVALID_COLLECTION', error instanceof Error ? error.message : 'The backup collection is not a single folder name', {})
        }
        if (requested !== saved.collection) {
          throw new RemoteError('DSHSYNC_WEBDAV_COLLECTION_MISMATCH', 'The requested collection is not the saved connection target; save the connection first', {})
        }
      }
      // The effective endpoint must be the approved one: plain HTTP needs a
      // device-local approval for this exact URL.
      const policy = plainHttpPolicy(saved.collectionUrl, this.settings.get().allowPlainHttpEndpoints)
      if (policy.code !== undefined) {
        throw new RemoteError(policy.code, policy.message ?? 'this plain-HTTP endpoint is not allowed', {})
      }
      let transport
      try {
        transport = this.vaultModule.module.createWebDavTransport({
          baseUrl: saved.parentUrl,
          username: binding.username,
          password: binding.password,
          allowInsecureHttp: policy.allowInsecureHttp === true,
        })
      } catch (error) {
        throw new RemoteError('DSHSYNC_WEBDAV_UNAVAILABLE', error instanceof Error ? error.message : 'The WebDAV connection could not be opened', {})
      }
      let target
      try {
        if (typeof transport.urlFor !== 'function') throw new Error('The WebDAV transport cannot verify its destination')
        target = transport.urlFor(`/${saved.collection}`)
      } catch (error) {
        throw new RemoteError('DSHSYNC_WEBDAV_UNAVAILABLE', error instanceof Error ? error.message : 'The WebDAV target could not be verified', {})
      }
      if (target !== saved.collectionUrl) {
        throw new RemoteError('DSHSYNC_WEBDAV_COLLECTION_MISMATCH', 'The WebDAV transport target differs from the saved connection', {})
      }
      let outcome
      try {
        outcome = await provisionCollection({ transport, collection: saved.collection })
      } catch (error) {
        throw new RemoteError(error?.code ?? 'DSHSYNC_WEBDAV_REQUEST_FAILED', error instanceof Error ? error.message : 'The WebDAV collection could not be provisioned', {})
      }
      return {
        collection: saved.collection,
        collectionUrl: saved.collectionUrl,
        parentUrl: saved.parentUrl,
        created: outcome.created === true,
        alreadyExisted: outcome.alreadyExisted === true,
      }
    }))
  }
}

const methods = REMOTE_ENDPOINTS.map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }))
Object.defineProperty(DshSyncService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({ version: 1, methods: Object.freeze(methods) }),
})
