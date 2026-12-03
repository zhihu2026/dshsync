import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import {
  createDesktopFacts,
  createFakeCoordinator,
  createMemoryCredentials,
  tempDir,
} from './helpers.mjs'

async function harness(coordinator = createFakeCoordinator()) {
  const dir = await tempDir()
  const file = join(dir, 'settings.json')
  const settings = createLocalSettings({ file })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const ctx = { invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }
  const service = new DshSyncService(ctx, {
    settings,
    secrets,
    desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  return { service, settings, secrets, coordinator, file, dir, ctx }
}

test('preview is a silent read-only plan that never writes device settings', async () => {
  const { service, coordinator, file } = await harness()
  const result = await service.preview({ silent: true })
  assert.equal(result.plan.revision, 'rev-1')
  assert.deepEqual(coordinator.calls[0], ['preview', {
    silent: true,
    mode: 'bidirectional',
    categories: ['plugin', 'instruction', 'skill'],
  }])
  assert.deepEqual(result.localOnly, [{ key: 'plugin-config:llm#apiKey', label: 'API key', reason: 'device-local-field' }])
  await assert.rejects(() => readFile(file, 'utf8'), { code: 'ENOENT' })
})

test('a plain preview omits the optional head precondition; a supplied generation is still asserted', async () => {
  const seen = []
  const coordinator = createFakeCoordinator({
    async preview(input) {
      seen.push(input)
      if (Object.hasOwn(input, 'expectedHeadGeneration') && typeof input.expectedHeadGeneration !== 'string') {
        return { status: 'blocked', operation: 'preview', code: 'invalid-request' }
      }
      if (input.expectedHeadGeneration !== undefined && input.expectedHeadGeneration !== 'hg-existing') {
        return { status: 'stale-preview', operation: 'preview', code: 'head-generation-mismatch' }
      }
      return {
        status: 'ready',
        plan: { status: 'ready', mode: input.mode, revision: 'rev-1', firstJoin: true, items: [{ key: 'file:AGENTS.md', kind: 'instruction', action: 'pull' }], conflicts: [], summary: { total: 1 }, digests: { base: null, local: 'l', remote: 'r' } },
        observation: { planRevision: 'rev-1', headGeneration: 'hg-existing', confirmationTag: 'tag-1' },
        confirmation: { required: true, kind: 'first-join-server-authority', firstPullConfirmationRequired: true, headGeneration: 'hg-existing', tag: 'tag-1' },
      }
    },
  })
  const { service } = await harness(coordinator)

  const plain = await service.preview({ silent: true })
  assert.equal(Object.hasOwn(seen[0], 'expectedHeadGeneration'), false, 'plain preview must omit the precondition, not send null')
  assert.equal(Object.hasOwn(seen[0], 'planRevision'), false)
  assert.equal(seen[0].expectedHeadGeneration, undefined)
  assert.equal(plain.status, 'ready')
  assert.equal(plain.confirmation.kind, 'first-join-server-authority')

  await assert.rejects(
    () => service.preview({ silent: true, expectedHeadGeneration: null }),
    (error) => error.code === 'DSHSYNC_INVALID_INPUT',
    'an explicitly supplied null is rejected before any preview effect',
  )
  assert.equal(seen.length, 1, 'the rejected null never reached the coordinator')

  const asserted = await service.preview({ silent: true, expectedHeadGeneration: 'hg-existing', planRevision: 'rev-1' })
  assert.equal(seen[1].expectedHeadGeneration, 'hg-existing', 'an intentional supplied generation is preserved')
  assert.equal(seen[1].planRevision, 'rev-1')
  assert.equal(asserted.status, 'ready')

  const stale = await service.preview({ expectedHeadGeneration: 'hg-wrong' })
  assert.equal(stale.status, 'stale-preview')
  assert.equal(stale.code, 'head-generation-mismatch')

  await assert.rejects(
    () => service.preview({ expectedHeadGeneration: '' }),
    (error) => error.code === 'DSHSYNC_INVALID_INPUT',
  )
  await assert.rejects(
    () => service.preview({ planRevision: 7 }),
    (error) => error.code === 'DSHSYNC_INVALID_INPUT',
  )
})

test('apply forwards the preview revision, conflict choices and explicit seed, then records a summary', async () => {
  const { service, coordinator, settings } = await harness()
  await settings.update({ mode: 'bidirectional' })
  const result = await service.apply({
    revision: 'rev-1',
    choices: [{ key: 'plugin:alpha', choice: 'remote' }],
    seed: true,
  })
  assert.equal(result.status, 'applied')
  assert.deepEqual(coordinator.calls[0], ['apply', {
    revision: 'rev-1',
    choices: [{ key: 'plugin:alpha', choice: 'remote' }],
    seed: true,
    confirmFirstPull: false,
  }])
  const last = settings.get().lastResult
  assert.equal(last.status, 'applied')
  assert.equal(last.undoRevision, 'undo-1')
  assert.deepEqual(last.replacement, { local: 1, remote: 0 })
  assert.equal(typeof last.at, 'string')
})

test('a follow-mode seed is refused before the coordinator and names the required mode', async () => {
  const { service, coordinator, settings } = await harness()
  await settings.update({ mode: 'follow-server' })
  await assert.rejects(
    () => service.apply({ revision: 'rev-1', choices: [], seed: true }),
    (error) => error.code === 'DSHSYNC_SEED_REQUIRES_BIDIRECTIONAL'
      && /Two-way/.test(error.message)
      && /Follow server only reads/.test(error.message),
  )
  assert.deepEqual(coordinator.calls, [], 'no apply reaches M6 in follow mode')
})

test('follow preview carries the waiting fact; a new bidirectional preview allows the explicit seed', async () => {
  const previews = {
    'follow-server': {
      plan: { status: 'noop', mode: 'follow-server', revision: 'rev-wait', firstJoin: true, items: [], conflicts: [], summary: { total: 0, push: 0 }, digests: { base: null, local: 'l', remote: null } },
      confirmation: { required: false, kind: 'waiting-for-initial-snapshot', waitingForInitialSnapshot: true, seedRequired: false, headGeneration: 'hg-1', tag: 'tag-1' },
      guidance: { code: 'waiting-for-initial-snapshot', message: 'Waiting for an initial server snapshot' },
    },
    bidirectional: {
      plan: { status: 'ready', mode: 'bidirectional', revision: 'rev-seed', firstJoin: true, items: [{ key: 'file:AGENTS.md', kind: 'instruction', action: 'push' }], conflicts: [], summary: { total: 1, push: 1 }, digests: { base: null, local: 'l', remote: null } },
      confirmation: { required: true, kind: 'initialize-publish', seedRequired: true, requiredInput: 'seed', headGeneration: 'hg-2', tag: 'tag-2' },
    },
  }
  const coordinator = createFakeCoordinator({
    async preview(input) {
      this.calls.push(['preview', input])
      return previews[input.mode]
    },
  })
  const { service, settings } = await harness(coordinator)
  await settings.update({ mode: 'follow-server' })

  const waiting = await service.preview({ silent: true })
  assert.equal(waiting.plan.status, 'noop')
  assert.equal(waiting.confirmation.kind, 'waiting-for-initial-snapshot')
  assert.equal(waiting.confirmation.waitingForInitialSnapshot, true)
  assert.equal(waiting.guidance.code, 'waiting-for-initial-snapshot')
  assert.deepEqual(waiting.firstSeed, {
    code: 'first-seed-requires-bidirectional',
    serverEmpty: true,
    configuredMode: 'follow-server',
    requiredMode: 'bidirectional',
    modeChangeRequired: true,
    seedAllowed: false,
  })
  assert.equal(settings.get().mode, 'follow-server', 'preview never changes the configured mode')

  await service.updateSettings({ mode: 'bidirectional' })
  assert.equal(settings.get().mode, 'bidirectional')
  const seeded = await service.preview({ silent: true })
  assert.deepEqual(coordinator.calls.at(-1), ['preview', {
    silent: true,
    mode: 'bidirectional',
    categories: ['plugin', 'instruction', 'skill'],
  }])
  assert.equal(seeded.confirmation.seedRequired, true)
  assert.deepEqual(seeded.firstSeed, {
    code: 'first-seed-bidirectional',
    serverEmpty: true,
    configuredMode: 'bidirectional',
    requiredMode: 'bidirectional',
    modeChangeRequired: false,
    seedAllowed: true,
  })

  const applied = await service.apply({ revision: 'rev-seed', choices: [], seed: true })
  assert.equal(applied.status, 'applied')
  assert.deepEqual(coordinator.calls.at(-1), ['apply', { revision: 'rev-seed', choices: [], seed: true, confirmFirstPull: false }])
})

test('apply refuses a missing revision and an unknown conflict choice before the coordinator runs', async () => {
  const { service, coordinator } = await harness()
  await assert.rejects(
    () => service.apply({ choices: [] }),
    (error) => error.code === 'DSHSYNC_PLAN_REVISION_REQUIRED',
  )
  await assert.rejects(
    () => service.apply({ revision: 'rev-1', choices: [{ key: 'k', choice: 'mine' }] }),
    (error) => error.code === 'DSHSYNC_INVALID_CHOICE',
  )
  assert.deepEqual(coordinator.calls, [])
})

test('pending and unknown application outcomes are not reported as success', async () => {
  const { service, settings } = await harness(createFakeCoordinator({
    async apply(input) {
      this.calls.push(['apply', input])
      return { status: 'unknown', transaction: { state: 'unknown', reason: 'network', restartRequired: true } }
    },
  }))
  const result = await service.apply({ revision: 'rev-1', choices: [] })
  assert.equal(result.status, 'unknown')
  assert.equal(settings.get().lastResult.status, 'unknown')
})

test('follow persists the device-local interval and forwards it; 0 turns polling off', async () => {
  const { service, coordinator, settings } = await harness()
  await settings.update({ mode: 'follow-server' })
  const followed = await service.follow({ enabled: true, intervalMinutes: 15 })
  assert.equal(followed.intervalMinutes, 15)
  assert.deepEqual(coordinator.calls[0], ['follow', { enabled: true, intervalMinutes: 15, mode: 'follow-server' }])
  assert.equal(settings.get().follow, true)
  assert.equal(settings.get().autoIntervalMinutes, 15)

  await service.follow({ enabled: true, intervalMinutes: 0 })
  assert.equal(settings.get().follow, false)
  assert.equal(settings.get().autoIntervalMinutes, 0)

  await assert.rejects(
    () => service.follow({ enabled: true, intervalMinutes: 7 }),
    (error) => error.code === 'DSHSYNC_INVALID_INTERVAL',
  )
})

test('restore, restore undo and repair require the validated preview binding, not a bare confirm', async () => {
  const { service, coordinator } = await harness()
  await assert.rejects(
    () => service.restore({}),
    (error) => error.code === 'DSHSYNC_CONFIRMATION_REQUIRED',
  )
  await assert.rejects(
    () => service.repairRemote({ confirm: true }),
    (error) => error.code === 'DSHSYNC_CONFIRMATION_REQUIRED',
  )
  assert.deepEqual(coordinator.calls, [])

  const restore = await service.restore({ expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' })
  assert.equal(restore.status, 'restored')
  assert.deepEqual(coordinator.calls[0], ['restore', { expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' }])

  const repair = await service.repairRemote({ expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' })
  assert.equal(repair.status, 'repaired')
  assert.deepEqual(coordinator.calls[1], ['repairRemote', { expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' }])

  const undoRestore = await service.restoreUndo({ restoreRevision: restore.revision })
  assert.equal(undoRestore.status, 'undone')
  assert.deepEqual(coordinator.calls[2], ['restoreUndo', { restoreRevision: 'rev-restore' }])
})

test('undo uses the recorded undo revision and records the outcome', async () => {
  const { service, coordinator, settings } = await harness()
  await service.apply({ revision: 'rev-1', choices: [] })
  await service.undo({ revision: settings.get().lastResult.undoRevision })
  assert.deepEqual(coordinator.calls[1], ['undo', { revision: 'undo-1' }])
})

test('device settings updates validate and re-arm the follow loop, and categories persist', async () => {
  const { service, coordinator, settings } = await harness()
  const updated = await service.updateSettings({ categories: { skills: false }, autoIntervalMinutes: 30, mode: 'bidirectional' })
  assert.equal(updated.settings.categories.skills, false)
  assert.equal(updated.settings.autoIntervalMinutes, 30)
  assert.equal(updated.settings.mode, 'bidirectional')
  assert.deepEqual(coordinator.calls[0], ['follow', { enabled: true, intervalMinutes: 30, mode: 'bidirectional' }])
  assert.equal(settings.get().mode, 'bidirectional')

  await assert.rejects(
    () => service.updateSettings({ categories: { plugins: 'off' } }),
    (error) => error.code === 'DSHSYNC_INVALID_CATEGORY',
  )
})

test('a missing coordinator is reported, not faked, and actions fail with an actionable code', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings,
    secrets,
    desktop: createDesktopFacts(),
    coordinator: { available: false, reason: 'not-installed', coordinator: null },
  })
  const status = await service.status()
  assert.deepEqual(status.coordinator, { available: false, reason: 'not-installed' })
  assert.equal(status.sync, null)
  await assert.rejects(
    () => service.preview({ silent: true }),
    (error) => error.code === 'DSHSYNC_COORDINATOR_UNAVAILABLE',
  )
})

test('errors are redacted for known secret values', async () => {
  const davPassword = 'dav-leak-77'
  const coordinator = createFakeCoordinator({
    async preview() {
      throw new Error(`WebDAV rejected password ${davPassword} and passphrase ph-leak-77`)
    },
  })
  const { service, secrets } = await harness(coordinator)
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: davPassword })
  await secrets.savePassphrase({ passphrase: 'ph-leak-77' })

  await assert.rejects(
    () => service.preview({ silent: true }),
    (error) => {
      assert.equal(error.code, 'dshsync/action-failed')
      assert.equal(error.message.includes(davPassword), false)
      assert.equal(error.message.includes('ph-leak-77'), false)
      assert.match(error.message, /\[redacted\]/)
      return true
    },
  )
  assert.equal(coordinator.calls.length, 0)
})

test('settings and status surfaces never contain stored secret values', async () => {
  const { service, settings, dir } = await harness()
  const davPassword = 'dav-still-secret-91'
  const passphrase = 'pass-still-secret-91'
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: davPassword })
  await service.savePassphrase({ passphrase })
  const serialized = JSON.stringify({ status: await service.status(), settings: settings.get() })
  assert.equal(serialized.includes(davPassword), false)
  assert.equal(serialized.includes(passphrase), false)
  const raw = JSON.stringify(settings.get())
  assert.equal(raw.includes(davPassword), false)
  assert.equal(raw.includes(passphrase), false)
})

test('a WebDAV/vault change requires a fresh preview before apply', async () => {
  const { service } = await harness()
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: 'dav-epoch-secret-1', vaultId: 'team-alpha' })
  await assert.rejects(
    () => service.apply({ revision: 'old-revision', choices: [] }),
    (error) => error.code === 'DSHSYNC_RECONNECT_REQUIRED',
  )
})

test('a sync-settings change requires a fresh preview before apply', async () => {
  const { service } = await harness()
  await service.updateSettings({ categories: { skills: false } })
  await assert.rejects(
    () => service.apply({ revision: 'old-revision', choices: [] }),
    (error) => error.code === 'DSHSYNC_RECONNECT_REQUIRED',
  )
})

test('new connections default to two-way sync every three minutes with all three categories', async () => {
  const { service, coordinator } = await harness()
  await service.preview({ silent: true })
  assert.equal(coordinator.calls[0][1].mode, 'bidirectional')
  assert.deepEqual(coordinator.calls[0][1].categories, ['plugin', 'instruction', 'skill'])
  const { settings } = await service.status()
  assert.equal(settings.mode, 'bidirectional')
  assert.equal(settings.follow, true)
  assert.equal(settings.autoIntervalMinutes, 3)
})

test('an ordinary success with transaction:null persists across a settings reload', async () => {
  const coordinator = createFakeCoordinator({
    async apply(input) {
      this.calls.push(['apply', input])
      return { status: 'applied', transaction: null, undoRevision: 'undo-null', revision: 'rev-1', changed: { applied: 1 }, replacement: { local: 1, remote: 0 } }
    },
  })
  const { service, settings, file } = await harness(coordinator)
  const result = await service.apply({ revision: 'rev-1', choices: [], seed: false })
  assert.equal(result.status, 'applied')
  assert.equal(result.transaction, null, 'the M6 null transaction stays visible in the action DTO')
  assert.equal(settings.get().lastResult.status, 'applied')
  assert.equal(Object.hasOwn(settings.get().lastResult, 'transaction'), false, 'null is normalized, not rejected')
  const reloaded = createLocalSettings({ file })
  await reloaded.load()
  assert.equal(reloaded.get().lastResult.status, 'applied', 'a normal success survives restart')
  assert.equal(reloaded.get().undoRevision, 'undo-null')
})

test('guarded recover does nothing unless a transaction is pending or unknown', async () => {
  let recoverCalls = 0
  const coordinator = createFakeCoordinator({
    async status() { return { transaction: { state: 'confirmed', reason: null, restartRequired: false }, devices: [] } },
    async recover() { recoverCalls += 1; return { status: 'applied' } },
  })
  const { service } = await harness(coordinator)
  const result = await service.recover()
  assert.equal(result.status, 'noop')
  assert.equal(result.code, 'nothing-to-recover')
  assert.equal(recoverCalls, 0, 'an explicit recover never replays with no pending operation')

  coordinator.status = async () => ({ transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true }, devices: [] })
  const pending = await service.recover()
  assert.equal(recoverCalls, 1)
  assert.equal(pending.status, 'applied')
})

test('a submitted draft secret stays local to its own request during concurrent work', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const draft = 'draft-secret-xqwm'
  const stored = 'stored-secret-zhkg'
  const secrets = {
    async secretValues() { return [stored] },
    async describe() { return { passphrase: { configured: true }, webdav: { configured: false } } },
    async savePassphrase(input) {
      await gate
      throw new Error(`provider rejected ${input.passphrase} and ${stored}`)
    },
  }
  const coordinator = createFakeCoordinator()
  const service = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(), coordinator: { available: true, reason: null, coordinator },
  })
  const pending = service.savePassphrase({ passphrase: draft })
  await new Promise(resolve => setTimeout(resolve, 10))
  await service.status()
  release()
  await assert.rejects(
    () => pending,
    (error) => {
      assert.equal(String(error.message).includes(draft), false, 'the submitted draft never appears in the failure')
      assert.equal(String(error.message).includes(stored), false, 'the stored secret never appears in the failure')
      return error.code === 'dshsync/action-failed'
    },
  )
})

