/**
 * DSHSYNC device-local secrets.
 *
 * The sealing passphrase and the WebDAV login are stored as plugin-owned
 * records through `ctx.credentials`, which is the Host's private, per-machine
 * store. They never enter settings files, previews, status values, logs, or the
 * client wire. The WebDAV password is bound to the base URL and username: if
 * either changes, the password must be entered again.
 * @module dshsync/plugin/secrets
 */

import { randomBytes } from 'node:crypto'
import { canonicalEndpoint } from './webdav-collection.mjs'

/** Credential record scope. */
export const SECRET_SCOPE = 'dshsync'

/** Record key of the snapshot sealing passphrase. */
export const PASS_KEY = 'dshsync/passphrase'

/** Record key of the WebDAV connection, including its password. */
export const WEBDAV_KEY = 'dshsync/webdav'

/** Record key of the independent local backup passphrase. */
export const BACKUP_PASS_KEY = 'dshsync/backup-passphrase'

/** Shared default vault identifier; never device-unique. */
export const DEFAULT_VAULT_ID = 'default'

/** Actual vault namespace grammar (M2 contract). */
export const VAULT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/

/** A refused secret-store operation. */
export class SecretError extends Error {
  /**
   * @param {string} code - stable failure code for the UI.
   * @param {string} message - human diagnostic without secret values.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SecretError'
    this.code = code
  }
}

function nonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SecretError('DSHSYNC_INVALID_SECRET', `${field} must be a non-empty string`)
  }
  return value
}

function normalizeBaseUrl(value) {
  try {
    return canonicalEndpoint(value)
  } catch (error) {
    throw new SecretError(error?.code ?? 'DSHSYNC_INVALID_WEBDAV_URL', error instanceof Error ? error.message : 'WebDAV base URL is not valid')
  }
}

function normalizeVaultId(value) {
  if (typeof value !== 'string' || !VAULT_ID_PATTERN.test(value)) {
    throw new SecretError('DSHSYNC_INVALID_VAULT_ID', 'vaultId must match [A-Za-z0-9][A-Za-z0-9._-]{2,63}')
  }
  return value
}

function payloadOf(record) {
  return record !== undefined && record.kind === 'grant' && typeof record.payload === 'object' && record.payload !== null
    ? record.payload
    : undefined
}

export function isBindingId(value) {
  return Array.isArray(value) && value.length === 16 && [...value].every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
}

/**
 * Create the secret store over the Host credential provider.
 * @param {object} options - the credential service.
 * @returns the secret operations.
 */
export function createSecretStore({ credentials }) {
  if (credentials === undefined || credentials === null) throw new TypeError('createSecretStore: ctx.credentials is required')

  async function readPayload(key) {
    return payloadOf(await credentials.readRecord(key))
  }

  async function write(key, payload) {
    await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload }))
    return payload
  }

  return {
    async savePassphrase(input) {
      const secret = nonEmptyString(input?.passphrase, 'passphrase')
      await write(PASS_KEY, { secret })
      return { configured: true }
    },

    async readPassphrase() {
      const payload = await readPayload(PASS_KEY)
      return typeof payload?.secret === 'string' && payload.secret.length > 0 ? payload.secret : undefined
    },

    async forgetPassphrase() {
      await credentials.deleteRecord(PASS_KEY)
    },

    async saveBackupPassphrase(input) {
      const secret = nonEmptyString(input?.passphrase, 'backup passphrase')
      await write(BACKUP_PASS_KEY, { secret })
      return { configured: true }
    },

    async readBackupPassphrase() {
      const payload = await readPayload(BACKUP_PASS_KEY)
      return typeof payload?.secret === 'string' && payload.secret.length > 0 ? payload.secret : undefined
    },

    async forgetBackupPassphrase() {
      await credentials.deleteRecord(BACKUP_PASS_KEY)
    },

    async saveWebDav(input) {
      const baseUrl = normalizeBaseUrl(input?.baseUrl)
      const username = nonEmptyString(input?.username, 'username')
      const requestedVaultId = input?.vaultId === undefined ? undefined : normalizeVaultId(input.vaultId)
      const password = input?.password
      if (password !== undefined && typeof password !== 'string') {
        throw new SecretError('DSHSYNC_INVALID_SECRET', 'password must be a string')
      }
      let resolved
      await credentials.modifyRecord(WEBDAV_KEY, async (currentRecord) => {
        const existing = payloadOf(currentRecord)
        const existingUrl = typeof existing?.baseUrl === 'string' ? existing.baseUrl : undefined
        let canonicalExisting = existingUrl
        if (existingUrl !== undefined) {
          try { canonicalExisting = normalizeBaseUrl(existingUrl) } catch { /* An invalid legacy binding cannot authorize reuse. */ }
        }
        const existingUser = typeof existing?.username === 'string' ? existing.username : undefined
        const bindingChanged = existingUrl !== undefined && (canonicalExisting !== baseUrl || existingUser !== username)

        if (bindingChanged && (password === undefined || password.length === 0)) {
          throw new SecretError(
            'DSHSYNC_CONNECTION_REENTRY_REQUIRED',
            'The WebDAV password is bound to its base URL and username; enter it again after changing either',
          )
        }
        if (existing === undefined && (password === undefined || password.length === 0)) {
          throw new SecretError('DSHSYNC_PASSWORD_REQUIRED', 'A WebDAV password is required for a new connection')
        }
        const nextPassword = password !== undefined && password.length > 0 ? password : existing?.password
        if (typeof nextPassword !== 'string' || nextPassword.length === 0) {
          throw new SecretError('DSHSYNC_PASSWORD_REQUIRED', 'A WebDAV password is required for a new connection')
        }
        const vaultId = requestedVaultId ?? (typeof existing?.vaultId === 'string' && existing.vaultId.length > 0 ? existing.vaultId : DEFAULT_VAULT_ID)
        const sameCredential = existing !== undefined && canonicalExisting === baseUrl && existingUser === username
          && (existing.vaultId ?? DEFAULT_VAULT_ID) === vaultId && existing.password === nextPassword
        const bindingId = sameCredential && isBindingId(existing.bindingId) ? [...existing.bindingId] : [...randomBytes(16)]
        resolved = { baseUrl, username, password: nextPassword, vaultId, bindingId, namespace: `dshsync/v1/${vaultId}/`, ...(input?.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}) }
        const storedBaseUrl = existingUrl !== undefined && !bindingChanged ? existingUrl : baseUrl
        return { kind: 'grant', payload: { ...resolved, baseUrl: storedBaseUrl } }
      })
      return resolved
    },

    async readWebDav({ preserveStoredBaseUrl = false } = {}) {
      const payload = await readPayload(WEBDAV_KEY)
      if (payload === undefined) return undefined
      if (typeof payload.baseUrl !== 'string' || typeof payload.username !== 'string' || typeof payload.password !== 'string') return undefined
      let canonical
      try { canonical = normalizeBaseUrl(payload.baseUrl) } catch { return undefined }
      const vaultId = typeof payload.vaultId === 'string' && payload.vaultId.length > 0 ? payload.vaultId : DEFAULT_VAULT_ID
      return {
        baseUrl: preserveStoredBaseUrl ? payload.baseUrl : canonical,
        username: payload.username,
        password: payload.password,
        vaultId,
        namespace: `dshsync/v1/${vaultId}/`,
        ...(isBindingId(payload.bindingId) ? { bindingId: [...payload.bindingId] } : {}),
        ...(payload.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}),
      }
    },

    async forgetWebDav() {
      await credentials.deleteRecord(WEBDAV_KEY)
    },

    async describe() {
      const passphrase = await readPayload(PASS_KEY)
      const backupPassphrase = await readPayload(BACKUP_PASS_KEY)
      const webdav = await readPayload(WEBDAV_KEY)
      let displayedBaseUrl = webdav?.baseUrl
      try { displayedBaseUrl = normalizeBaseUrl(displayedBaseUrl) } catch { /* Keep an invalid saved address visible for correction. */ }
      const described = {
        passphrase: { configured: typeof passphrase?.secret === 'string' && passphrase.secret.length > 0 },
        backupPassphrase: { configured: typeof backupPassphrase?.secret === 'string' && backupPassphrase.secret.length > 0 },
        webdav: webdav === undefined || typeof webdav.baseUrl !== 'string' || typeof webdav.username !== 'string'
          ? { configured: false }
          : {
            configured: true,
            baseUrl: displayedBaseUrl,
            username: webdav.username,
            vaultId: typeof webdav.vaultId === 'string' && webdav.vaultId.length > 0 ? webdav.vaultId : DEFAULT_VAULT_ID,
            namespace: `dshsync/v1/${typeof webdav.vaultId === 'string' && webdav.vaultId.length > 0 ? webdav.vaultId : DEFAULT_VAULT_ID}/`,
            ...(isBindingId(webdav.bindingId) ? { bindingId: [...webdav.bindingId] } : {}),
            ...(webdav.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}),
          },
      }
      return described
    },

    /** Values a diagnostic must redact. */
    async secretValues() {
      const passphrase = await readPayload(PASS_KEY)
      const backupPassphrase = await readPayload(BACKUP_PASS_KEY)
      const webdav = await readPayload(WEBDAV_KEY)
      return [passphrase?.secret, backupPassphrase?.secret, webdav?.password].filter(value => typeof value === 'string' && value.length > 0)
    },
  }
}
