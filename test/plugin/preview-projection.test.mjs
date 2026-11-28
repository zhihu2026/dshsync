import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createDesktopFacts, createFakeCoordinator, createMemoryCredentials, tempDir } from './helpers.mjs'

async function serviceWith(preview) {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') }); await settings.load()
  const coordinator = createFakeCoordinator({ async preview(input) { this.calls.push(['preview', input]); return preview } })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator }, hostCwd: '/Users/private/host-cwd', hostHome: '/Users/private/home',
  })
  return service
}

test('the Remote preview wrapper preserves a blocked/fault envelope and its actionable code', async () => {
  const blocked = {
    schemaVersion: 1,
    status: 'blocked',
    operation: 'preview',
    code: 'desktop-unavailable',
    message: 'Desktop port is unavailable',
    guidance: { code: 'install-desktop', message: 'Install the Desktop adapter' },
  }
  const value = await (await serviceWith(blocked)).preview({ silent: true })
  assert.equal(value.status, 'blocked')
  assert.equal(value.operation, 'preview')
  assert.equal(value.code, 'desktop-unavailable')
  assert.equal(value.message, 'Desktop port is unavailable')
  assert.deepEqual(value.guidance, { code: 'install-desktop', message: 'Install the Desktop adapter' })
  assert.equal(JSON.stringify(value).includes('/Users/private'), false)
})

test('the Remote preview wrapper preserves a ready plan/observation/localOnly', async () => {
  const ready = {
    schemaVersion: 1,
    plan: { status: 'ready', revision: 'rev-1', mode: 'follow-server', items: [{ key: 'file:skill/x', kind: 'file', action: 'pull' }], conflicts: [], sides: { local: [], remote: [] }, summary: { total: 1 }, digests: { base: null, local: 'l', remote: 'r' } },
    observation: { planRevision: 'rev-1', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
    confirmation: { required: [], seedRequired: false, kind: 'first-join-server-authority' },
    localOnly: [{ key: 'plugin-config:x#token', reason: 'device-local-field' }],
  }
  const value = await (await serviceWith(ready)).preview({ silent: false })
  assert.equal(value.plan.status, 'ready')
  assert.equal(value.plan.revision, 'rev-1')
  assert.equal(value.plan.items[0].key, 'file:skill/x')
  assert.equal(value.observation.headGeneration, 'hg-1')
  assert.equal(value.localOnly[0].reason, 'device-local-field')
})

test('a blocked apply keeps its safe refusal list for acceptance audit', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') }); await settings.load()
  const coordinator = createFakeCoordinator({
    async apply(input) {
      this.calls.push(['apply', input])
      return {
        status: 'blocked',
        operation: 'apply',
        code: 'projection-incomplete',
        replacement: { localCount: 0, remoteCount: 0, keys: [] },
        refusals: [
          { area: 'file', reason: 'private-profile', path: 'skills/example/linked-profile.yml' },
          { area: 'config', key: 'plugin-config:llm#apiKey', reason: 'device-local-field' },
          { area: 'plugin', name: 'example-plugin', reason: 'not-installed', value: 'should-not-surface' },
          { area: 'file', reason: 'private-profile/x', key: 'file:/Users/private/secret' },
          { area: 'file', reason: 'hardlink-unverified', name: '../../etc/passwd' },
          { area: 'host', reason: 'unknown-area' },
        ],
        message: 'the projection omitted a changed protected file',
        desktopOutcome: {
          status: 'committed',
          code: 'projection-incomplete',
          reason: 'unsafe-omission',
          transaction: { state: 'confirmed', reason: null, restartRequired: false },
          changed: { local: 2, remote: 0 },
          request: { writes: 2, deletes: 1, blobs: 3, roots: ['/Users/private/secret'], changedLocalItems: 4, expectedFileActions: 5 },
          raw: { path: '/Users/private/secret' },
        },
      }
    },
  })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets: createSecretStore({ credentials: createMemoryCredentials() }), desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator }, hostCwd: '/Users/private/host-cwd', hostHome: '/Users/private/home',
  })
  const value = await service.apply({ revision: 'rev-1', choices: [], seed: false })
  assert.equal(value.status, 'blocked')
  assert.equal(value.code, 'projection-incomplete')
  assert.equal(value.message, 'the projection omitted a changed protected file')
  assert.deepEqual(value.refusals, [
    { area: 'file', reason: 'private-profile' },
    { area: 'config', key: 'plugin-config:llm#apiKey', reason: 'device-local-field' },
    { area: 'plugin', name: 'example-plugin', reason: 'not-installed' },
    { area: 'file', reason: 'hardlink-unverified' },
  ], 'safe codes/categories/identifiers only; malformed code/key/name and unknown area are dropped')
  assert.deepEqual(value.desktopOutcome, {
    status: 'committed',
    code: 'projection-incomplete',
    reason: 'unsafe-omission',
    transaction: { state: 'confirmed', restartRequired: false },
    changed: { local: 2, remote: 0 },
    request: { writes: 2, deletes: 1, blobs: 3, changedLocalItems: 4, expectedFileActions: 5 },
  }, 'only the bounded desktop outcome is exposed, with nested request counts')
  assert.deepEqual(value.requestSummary, { writes: 2, deletes: 1, blobs: 3, changedLocalItems: 4, expectedFileActions: 5 }, 'nested request counts are normalized into the validated summary')

  assert.equal(JSON.stringify(value).includes('/Users/private'), false)
  assert.deepEqual(coordinator.calls.at(-1), ['apply', { revision: 'rev-1', choices: [], seed: false, confirmFirstPull: false }])
})