test('recover forwards only trusted runningHost for restart-pending and never a journal identity', async () => {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const recoverInputs = []
  const coordinator = createFakeCoordinator({
    async status() { return { transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true }, devices: [] } },
    async recover(input) { recoverInputs.push(input); return { status: 'applied', code: 'local-verified-applied', undoRevision: 'undo-recover' } },
  })
  const service = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(), coordinator: { available: true, reason: null, coordinator },
    runningHostProvider: async () => ({ pid: process.pid, bootId: 'boot-test', profileDir: '/tmp/profile', inventory: { dshVersion: '0.2.2-rc.5', entries: [] } }),
  })
  await service.recover()
  assert.equal(recoverInputs.length, 1)
  assert.deepEqual(recoverInputs[0], { runningHost: { pid: process.pid, bootId: 'boot-test', profileDir: '/tmp/profile', inventory: { dshVersion: '0.2.2-rc.5', entries: [] } } })
  assert.equal(Object.hasOwn(recoverInputs[0], 'expectedTransaction'), false, 'no raw journal identity crosses from the owner')

  const plainCalls = []
  const plainCoordinator = createFakeCoordinator({
    async status() { return { transaction: { state: 'pending', reason: 'remote-pending', restartRequired: false }, devices: [] } },
    async recover(input) { plainCalls.push(input); return { status: 'noop' } },
  })
  const plain = new DshSyncService({ invocation: undefined, get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(), coordinator: { available: true, reason: null, coordinator: plainCoordinator },
    runningHostProvider: async () => { throw new Error('must not be called') },
  })
  await plain.recover()
  assert.deepEqual(plainCalls, [undefined], 'non-restart recovery omits runningHost and calls recover() without input')
})

