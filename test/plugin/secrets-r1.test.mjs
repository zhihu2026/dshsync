import test from 'node:test'
import assert from 'node:assert/strict'
import { createSecretStore, SecretError } from '../../src/plugin/secrets.mjs'
import { createMemoryCredentials } from './helpers.mjs'

test('a WebDAV base URL may not carry a query or fragment (credential carrier)', async () => {
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav?token=abc', username: 'alice', password: 'p' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_INVALID_WEBDAV_URL',
  )
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav#secret', username: 'alice', password: 'p' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_INVALID_WEBDAV_URL',
  )
})

test('binding and password reuse happen inside the credential lock, not on a stale pre-read', async () => {
  const initial = { kind: 'grant', payload: { baseUrl: 'https://dav.example.test/dav', username: 'alice', password: 'old-password' } }
  const rotated = { kind: 'grant', payload: { baseUrl: 'https://other.example.test/dav', username: 'alice', password: 'rotated-password' } }
  let stored = initial
  const credentials = {
    // A stale read outside the lock still reports the old binding.
    async readRecord() { return initial },
    async modifyRecord(key, mutate) {
      const next = await mutate(stored)
      if (next !== undefined) stored = next
      return next
    },
    async deleteRecord() { stored = undefined },
    async describeRecord() { return { configured: true, kind: 'grant', writable: true } },
  }
  const secrets = createSecretStore({ credentials })

  stored = rotated
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_CONNECTION_REENTRY_REQUIRED',
  )
  assert.deepEqual(stored, rotated, 'a stale no-password save must not roll the rotated binding back')

  stored = undefined
  await assert.rejects(
    () => secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice' }),
    (error) => error instanceof SecretError && error.code === 'DSHSYNC_PASSWORD_REQUIRED',
    'a concurrent forget means a new password is required',
  )
})
