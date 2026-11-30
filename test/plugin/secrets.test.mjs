import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createSecretStore,
  isBindingId,
  PASS_KEY,
  WEBDAV_KEY,
  SecretError,
} from '../../src/plugin/secrets.mjs'
import { createMemoryCredentials } from './helpers.mjs'

const PASSPHRASE = 'correct horse battery staple'
const DAV_PASSWORD = 'dav-pass-8f2c71'

function assertBindingId(value) {
  assert.ok(Array.isArray(value) && value.length === 16 && value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))
}

test('binding identity requires exactly sixteen explicit byte values', () => {
  assert.equal(isBindingId(Array(16)), false)
  assert.equal(isBindingId(Array(16).fill(0)), true)
  assert.equal(isBindingId(Array(16).fill(256)), false)
})

test('passphrase and WebDAV login live only in the credential record store', async () => {
  const credentials = createMemoryCredentials()
  const secrets = createSecretStore({ credentials })

  await secrets.savePassphrase({ passphrase: PASSPHRASE })
  assert.equal(await secrets.readPassphrase(), PASSPHRASE)
  assert.equal(credentials.records.has(PASS_KEY), true)
  assert.equal(credentials.records.get(PASS_KEY).kind, 'grant')
  assert.equal(credentials.records.get(PASS_KEY).payload.secret, PASSPHRASE)

  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/remote.php/dav/files/alice', username: 'alice', password: DAV_PASSWORD })
  assert.equal(credentials.records.has(WEBDAV_KEY), true)
  const { bindingId, ...webdav } = await secrets.readWebDav()
  assertBindingId(bindingId)
  assert.deepEqual(webdav, {
    baseUrl: 'https://dav.example.test/remote.php/dav/files/alice',
    username: 'alice',
    password: DAV_PASSWORD,
    vaultId: 'default',
    namespace: 'dshsync/v1/default/',
  })
})

test('describe returns only configured flags and non-secret binding fields', async () => {
  const credentials = createMemoryCredentials()
  const secrets = createSecretStore({ credentials })
  await secrets.savePassphrase({ passphrase: PASSPHRASE })
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: DAV_PASSWORD })

  const described = await secrets.describe()
  const { bindingId, ...webdav } = described.webdav
  assertBindingId(bindingId)
  assert.deepEqual({ ...described, webdav }, {
    passphrase: { configured: true },
    backupPassphrase: { configured: false },
    webdav: { configured: true, baseUrl: 'https://dav.example.test/dav', username: 'alice', vaultId: 'default', namespace: 'dshsync/v1/default/' },
  })
  const serialized = JSON.stringify(described)
  assert.equal(serialized.includes(PASSPHRASE), false)
  assert.equal(serialized.includes(DAV_PASSWORD), false)
})

test('the WebDAV password is bound to base URL and username', async () => {
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: DAV_PASSWORD })

  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://other.example.test/dav', username: 'alice' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_CONNECTION_REENTRY_REQUIRED',
  )
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'bob' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_CONNECTION_REENTRY_REQUIRED',
  )

  const { bindingId, ...unchanged } = await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice' })
  assertBindingId(bindingId)
  assert.deepEqual(unchanged, { baseUrl: 'https://dav.example.test/dav', username: 'alice', password: DAV_PASSWORD, vaultId: 'default', namespace: 'dshsync/v1/default/' })

  const second = 'dav-pass-2a9e44'
  const replaced = await secrets.saveWebDav({ baseUrl: 'https://other.example.test/dav', username: 'alice', password: second })
  assert.equal(replaced.password, second)
})

test('a fresh connection requires a password and URLs cannot embed credentials', async () => {
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_PASSWORD_REQUIRED',
  )
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://alice:url-pass-7c1d@dav.example.test/dav', username: 'alice', password: 'x' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_INVALID_WEBDAV_URL',
  )
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'ftp://dav.example.test/dav', username: 'alice', password: 'x' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_INVALID_WEBDAV_URL',
  )
})

test('forget removes records and secretValues feeds redaction', async () => {
  const credentials = createMemoryCredentials()
  const secrets = createSecretStore({ credentials })
  await secrets.savePassphrase({ passphrase: PASSPHRASE })
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: DAV_PASSWORD })

  const values = await secrets.secretValues()
  assert.deepEqual(values.sort(), [DAV_PASSWORD, PASSPHRASE].sort())

  await secrets.forgetPassphrase()
  await secrets.forgetWebDav()
  assert.equal(await secrets.readPassphrase(), undefined)
  assert.equal(await secrets.readWebDav(), undefined)
  assert.deepEqual(await secrets.describe(), {
    passphrase: { configured: false },
    backupPassphrase: { configured: false },
    webdav: { configured: false },
  })
  assert.deepEqual(await secrets.secretValues(), [])
})

test('shared vault ids default to default, persist explicitly, and are never device-unique', async () => {
  const credentials = createMemoryCredentials()
  const secrets = createSecretStore({ credentials })
  const first = await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: DAV_PASSWORD })
  assert.equal(first.vaultId, 'default')
  assert.equal(first.namespace, 'dshsync/v1/default/')

  const explicit = await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', vaultId: 'team-alpha', password: DAV_PASSWORD })
  assert.equal(explicit.vaultId, 'team-alpha')
  const unchanged = await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice' })
  assert.equal(unchanged.vaultId, 'team-alpha', 'legacy/no-field updates preserve the stored identifier')

  const second = createSecretStore({ credentials: createMemoryCredentials() })
  const otherDefault = await second.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'bob', password: DAV_PASSWORD })
  assert.equal(otherDefault.vaultId, 'default', 'a shared default is never generated per device')

  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', vaultId: 'bad id!', password: DAV_PASSWORD }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_INVALID_VAULT_ID',
  )
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', vaultId: 'x', password: DAV_PASSWORD }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_INVALID_VAULT_ID',
  )
})