test('an authoritative cleared receipt removes the stale ordinary cache; degraded omission keeps it', async () => {
  const coordinator = createFakeCoordinator({
    async status() {
      return { transaction: { state: 'confirmed', reason: null, restartRequired: false }, devices: [], undoAvailable: false, undoRevision: null, restoreAvailable: false, restoreRevision: null }
    },
  })
  const { service, settings } = await harness(coordinator)
  await settings.setUndoRevision('undo-old')
  const status = await service.status()
  assert.equal(status.undoRevision, null, 'the active binding cleared the receipt')
  assert.equal(settings.get().undoRevision, null)

  const degraded = createFakeCoordinator({
    async status() { return { transaction: { state: 'confirmed' }, devices: [], code: 'not-configured' } },
  })
  const { service: second, settings: secondSettings } = await harness(degraded)
  await secondSettings.setUndoRevision('undo-cached')
  const omitted = await second.status()
  assert.equal(omitted.undoRevision, 'undo-cached', 'a degraded status without availability fields does not clear the cache')

  const mismatched = createFakeCoordinator({
    async status() { return { transaction: { state: 'confirmed' }, devices: [], code: 'connection-changed', connectionChanged: true } },
  })
  const { service: third, settings: thirdSettings } = await harness(mismatched)
  await thirdSettings.setUndoRevision('undo-old-binding')
  const changed = await third.status()
  assert.equal(changed.undoRevision, null, 'a connection-changed status clears receipts from the old binding')
  assert.equal(thirdSettings.get().undoRevision, null)
})

