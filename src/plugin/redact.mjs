/**
 * Projection and redaction for Remote results.
 *
 * All Host-to-Client DTOs pass through an explicit allowlist and every known
 * secret value is replaced. Unknown coordinator fields, credential-bearing URL
 * components and secret-named fields never reach the page or the summary file.
 * @module dshsync/plugin/redact
 */

const SECRET_NAME = /pass(word|phrase)?|secret|token|credential|apikey|api_key/i
const REDACTED = '[redacted]'

const STATUS_KEYS = ['schemaVersion', 'desktop', 'preview', 'mode', 'settings', 'secrets', 'coordinator', 'sync', 'lastResult', 'lastRestore', 'undoRevision', 'undoAvailable', 'restoreAvailable', 'transaction', 'writeStrategy', 'capabilities', 'limits', 'localOverrides', 'lanApprovals']
const SYNC_KEYS = ['schemaVersion', 'vaultId', 'deviceId', 'connected', 'paired', 'mode', 'devices', 'upgradeFirst', 'version', 'remote', 'transaction', 'lastResult', 'undoAvailable', 'undoRevision', 'restoreAvailable', 'restoreRevision', 'follow', 'localOverrides', 'writeStrategy', 'capabilities', 'limits', 'code', 'confirmation']
const PREVIEW_KEYS = ['schemaVersion', 'status', 'operation', 'code', 'message', 'guidance', 'plan', 'observation', 'observationId', 'confirmation', 'firstSeed', 'localOnly', 'settings']
const PLAN_KEYS = ['mode', 'status', 'firstJoin', 'firstJoinAuthority', 'categories', 'version', 'guidance', 'digests', 'summary', 'items', 'sides', 'conflicts', 'resolved', 'excluded', 'revision', 'confirmation']
const ITEM_KEYS = ['key', 'kind', 'category', 'action', 'item', 'previousLocal', 'previousRemote', 'overwritesLocal', 'overwritesRemote', 'resolution', 'fingerprint']
const CONFLICT_KEYS = ['key', 'kind', 'category', 'reason', 'base', 'local', 'remote', 'choices', 'fingerprint']
const LOCAL_ONLY_KEYS = ['key', 'kind', 'category', 'label', 'reason', 'action']
const RESULT_KEYS = ['status', 'schemaVersion', 'operation', 'enabled', 'intervalMinutes', 'nextPollAt', 'mode', 'vaultId', 'namespace', 'deviceId', 'paired', 'devices', 'lastResult', 'baseUrl', 'username', 'undoRevision', 'restoreRevision', 'changed', 'replacement', 'planRevision', 'headGeneration', 'revision', 'restartRequired', 'transaction', 'pending', 'code', 'confirmation', 'quarantineId', 'keys', 'released', 'localOverrides', 'writeStrategy', 'message', 'summary', 'structured', 'refusals']
const SETTINGS_KEYS = ['version', 'mode', 'follow', 'autoIntervalMinutes', 'categories', 'approvedSourceRoots', 'allowPlainHttpEndpoints', 'lastResult', 'lastRestore', 'undoRevision']
const DEVICE_KEYS = ['id', 'name', 'version', 'current', 'upgradeRequired', 'trusted']

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Replace every known secret value in one string and scrub credential-bearing URL parts. */
export function redactText(text, secrets = []) {
  if (typeof text !== 'string') return text
  let value = text
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) value = value.split(secret).join(REDACTED)
  }
  if (/^https?:\/\//.test(value)) {
    try {
      const url = new URL(value)
      if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
        url.username = ''
        url.password = ''
        url.search = ''
        url.hash = ''
        value = url.toString()
      }
    } catch {
      // Not a URL after replacement; leave the redacted text.
    }
  }
  return value
}

/** Deep-redact unknown values (fallback for shapes no projector covers). */
export function sanitizeValue(value, secrets = [], depth = 0) {
  if (depth > 16) return REDACTED
  if (typeof value === 'string') return redactText(value, secrets)
  if (Array.isArray(value)) return value.map(entry => sanitizeValue(entry, secrets, depth + 1))
  if (!isPlainObject(value)) return value
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_NAME.test(key)) continue
    out[key] = sanitizeValue(entry, secrets, depth + 1)
  }
  return out
}

