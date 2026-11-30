import test from 'node:test'
import assert from 'node:assert/strict'

const registered = []
globalThis.window = { __ModuleLoader__: { load(definition) { registered.push(definition) } } }
await import('../../src/client/client.js?review-r1=1')

function fakeRequire(name) {
  if (name === 'react') {
    return {
      createElement: (type, props, ...children) => {
        const merged = { ...(props ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children }
        return typeof type === 'function' ? type(merged) : { type, props: merged }
      },
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: effect => { effect() },
      useMemo: factory => factory(),
      useRef: value => ({ current: value }),
      useId: () => 'test-id',
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    }
  }
  if (name === '@deepseek-ai/dsh-client-ui-primitives') {
    const component = label => props => ({ type: label, props })
    return { Button: component('Button'), Input: component('Input'), Switch: component('Switch'), SegmentedControl: component('SegmentedControl'), Tag: component('Tag'), StateDot: component('StateDot') }
  }
  throw new Error(`unexpected require: ${name}`)
}

const definition = registered[0]
const plugin = definition.factory(fakeRequire)

function baseStatus(overrides = {}) {
  const status = {
    desktop: { profile: 'desktop', platform: 'darwin', supported: true, version: '0.2.2-rc.5', hostProtocolVersion: 4 },
    mode: 'follow-server',
    settings: {
      version: 1, mode: 'follow-server', follow: true, autoIntervalMinutes: 3,
      categories: { plugins: true, instructions: true, skills: true }, lastResult: null, lastRestore: null,
    },
    secrets: { passphrase: { configured: true }, webdav: { configured: true, baseUrl: 'https://dav.example.test/dav', username: 'alice' } },
    coordinator: { available: true, reason: null },
    sync: {
      vaultId: 'vault-1', deviceId: 'device-A', connected: true, paired: true,
      devices: [{ id: 'device-A', name: 'MacBook', version: '0.2.2-rc.5', current: true, upgradeRequired: false }],
      upgradeFirst: null,
      remote: { valid: false, headGeneration: 'hg-1', confirmationTag: 'tag-1', invalid: { reason: 'schema-invalid' } },
      transaction: { state: 'confirmed', reason: null, restartRequired: false },
    },
    undoRevision: null, lastResult: null, lastRestore: null,
    transaction: { state: 'confirmed', reason: null, restartRequired: false },
    ...overrides,
  }
  return status
}

function preview(overrides = {}) {
  return {
    plan: {
      status: 'conflict', mode: 'follow-server', revision: 'rev-1', firstJoin: false,
      categories: ['plugins'],
      conflicts: [{ key: 'plugin:beta', kind: 'plugin', reason: 'same-item', choices: ['local', 'remote', 'delete'] }],
      items: [], sides: { local: [], remote: [] }, excluded: [],
      summary: { total: 1, conflicts: 1, excluded: 0 },
      digests: { base: 'b', local: 'l', remote: 'r' },
      ...overrides,
    },
    observation: { planRevision: 'rev-1', headGeneration: 'hg-1', confirmationTag: 'tag-1', categories: ['plugins'], mode: 'follow-server', firstJoin: false, observedAt: '2026-11-28T00:00:00.000Z' },
    confirmation: { required: [], },
    localOnly: [],
  }
}

function harness({ status = baseStatus(), previewResults = [preview()], previewError = null } = {}) {
  const calls = []
  let previewIndex = 0
  let previewStatus = null
  const call = async (method, args) => {
    calls.push([method, args])
    if (method === 'status') {
      const current = typeof status === 'function' ? status() : status
      return previewStatus === null ? current : { ...current, preview: previewStatus }
    }
    if (method === 'preview') {
      if (previewError !== null) throw previewError
      const result = previewResults[Math.min(previewIndex, previewResults.length - 1)]
      previewIndex += 1
      const observationId = Array(16).fill(previewIndex)
      previewStatus = { valid: true, invalidated: false, observationId, planRevision: result.observation?.planRevision ?? null }
      return { ...result, observationId }
    }
    if (method === 'apply') return { status: 'applied', undoRevision: 'undo-1' }
    if (method === 'restore') return { status: 'restored', revision: 'restore-1', undoRevision: 'undo-restore' }
    if (method === 'repairRemote') return { status: 'repaired', headGeneration: 'hg-3' }
    if (method === 'undo') return { status: 'undone' }
    if (method === 'restoreUndo') return { status: 'undone' }
    if (method === 'refollow') return { status: 'refollowed', key: args?.key }
    return undefined
  }
  const controller = plugin.__test.createController({ call })
  return { controller, calls }
}

test('a new preview generation invalidates conflict choices, seed and repair consent', async () => {
  const previewTwo = preview({
    revision: 'rev-2',
    conflicts: [{ key: 'plugin:beta', kind: 'plugin', reason: 'same-item', choices: ['local', 'remote', 'delete'] }],
  })
  previewTwo.observation = { planRevision: 'rev-2', headGeneration: 'hg-2', confirmationTag: 'tag-2' }
  const { controller, calls } = harness({ previewResults: [preview(), previewTwo] })
  await controller.load()
  controller.selectConflict('plugin:beta', 'delete')
  controller.setSeed(true)
  controller.setRepairConfirmed(true)

  await controller.preview()
  const snapshot = controller.getSnapshot()
  assert.deepEqual(snapshot.conflicts, {}, 'old conflict choices must not survive a new revision')
  assert.equal(snapshot.seed, false, 'old seed confirmation must not survive a new revision')
  assert.equal(snapshot.repairConfirmed, false, 'old repair consent must not survive a new generation')

  calls.length = 0
  await controller.apply()
  assert.equal(calls.some(([method]) => method === 'apply'), false, 'an unresolved new conflict must not be applied with stale choices')
  assert.equal(controller.getSnapshot().notice.kind, 'error')
})

test('repair consent is bound to the exact invalid head and invalidated by a new one', async () => {
  const first = baseStatus()
  const second = baseStatus({
    sync: {
      ...first.sync,
      remote: { valid: false, headGeneration: 'hg-2', confirmationTag: 'tag-2', invalid: { reason: 'schema-invalid', confirmationTag: 'tag-2' } },
    },
  })
  let current = first
  const { controller, calls } = harness({ status: () => current })
  await controller.load()
  controller.setRepairConfirmed(true)

  current = second
  await controller.refreshStatus()
  assert.equal(controller.getSnapshot().repairConfirmed, false, 'new invalid head must require fresh consent')

  calls.length = 0
  await controller.repair()
  assert.equal(calls.some(([method]) => method === 'repairRemote'), false, 'repair must not run on stale consent')
})

test('restore requires a preview observation, not a status-level tag', async () => {
  const status = baseStatus({
    sync: { ...baseStatus().sync, remote: { valid: true, headGeneration: 'hg-1', confirmationTag: 'tag-1' } },
  })
  const { controller, calls } = harness({ status, previewError: new Error('coordinator unavailable') })
  await controller.load()
  calls.length = 0
  await controller.restore()
  assert.equal(calls.some(([method]) => method === 'restore'), false, 'restore must not accept a status-only generation')
})

test('a changed vault identifier invalidates destructive consent even when base/user/revision repeat', async () => {
  const first = baseStatus()
  const second = baseStatus({ secrets: { ...first.secrets, webdav: { ...first.secrets.webdav, vaultId: 'team-alpha', namespace: 'dshsync/v1/team-alpha/' } } })
  let current = first
  const { controller, calls } = harness({ status: () => current })
  await controller.load()
  controller.selectConflict('plugin:beta', 'remote')
  controller.setSeed(true)
  current = second
  await controller.refreshStatus()
  assert.deepEqual(controller.getSnapshot().conflicts, {}, 'a vault change invalidates choices')
  calls.length = 0
  await controller.apply()
  assert.equal(calls.some(([method]) => method === 'apply'), false)
})
test('a changed connection invalidates destructive consent even when the plan revision repeats', async () => {
  const first = baseStatus()
  const second = baseStatus({
    secrets: { ...first.secrets, webdav: { configured: true, baseUrl: 'https://other.example.test/dav', username: 'alice' } },
    sync: { ...first.sync, deviceId: 'device-B' },
  })
  let current = first
  const { controller, calls } = harness({ status: () => current })
  await controller.load()
  controller.selectConflict('plugin:beta', 'remote')
  controller.setSeed(true)

  current = second
  await controller.refreshStatus()
  assert.deepEqual(controller.getSnapshot().conflicts, {}, 'connection/device change invalidates choices')
  assert.equal(controller.getSnapshot().seed, false)

  calls.length = 0
  await controller.apply()
  assert.equal(calls.some(([method]) => method === 'apply'), false, 'apply must require a preview for the new connection')
})