test('a vault rebind clears cached ordinary and restore receipts and the preview epoch', async () => {
  const coordinator = createFakeCoordinator({
    async apply(input) {
      this.calls.push(['apply', input])
      return { status: 'applied', transaction: null, undoRevision: 'undo-before-rebind', changed: { applied: 1 }, replacement: { local: 1, remote: 0 } }
    },
    async connect(input) {
      this.calls.push(['connect', input])
      return { connected: true, formatVersion: 2, vaultId: 'vault-2', namespace: 'dshsync/v2/vault-2/', deviceId: 'device-A', paired: true, devices: [] }
    },
  })
  const { service, settings } = await harness(coordinator)
  await settings.update({ mode: 'bidirectional' })
  await service.apply({ revision: 'rev-1', choices: [], seed: false })
  await settings.recordLastRestore({ status: 'restored', restoreRevision: 'restore-before-rebind' })
  assert.equal(settings.get().undoRevision, 'undo-before-rebind')
  const connected = await service.connect({})
  assert.equal(connected.namespace, 'dshsync.seal')
  assert.equal(settings.get().undoRevision, null, 'a rebind drops the ordinary receipt cache')
  assert.equal(settings.get().lastRestore, null, 'a rebind drops the restore receipt cache')
  const status = await service.status()
  assert.equal(status.undoAvailable, false)
})