function pickKeys(value, keys, secrets, depth = 1) {
  if (!isPlainObject(value)) return sanitizeValue(value, secrets, depth)
  const out = {}
  for (const key of keys) {
    if (value[key] === undefined) continue
    out[key] = sanitizeValue(value[key], secrets, depth)
  }
  return out
}

export function projectSettings(settings, secrets = []) {
  if (!isPlainObject(settings)) return settings
  const out = pickKeys(settings, SETTINGS_KEYS, secrets)
  if (isPlainObject(settings.categories)) out.categories = pickKeys(settings.categories, ['plugins', 'instructions', 'skills'], secrets)
  if (isPlainObject(settings.lastResult)) out.lastResult = projectResult(settings.lastResult, secrets)
  if (isPlainObject(settings.lastRestore)) out.lastRestore = projectResult(settings.lastRestore, secrets)
  return out
}

const REFUSAL_AREAS = new Set(['file', 'config', 'plugin', 'setting', 'skill', 'instruction'])
const REFUSAL_CATEGORIES = new Set(['plugin', 'instruction', 'skill'])
const REFUSAL_CODE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const LOGICAL_KEY = /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9@._#-]+(?:\/[A-Za-z0-9@._#-]+){0,8}$/u
const LOGICAL_NAME = /^@?[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/u
const MAX_REFUSALS = 20

function logicalRefusalValue(value, pattern) {
  return typeof value === 'string'
    && value.length <= 300
    && !value.includes('..')
    && !value.includes('\0')
    && !value.includes('\\')
    && pattern.test(value)
    ? value
    : undefined
}

/** Allow only a known area/code plus a validated logical key or name; paths are never forwarded. */
function projectRefusal(entry, secrets) {
  if (!isPlainObject(entry)) return null
  if (!REFUSAL_AREAS.has(entry.area)) return null
  const reason = logicalRefusalValue(entry.reason, REFUSAL_CODE)
  if (reason === undefined) return null
  const out = { area: entry.area, reason: redactText(reason, secrets) }
  const key = logicalRefusalValue(entry.key, LOGICAL_KEY)
  if (key !== undefined) out.key = redactText(key, secrets)
  const name = logicalRefusalValue(entry.name, LOGICAL_NAME)
  if (name !== undefined) out.name = redactText(name, secrets)
  if (REFUSAL_CATEGORIES.has(entry.category)) out.category = entry.category
  return out
}

const OUTCOME_STATUSES = new Set(['applied', 'committed', 'confirmed', 'restart-pending', 'unknown', 'rolled-back', 'rejected', 'failed', 'needs-attention', 'invalid-journal', 'noop', 'pending'])
const TRANSACTION_STATES = new Set(['confirmed', 'pending', 'unknown', 'restart-required'])
const OUTCOME_CODE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const OUTCOME_REASON = /^[a-z0-9][a-z0-9._-]{0,63}$/u

/** Bounded M6 desktop outcome: known status/code/reason, transaction and counts only. */
function projectDesktopOutcome(value, secrets) {
  if (!isPlainObject(value)) return null
  const out = {}
  if (OUTCOME_STATUSES.has(value.status)) out.status = value.status
  if (typeof value.code === 'string' && OUTCOME_CODE.test(value.code)) out.code = redactText(value.code, secrets)
  if (typeof value.reason === 'string' && OUTCOME_REASON.test(value.reason)) out.reason = redactText(value.reason, secrets)
  if (isPlainObject(value.transaction)) {
    const transaction = {}
    if (TRANSACTION_STATES.has(value.transaction.state)) transaction.state = value.transaction.state
    if (typeof value.transaction.reason === 'string' && OUTCOME_REASON.test(value.transaction.reason)) transaction.reason = redactText(value.transaction.reason, secrets)
    if (typeof value.transaction.restartRequired === 'boolean') transaction.restartRequired = value.transaction.restartRequired
    if (Object.keys(transaction).length > 0) out.transaction = transaction
  }
  if (isPlainObject(value.changed)) {
    const changed = {}
    for (const side of ['local', 'remote']) {
      const count = value.changed[side]
      if (Number.isSafeInteger(count) && count >= 0) changed[side] = count
    }
    if (Object.keys(changed).length > 0) out.changed = changed
  }
  if (isPlainObject(value.request)) {
    const request = {}
    for (const field of REQUEST_SUMMARY_KEYS) {
      const count = value.request[field]
      if (Number.isSafeInteger(count) && count >= 0) request[field] = count
    }
    if (Object.keys(request).length > 0) out.request = request
  }
  return Object.keys(out).length > 0 ? out : null
}

const REQUEST_SUMMARY_KEYS = ['writes', 'deletes', 'blobs', 'changedLocalItems', 'expectedFileActions']

/** Bounded apply request counts only; no keys, paths, values or raw bytes. */
function projectRequestSummary(value) {
  if (!isPlainObject(value)) return null
  const out = {}
  for (const field of REQUEST_SUMMARY_KEYS) {
    const count = value[field]
    if (Number.isSafeInteger(count) && count >= 0) out[field] = count
  }
  return Object.keys(out).length > 0 ? out : null
}

export function projectResult(result, secrets = []) {
  if (!isPlainObject(result)) return null
  const out = pickKeys(result, RESULT_KEYS, secrets)
  if (isPlainObject(result.transaction)) out.transaction = pickKeys(result.transaction, ['state', 'reason', 'restartRequired', 'code', 'operation'], secrets)
  if (isPlainObject(result.pending)) out.pending = pickKeys(result.pending, ['kind', 'reason', 'headGeneration', 'attemptedRevisionId'], secrets)
  if (isPlainObject(result.changed)) out.changed = pickKeys(result.changed, ['local', 'remote', 'applied', 'skipped', 'conflicts'], secrets)
  if (isPlainObject(result.replacement)) out.replacement = sanitizeValue(result.replacement, secrets, 2)
  if (Array.isArray(result.refusals)) out.refusals = result.refusals.slice(0, MAX_REFUSALS).map(entry => projectRefusal(entry, secrets)).filter(entry => entry !== null)
  const desktopOutcome = projectDesktopOutcome(result.desktopOutcome, secrets)
  if (desktopOutcome !== null) out.desktopOutcome = desktopOutcome
  const requestSummary = projectRequestSummary(result.requestSummary)
  if (requestSummary !== null) out.requestSummary = requestSummary
  else if (desktopOutcome?.request !== undefined) out.requestSummary = { ...desktopOutcome.request }
  if (Array.isArray(result.keys)) out.keys = result.keys.map(key => redactText(String(key), secrets))
  return out
}

function projectDevices(devices, secrets = []) {
  if (!Array.isArray(devices)) return []
  return devices.filter(isPlainObject).map(device => pickKeys(device, DEVICE_KEYS, secrets, 2))
}

function projectSync(sync, secrets = []) {
  if (!isPlainObject(sync)) return null
  const out = pickKeys(sync, SYNC_KEYS, secrets)
  if (Array.isArray(sync.devices)) out.devices = projectDevices(sync.devices, secrets)
  if (isPlainObject(sync.version)) out.version = pickKeys(sync.version, ['local', 'remote', 'comparison', 'equal', 'localIdentity', 'remoteIdentity', 'lowerDevice'], secrets, 2)
  if (isPlainObject(sync.remote)) {
    out.remote = pickKeys(sync.remote, ['valid', 'headGeneration', 'confirmationTag', 'writeStrategy', 'capabilities'], secrets, 2)
    if (isPlainObject(sync.remote.invalid)) out.remote.invalid = pickKeys(sync.remote.invalid, ['reason', 'confirmationTag', 'code'], secrets, 3)
  }
  if (isPlainObject(sync.follow)) out.follow = pickKeys(sync.follow, ['enabled', 'intervalMinutes', 'nextPollAt'], secrets, 2)
  if (isPlainObject(sync.transaction)) out.transaction = pickKeys(sync.transaction, ['state', 'reason', 'restartRequired', 'code', 'operation'], secrets, 2)
  if (isPlainObject(sync.lastResult)) out.lastResult = projectResult(sync.lastResult, secrets)
  if (Array.isArray(sync.localOverrides)) out.localOverrides = sync.localOverrides.map(entry => pickKeys(entry, LOCAL_ONLY_KEYS, secrets, 2))
  return out
}

export function projectStatus(status, secrets = []) {
  if (!isPlainObject(status)) return sanitizeValue(status, secrets)
  const out = pickKeys(status, STATUS_KEYS, secrets)
  if (isPlainObject(status.desktop)) out.desktop = pickKeys(status.desktop, ['profile', 'platform', 'version', 'hostProtocolVersion', 'supported', 'hostAdapterAvailable', 'hostAdapterReason', 'hostAdapterError'], secrets, 2)
  if (isPlainObject(status.settings)) out.settings = projectSettings(status.settings, secrets)
  if (isPlainObject(status.secrets)) {
    out.secrets = { passphrase: { configured: status.secrets.passphrase?.configured === true }, webdav: isPlainObject(status.secrets.webdav) ? pickKeys(status.secrets.webdav, ['configured', 'baseUrl', 'username', 'vaultId', 'namespace', 'writeStrategy', 'allowInsecureHttp', 'bindingId'], secrets, 2) : { configured: false } }
  }
  if (isPlainObject(status.coordinator)) out.coordinator = pickKeys(status.coordinator, ['available', 'reason', 'schemaVersion'], secrets, 2)
  if (isPlainObject(status.sync)) out.sync = projectSync(status.sync, secrets)
  if (isPlainObject(status.lastResult)) out.lastResult = projectResult(status.lastResult, secrets)
  if (isPlainObject(status.lastRestore)) out.lastRestore = projectResult(status.lastRestore, secrets)
  if (isPlainObject(status.preview)) out.preview = pickKeys(status.preview, ['invalidated', 'valid', 'planRevision', 'headGeneration', 'observationId'], secrets, 2)
  if (isPlainObject(status.transaction)) out.transaction = pickKeys(status.transaction, ['state', 'reason', 'restartRequired', 'code', 'operation'], secrets, 2)
  if (Array.isArray(status.localOverrides)) out.localOverrides = status.localOverrides.map(entry => pickKeys(entry, LOCAL_ONLY_KEYS, secrets, 2))
  return out
}

function projectItem(item, secrets = []) {
  if (!isPlainObject(item)) return sanitizeValue(item, secrets)
  return pickKeys(item, ITEM_KEYS, secrets, 3)
}

function projectConflict(conflict, secrets = []) {
  if (!isPlainObject(conflict)) return sanitizeValue(conflict, secrets)
  return pickKeys(conflict, CONFLICT_KEYS, secrets, 3)
}

function projectPlan(plan, secrets = []) {
  if (!isPlainObject(plan)) return sanitizeValue(plan, secrets)
  const out = pickKeys(plan, PLAN_KEYS, secrets)
  if (Array.isArray(plan.items)) out.items = plan.items.map(item => projectItem(item, secrets))
  if (Array.isArray(plan.conflicts)) out.conflicts = plan.conflicts.map(conflict => projectConflict(conflict, secrets))
  if (isPlainObject(plan.sides)) {
    out.sides = {}
    for (const side of ['local', 'remote']) {
      out.sides[side] = Array.isArray(plan.sides[side])
        ? plan.sides[side].map(entry => pickKeys(entry, ['key', 'kind', 'category', 'action', 'from', 'to', 'fingerprint'], secrets, 3))
        : []
    }
  }
  if (Array.isArray(plan.resolved)) out.resolved = plan.resolved.map(entry => pickKeys(entry, ['key', 'choice'], secrets, 3))
  if (Array.isArray(plan.excluded)) out.excluded = plan.excluded.map(entry => pickKeys(entry, ['key', 'reason', 'kinds', 'categories'], secrets, 3))
  if (isPlainObject(plan.summary)) out.summary = sanitizeValue(plan.summary, secrets, 2)
  if (isPlainObject(plan.digests)) out.digests = pickKeys(plan.digests, ['base', 'local', 'remote'], secrets, 2)
  if (isPlainObject(plan.version)) out.version = sanitizeValue(plan.version, secrets, 2)
  if (isPlainObject(plan.guidance)) out.guidance = pickKeys(plan.guidance, ['code', 'device', 'message'], secrets, 2)
  return out
}

export function projectPreview(preview, secrets = []) {
  if (!isPlainObject(preview)) return sanitizeValue(preview, secrets)
  const out = pickKeys(preview, PREVIEW_KEYS, secrets)
  if (isPlainObject(preview.plan)) out.plan = projectPlan(preview.plan, secrets)
  if (isPlainObject(preview.guidance)) out.guidance = pickKeys(preview.guidance, ['code', 'device', 'message'], secrets, 2)
  if (isPlainObject(preview.observation)) out.observation = pickKeys(preview.observation, ['planRevision', 'headGeneration', 'confirmationTag', 'categories', 'mode', 'firstJoin', 'observedAt', 'schemaVersion'], secrets, 2)
  if (isPlainObject(preview.confirmation)) out.confirmation = pickKeys(preview.confirmation, ['required', 'reasons', 'kind', 'firstJoin', 'needsInitialPublication', 'seedRequired', 'firstPullConfirmationRequired', 'waitingForInitialSnapshot', 'requiredInput', 'headGeneration', 'tag', 'confirmationTag'], secrets, 2)
  if (isPlainObject(preview.firstSeed)) out.firstSeed = pickKeys(preview.firstSeed, ['code', 'serverEmpty', 'configuredMode', 'requiredMode', 'modeChangeRequired', 'seedAllowed'], secrets, 2)
  if (Array.isArray(preview.localOnly)) out.localOnly = preview.localOnly.map(entry => pickKeys(entry, LOCAL_ONLY_KEYS, secrets, 2))
  if (isPlainObject(preview.settings)) out.settings = projectSettings(preview.settings, secrets)
  return out
}

/** Safe backup owner projection: versions/settings/retention/import summary only. */
export function projectBackupPayload(value, secrets = []) {
  if (!isPlainObject(value)) return null
  const out = pickKeys(value, ['available', 'reason', 'directoryConfigured', 'directoryName', 'passphraseConfigured', 'filename', 'sizeBytes', 'envelopeSha256', 'ok', 'code', 'versionsTotal', 'versionsOffset', 'versionsLimit', 'total', 'offset', 'limit'], secrets, 1)
  if (isPlainObject(value.settings)) out.settings = pickKeys(value.settings, ['enabled', 'frequency', 'retain'], secrets, 2)
  if (Array.isArray(value.versions)) {
    out.versions = value.versions.slice(0, 200).filter(isPlainObject).map(entry => pickKeys(entry, ['id', 'createdAtIso', 'sizeBytes', 'status', 'dshVersion'], secrets, 2))
  }
  if (isPlainObject(value.schedule)) {
    out.schedule = pickKeys(value.schedule, ['enabled', 'frequency', 'nextDueAt', 'due', 'verificationRequired'], secrets, 2)
    if (isPlainObject(value.schedule.cadence)) out.schedule.cadence = pickKeys(value.schedule.cadence, ['status', 'scanned', 'total', 'limit', 'unresolved'], secrets, 3)
  }
  if (isPlainObject(value.run)) {
    out.run = pickKeys(value.run, ['id', 'createdAtIso', 'durable'], secrets, 2)
    if (isPlainObject(value.run.retention)) out.run.retention = pickKeys(value.run.retention, ['pruned', 'retained', 'failures', 'skipped'], secrets, 2)
  }
  if (isPlainObject(value.error)) out.error = pickKeys(value.error, ['code', 'message'], secrets, 2)
  if (Array.isArray(value.issues)) out.issues = value.issues.slice(0, 20).filter(issue => typeof issue === 'string').map(issue => redactText(issue, secrets))
  if (isPlainObject(value.verified)) out.verified = pickKeys(value.verified, ['id', 'createdAtIso', 'status', 'reason', 'sizeBytes', 'dshVersion'], secrets, 2)
  if (isPlainObject(value.version)) out.version = pickKeys(value.version, ['id', 'createdAtIso', 'status', 'reason', 'sizeBytes', 'dshVersion'], secrets, 2)
  if (isPlainObject(value.preview)) out.preview = pickKeys(value.preview, ['source', 'schema', 'itemCount', 'fileCount', 'entriesCount'], secrets, 2)
  return out
}

export function projectAction(value, secrets = []) {
  if (Array.isArray(value)) return value.map(entry => projectAction(entry, secrets))
  if (!isPlainObject(value)) return sanitizeValue(value, secrets)
  const out = projectResult(value, secrets)
  if (Array.isArray(value.devices)) out.devices = projectDevices(value.devices, secrets)
  if (isPlainObject(value.lastResult)) out.lastResult = projectResult(value.lastResult, secrets)
  if (isPlainObject(value.plan)) out.plan = projectPlan(value.plan, secrets)
  if (isPlainObject(value.observation)) out.observation = pickKeys(value.observation, ['planRevision', 'headGeneration', 'confirmationTag', 'categories', 'mode', 'firstJoin', 'observedAt', 'schemaVersion'], secrets, 2)
  if (Array.isArray(value.localOnly)) out.localOnly = value.localOnly.map(entry => pickKeys(entry, LOCAL_ONLY_KEYS, secrets, 2))
  if (isPlainObject(value.confirmation)) out.confirmation = pickKeys(value.confirmation, ['required', 'reasons', 'kind', 'firstJoin', 'needsInitialPublication', 'seedRequired', 'firstPullConfirmationRequired', 'waitingForInitialSnapshot', 'requiredInput', 'headGeneration', 'tag', 'confirmationTag'], secrets, 2)
  if (Array.isArray(value.localOverrides)) out.localOverrides = value.localOverrides.map(entry => pickKeys(entry, LOCAL_ONLY_KEYS, secrets, 2))
  return out
}

export function projectDevicesResult(value, secrets = []) {
  if (Array.isArray(value)) return projectDevices(value, secrets)
  if (isPlainObject(value) && Array.isArray(value.devices)) return { schemaVersion: value.schemaVersion, devices: projectDevices(value.devices, secrets) }
  return sanitizeValue(value, secrets)
}

export function projectSecrets(value, secrets = []) {
  if (!isPlainObject(value)) return sanitizeValue(value, secrets)
  return {
    passphrase: { configured: value.passphrase?.configured === true },
    webdav: isPlainObject(value.webdav) ? pickKeys(value.webdav, ['configured', 'baseUrl', 'username', 'vaultId', 'namespace', 'writeStrategy', 'allowInsecureHttp', 'bindingId'], secrets, 2) : { configured: false },
  }
}

export function projectSettingsResponse(value, secrets = []) {
  if (!isPlainObject(value)) return sanitizeValue(value, secrets)
  return {
    settings: projectSettings(value.settings, secrets),
    status: isPlainObject(value.status) ? projectStatus(value.status, secrets) : undefined,
    ...(Array.isArray(value.approvalId) ? { approvalId: sanitizeValue(value.approvalId, secrets) } : {}),
    ...(typeof value.followError === 'string' ? { followError: redactText(value.followError, secrets) } : {}),
  }
}

/** Project one action result through the allowlist for that endpoint. */
export function projectForAction(action, value, secrets = []) {
  switch (action) {
    case 'status': return projectStatus(value, secrets)
    case 'preview': return projectPreview(value, secrets)
    case 'devices': return projectDevicesResult(value, secrets)
    case 'savePassphrase':
    case 'forgetPassphrase':
    case 'forgetWebDav': return projectSecrets(value, secrets)
    case 'saveWebDav': return {
      configured: true,
      ...pickKeys(value, ['baseUrl', 'username', 'vaultId', 'namespace', 'collection', 'allowInsecureHttp', 'bindingChanged', 'bindingId', 'activeApprovalId'], secrets, 1),
    }
    case 'provisionWebDavCollection': return {
      configured: true,
      ...pickKeys(value, ['collection', 'collectionUrl', 'parentUrl', 'created', 'alreadyExisted'], secrets, 1),
    }
    case 'backupStatus':
    case 'backupSetDirectory':
    case 'backupSavePassphrase':
    case 'backupForgetPassphrase':
    case 'backupUpdateSettings':
    case 'backupNow':
    case 'backupList':
    case 'backupExport':
    case 'backupImportPreview':
    case 'backupVerifyVersion': return projectBackupPayload(value, secrets)
    case 'updateSettings': return projectSettingsResponse(value, secrets)
    case 'clearLastResult': return projectAction(value, secrets)
    default: return projectAction(value, secrets)
  }
}
