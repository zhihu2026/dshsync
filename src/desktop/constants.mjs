// Release identity verified by M1 against the public tag and the installed app.
// The internal build commit of the shipped app is explicitly NOT a pin.
export const PINNED_RELEASE = Object.freeze({
  version: '0.2.2-rc.5',
  tag: 'dsh-v0.2.2-rc.5',
  commit: '9c2670d3',
  hostProtocolVersion: 4,
  node: '24.21.0',
  pnpm: '11.28.5',
})

export const TRANSACTION_SCHEMA = 'dshsync/desktop-transaction@1'

export const REFUSAL_CODES = Object.freeze([
  'profile-missing',
  'toolchain-missing',
  'toolchain-mismatch',
  'target-busy',
  'operation-active',
  'operation-record-invalid',
  'inventory-unavailable',
  'version-mismatch',
  'projection-blocked',
  'unsupported-source',
  'missing-content-fingerprint',
  'built-in-mismatch',
  'local-mapping-mismatch',
  'local-mapping-missing',
  'privacy-violation',
  'invalid-config',
  'patch-ambiguous',
  'order-not-expressible',
  'live-hmr-required',
  'live-unsupported',
  'plan-mismatch',
  'invalid-path',
  'symlink-component',
  'destination-is-directory',
  'path-collision',
  'credential-path',
  'credential-in-build-key',
  'invalid-request',
])

export const SECRET_FIELD_NAMES = new Set([
  'apikey', 'apikeyvalue', 'password', 'passphrase', 'token', 'accesstoken', 'refreshtoken',
  'secret', 'clientsecret', 'credentials', 'authorization', 'bearer', 'privatekey', 'cookie',
  'sessionkey', 'secretkey', 'accesskey', 'webdavpassword', 'loginpassword', 'headers',
])

export const CREDENTIAL_PATH_NAMES = new Set([
  '.credentials.yaml', '.credentials.yml', 'credentials.yaml', 'credentials.yml',
  'credentials.json', 'auth.json', '.env', 'cookies', 'cookies.json',
])

export const DEFAULT_LOCK_WAIT_MS = 120_000
export const LOCK_RETRY_INITIAL_MS = 20
export const LOCK_RETRY_MAX_MS = 200