test('an owner Undo without a revision never elects a historical lastResult receipt', async () => {
  const coordinator = createFakeCoordinator({
    async undo(input) { this.calls.push(['undo', input]); return { status: 'undone' } },
  })
  const { service, settings } = await harness(coordinator)
  await settings.recordLastResult({ status: 'applied', undoRevision: 'undo-historical' })
  await assert.rejects(
    () => service.undo({}),
    (error) => error.code === 'DSHSYNC_UNDO_UNAVAILABLE',
  )
  assert.deepEqual(coordinator.calls, [], 'history is display-only and never reaches the coordinator')
  assert.equal(settings.get().lastResult.undoRevision, 'undo-historical', 'the display history remains available')
})

test('every ordinary consuming action reports an invalid observation through one status rule', async () => {
  const coordinator = createFakeCoordinator({
    async status() { return { transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true }, devices: [], undoAvailable: true, undoRevision: 'undo-live', restoreAvailable: false, restoreRevision: null } },
    async recover() { return { status: 'applied', code: 'local-verified-applied' } },
  })
  const { service } = await harness(coordinator)
  await service.preview({ silent: false })
  assert.equal((await service.status()).preview.valid, true)
  await service.updateSettings({ mode: 'bidirectional' })
  assert.equal((await service.status()).preview.valid, false, 'settings consumption invalidates the observation')
  await service.preview({ silent: false })
  await service.follow({ enabled: false, intervalMinutes: 3 })
  assert.equal((await service.status()).preview.valid, false, 'Follow consumption invalidates the observation')
  await service.preview({ silent: false })
  await service.undo({})
  assert.equal((await service.status()).preview.valid, false, 'Undo consumption invalidates the observation')
  await service.preview({ silent: false })
  await service.recover()
  assert.equal((await service.status()).preview.valid, false, 'verified recovery consumption invalidates the observation')
})

test('follow persists device-local settings even when coordinator.follow is blocked or unconfigured', async () => {
  const blocked = createFakeCoordinator({
    async follow() { return { status: 'blocked', code: 'passphrase', message: '口令缺失' } },
  })
  const { service: s1, settings: st1 } = await harness(blocked)
  const r1 = await s1.follow({ enabled: false, intervalMinutes: 15 })
  assert.equal(r1.enabled, false)
  assert.equal(r1.intervalMinutes, 15)
  assert.equal(st1.get().follow, false)
  assert.equal(st1.get().autoIntervalMinutes, 15)

  const throwing = createFakeCoordinator({
    async follow() { throw Object.assign(new Error('not configured'), { code: 'not-configured' }) },
  })
  const { service: s2, settings: st2 } = await harness(throwing)
  const r2 = await s2.follow({ enabled: true, intervalMinutes: 30 })
  assert.equal(r2.enabled, true)
  assert.equal(r2.intervalMinutes, 30)
  assert.equal(st2.get().follow, true)
  assert.equal(st2.get().autoIntervalMinutes, 30)
})
