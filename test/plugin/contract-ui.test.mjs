import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { createWebDavTransport, createVaultStore, createPeerRegistry } from '../../src/vault/index.mjs'
import { createSyncEngine } from '../../src/sync/engine.mjs'
import { createSyncCoordinator } from '../../src/sync/index.mjs'
import { publicationInspector } from '../../src/sync/defaults.mjs'
import { createInitialState, createMemoryStateStore } from '../../src/sync/state.mjs'
import { createSettingsPort } from '../../src/plugin/index.mjs'
import { setupWorld, DEVICE_A, DEVICE_B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT } from '../sync/helpers/world.mjs'
import { fileItem } from '../sync/helpers/items.mjs'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createDesktopFacts, createMemoryCredentials, tempDir } from './helpers.mjs'

const registered = []
const serviceDirs = []
after(async () => { await Promise.all(serviceDirs.map(dir => rm(dir, { recursive: true, force: true }))) })
globalThis.window = { __ModuleLoader__: { load(definition) { registered.push(definition) } } }
await import('../../src/client/client.js?test=contract')

function fakeReact() {
  const createElement = (type, props, ...children) => {
    const merged = { ...(props ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children }
    if (typeof type === 'function') return type(merged)
    return { type, props: merged }
  }
  return {
    createElement,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: effect => { effect() },
    useMemo: factory => factory(),
    useRef: value => ({ current: value }),
    useId: () => 'contract-id',
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
}

function fakePrimitives() {
  const component = name => props => ({ type: name, props })
  return {
    Button: component('Button'),
    Input: component('Input'),
    Switch: component('Switch'),
    SegmentedControl: component('SegmentedControl'),
    Tag: component('Tag'),
    StateDot: component('StateDot'),
  }
}

function loadPlugin() {
  const definition = registered[0]
  const primitives = fakePrimitives()
  return definition.factory(name => {
    if (name === 'react') return fakeReact()
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${name}`)
  })
}

function collect(tree) {
  const nodes = []
  const walk = node => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node === 'object' && node.props) { nodes.push(node); walk(node.props.children) }
  }
  walk(tree)
  return nodes
}

function coordinatorStatus(overrides = {}) {
  return {
    vaultId: 'vault-1', deviceId: 'device-local', connected: true, mode: 'follow-server',
    version: { local: '0.2.2-rc.5', remote: null, comparison: null, equal: false, lowerDevice: null },
    remote: { valid: true, headGeneration: 'hg-1' },
    transaction: { state: 'confirmed', reason: null, restartRequired: false },
    lastResult: null, undoAvailable: false, undoRevision: null, restoreAvailable: false, restoreRevision: null,
    follow: { enabled: true, intervalMinutes: 3 },
    ...overrides,
  }
}

function makeCoordinator() {
  const state = {
    calls: [],
    status: coordinatorStatus(),
    preview: {
      status: 'ready',
      plan: { status: 'ready', mode: 'follow-server', revision: 'rev-adopt', firstJoin: true, firstJoinAuthority: 'server', items: [{ key: 'file:AGENTS.md', kind: 'instruction', action: 'pull' }], conflicts: [], summary: { total: 1, push: 0 }, digests: { base: null, local: 'l', remote: 'r' } },
      observation: { planRevision: 'rev-adopt', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
      confirmation: { required: true, kind: 'first-join-server-authority', firstJoin: true, firstPullConfirmationRequired: true, requiredInput: 'confirmFirstPull', headGeneration: 'hg-1', tag: 'tag-1' },
    },
    apply: { status: 'applied', transaction: null, undoRevision: 'undo-1', planRevision: 'rev-adopt', changed: { applied: 1 }, replacement: { local: 0, remote: 0 } },
    restore: { status: 'restored', revision: 'server-head-2', restoreRevision: 'local-restore-receipt', undoRevision: 'undo-restore', replacement: { local: 1, remote: 0 } },
    restoreUndo: { status: 'undone' },
    recover: { status: 'applied', code: 'local-verified-applied', undoRevision: 'undo-recovered' },
    repairRemote: { status: 'repaired', quarantineId: 'q-1', headGeneration: 'hg-new' },
  }
  const coordinator = {
    state,
    async status() { state.calls.push(['status']); return state.status },
    async preview(input) { state.calls.push(['preview', input]); return state.preview },
    async apply(input) {
      state.calls.push(['apply', input])
      const result = state.apply
      if (result.status === 'applied') {
        const undoRevision = typeof result.undoRevision === 'string' ? result.undoRevision : null
        state.status = { ...state.status, undoAvailable: undoRevision !== null, undoRevision, lastResult: { status: 'applied', undoRevision } }
      }
      return result
    },
    async restore(input) {
      state.calls.push(['restore', input])
      const result = state.restore
      if (result.status === 'restored') {
        state.status = { ...state.status, restoreAvailable: true, restoreRevision: result.restoreRevision ?? result.undoRevision }
      }
      return result
    },
    async restoreUndo(input) {
      state.calls.push(['restoreUndo', input])
      const result = state.restoreUndo
      if (result.status === 'undone') state.status = { ...state.status, restoreAvailable: false, restoreRevision: null }
      return result
    },
    async undo(input) {
      state.calls.push(['undo', input])
      state.status = { ...state.status, undoAvailable: false, undoRevision: null, lastResult: { status: 'undone' } }
      return { status: 'undone' }
    },
    async recover() { state.calls.push(['recover']); return state.recover },
    async repairRemote(input) { state.calls.push(['repairRemote', input]); return state.repairRemote },
    async updateSettings(input) { state.calls.push(['updateSettings', input]); return input },
    async automaticTick() { state.calls.push(['automaticTick']); return state.tick ?? { status: 'noop' } },
    async connect(input) {
      state.calls.push(['connect', input])
      const result = { status: 'connected', ...(state.connectResult ?? {}), deviceId: 'device-local', vaultId: state.connectResult?.vaultId ?? 'vault-1' }
      if (result.status !== 'connected') {
        state.status = { ...state.status, connected: false }
      } else if (state.status.vaultId !== result.vaultId) {
        state.status = coordinatorStatus({ vaultId: result.vaultId, deviceId: result.deviceId })
      } else {
        state.status = { ...state.status, connected: true, deviceId: result.deviceId }
      }
      return result
    },
    async follow(input) { state.calls.push(['follow', input]); return input },
    async devices() { state.calls.push(['devices']); return state.status.devices },
  }
  return coordinator
}

async function makeService(coordinator, options = {}) {
  const dir = await tempDir()
  serviceDirs.push(dir)
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: options.credentials ?? createMemoryCredentials() })
  const ctx = { invocation: { peer: { principal: { kind: 'owner' } } }, get: () => undefined, logger: options.logger ?? { info() {}, warn() {}, error() {} } }
  const service = new DshSyncService(ctx, {
    settings, secrets, desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
    ...(options.vaultModule === undefined ? {} : { vaultModule: options.vaultModule }),
  })
  return { service, settings, dir, secrets }
}

const NO_INPUT = new Set(['status', 'devices', 'forgetPassphrase', 'forgetWebDav', 'clearLastResult', 'recover'])

function makeController(service) {
  const controller = loadPlugin().__test.createController({
    call: async (method, args) => (NO_INPUT.has(method) ? service[method]() : service[method](args)),
  })
  return controller
}

function makeRegisteredSlot(service, options = {}) {
  let registration
  let dictionary = {}
  const outbound = []
  const t = key => dictionary[key] ?? key
  const plugin = loadPlugin()
  plugin.apply({
    connection: { rpc: { async call(_path, route, payload) {
      const method = route.replace(/^dshSync\//u, '')
      let response
      try {
        const input = payload?.args?.input
        await options.beforeRpc?.(method, input)
        const value = input === undefined ? await service[method]() : await service[method](input)
        await options.afterRpc?.(method, input, value)
        response = { ok: true, value: options.mapResponse?.(method, value) ?? value }
      } catch (error) {
        response = { ok: false, error: { code: error.code, message: error.message, details: error.details } }
      }
      outbound.push({ method, response })
      return response
    } } },
    locale: { bind: () => t, register(_name, dictionaries) { dictionary = dictionaries.en } },
    effect(factory) { factory() },
    slots: {
      inject(name, factory) { assert.equal(name, 'settings.plugins.tab'); factory() },
      register(options, Page) { registration = { options, Page } },
    },
  })
  assert.equal(registration.options.id, 'dshsync')
  const controller = registration.options.inject().controller
  const nodes = () => collect(registration.Page({ t, controller }))
  return { controller, nodes, outbound, t }
}

function nativeInput(slot, key, value) {
  const input = slot.nodes().find(node => node.type === 'Input' && node.props['aria-label'] === slot.t(key))
  assert.ok(input, `registered slot has ${key} input`)
  input.props.onChange({ target: { value } })
}

async function nativeClick(slot, key) {
  const button = slot.nodes().find(node => node.type === 'Button' && node.props.children === slot.t(key))
  assert.ok(button, `registered slot has ${key} button`)
  return await nativeClickNode(slot, button, key)
}

async function nativeClickNode(slot, button, label = 'button') {
  assert.notEqual(button.props.disabled, true, `${label} is enabled`)
  await new Promise((resolve, reject) => {
    let busy = false
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`${label} did not finish`)) }, 5000)
    const unsubscribe = slot.controller.subscribe(() => {
      const active = slot.controller.getSnapshot().busy
      if (active !== null) busy = true
      else if (busy) { clearTimeout(timer); unsubscribe(); resolve() }
    })
    button.props.onClick()
  })
}

test('the native page confirms existing-server adoption through the real projection', async () => {
  const coordinator = makeCoordinator()
  const { service, settings } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  const preview = controller.getSnapshot().preview
  assert.equal(preview.confirmation.firstPullConfirmationRequired, true, 'projection keeps the typed adoption field')
  assert.equal(preview.confirmation.requiredInput, 'confirmFirstPull')

  const { Page } = loadPlugin().__test
  const tree = Page({ t: key => key, controller })
  const nodes = collect(tree)
  const adoption = nodes.find(node => node.type === 'Button' && node.props.children === 'firstAdoption')
  assert.ok(adoption)
  assert.equal(nodes.some(node => node.type === 'Button' && node.props.children === 'seed'), false)
  assert.equal(coordinator.state.calls.some(([method]) => method === 'apply'), false)
  await nativeClickNode({ controller }, adoption, 'firstAdoption')
  const apply = coordinator.state.calls.find(([method]) => method === 'apply')
  assert.equal(apply[1].confirmFirstPull, true)
  assert.equal(apply[1].seed, false)
  const lastResult = controller.getSnapshot().data.lastResult
  assert.equal(lastResult.status, 'applied')
  assert.equal(settings.get().lastResult.status, 'applied', 'a coordinator success with transaction:null is persisted')
  assert.equal(settings.get().lastResult.transaction, undefined, 'the optional null transaction is normalized away, not rejected')
})

test('category rejoin uses the same explicit first-pull confirmation and label', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.preview = {
    status: 'ready',
    plan: { status: 'ready', mode: 'follow-server', revision: 'rev-rejoin', firstJoin: true, rejoinCategories: ['skill'], items: [{ key: 'skill:example', kind: 'skill', action: 'pull' }], conflicts: [], summary: { total: 1 }, digests: { base: 'b', local: 'l', remote: 'r' } },
    observation: { planRevision: 'rev-rejoin', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
    confirmation: { required: true, reasons: ['category-rejoin'], kind: 'category-rejoin', firstJoin: true, firstPullConfirmationRequired: true, requiredInput: 'confirmFirstPull' },
  }
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  const { Page } = loadPlugin().__test
  const tree = Page({ t: key => key, controller })
  const adoption = collect(tree).find(node => node.type === 'Button' && node.props.children === 'firstAdoption')
  await nativeClickNode({ controller }, adoption, 'firstAdoption')
  const apply = coordinator.state.calls.find(([method]) => method === 'apply')
  assert.equal(apply[1].confirmFirstPull, true)
})

test('restore undo sends the local receipt and survives a failed restore', async () => {
  const coordinator = makeCoordinator()
  const { service, settings } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()

  await controller.restore()
  const stored = settings.get().lastRestore
  assert.equal(stored.revision, 'server-head-2')
  assert.equal(stored.restoreRevision, 'local-restore-receipt')
  assert.equal(stored.undoRevision, 'undo-restore')

  coordinator.state.restore = { status: 'blocked', code: 'restore-rejected', message: 'restore was refused', transaction: null }
  await controller.restore()
  assert.equal(settings.get().lastRestore.restoreRevision, 'local-restore-receipt', 'a failed restore keeps the last successful receipt')

  await controller.restoreUndo()
  const undo = coordinator.state.calls.find(([method]) => method === 'restoreUndo')
  assert.equal(undo[1].restoreRevision, 'local-restore-receipt', 'never the server head revision')
  assert.notEqual(undo[1].restoreRevision, 'server-head-2')
  assert.equal(settings.get().lastRestore, null)
})

test('an owner recovery is explicit, refreshes receipts, and stays available only while pending', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true } })
  const { service, settings } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()

  const { Page } = loadPlugin().__test
  const tree = Page({ t: key => key, controller })
  const recoverButton = collect(tree).find(node => node.type === 'Button' && node.props.children === 'recover')
  assert.ok(recoverButton, 'the recover action is visible for a pending transaction')
  assert.equal(recoverButton.props.disabled, false)

  coordinator.recover = async () => {
    coordinator.state.calls.push(['recover'])
    coordinator.state.status = coordinatorStatus({ transaction: { state: 'confirmed', reason: null, restartRequired: false }, undoAvailable: true, undoRevision: 'undo-recovered', restoreAvailable: true, restoreRevision: 'restore-after-recover' })
    return coordinator.state.recover
  }
  await controller.recover()
  assert.ok(coordinator.state.calls.some(([method]) => method === 'recover'))
  assert.equal(settings.get().undoRevision, 'undo-recovered')
  assert.equal(settings.get().lastRestore.restoreRevision, 'restore-after-recover')
  assert.equal(controller.getSnapshot().data.sync.transaction.state, 'confirmed')
  assert.equal(controller.getSnapshot().notice.kind, 'ok')
})

test('a noop adoption with identical contents is explicitly confirmable', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.preview = {
    status: 'noop',
    plan: { status: 'noop', mode: 'follow-server', revision: 'rev-identical', firstJoin: true, firstJoinAuthority: 'server', items: [], conflicts: [], summary: { total: 0 }, digests: { base: null, local: 'same', remote: 'same' } },
    observation: { planRevision: 'rev-identical', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
    confirmation: { required: true, kind: 'first-join-server-authority', firstJoin: true, firstPullConfirmationRequired: true, requiredInput: 'confirmFirstPull' },
  }
  coordinator.state.apply = { status: 'noop', transaction: null, planRevision: 'rev-identical', changed: null }
  const { service, settings } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  const { Page } = loadPlugin().__test
  const tree = Page({ t: key => key, controller })
  const applyButton = collect(tree).find(node => node.type === 'Button' && node.props.children === 'firstAdoption')
  await nativeClickNode({ controller }, applyButton, 'firstAdoption')
  const apply = coordinator.state.calls.find(([method]) => method === 'apply')
  assert.equal(apply[1].confirmFirstPull, true)
  assert.equal(apply[1].seed, false)
  assert.equal(settings.get().lastResult.status, 'noop')
})

test('an empty follow-wait with a noop plan stays non-actionable', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.preview = {
    status: 'noop',
    plan: { status: 'noop', mode: 'follow-server', revision: 'rev-wait', firstJoin: true, items: [], conflicts: [], summary: { total: 0, push: 0 }, digests: { base: null, local: 'l', remote: null } },
    confirmation: { required: false, kind: 'waiting-for-initial-snapshot', waitingForInitialSnapshot: true, seedRequired: false, firstPullConfirmationRequired: false },
    firstSeed: { code: 'first-seed-requires-bidirectional', serverEmpty: true, configuredMode: 'follow-server', requiredMode: 'bidirectional', modeChangeRequired: true, seedAllowed: false },
  }
  const { service, settings } = await makeService(coordinator)
  await settings.update({ mode: 'follow-server' })
  const controller = makeController(service)
  await controller.load()
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(buttons.some(node => ['apply', 'firstAdoption', 'seed'].includes(node.props.children)), false)
  await controller.apply()
  assert.equal(coordinator.state.calls.some(([method]) => method === 'apply'), false)
})

test('resolving a category conflict returns a second confirmation bound to the resolved choices', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.preview = {
    status: 'conflict',
    plan: { status: 'conflict', mode: 'follow-server', revision: 'rev-conflict', firstJoin: true, items: [{ key: 'file:AGENTS.md', kind: 'instruction', action: 'pull' }, { key: 'file:other.md', kind: 'instruction', action: 'pull' }], conflicts: [{ key: 'file:other.md', kind: 'instruction', reason: 'same-item' }], summary: { total: 2, conflicts: 1 }, digests: { base: 'b', local: 'l', remote: 'r' } },
    observation: { planRevision: 'rev-conflict', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
    confirmation: { required: false, kind: 'first-join-unresolved', firstJoin: true, firstPullConfirmationRequired: false },
    localOnly: [],
  }
  const resolvedPlan = { status: 'ready', mode: 'follow-server', revision: 'rev-resolved', firstJoin: true, items: [{ key: 'file:AGENTS.md', kind: 'instruction', action: 'pull' }], conflicts: [], resolved: [{ key: 'file:other.md', choice: 'remote' }], summary: { total: 1 }, digests: { base: 'b', local: 'l', remote: 'r' } }
  const blockedResult = {
    status: 'blocked',
    code: 'confirmation-required',
    message: 'category rejoin needs confirmation',
    plan: resolvedPlan,
    planRevision: 'rev-resolved',
    observation: { planRevision: 'rev-conflict', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
    confirmation: { required: true, kind: 'category-rejoin', firstJoin: true, firstPullConfirmationRequired: true, requiredInput: 'confirmFirstPull' },
    localOnly: [],
  }
  let applyCount = 0
  coordinator.apply = async input => {
    coordinator.state.calls.push(['apply', input])
    if (input.revision !== 'rev-conflict') {
      return { status: 'stale-preview', operation: 'apply', code: 'revision-mismatch' }
    }
    applyCount += 1
    if (applyCount === 1) return blockedResult
    return { status: 'applied', transaction: null, planRevision: 'rev-resolved', changed: { applied: 1 }, replacement: { local: 1, remote: 0 } }
  }
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  controller.selectConflict('file:other.md', 'remote')
  await controller.apply()
  const preview = controller.getSnapshot().preview
  assert.equal(preview.confirmation.firstPullConfirmationRequired, true, 'the resolved confirmation replaces the unresolved preview')
  assert.equal(preview.plan.status, 'ready')
  assert.equal(controller.getSnapshot().resolvedChoices.length, 1)
  await controller.apply({ firstUse: 'confirmFirstPull' })
  const second = coordinator.state.calls.filter(([method]) => method === 'apply').at(-1)
  assert.equal(second[1].revision, 'rev-conflict', 'the coordinator boundary stays the original observation revision')
  assert.notEqual(second[1].revision, 'rev-resolved', 'the resolved display plan revision is never sent')
  assert.equal(second[1].confirmFirstPull, true)
  assert.deepEqual(second[1].choices, [{ key: 'file:other.md', choice: 'remote' }])
})

test('consecutive restores send the newest local receipt, not the previous status', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  coordinator.state.restore = { status: 'restored', revision: 'server-head-1', restoreRevision: 'receipt-1', undoRevision: 'undo-r1', replacement: { local: 1 } }
  coordinator.state.status = { ...coordinatorStatus(), restoreAvailable: true, restoreRevision: 'receipt-1' }
  await controller.restore()
  assert.equal(controller.getSnapshot().data.sync.restoreRevision, 'receipt-1')
  await controller.preview({ silent: false })
  coordinator.state.restore = { status: 'restored', revision: 'server-head-2', restoreRevision: 'receipt-2', undoRevision: 'undo-r2', replacement: { local: 1 } }
  coordinator.state.status = { ...coordinatorStatus(), restoreAvailable: true, restoreRevision: 'receipt-2' }
  await controller.restore()
  assert.equal(controller.getSnapshot().data.sync.restoreRevision, 'receipt-2')
  await controller.restoreUndo()
  assert.deepEqual(coordinator.state.calls.filter(([method]) => method === 'restoreUndo').at(-1), ['restoreUndo', { restoreRevision: 'receipt-2' }])
})

test('verified recovery clears consumed receipts and does not resurrect fallbacks', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({
    transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true },
    undoRevision: 'undo-stale', undoAvailable: true, restoreAvailable: true, restoreRevision: 'restore-stale',
  })
  coordinator.state.recover = { status: 'applied', code: 'local-verified-applied', changed: null }
  coordinator.recover = async () => {
    coordinator.state.calls.push(['recover'])
    coordinator.state.status = coordinatorStatus({ undoRevision: null, undoAvailable: false, restoreAvailable: false, restoreRevision: null, transaction: { state: 'confirmed', reason: null, restartRequired: false } })
    return coordinator.state.recover
  }
  const { service, settings } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.recover()
  assert.equal(settings.get().undoRevision, null, 'a consumed undo receipt is cleared')
  assert.equal(settings.get().lastRestore, null, 'a consumed restore receipt is cleared')
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.data.sync.restoreAvailable, false)
  const undo = snapshot.data?.undoRevision ?? snapshot.data?.sync?.undoRevision ?? snapshot.data?.lastResult?.undoRevision
  assert.equal(undo == null, true)
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(buttons.find(node => node.props.children === 'undo').props.disabled, true)
  assert.equal(buttons.find(node => node.props.children === 'restoreUndo').props.disabled, true)
  assert.equal(settings.get().lastResult.status, 'applied', 'changed:null does not discard the recovery result')
})

test('first Apply exposes ordinary undo immediately even when old status said unavailable', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoAvailable: false, undoRevision: null })
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  coordinator.state.apply = { status: 'applied', transaction: null, undoRevision: 'undo-first', changed: { applied: 1 }, replacement: { local: 1, remote: 0 } }
  await controller.apply({ firstUse: 'confirmFirstPull' })
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.data.undoRevision, 'undo-first')
  assert.equal(snapshot.data.sync.undoAvailable, true, 'the fresh ordinary receipt is authoritative')
  const { Page } = loadPlugin().__test
  const undoButton = collect(Page({ t: key => key, controller })).find(node => node.type === 'Button' && node.props.children === 'undo')
  assert.equal(undoButton.props.disabled, false)
  await controller.undo()
  assert.deepEqual(coordinator.state.calls.filter(([method]) => method === 'undo').at(-1), ['undo', { revision: 'undo-first' }])
})

test('restore keeps the ordinary undo receipt independent from the restore receipt', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoAvailable: true, undoRevision: 'undo-prior' })
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  coordinator.state.restore = { status: 'restored', revision: 'server-head-restore', restoreRevision: 'receipt-restore', undoRevision: 'receipt-restore', replacement: { local: 1 } }
  coordinator.state.status = coordinatorStatus({ undoAvailable: true, undoRevision: 'undo-prior', restoreAvailable: true, restoreRevision: 'receipt-restore' })
  await controller.restore()
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.data.sync.undoRevision, 'undo-prior', 'restore must not overwrite the ordinary undo receipt')
  assert.equal(snapshot.data.sync.restoreRevision, 'receipt-restore')
  assert.notEqual(snapshot.data.undoRevision, 'receipt-restore')
  await controller.undo()
  assert.deepEqual(coordinator.state.calls.filter(([method]) => method === 'undo').at(-1), ['undo', { revision: 'undo-prior' }])
  await controller.restoreUndo()
  assert.deepEqual(coordinator.state.calls.filter(([method]) => method === 'restoreUndo').at(-1), ['restoreUndo', { restoreRevision: 'receipt-restore' }])
})

test('a writing automatic tick invalidates the open page preview and allows a fresh unbound Preview', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  coordinator.state.tick = { status: 'applied', transaction: null, changed: { local: 1, remote: 0 } }
  await service.pollScheduled()
  await controller.refreshStatus()
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.preview, null, 'refresh consumes the authoritative invalidation')
  assert.equal(snapshot.consentKey, null)
  assert.deepEqual(snapshot.conflicts, {})
  const { Page } = loadPlugin().__test
  const applyButton = collect(Page({ t: key => key, controller })).find(node => node.type === 'Button' && node.props.children === 'apply')
  assert.equal(applyButton.props.disabled, true)
  await controller.preview({ silent: false })
  const lastPreview = coordinator.state.calls.filter(([method]) => method === 'preview').at(-1)
  assert.equal(Object.hasOwn(lastPreview[1], 'planRevision'), false, 'a fresh preview after invalidation is unbound')
  assert.equal(Object.hasOwn(lastPreview[1], 'expectedHeadGeneration'), false)
})

test('expired first-import consent loads new impact and requires a new click', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  const old = slot.controller.getSnapshot().preview
  service.invalidatePreview()
  coordinator.state.preview = {
    ...coordinator.state.preview,
    plan: { ...old.plan, revision: 'rev-new-impact', summary: { overwritesLocal: 3, deleteLocal: 2 } },
    observation: { ...old.observation, planRevision: 'rev-new-impact' },
  }
  await nativeClick(slot, 'firstAdoption')
  assert.equal(coordinator.state.calls.some(([method]) => method === 'apply'), false, 'expired authorization never reaches M6')
  assert.notDeepEqual(slot.controller.getSnapshot().preview.observationId, old.observationId)
  assert.ok(slot.nodes().some(node => node.props.children === 'Replace 1, remove 2 within the selected scope.'))
  assert.equal(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('apply')), false)
  await nativeClick(slot, 'firstAdoption')
  assert.equal(coordinator.state.calls.find(([method]) => method === 'apply')[1].revision, 'rev-new-impact')
})

test('saving a different binding disarms both action receipts immediately', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoRevision: 'undo-current', undoAvailable: true, restoreAvailable: true, restoreRevision: 'restore-current' })
  const { service, settings, secrets } = await makeService(coordinator)
  await secrets.savePassphrase({ passphrase: 'synthetic test seal phrase' })
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'alice', password: 'dav-draft-u2jv70' })
  await settings.recordLastRestore({ status: 'restored', restoreRevision: 'restore-current' })
  const controller = makeController(service)
  await controller.load()
  controller.setDraft('baseUrl', 'https://dav-new.example.test/dav')
  controller.setDraft('username', 'alice-new')
  controller.setDraft('password', 'dav-secret-value')
  await controller.saveConnection()
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.data.undoRevision, null, 'binding edit clears ordinary undo before a separate refresh')
  assert.equal(snapshot.data.sync.undoAvailable, false)
  assert.equal(snapshot.data.lastRestore, null, 'binding edit clears restore undo before a separate refresh')
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(buttons.find(node => node.props.children === 'undo').props.disabled, true)
  assert.equal(buttons.find(node => node.props.children === 'restoreUndo').props.disabled, true)

  coordinator.state.connectResult = { vaultId: 'vault-2' }
  await controller.connect()
  assert.equal(controller.getSnapshot().data.undoRevision, null)
  assert.equal(controller.getSnapshot().data.sync.undoAvailable, false)
  assert.equal(controller.getSnapshot().data.lastRestore, null)
})

test('a fresh reload never lets historical lastResult re-enable a cleared undo', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({
    undoRevision: null, undoAvailable: false, restoreAvailable: false, restoreRevision: null,
    lastResult: { at: '2026-11-28T00:00:00.000Z', status: 'applied', undoRevision: 'undo-historical' },
  })
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  const { Page } = loadPlugin().__test
  const undoButton = collect(Page({ t: key => key, controller })).find(node => node.type === 'Button' && node.props.children === 'undo')
  assert.equal(undoButton.props.disabled, true)
  await controller.undo()
  assert.equal(coordinator.state.calls.some(([method]) => method === 'undo'), false, 'old history is not an action handle')
})

test('turning Follow off or consuming an observation disarms the old page view on refresh', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  await service.follow({ enabled: false, intervalMinutes: 3 })
  await controller.refreshStatus()
  const { Page } = loadPlugin().__test
  const applyButton = collect(Page({ t: key => key, controller })).find(node => node.type === 'Button' && node.props.children === 'apply')
  assert.equal(controller.getSnapshot().preview, null)
  assert.equal(applyButton.props.disabled, true)
})

test('a successful Restore consumes the preview; a stale Restore clears it for an unbound Preview', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  coordinator.state.restore = { status: 'restored', revision: 'server-head-r', restoreRevision: 'receipt-r', undoRevision: 'receipt-r', replacement: { local: 1 } }
  await controller.restore()
  assert.equal(controller.getSnapshot().preview, null, 'Restore consumes the observation and refresh surfaces valid:false')
  assert.equal(controller.getSnapshot().data.sync.restoreAvailable, true)
  await controller.preview({ silent: false })
  coordinator.state.restore = { status: 'stale-preview', code: 'preview-missing' }
  await controller.restore()
  assert.equal(controller.getSnapshot().preview, null, 'stale Restore clears the stale view')
  await controller.preview({ silent: false })
  const lastPreview = coordinator.state.calls.filter(([method]) => method === 'preview').at(-1)
  assert.equal(Object.hasOwn(lastPreview[1], 'planRevision'), false, 'the retry Preview is unbound')
  assert.equal(Object.hasOwn(lastPreview[1], 'expectedHeadGeneration'), false)
})

test('same-binding Connect retains both independent receipts and switching the space clears them', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoRevision: 'undo-current', undoAvailable: true, restoreAvailable: true, restoreRevision: 'restore-current' })
  const { service, settings, secrets } = await makeService(coordinator)
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'owner', password: 'synthetic webdav password' })
  await secrets.savePassphrase({ passphrase: 'synthetic test seal phrase' })
  await settings.recordLastRestore({ status: 'restored', restoreRevision: 'restore-current' })
  const controller = makeController(service)
  await controller.load()
  await controller.connect()
  assert.deepEqual(coordinator.state.calls.find(([method]) => method === 'connect'), ['connect', {}])
  assert.equal(coordinator.state.calls.some(([method]) => method === 'apply'), false)
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(controller.getSnapshot().data.sync.undoRevision, 'undo-current')
  assert.equal(controller.getSnapshot().data.sync.restoreRevision, 'restore-current')
  assert.equal(buttons.find(node => node.props.children === 'undo').props.disabled, false)
  assert.equal(buttons.find(node => node.props.children === 'restoreUndo').props.disabled, false)

  coordinator.state.connectResult = { vaultId: 'vault-2' }
  await controller.connect()
  assert.equal(controller.getSnapshot().data.sync.undoAvailable, false)
  assert.equal(controller.getSnapshot().data.sync.restoreAvailable, false)
  assert.equal(controller.getSnapshot().data.lastRestore, null)
})

test('the Follow action immediately disarms the current preview without a separate Refresh', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  await controller.setFollow(false)
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(controller.getSnapshot().preview, null, 'Follow discards the observation immediately')
  assert.equal(buttons.find(node => node.props.children === 'apply').props.disabled, true)
  assert.equal(buttons.find(node => node.props.children === 'restore').props.disabled, true)
  await controller.preview({ silent: false })
  const lastPreview = coordinator.state.calls.filter(([method]) => method === 'preview').at(-1)
  assert.equal(Object.hasOwn(lastPreview[1], 'planRevision'), false, 'the next Preview is unbound')
  assert.equal(Object.hasOwn(lastPreview[1], 'expectedHeadGeneration'), false)
})

test('noop and stale Restore outcomes consume the observation and disarm the page', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  coordinator.state.restore = { status: 'noop', transaction: null, replacement: { local: 0, remote: 0 } }
  await controller.restore()
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(controller.getSnapshot().preview, null, 'a noop Restore still consumes the observation')
  assert.equal(buttons.find(node => node.props.children === 'restore').props.disabled, true)

  await controller.preview({ silent: false })
  coordinator.state.restore = { status: 'stale-preview' }
  await controller.restore()
  assert.equal((await service.status()).preview.valid, false, 'a returned stale Restore invalidates the Host observation')
  assert.equal(controller.getSnapshot().preview, null)

  await controller.preview({ silent: false })
  service.restore = async () => { const error = new Error('stale'); error.code = 'dshsync/stale-preview'; throw error }
  await controller.restore()
  assert.equal(controller.getSnapshot().preview, null, 'a thrown ordinary stale Restore clears the view')
  await controller.preview({ silent: false })
  const lastPreview = coordinator.state.calls.filter(([method]) => method === 'preview').at(-1)
  assert.equal(Object.hasOwn(lastPreview[1], 'planRevision'), false)
  assert.equal(Object.hasOwn(lastPreview[1], 'expectedHeadGeneration'), false)
})

test('a pending Apply disarms the preview but preserves the recovery transaction', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  coordinator.state.apply = { status: 'pending', code: 'restart-pending', transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true } }
  coordinator.state.status = coordinatorStatus({ transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true } })
  await controller.apply({ firstUse: 'confirmFirstPull' })
  await controller.refreshStatus()
  assert.equal(controller.getSnapshot().preview, null)
  assert.equal(controller.getSnapshot().data.transaction.state, 'pending')
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(buttons.find(node => node.props.children === 'apply').props.disabled, true)
  assert.equal(buttons.find(node => node.props.children === 'recover').props.disabled, false)
})

test('a consuming Repair disarms the preview after quarantine', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ remote: { valid: false, headGeneration: 'hg-bad', confirmationTag: 'tag-bad', invalid: { reason: 'schema-invalid' } } })
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  controller.setRepairConfirmed(true)
  coordinator.state.repairRemote = { status: 'repaired', quarantineId: 'q-1', headGeneration: 'hg-new' }
  await controller.repair()
  await controller.refreshStatus()
  assert.equal((await service.status()).preview.valid, false, 'Repair consumes the Host observation')
  assert.equal(controller.getSnapshot().preview, null)
  const { Page } = loadPlugin().__test
  const restore = collect(Page({ t: key => key, controller })).find(node => node.type === 'Button' && node.props.children === 'restore')
  assert.equal(restore.props.disabled, true)
})

test('a blocked connection clears the old observation and keeps the refusal notice', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.connectResult = { status: 'blocked', code: 'connection-unavailable' }
  const { service, secrets } = await makeService(coordinator)
  await secrets.saveWebDav({ baseUrl: 'https://dav.example.test/dav', username: 'owner', password: 'synthetic webdav password' })
  await secrets.savePassphrase({ passphrase: 'synthetic test seal phrase' })
  const controller = makeController(service)
  await controller.load()
  await controller.connect()
  assert.equal(controller.getSnapshot().preview, null)
  assert.equal(controller.getSnapshot().data.sync.connected, false)
  assert.equal(controller.getSnapshot().notice.kind, 'error')
  assert.match(controller.getSnapshot().notice.message, /connection-unavailable/)
})

test('saving or forgetting the passphrase immediately disarms the plan and consent', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  controller.setDraft('passphrase', 'pass-draft-w8lq3m')
  await controller.savePassphrase()
  assert.equal(controller.getSnapshot().preview, null)
  assert.equal(controller.getSnapshot().consentKey, null)

  await controller.preview({ silent: false })
  await controller.forgetPassphrase()
  assert.equal(controller.getSnapshot().preview, null)
  assert.equal(controller.getSnapshot().consentKey, null)
  assert.equal((await service.status()).preview.valid, false)
})

test('the owner projects first-import progress to the registered Desktop page', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status.syncProgress = { phase: 'first-import', remoteRevision: 'remote-r1', appliedRevision: null }
  const { service } = await makeService(coordinator)
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  assert.ok(slot.nodes().some(node => node.props.children === 'First import pending'))
  assert.ok(slot.nodes().some(node => node.props.children === 'Server remote-r1 · Applied on this device unknown'))
})

test('archive version compatibility is shown using the local and archive versions alone', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ version: { local: '0.2.2-rc.4', remote: '0.2.2-rc.5', equal: false } })
  const { service } = await makeService(coordinator)
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  assert.ok(slot.nodes().some(node => typeof node.props.children === 'string'
    && node.props.children.includes('DSH version (0.2.2-rc.4)') && node.props.children.includes('archive version (0.2.2-rc.5)')))
})

test('a saved connection offers a prompt for its missing seal passphrase', async () => {
  const coordinator = makeCoordinator()
  const { service, secrets } = await makeService(coordinator)
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', collection: 'dsh备份', username: 'alice', password: 'dav-password-value' })
  const controller = makeController(service)
  await controller.load()
  const { Page } = loadPlugin().__test
  const nodes = collect(Page({ t: key => key, controller }))
  const hints = nodes.filter(node => node.type === 'p' && node.props.children === 'connectionNextSteps')
  assert.equal(hints.length, 1, 'the page says a saved connection is not a working sync yet')
  assert.equal(await secrets.describe().then(value => value.passphrase.configured), false)
})

test('saving the missing passphrase enables Connect without publishing or importing', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', collection: 'dsh备份', username: 'alice', password: 'dav-password-value' })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  const connect = () => slot.nodes().find(node => node.type === 'Button' && node.props.children === slot.t('connectSync'))
  assert.equal(connect().props.disabled, true)
  nativeInput(slot, 'passphrase', 'seal-passphrase-value')
  await nativeClick(slot, 'savePassphrase')
  assert.equal(connect().props.disabled, false)
  assert.equal(coordinator.state.calls.some(([method]) => method === 'connect'), false)
  await nativeClick(slot, 'connectSync')
  assert.deepEqual(coordinator.state.calls.find(([method]) => method === 'connect'), ['connect', {}])
  assert.equal(coordinator.state.calls.some(([method]) => method === 'apply'), false)
  assert.ok(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('firstAdoption')))
})


test('a failed folder creation reconciles the committed connection without Refresh', async (t) => {
  const requests = []
  const dav = createServer((req, res) => { requests.push({ method: req.method, url: req.url }); res.writeHead(403); res.end() })
  await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => dav.close(resolve)))
  const origin = `http://127.0.0.1:${dav.address().port}`
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoAvailable: true, undoRevision: 'old-undo', restoreAvailable: true, restoreRevision: 'old-restore' })
  const { service, settings } = await makeService(coordinator, { vaultModule: { available: true, module: { createWebDavTransport } } })
  await service.saveWebDav({ baseUrl: 'https://old.example.test/old-folder', username: 'owner', password: 'old-fixture-password' })
  await settings.setUndoRevision('old-undo')
  await settings.recordLastRestore({ status: 'restored', revision: 'old-revision', restoreRevision: 'old-restore' })
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  assert.ok(controller.getSnapshot().preview)
  assert.equal(controller.getSnapshot().data.sync.undoAvailable, true)
  controller.setDraft('baseUrl', `${origin}/owned`)
  controller.setDraft('collection', 'new-folder')
  controller.setDraft('username', 'owner')
  controller.setDraft('password', 'new-fixture-password')

  await controller.connectAndProvision()

  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.data.secrets.webdav.baseUrl, `${origin}/owned/new-folder`)
  assert.equal((await service.status()).secrets.webdav.baseUrl, `${origin}/owned/new-folder`)
  assert.equal(snapshot.drafts.password, '')
  assert.equal(snapshot.preview, null)
  assert.equal(snapshot.consentKey, null)
  assert.equal(snapshot.data.undoRevision, null)
  assert.equal(snapshot.data.undoAvailable, false)
  assert.equal(snapshot.data.lastRestore, null)
  assert.equal(snapshot.data.restoreAvailable, false)
  assert.equal(snapshot.data.settings.undoRevision, null)
  assert.equal(snapshot.data.settings.lastRestore, null)
  assert.equal(snapshot.data.sync.undoAvailable, false)
  assert.equal(snapshot.data.sync.restoreAvailable, false)
  assert.equal(snapshot.notice.kind, 'error')
  assert.match(snapshot.notice.message, /connection.*saved/i)
  assert.match(snapshot.notice.message, /folder|collection/i)
  assert.equal(snapshot.notice.message.includes('new-fixture-password'), false)
  assert.deepEqual(requests, [{ method: 'MKCOL', url: '/owned/new-folder' }])
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(buttons.find(node => node.props.children === 'apply').props.disabled, true)
  assert.equal(buttons.find(node => node.props.children === 'restore').props.disabled, true)
})


test('the page, LAN approval, credential binding and provisioning share one canonical destination', async () => {
  const lower = 'http://192.168.1.10:8080/Owned/dsh%e5%a4%87%e4%bb%bd'
  const canonical = 'http://192.168.1.10:8080/Owned/dsh%E5%A4%87%E4%BB%BD'
  const paths = []
  const vaultModule = { available: true, module: { createWebDavTransport(options) {
    assert.equal(options.baseUrl, 'http://192.168.1.10:8080/Owned')
    assert.equal(options.allowInsecureHttp, true)
    return {
      origin: 'http://192.168.1.10:8080', basePath: '/Owned/',
      urlFor(path) { return `${options.baseUrl}/${encodeURIComponent(path.slice(1))}` },
      async mkcol(path) { paths.push(['MKCOL', path]); return { status: 201 } },
      async propfind(path, depth) {
        paths.push(['PROPFIND', path, depth])
        return { status: 207, bytes: Buffer.from('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/Owned/dsh%E5%A4%87%E4%BB%BD/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>') }
      },
    }
  } } }
  const coordinator = makeCoordinator()
  const { service, settings, secrets } = await makeService(coordinator, { vaultModule })
  const controller = makeController(service)
  await controller.load()
  controller.setDraft('baseUrl', lower)
  controller.setDraft('collection', 'dsh备份')
  controller.setDraft('username', 'owner')
  controller.setDraft('password', 'fixture-lowcase-password')
  const { Page } = loadPlugin().__test
  assert.ok(JSON.stringify(Page({ t: key => key, controller })).includes(canonical), 'the page displays the canonical destination')
  await controller.approvePlainHttpEndpoint()
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [canonical])
  await controller.connectAndProvision()
  assert.equal(controller.getSnapshot().data.secrets.webdav.baseUrl, canonical)
  assert.equal((await secrets.readWebDav()).baseUrl, canonical)
  assert.equal(controller.getSnapshot().collection.collectionUrl, canonical)
  assert.deepEqual(paths, [['MKCOL', '/dsh备份'], ['PROPFIND', '/dsh备份', '0']])
  assert.equal(controller.getSnapshot().notice.kind, 'ok')
})


test('the native page provisions the exact explicit or full-URL child', async (t) => {
  for (const entry of [
    { name: 'explicit spaced child', path: '/owned', collection: ' Team ', expected: '/owned/%20Team%20' },
    { name: 'full URL spaced child', path: '/owned/Team%20', collection: 'Team ', expected: '/owned/Team%20' },
  ]) {
    await t.test(entry.name, async (subtest) => {
      const requests = []
      const dav = createServer((req, res) => {
        requests.push({ method: req.method, url: req.url, authenticated: typeof req.headers.authorization === 'string' })
        if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return }
        res.writeHead(207, { 'Content-Type': 'application/xml' })
        res.end(`<D:multistatus xmlns:D="DAV:"><D:response><D:href>${entry.expected}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`)
      })
      await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
      subtest.after(() => new Promise(resolve => dav.close(resolve)))
      const origin = `http://127.0.0.1:${dav.address().port}`
      const { service, secrets } = await makeService(makeCoordinator(), { vaultModule: { available: true, module: { createWebDavTransport } } })
      const controller = makeController(service)
      await controller.load()
      controller.setDraft('baseUrl', `${origin}${entry.path}`)
      controller.setDraft('collection', entry.collection)
      controller.setDraft('username', 'owner')
      controller.setDraft('password', 'local-example-value')
      const { Page } = loadPlugin().__test
      const displayed = JSON.stringify(Page({ t: key => key, controller }))
      await controller.connectAndProvision()
      assert.equal(requests[0]?.url, entry.expected)
      assert.ok(displayed.includes(`${origin}${entry.expected}`))
      assert.equal((await secrets.readWebDav()).baseUrl, `${origin}${entry.expected}`)
      assert.equal(controller.getSnapshot().collection.collectionUrl, `${origin}${entry.expected}`)
      assert.deepEqual(requests.map(request => request.method), ['MKCOL', 'PROPFIND'])
      assert.ok(requests.every(request => request.authenticated))
    })
  }
})


test('registered slot previews and applies first-pull consent after either changed connection action', async (t) => {
  for (const action of ['saveConnection', 'connectAndProvision']) {
    await t.test(action, async (subtest) => {
      const dav = createServer((req, res) => {
        if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return }
        res.writeHead(207, { 'Content-Type': 'application/xml' })
        res.end('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/next/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>')
      })
      await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
      subtest.after(() => new Promise(resolve => dav.close(resolve)))
      const origin = `http://127.0.0.1:${dav.address().port}`
      const coordinator = makeCoordinator()
      const { service } = await makeService(coordinator, { vaultModule: { available: true, module: { createWebDavTransport } } })
      await service.saveWebDav({ baseUrl: 'https://old.example.test/previous', username: 'owner', password: 'old-fixture-value' })
      const slot = makeRegisteredSlot(service)
      await slot.controller.load()
      nativeInput(slot, 'baseUrl', `${origin}/owned`)
      nativeInput(slot, 'collection', 'next')
      nativeInput(slot, 'username', 'owner')
      nativeInput(slot, 'password', 'new-fixture-value')
      await nativeClick(slot, action)
      assert.equal(slot.controller.getSnapshot().data.sync.remote, null)
      await nativeClick(slot, 'preview')
      const preview = slot.controller.getSnapshot()
      assert.equal(preview.preview.plan.status, 'ready')
      assert.notEqual(preview.consentKey, null, 'the new preview has a usable consent binding')
      assert.notEqual(preview.notice?.kind, 'error')
      assert.equal(slot.controller.repairBindingOf(), null)
      await nativeClick(slot, 'firstAdoption')
      const applied = coordinator.state.calls.filter(([method]) => method === 'apply').at(-1)
      assert.equal(applied[1].revision, 'rev-adopt')
      assert.equal(applied[1].confirmFirstPull, true)
      assert.equal(applied[1].seed, false)
    })
  }
})

test('registered slot handles absent or null remote and preview bindings', async (t) => {
  for (const remote of [undefined, null, { invalid: null }, { invalid: undefined }]) {
    await t.test(JSON.stringify(remote) ?? 'undefined', async () => {
      const coordinator = makeCoordinator()
      coordinator.state.status = coordinatorStatus({ remote })
      const { service } = await makeService(coordinator)
      const slot = makeRegisteredSlot(service)
      await slot.controller.load()
      await nativeClick(slot, 'preview')
      assert.notEqual(slot.controller.getSnapshot().consentKey, null)
      assert.equal(slot.controller.repairBindingOf(), null)
      slot.controller.setRepairConfirmed(true)
      assert.equal(slot.controller.getSnapshot().repairConfirmed, false)
      assert.equal(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('repair')), false)
    })
  }
  const coordinator = makeCoordinator()
  coordinator.state.preview = { ...coordinator.state.preview, observation: null, confirmation: null }
  const { service } = await makeService(coordinator)
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  await nativeClick(slot, 'preview')
  assert.equal(slot.controller.bindingOf(), null)
})


test('registered slot keeps owner-entered destinations usable when Host responses redact a secret overlap', async (t) => {
  for (const entry of [
    { name: 'folder', password: 'synthetic', collection: ['folder', 'synthetic'].join('-') },
    { name: 'host', password: '127.0.0.1', collection: 'folder-safe' },
  ]) {
    await t.test(entry.name, async (subtest) => {
      const requests = []
      let forbidden = true
      const authorization = `Basic ${Buffer.from(`owner:${entry.password}`).toString('base64')}`
      const dav = createServer((req, res) => {
        requests.push({ method: req.method, url: req.url, authenticated: req.headers.authorization === authorization })
        if (req.headers.authorization !== authorization) { res.writeHead(401); res.end(); return }
        if (req.method === 'MKCOL' && forbidden) { res.writeHead(403); res.end(); return }
        if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return }
        res.writeHead(207, { 'Content-Type': 'application/xml' })
        res.end(`<D:multistatus xmlns:D="DAV:"><D:response><D:href>${req.url}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`)
      })
      await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
      subtest.after(() => new Promise(resolve => dav.close(resolve)))
      const origin = `http://127.0.0.1:${dav.address().port}`
      const target = `${origin}/owned/${entry.collection}`
      const diagnostics = []
      const logger = { info(...args) { diagnostics.push(args) }, warn(...args) { diagnostics.push(args) }, error(...args) { diagnostics.push(args) } }
      const coordinator = makeCoordinator()
      const { service, secrets } = await makeService(coordinator, { logger, vaultModule: { available: true, module: { createWebDavTransport } } })
      await service.saveWebDav({ baseUrl: 'https://old.example.test/previous', username: 'owner', password: 'old-drbffvvf-tfazbh' })
      const slot = makeRegisteredSlot(service)
      await slot.controller.load()
      nativeInput(slot, 'baseUrl', `${origin}/owned`)
      nativeInput(slot, 'collection', entry.collection)
      nativeInput(slot, 'username', 'owner')
      nativeInput(slot, 'password', entry.password)
      await nativeClick(slot, 'connectAndProvision')
      assert.deepEqual(requests, [{ method: 'MKCOL', url: `/owned/${entry.collection}`, authenticated: true }])
      assert.equal((await secrets.readWebDav()).baseUrl, target, 'the exact binding persisted locally')
      assert.equal(slot.controller.getSnapshot().drafts.baseUrl, target, 'the user-entered destination stays available for retry')
      assert.equal(slot.controller.getSnapshot().drafts.collection, entry.collection)
      assert.equal(slot.controller.getSnapshot().drafts.password, '')
      const notice = slot.nodes().find(node => node.type === 'div' && node.props['data-kind'] === 'error')
      assert.ok(notice)
      assert.match(notice.props.children, /Connection saved.*folder/i)
      assert.equal(notice.props.children.includes(entry.password), false)
      assert.ok(slot.outbound.find(item => item.method === 'saveWebDav').response.value.baseUrl.includes('[redacted]'))
      assert.equal(JSON.stringify(slot.outbound).includes(entry.password), false, 'Host-to-page responses do not expose the secret')
      assert.equal(JSON.stringify(diagnostics).includes(entry.password), false)

      forbidden = false
      await nativeClick(slot, 'provisionCollection')
      assert.deepEqual(requests.map(item => item.method), ['MKCOL', 'MKCOL', 'PROPFIND'])
      assert.ok(requests.every(item => item.url === `/owned/${entry.collection}` && item.authenticated))
      assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
      assert.equal((await secrets.readWebDav()).baseUrl, target)

      await service.saveWebDav({ baseUrl: `${origin}/different`, username: 'owner', password: ['next', 'example'].join('-') })
      const before = requests.length
      await nativeClick(slot, 'provisionCollection')
      assert.equal(requests.length, before, 'a stale displayed destination sends no request')
      assert.equal(slot.outbound.at(-1).response.error.code, 'DSHSYNC_WEBDAV_BINDING_MISMATCH')
      assert.equal(JSON.stringify(slot.outbound).includes(entry.password), false)
      assert.equal(JSON.stringify(diagnostics).includes(entry.password), false)
    })
  }
})


test('owner reports binding changes even when redacted destination strings look identical', async () => {
  const firstSecret = 'synthetic'
  const nextSecret = ['second', 'fixture'].join('-')
  const { service } = await makeService(makeCoordinator())
  const first = await service.saveWebDav({ baseUrl: `https://dav.example.test/${firstSecret}`, username: 'owner', password: firstSecret })
  const second = await service.saveWebDav({ baseUrl: `https://dav.example.test/${nextSecret}`, username: 'owner', password: nextSecret })
  assert.equal(first.baseUrl, second.baseUrl, 'both destinations have the same redacted presentation')
  assert.equal(second.bindingChanged, true)
  const unchanged = await service.saveWebDav({ baseUrl: `https://dav.example.test/${nextSecret}`, username: 'owner' })
  assert.equal(unchanged.bindingChanged, false)
  assert.equal(JSON.stringify([first, second, unchanged]).includes(firstSecret), false)
  assert.equal(JSON.stringify([first, second, unchanged]).includes(nextSecret), false)
})


test('registered slot clears receipts for different bindings with identical redacted presentation', async () => {
  const firstSecret = 'synthetic'
  const nextSecret = ['second', 'fixture'].join('-')
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoAvailable: true, undoRevision: 'old-undo', restoreAvailable: true, restoreRevision: 'old-restore' })
  const { service, settings } = await makeService(coordinator)
  await service.saveWebDav({ baseUrl: `https://dav.example.test/${firstSecret}`, username: 'owner', password: firstSecret })
  await settings.setUndoRevision('old-undo')
  await settings.recordLastRestore({ status: 'restored', revision: 'old-revision', restoreRevision: 'old-restore' })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  const before = slot.controller.getSnapshot().data.secrets.webdav.baseUrl
  nativeInput(slot, 'baseUrl', `https://dav.example.test/${nextSecret}`)
  nativeInput(slot, 'collection', nextSecret)
  nativeInput(slot, 'username', 'owner')
  nativeInput(slot, 'password', nextSecret)
  await nativeClick(slot, 'saveConnection')
  const after = slot.controller.getSnapshot()
  assert.equal(after.data.secrets.webdav.baseUrl, before, 'the presentation strings are identical after redaction')
  assert.equal(slot.outbound.filter(item => item.method === 'saveWebDav').at(-1).response.value.bindingChanged, true)
  assert.equal(after.data.undoRevision, null)
  assert.equal(after.data.sync.undoAvailable, false)
  assert.equal(after.data.sync.restoreAvailable, false)
  assert.equal(after.data.sync.remote, null)
  await nativeClick(slot, 'preview')
  await nativeClick(slot, 'firstAdoption')
  assert.equal(coordinator.state.calls.filter(([method]) => method === 'apply').at(-1)[1].confirmFirstPull, true)
  assert.equal(JSON.stringify(slot.outbound).includes(firstSecret), false)
  assert.equal(JSON.stringify(slot.outbound).includes(nextSecret), false)
})


test('registered slot preserves same-binding receipts when endpoint text is redacted', async () => {
  const secret = 'synthetic'
  const destination = `https://dav.example.test/${secret}`
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoAvailable: true, undoRevision: 'current-undo', restoreAvailable: true, restoreRevision: 'current-restore' })
  const { service, settings } = await makeService(coordinator)
  await service.saveWebDav({ baseUrl: destination, username: 'owner', password: secret })
  await settings.setUndoRevision('current-undo')
  await settings.recordLastRestore({ status: 'restored', revision: 'current-revision', restoreRevision: 'current-restore' })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  nativeInput(slot, 'baseUrl', destination)
  nativeInput(slot, 'collection', secret)
  nativeInput(slot, 'username', 'owner')
  await nativeClick(slot, 'saveConnection')
  const snapshot = slot.controller.getSnapshot()
  assert.equal(slot.outbound.filter(item => item.method === 'saveWebDav').at(-1).response.value.bindingChanged, false)
  assert.equal(snapshot.data.undoRevision, 'current-undo')
  assert.equal(snapshot.data.sync.undoAvailable, true)
  assert.equal(snapshot.data.sync.restoreAvailable, true)
  assert.equal(snapshot.data.lastRestore.restoreRevision, 'current-restore')
  assert.equal(snapshot.preview, null)
  assert.equal(snapshot.drafts.baseUrl, destination)
  assert.equal(JSON.stringify(slot.outbound).includes(secret), false)
})


test('a redacted existing LAN approval remains usable without sending presentation text back to the owner', async () => {
  const host = '192.168.42.15'
  const target = `http://${host}:8080/owned/folder`
  const other = 'http://192.168.42.16:8080/other'
  let forbidden = true
  const requests = []
  const vaultModule = { available: true, module: { createWebDavTransport(options) {
    return {
      origin: `http://${host}:8080`, basePath: '/owned/',
      urlFor(path) { return `${options.baseUrl}/${encodeURIComponent(path.slice(1))}` },
      async mkcol(path) { requests.push(['MKCOL', path]); return { status: forbidden ? 403 : 201 } },
      async propfind(path, depth) {
        requests.push(['PROPFIND', path, depth])
        return { status: 207, bytes: Buffer.from('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/folder/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>') }
      },
    }
  } } }
  const { service, settings, secrets } = await makeService(makeCoordinator(), { vaultModule })
  await settings.update({ allowPlainHttpEndpoints: [target, other] })
  await service.savePassphrase({ passphrase: host })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  assert.ok(slot.controller.getSnapshot().data.settings.allowPlainHttpEndpoints[0].includes('[redacted]'))
  nativeInput(slot, 'baseUrl', `http://${host}:8080/owned`)
  nativeInput(slot, 'collection', 'folder')
  nativeInput(slot, 'username', 'owner')
  nativeInput(slot, 'password', host)
  await nativeClick(slot, 'allowPrivateEndpoint')
  assert.notEqual(slot.controller.getSnapshot().notice?.kind, 'error')
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [target, other])
  assert.equal(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('allowPrivateEndpoint')), false)
  await nativeClick(slot, 'connectAndProvision')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'error')
  assert.deepEqual(requests, [['MKCOL', '/folder']])
  assert.equal((await secrets.readWebDav()).baseUrl, target)
  forbidden = false
  await nativeClick(slot, 'provisionCollection')
  assert.deepEqual(requests, [['MKCOL', '/folder'], ['MKCOL', '/folder'], ['PROPFIND', '/folder', '0']])
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
  await assert.rejects(() => service.updateSettings({ revokePlainHttpEndpoint: target }), error => error.code === 'DSHSYNC_INSECURE_HTTP_IN_USE')
  await slot.controller.removePlainHttpEndpoint(other)
  assert.notEqual(slot.controller.getSnapshot().notice?.kind, 'error')
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [target])
  await assert.rejects(() => service.updateSettings({ revokePlainHttpEndpoint: other }), error => error.code === 'DSHSYNC_INSECURE_HTTP_NOT_FOUND')
  await nativeClick(slot, 'forgetConnection')
  await nativeClick(slot, 'removeTypedEndpoint')
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [])
  assert.equal(JSON.stringify(slot.outbound).includes(host), false)
})


test('registered slot never reuses a masked username as owner-entered input', async () => {
  const secret = 'synthetic'
  const { service, secrets } = await makeService(makeCoordinator())
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/owned/folder', username: secret, password: secret })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  assert.equal(slot.controller.getSnapshot().data.secrets.webdav.username, '[redacted]')
  assert.equal(slot.controller.getSnapshot().drafts.username, '', 'masked presentation is not an editable credential binding')
  await nativeClick(slot, 'saveConnection')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'error')
  assert.equal((await secrets.readWebDav()).username, secret)
  await nativeClick(slot, 'forgetConnection')
  assert.deepEqual(slot.controller.getSnapshot().maskedConnectionFields, [])
  assert.equal(JSON.stringify(slot.outbound).includes(secret), false)
})


test('registered slot requires owner input for masked endpoint, folder and vault identifier', async () => {
  const secret = 'synthetic'
  const target = `https://dav.example.test/folder-${secret}`
  const { service, secrets } = await makeService(makeCoordinator())
  await service.saveWebDav({ baseUrl: target, username: 'owner', password: secret, vaultId: secret })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  assert.deepEqual(slot.controller.getSnapshot().maskedConnectionFields, ['baseUrl', 'collection', 'vaultId'])
  nativeInput(slot, 'baseUrl', target)
  nativeInput(slot, 'collection', `folder-${secret}`)
  await nativeClick(slot, 'saveConnection')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'error')
  assert.equal(slot.outbound.some(item => item.method === 'saveWebDav'), false)
  nativeInput(slot, 'vaultId', secret)
  await nativeClick(slot, 'saveConnection')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
  assert.equal(slot.outbound.filter(item => item.method === 'saveWebDav').at(-1).response.value.bindingChanged, false)
  assert.equal((await secrets.readWebDav()).baseUrl, target)
  assert.equal((await secrets.readWebDav()).vaultId, secret)
  assert.equal(JSON.stringify(slot.outbound).includes(secret), false)
})


test('owner rejects a changed binding between native Save and Create before any request', async (t) => {
  const requests = []
  const dav = createServer((req, res) => { requests.push(req.url); res.writeHead(201); res.end() })
  await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => dav.close(resolve)))
  const origin = `http://127.0.0.1:${dav.address().port}`
  const { service, secrets } = await makeService(makeCoordinator(), { vaultModule: { available: true, module: { createWebDavTransport } } })
  let swapped = false
  const slot = makeRegisteredSlot(service, { async beforeRpc(method) {
    if (method === 'provisionWebDavCollection' && !swapped) {
      swapped = true
      await service.saveWebDav({ baseUrl: `${origin}/different`, username: 'owner', password: ['next', 'example'].join('-') })
    }
  } })
  await slot.controller.load()
  nativeInput(slot, 'baseUrl', `${origin}/owned`)
  nativeInput(slot, 'collection', 'folder')
  nativeInput(slot, 'username', 'owner')
  nativeInput(slot, 'password', 'synthetic')
  await nativeClick(slot, 'connectAndProvision')
  assert.equal(swapped, true)
  assert.deepEqual(requests, [])
  assert.equal((await secrets.readWebDav()).baseUrl, `${origin}/different`)
  assert.equal(slot.controller.getSnapshot().drafts.baseUrl, `${origin}/owned/folder`)
  assert.equal(slot.outbound.filter(item => item.method === 'provisionWebDavCollection').at(-1).response.error.code, 'DSHSYNC_WEBDAV_BINDING_MISMATCH')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'error')
  assert.equal(JSON.stringify(slot.outbound).includes('synthetic'), false)
})


test('concurrent save cannot make an in-flight owner provisioning request stale', async (t) => {
  const events = []
  const dav = createServer((req, res) => { events.push(`request:${req.url}`); res.writeHead(403); res.end() })
  await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => dav.close(resolve)))
  const origin = `http://127.0.0.1:${dav.address().port}`
  const memory = createMemoryCredentials()
  let armed = false
  let reads = 0
  let notifyRead
  let releaseRead
  const captured = new Promise(resolve => { notifyRead = resolve })
  const gate = new Promise(resolve => { releaseRead = resolve })
  t.after(() => releaseRead())
  const credentials = {
    ...memory,
    async readRecord(key) {
      const record = await memory.readRecord(key)
      if (armed && key === 'dshsync/webdav' && ++reads === 2) {
        notifyRead()
        await gate
      }
      return record
    },
    async modifyRecord(key, mutate) {
      const result = await memory.modifyRecord(key, mutate)
      if (armed && key === 'dshsync/webdav') events.push('new-binding-committed')
      return result
    },
  }
  const { service } = await makeService(makeCoordinator(), { credentials, vaultModule: { available: true, module: { createWebDavTransport } } })
  await service.saveWebDav({ baseUrl: `${origin}/old`, username: 'owner', password: ['old', 'example'].join('-') })
  armed = true
  const provisioning = service.provisionWebDavCollection({ expectedUrl: `${origin}/old` }).catch(error => error)
  let timer
  try {
    await Promise.race([captured, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('owner read was not observed')), 5000) })])
  } finally { clearTimeout(timer) }
  const saving = service.saveWebDav({ baseUrl: `${origin}/new`, username: 'owner', password: ['new', 'example'].join('-') })
  await new Promise(resolve => setImmediate(resolve))
  releaseRead()
  const [outcome] = await Promise.all([provisioning, saving])
  const request = events.indexOf('request:/old')
  const committed = events.indexOf('new-binding-committed')
  assert.notEqual(committed, -1)
  if (request === -1) assert.equal(outcome.code, 'DSHSYNC_WEBDAV_COLLECTION_MISMATCH')
  else assert.ok(request < committed, `the old request must precede the new binding commit: ${events.join(', ')}`)
})


test('registered slot applies a real server-backed first pull after changing the connection', async (t) => {
  for (const action of ['saveConnection', 'connectAndProvision']) {
    await t.test(action, async (subtest) => {
      const world = await setupWorld(subtest)
      world.server.seedCollection('/shared')
      const proxy = createServer((req, res) => {
        if (req.method === 'PROPFIND' && req.url === '/shared') {
          res.writeHead(301, { Location: '/shared/' }); res.end(); return
        }
        const upstream = request(new URL(req.url, world.server.url), { method: req.method, headers: req.headers }, response => {
          res.writeHead(response.statusCode, response.headers); response.pipe(res)
        })
        upstream.on('error', error => res.destroy(error))
        req.pipe(upstream)
      })
      await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
      subtest.after(() => new Promise(resolve => proxy.close(resolve)))
      const origin = `http://127.0.0.1:${proxy.address().port}`
      const transport = createWebDavTransport({ baseUrl: `${origin}/shared` })
      const stores = Object.fromEntries([DEVICE_A, DEVICE_B].map(deviceId => [deviceId, createVaultStore({ transport, vaultId: world.vaultId, deviceId })]))
      const peers = Object.fromEntries([DEVICE_A, DEVICE_B].map(deviceId => [deviceId, createPeerRegistry({ store: stores[deviceId], passphrase: world.passphrase, pairedDeviceIds: world.paired })]))
      for (const deviceId of [DEVICE_A, DEVICE_B]) {
        await peers[deviceId].register({ identity: { deviceId }, version: 1, dshVersion: '0.2.2-rc.5', displayName: deviceId })
      }
      const engine = deviceId => createSyncEngine({
        plan: PLAN_PORT, store: stores[deviceId], peers: peers[deviceId], snapshots: SNAPSHOT_PORT,
        documents: DOCUMENTS_PORT, desktop: world.desktops[deviceId], stateStore: world.states[deviceId],
        deviceId, vaultId: world.vaultId, dshVersion: '0.2.2-rc.5', passphraseProvider: async () => world.passphrase,
        peerRecordVersion: 1, now: world.clock,
      })
      const first = engine(DEVICE_A)
      const second = engine(DEVICE_B)
      const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'isolated native first pull\n')
      world.desktops[DEVICE_A].setItem(file.item, file.blob)
      await first.configure({ mode: 'bidirectional' })
      assert.equal((await first.syncNow({ seed: true })).status, 'applied')
      const { service } = await makeService(second, { vaultModule: { available: true, module: { createWebDavTransport } } })
      await service.saveWebDav({ baseUrl: 'https://old.example.test/previous', username: 'owner', password: 'old-vlvwlcm-dlvb' })
      const slot = makeRegisteredSlot(service)
      await slot.controller.load()
      nativeInput(slot, 'baseUrl', origin)
      nativeInput(slot, 'collection', 'shared')
      nativeInput(slot, 'username', 'owner')
      nativeInput(slot, 'password', 'fixture-new-value')
      await nativeClick(slot, action)
      assert.equal(slot.controller.getSnapshot().data.sync.remote, null)
      await nativeClick(slot, 'preview')
      assert.equal(slot.controller.getSnapshot().preview.plan.status, 'ready')
      assert.notEqual(slot.controller.getSnapshot().consentKey, null)
      await nativeClick(slot, 'firstAdoption')
      const capture = world.desktops[DEVICE_B].capture()
      assert.ok(capture.items.some(item => item.key === file.item.key))
      assert.deepEqual(capture.blobs.get(file.item.value.contentDigest), file.blob)
      assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
    })
  }
})


test('committed LAN approval changes disarm an old preview when the follow-up preview fails', async (t) => {
  const target = 'http://192.168.42.18:8080/owned/folder'
  for (const operation of ['approve', 'revoke']) {
    await t.test(operation, async () => {
      const coordinator = makeCoordinator()
      const { service, settings } = await makeService(coordinator)
      if (operation === 'revoke') await settings.update({ allowPlainHttpEndpoints: [target] })
      const slot = makeRegisteredSlot(service)
      await slot.controller.load()
      assert.ok(slot.controller.getSnapshot().preview)
      coordinator.preview = async () => { throw new Error('preview unavailable') }
      if (operation === 'approve') {
        nativeInput(slot, 'baseUrl', 'http://192.168.42.18:8080/owned')
        nativeInput(slot, 'collection', 'folder')
        await nativeClick(slot, 'allowPrivateEndpoint')
        assert.deepEqual(settings.get().allowPlainHttpEndpoints, [target])
      } else {
        await slot.controller.removePlainHttpEndpoint(target)
        assert.deepEqual(settings.get().allowPlainHttpEndpoints, [])
      }
      assert.equal(slot.controller.getSnapshot().preview, null)
      assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
    })
  }
})


test('an owner-side revoked LAN approval can be reapproved after a rejected save', async () => {
  const target = 'http://192.168.42.19:8080/owned/folder'
  const { service, settings } = await makeService(makeCoordinator())
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  nativeInput(slot, 'baseUrl', 'http://192.168.42.19:8080/owned')
  nativeInput(slot, 'collection', 'folder')
  nativeInput(slot, 'username', 'owner')
  nativeInput(slot, 'password', 'fixture-value')
  await nativeClick(slot, 'allowPrivateEndpoint')
  const approval = slot.controller.getSnapshot().draftApproval
  assert.equal(approval.endpoint, target)
  assert.equal(approval.id.length, 16)
  await service.updateSettings({ revokePlainHttpEndpoint: target })
  await nativeClick(slot, 'saveConnection')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'error')
  assert.equal(slot.controller.getSnapshot().draftApproval, null)
  assert.ok(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('allowPrivateEndpoint')))
  await nativeClick(slot, 'allowPrivateEndpoint')
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [target])
  assert.deepEqual(slot.controller.getSnapshot().draftApproval.id, approval.id)
  assert.equal(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('allowPrivateEndpoint')), false)
})


test('registered slot retries when a secret overlaps a hostname', async (t) => {
  const secret = 'synthetic'
  const hostname = `${secret}.example.test`
  const target = `https://${hostname}/owned/folder`
  const requests = []
  let forbidden = true
  const authorization = `Basic ${Buffer.from(`owner:${secret}`).toString('base64')}`
  const dav = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authenticated: req.headers.authorization === authorization })
    if (req.headers.authorization !== authorization) { res.writeHead(401); res.end(); return }
    if (req.method === 'MKCOL') { res.writeHead(forbidden ? 403 : 201); res.end(); return }
    res.writeHead(207, { 'Content-Type': 'application/xml' })
    res.end('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/folder/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>')
  })
  await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => dav.close(resolve)))
  const localOrigin = `http://127.0.0.1:${dav.address().port}`
  const vaultModule = { available: true, module: { createWebDavTransport(options) {
    const local = createWebDavTransport({ ...options, baseUrl: `${localOrigin}/owned` })
    return { ...local, origin: `https://${hostname}`, urlFor: path => `https://${hostname}/owned/${encodeURIComponent(path.slice(1))}` }
  } } }
  const diagnostics = []
  const logger = { info(...args) { diagnostics.push(args) }, warn(...args) { diagnostics.push(args) }, error(...args) { diagnostics.push(args) } }
  const { service, secrets } = await makeService(makeCoordinator(), { vaultModule, logger })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  nativeInput(slot, 'baseUrl', `https://${hostname}/owned`)
  nativeInput(slot, 'collection', 'folder')
  nativeInput(slot, 'username', 'owner')
  nativeInput(slot, 'password', secret)
  await nativeClick(slot, 'connectAndProvision')
  assert.deepEqual(requests, [{ method: 'MKCOL', url: '/owned/folder', authenticated: true }])
  assert.equal((await secrets.readWebDav()).baseUrl, target)
  assert.equal(slot.controller.getSnapshot().drafts.baseUrl, target)
  assert.equal(slot.controller.getSnapshot().notice.kind, 'error')
  const notice = slot.nodes().find(node => node.type === 'div' && node.props['data-kind'] === 'error')
  assert.match(notice.props.children, /Connection saved.*folder/i)
  assert.equal(notice.props.children.includes(secret), false)
  assert.ok(slot.outbound.find(item => item.method === 'saveWebDav').response.value.baseUrl.includes('[redacted]'))
  forbidden = false
  await nativeClick(slot, 'provisionCollection')
  assert.deepEqual(requests.map(item => item.method), ['MKCOL', 'MKCOL', 'PROPFIND'])
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
  assert.equal(JSON.stringify(slot.outbound).includes(secret), false)
  assert.equal(JSON.stringify(diagnostics).includes(secret), false)
})


test('native Create rejects a replaced credential binding even at the same URL', async (t) => {
  for (const variant of ['save-account', 'connect-account', 'forget-resave', 'separate-owner-services-forget-resave', 'password-replacement']) {
    await t.test(variant, async (subtest) => {
      const requests = []
      const firstPassword = 'synthetic'
      const secondPassword = ['other', 'fixture'].join('-')
      const authA = `Basic ${Buffer.from(`owner-a:${firstPassword}`).toString('base64')}`
      const authB = `Basic ${Buffer.from(`${variant === 'password-replacement' ? 'owner-a' : 'owner-b'}:${secondPassword}`).toString('base64')}`
      const dav = createServer((req, res) => {
        requests.push({ method: req.method, url: req.url, identity: req.headers.authorization === authA ? 'A' : req.headers.authorization === authB ? 'B' : 'other' })
        if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return }
        res.writeHead(207, { 'Content-Type': 'application/xml' })
        res.end('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/folder/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>')
      })
      await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
      subtest.after(() => new Promise(resolve => dav.close(resolve)))
      const origin = `http://127.0.0.1:${dav.address().port}`
      const credentials = createMemoryCredentials()
      const { service } = await makeService(makeCoordinator(), { credentials, vaultModule: { available: true, module: { createWebDavTransport } } })
      const peerService = variant === 'separate-owner-services-forget-resave'
        ? (await makeService(makeCoordinator(), { credentials, vaultModule: { available: true, module: { createWebDavTransport } } })).service
        : service
      const second = makeRegisteredSlot(peerService)
      await second.controller.load()
      let interleaved = false
      const replace = async () => {
        if (variant === 'forget-resave' || variant === 'separate-owner-services-forget-resave') await nativeClick(second, 'forgetConnection')
        nativeInput(second, 'baseUrl', `${origin}/owned`)
        nativeInput(second, 'collection', 'folder')
        const sameAccount = variant === 'password-replacement' || variant.endsWith('forget-resave')
        nativeInput(second, 'username', sameAccount ? 'owner-a' : 'owner-b')
        nativeInput(second, 'password', variant.endsWith('forget-resave') ? firstPassword : secondPassword)
        await nativeClick(second, 'saveConnection')
      }
      const first = makeRegisteredSlot(service, { async beforeRpc(method) {
        if (variant === 'connect-account' && method === 'provisionWebDavCollection' && !interleaved) {
          interleaved = true
          await replace()
        }
      } })
      await first.controller.load()
      nativeInput(first, 'baseUrl', `${origin}/owned`)
      nativeInput(first, 'collection', 'folder')
      nativeInput(first, 'username', 'owner-a')
      nativeInput(first, 'password', firstPassword)
      if (variant === 'connect-account') {
        await nativeClick(first, 'connectAndProvision')
      } else {
        await nativeClick(first, 'saveConnection')
        await replace()
        await nativeClick(first, 'provisionCollection')
      }
      assert.deepEqual(requests, [], 'a stale native action never reaches DAV')
      const refusal = first.outbound.filter(item => item.method === 'provisionWebDavCollection').at(-1)
      assert.equal(refusal.response.error.code, 'DSHSYNC_WEBDAV_BINDING_MISMATCH')
      assert.equal(first.controller.getSnapshot().notice.kind, 'error')
      assert.equal(JSON.stringify([...first.outbound, ...second.outbound]).includes(firstPassword), false)
      assert.equal(JSON.stringify([...first.outbound, ...second.outbound]).includes(secondPassword), false)
    })
  }
})


test('legacy binding authority remains stable for unchanged credentials and preserves receipts', async (t) => {
  const requests = []
  const password = 'synthetic'
  const auth = `Basic ${Buffer.from(`owner-a:${password}`).toString('base64')}`
  const dav = createServer((req, res) => {
    requests.push({ method: req.method, authenticated: req.headers.authorization === auth })
    if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return }
    res.writeHead(207, { 'Content-Type': 'application/xml' })
    res.end('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/folder/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>')
  })
  await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => dav.close(resolve)))
  const origin = `http://127.0.0.1:${dav.address().port}`
  const credentials = createMemoryCredentials()
  let credentialWrites = 0
  const modifyRecord = credentials.modifyRecord
  credentials.modifyRecord = async (...args) => { credentialWrites += 1; return await modifyRecord(...args) }
  credentials.records.set('dshsync/webdav', { kind: 'grant', payload: { baseUrl: `${origin}/owned/folder`, username: 'owner-a', password, vaultId: 'default' } })
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoAvailable: true, undoRevision: 'current-undo', restoreAvailable: true, restoreRevision: 'current-restore' })
  const { service, settings } = await makeService(coordinator, { credentials, vaultModule: { available: true, module: { createWebDavTransport } } })
  await settings.setUndoRevision('current-undo')
  await settings.recordLastRestore({ status: 'restored', revision: 'current-revision', restoreRevision: 'current-restore' })
  const first = makeRegisteredSlot(service)
  const second = makeRegisteredSlot(service)
  await first.controller.load(); await second.controller.load()
  assert.equal(credentialWrites, 0, 'status and Preview do not migrate a legacy credential')
  await nativeClick(first, 'provisionCollection')
  assert.deepEqual(requests, [], 'legacy Create requires an explicit Save first')
  assert.match(first.controller.getSnapshot().notice.message, /save.*connection/i)
  await service.provisionWebDavCollection({ expectedUrl: `${origin}/owned/folder` })
  assert.deepEqual(requests, [{ method: 'MKCOL', authenticated: true }, { method: 'PROPFIND', authenticated: true }], 'an ID-less legacy caller still uses the saved credential')
  assert.equal(credentialWrites, 0, 'legacy credential reads remain read-only')
  requests.length = 0
  await nativeClick(first, 'saveConnection')
  const original = first.outbound.filter(item => item.method === 'saveWebDav').at(-1).response.value.bindingId
  assert.ok(Array.isArray(original) && original.length === 16)
  const remounted = await makeService(makeCoordinator(), { credentials, vaultModule: { available: true, module: { createWebDavTransport } } })
  assert.deepEqual((await remounted.service.status()).secrets.webdav.bindingId, original, 'authority survives a Host remount')
  await nativeClick(second, 'saveConnection')
  const saved = second.outbound.filter(item => item.method === 'saveWebDav').at(-1).response.value
  assert.deepEqual(saved.bindingId, original)
  assert.equal(saved.bindingChanged, false)
  assert.equal(second.controller.getSnapshot().data.undoRevision, 'current-undo')
  nativeInput(second, 'password', password)
  await nativeClick(second, 'saveConnection')
  assert.deepEqual(second.outbound.filter(item => item.method === 'saveWebDav').at(-1).response.value.bindingId, original)
  await nativeClick(first, 'provisionCollection')
  assert.deepEqual(requests, [{ method: 'MKCOL', authenticated: true }, { method: 'PROPFIND', authenticated: true }])
  assert.equal(first.controller.getSnapshot().data.undoRevision, 'current-undo')

  const replacementPassword = ['new', 'fixture'].join('-')
  nativeInput(second, 'password', replacementPassword)
  await nativeClick(second, 'saveConnection')
  const replacement = second.outbound.filter(item => item.method === 'saveWebDav').at(-1).response.value
  assert.notDeepEqual(replacement.bindingId, original, 'a different password rotates Create authority')
  assert.equal(replacement.bindingChanged, false, 'password replacement keeps the sync binding')
  const snapshot = second.controller.getSnapshot()
  assert.equal(snapshot.data.undoRevision, 'current-undo')
  assert.equal(snapshot.data.sync.undoAvailable, true)
  assert.equal(snapshot.data.sync.restoreAvailable, true)
  assert.equal(snapshot.data.lastRestore.restoreRevision, 'current-restore')
  assert.equal(settings.get().undoRevision, 'current-undo')
  assert.equal(settings.get().lastRestore.restoreRevision, 'current-restore')
  await nativeClick(first, 'provisionCollection')
  assert.equal(requests.length, 2, 'old authority cannot send a DAV request after password replacement')
  assert.equal(first.outbound.filter(item => item.method === 'provisionWebDavCollection').at(-1).response.error.code, 'DSHSYNC_WEBDAV_BINDING_MISMATCH')
  assert.equal(JSON.stringify([...first.outbound, ...second.outbound]).includes(password), false)
  assert.equal(JSON.stringify([...first.outbound, ...second.outbound]).includes(replacementPassword), false)
})


function nativeApprovalRows(slot) {
  return slot.nodes().filter(node => node.type === 'li' && collect(node).some(child => child.type === 'Button' && child.props.children === slot.t('removeEndpoint')))
    .map(row => collect(row).find(child => child.type === 'Button' && child.props.children === slot.t('removeEndpoint')))
}

test('draft LAN approval is distinct from the active binding and reconciles on revoke and Refresh', async (t) => {
  for (const masked of [false, true]) {
    await t.test(masked ? 'masked approval rows' : 'unmasked approval rows', async () => {
      const host = '192.168.42.10'
      const active = `http://${host}:8080/owned/A`
      const draft = `http://${host}:8080/owned/B`
      const password = masked ? host : 'fixture-local-value'
      const { service, settings } = await makeService(makeCoordinator())
      await settings.update({ allowPlainHttpEndpoints: [active] })
      await service.saveWebDav({ baseUrl: active, username: 'owner', password })
      const slot = makeRegisteredSlot(service)
      await slot.controller.load()
      nativeInput(slot, 'baseUrl', `http://${host}:8080/owned`)
      nativeInput(slot, 'collection', 'B')
      await nativeClick(slot, 'allowPrivateEndpoint')
      assert.deepEqual(settings.get().allowPlainHttpEndpoints, [active, draft])
      let rows = nativeApprovalRows(slot)
      assert.equal(rows.length, 2)
      assert.equal(rows[0].props.disabled, true, 'persisted A remains protected')
      assert.notEqual(rows[1].props.disabled, true, 'unsaved B is removable')
      await nativeClickNode(slot, rows[1], 'remove inactive draft approval')
      assert.deepEqual(settings.get().allowPlainHttpEndpoints, [active])
      assert.ok(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('allowPrivateEndpoint')))
      await nativeClick(slot, 'allowPrivateEndpoint')
      await service.updateSettings({ revokePlainHttpEndpoint: draft })
      await nativeClick(slot, 'refresh')
      rows = nativeApprovalRows(slot)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].props.disabled, true)
      assert.ok(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('allowPrivateEndpoint')), 'Refresh forgets revoked B')
      assert.deepEqual(settings.get().allowPlainHttpEndpoints, [active])
      if (masked) assert.equal(JSON.stringify(slot.outbound).includes(password), false)
    })
  }
})


test('failed explicit legacy identity write preserves the original credential', async () => {
  const credentials = createMemoryCredentials()
  const password = ['legacy', 'fixture'].join('-')
  const original = { kind: 'grant', payload: { baseUrl: 'https://dav.example.test/owned/folder', username: 'owner', password, vaultId: 'default' } }
  credentials.records.set('dshsync/webdav', structuredClone(original))
  let fail = true
  const modifyRecord = credentials.modifyRecord
  credentials.modifyRecord = async (...args) => {
    if (fail) { fail = false; throw new Error('local credential storage unavailable') }
    return await modifyRecord(...args)
  }
  const { service, secrets } = await makeService(makeCoordinator(), { credentials })
  const status = await service.status()
  assert.equal(status.secrets.webdav.configured, true)
  assert.equal(status.secrets.webdav.bindingId ?? null, null)
  assert.deepEqual(credentials.records.get('dshsync/webdav'), original)
  await assert.rejects(() => service.saveWebDav({ baseUrl: original.payload.baseUrl, username: 'owner' }))
  assert.deepEqual(credentials.records.get('dshsync/webdav'), original)
  assert.equal((await secrets.readWebDav()).password, password)
  const saved = await service.saveWebDav({ baseUrl: original.payload.baseUrl, username: 'owner' })
  assert.ok(Array.isArray(saved.bindingId) && saved.bindingId.length === 16)
  assert.equal((await secrets.readWebDav()).password, password)
})


test('owner rejects malformed supplied binding identities and keeps explicit legacy current-binding calls', async (t) => {
  const requests = []
  const dav = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url })
    if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return }
    res.writeHead(207, { 'Content-Type': 'application/xml' })
    res.end('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/owned/folder/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>')
  })
  await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => dav.close(resolve)))
  const target = `http://127.0.0.1:${dav.address().port}/owned/folder`
  const { service } = await makeService(makeCoordinator(), { vaultModule: { available: true, module: { createWebDavTransport } } })
  const password = ['fake', 'credential'].join('-')
  const saved = await service.saveWebDav({ baseUrl: target, username: 'owner', password })
  for (const expectedBindingId of [undefined, null, [], 'not-an-id', Array(16), Array(16).fill(-1), Array(16).fill(256)]) {
    await assert.rejects(() => service.provisionWebDavCollection({ expectedUrl: target, expectedBindingId }), error => error.code === 'DSHSYNC_WEBDAV_BINDING_MISMATCH')
  }
  await assert.rejects(() => service.provisionWebDavCollection({ expectedUrl: `${target}-other`, expectedBindingId: saved.bindingId }), error => error.code === 'DSHSYNC_WEBDAV_COLLECTION_MISMATCH')
  assert.deepEqual(requests, [])
  const legacy = await service.provisionWebDavCollection({ expectedUrl: target })
  assert.equal(legacy.created, true)
  assert.deepEqual(requests, [{ method: 'MKCOL', url: '/owned/folder' }, { method: 'PROPFIND', url: '/owned/folder' }])
  assert.equal(JSON.stringify(saved).includes(password), false)
})


test('Refresh never attaches an old native draft to another saved account', async (t) => {
  const requests = []
  const dav = createServer((req, res) => { requests.push(req.url); res.writeHead(201); res.end() })
  await new Promise(resolve => dav.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => dav.close(resolve)))
  const origin = `http://127.0.0.1:${dav.address().port}`
  const { service } = await makeService(makeCoordinator(), { vaultModule: { available: true, module: { createWebDavTransport } } })
  const first = makeRegisteredSlot(service)
  const second = makeRegisteredSlot(service)
  await first.controller.load(); await second.controller.load()
  for (const [slot, username, password] of [[first, 'owner-a', 'first-fixture'], [second, 'owner-b', 'second-fixture']]) {
    nativeInput(slot, 'baseUrl', `${origin}/owned`)
    nativeInput(slot, 'collection', 'folder')
    nativeInput(slot, 'username', username)
    nativeInput(slot, 'password', password)
    await nativeClick(slot, 'saveConnection')
  }
  await nativeClick(first, 'refresh')
  assert.equal(first.controller.getSnapshot().draftBindingId, null)
  await nativeClick(first, 'provisionCollection')
  assert.deepEqual(requests, [])
  assert.equal(first.outbound.some(item => item.method === 'provisionWebDavCollection'), false)
  assert.match(first.controller.getSnapshot().notice.message, /save.*connection/i)
})


function nativeApprovalButton(slot, suffix) {
  const row = slot.nodes().find(node => node.type === 'li'
    && collect(node).some(child => child.type === 'span' && typeof child.props.children === 'string' && child.props.children.endsWith(suffix))
    && collect(node).some(child => child.type === 'Button' && child.props.children === slot.t('removeEndpoint')))
  assert.ok(row, `approval row ${suffix} is visible`)
  return collect(row).find(child => child.type === 'Button' && child.props.children === slot.t('removeEndpoint'))
}

async function nativeSwitch(slot, key, value) {
  const control = slot.nodes().find(node => node.type === 'Switch' && node.props.label === slot.t(key))
  assert.ok(control, `registered slot has ${key} switch`)
  await nativeClickNode(slot, { props: { onClick: () => control.props.onChange(value) } }, key)
}

test('a routine settings update removes the displayed approval after another owner reorders it', async (t) => {
  for (const masked of [false, true]) {
    await t.test(masked ? 'masked rows' : 'unmasked rows', async () => {
      const host = '192.168.42.10'
      const [active, other, displayed] = ['A', 'B', 'C'].map(name => `http://${host}:8080/owned/${name}`)
      const password = masked ? host : 'fixture-local-value'
      const { service, settings } = await makeService(makeCoordinator())
      await settings.update({ allowPlainHttpEndpoints: [active, other, displayed] })
      await service.saveWebDav({ baseUrl: active, username: 'owner', password })
      const first = makeRegisteredSlot(service)
      const second = makeRegisteredSlot(service)
      await first.controller.load(); await second.controller.load()
      await nativeClickNode(second, nativeApprovalButton(second, '/B'), 'remove B')
      nativeInput(second, 'baseUrl', `http://${host}:8080/owned`)
      nativeInput(second, 'collection', 'B')
      await nativeClick(second, 'allowPrivateEndpoint')
      assert.deepEqual(settings.get().allowPlainHttpEndpoints, [active, displayed, other])
      await nativeSwitch(first, 'categorySkills', false)
      assert.equal(settings.get().categories.skills, false)
      await nativeClickNode(first, nativeApprovalButton(first, '/C'), 'remove displayed C')
      assert.deepEqual(settings.get().allowPlainHttpEndpoints, [active, other], 'the displayed C was removed, not B')
      if (masked) assert.equal(JSON.stringify([...first.outbound, ...second.outbound]).includes(password), false)
    })
  }
})

test('Forget immediately enables removal of the former active LAN approval', async (t) => {
  for (const masked of [false, true]) {
    await t.test(masked ? 'masked row' : 'unmasked row', async () => {
      const host = '192.168.42.11'
      const active = `http://${host}:8080/owned/A`
      const password = masked ? host : 'fixture-local-value'
      const { service, settings } = await makeService(makeCoordinator())
      await settings.update({ allowPlainHttpEndpoints: [active] })
      await service.saveWebDav({ baseUrl: active, username: 'owner', password })
      const first = makeRegisteredSlot(service)
      const second = makeRegisteredSlot(service)
      await first.controller.load(); await second.controller.load()
      assert.equal(nativeApprovalButton(first, '/A').props.disabled, true)
      await nativeClick(first, 'forgetConnection')
      assert.equal((await service.status()).secrets.webdav.configured, false)
      const button = nativeApprovalButton(first, '/A')
      assert.notEqual(button.props.disabled, true, 'the inactive approval can be removed without Refresh')
      await nativeClickNode(first, button, 'remove former active approval')
      assert.deepEqual(settings.get().allowPlainHttpEndpoints, [])
      if (masked) assert.equal(JSON.stringify(first.outbound).includes(password), false)
    })
  }
})


test('each settings control keeps approval rows bound to their displayed endpoints', async (t) => {
  for (const action of ['mode', 'interval', 'add-source', 'remove-source']) {
    await t.test(action, async () => {
      const fixture = await tempDir()
      serviceDirs.push(fixture)
      const root = join(fixture, 'library')
      await mkdir(root)
      const canonicalRoot = await realpath(root)
      const { service, settings } = await makeService(makeCoordinator(), {
        roots: { 'dsh-home': join(fixture, 'dsh-home'), 'agents-home': join(fixture, 'agents-home') },
        profileDir: join(fixture, 'profile'),
      })
      const [active, other, displayed] = ['A', 'B', 'C'].map(name => `http://192.168.42.12:8080/owned/${name}`)
      await settings.update({ allowPlainHttpEndpoints: [active, other, displayed], ...(action === 'remove-source' ? { approvedSourceRoots: [canonicalRoot] } : {}) })
      await service.saveWebDav({ baseUrl: active, username: 'owner', password: 'fixture-local-value' })
      const first = makeRegisteredSlot(service)
      const second = makeRegisteredSlot(service)
      await first.controller.load(); await second.controller.load()
      await nativeClickNode(second, nativeApprovalButton(second, '/B'), 'remove B')
      nativeInput(second, 'baseUrl', 'http://192.168.42.12:8080/owned')
      nativeInput(second, 'collection', 'B')
      await nativeClick(second, 'allowPrivateEndpoint')
      assert.deepEqual(settings.get().allowPlainHttpEndpoints, [active, displayed, other])
      if (action === 'add-source') {
        nativeInput(first, 'sourceRootsHeading', root)
        await nativeClick(first, 'sourceRootsAdd')
        assert.deepEqual(settings.get().approvedSourceRoots, [canonicalRoot])
      } else if (action === 'remove-source') {
        await nativeClick(first, 'sourceRootsRemove')
        assert.deepEqual(settings.get().approvedSourceRoots, [])
      } else {
        const control = first.nodes().find(node => node.type === 'SegmentedControl' && node.props.label === first.t(action))
        assert.ok(control)
        const value = action === 'mode' ? 'bidirectional' : '15'
        await nativeClickNode(first, { props: { onClick: () => control.props.onChange(value) } }, action)
        if (action === 'mode') assert.equal(settings.get().mode, 'bidirectional')
        else assert.equal(settings.get().autoIntervalMinutes, 15)
      }
      await nativeClickNode(first, nativeApprovalButton(first, '/C'), 'remove displayed C')
      assert.deepEqual(settings.get().allowPlainHttpEndpoints, [active, other])
    })
  }
})

test('saving a different approved connection protects its row and leaves the prior row removable', async () => {
  const [firstEndpoint, nextEndpoint] = ['A', 'B'].map(name => `http://192.168.42.13:8080/owned/${name}`)
  const { service, settings } = await makeService(makeCoordinator())
  await settings.update({ allowPlainHttpEndpoints: [firstEndpoint, nextEndpoint] })
  await service.saveWebDav({ baseUrl: firstEndpoint, username: 'owner', password: 'fixture-local-value' })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  nativeInput(slot, 'baseUrl', 'http://192.168.42.13:8080/owned')
  nativeInput(slot, 'collection', 'B')
  nativeInput(slot, 'password', 'fixture-local-value')
  await nativeClick(slot, 'saveConnection')
  assert.equal(nativeApprovalButton(slot, '/B').props.disabled, true)
  const previous = nativeApprovalButton(slot, '/A')
  assert.notEqual(previous.props.disabled, true)
  await nativeClickNode(slot, previous, 'remove previous active approval')
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [nextEndpoint])
})


test('settings status disarms an old draft after another owner changes the saved connection', async () => {
  const [firstEndpoint, nextEndpoint] = ['A', 'B'].map(name => `http://192.168.42.14:8080/owned/${name}`)
  const { service, settings } = await makeService(makeCoordinator())
  await settings.update({ allowPlainHttpEndpoints: [firstEndpoint, nextEndpoint] })
  await service.saveWebDav({ baseUrl: firstEndpoint, username: 'owner', password: 'fixture-local-value' })
  const first = makeRegisteredSlot(service)
  const second = makeRegisteredSlot(service)
  await first.controller.load(); await second.controller.load()
  nativeInput(second, 'baseUrl', 'http://192.168.42.14:8080/owned')
  nativeInput(second, 'collection', 'B')
  nativeInput(second, 'password', 'fixture-local-value')
  await nativeClick(second, 'saveConnection')
  await nativeSwitch(first, 'categorySkills', false)
  assert.equal(first.controller.getSnapshot().draftBindingId, null)
  assert.equal(nativeApprovalButton(first, '/B').props.disabled, true)
  await nativeClick(first, 'provisionCollection')
  assert.equal(first.outbound.some(item => item.method === 'provisionWebDavCollection'), false)
  assert.match(first.controller.getSnapshot().notice.message, /save.*connection/i)
})


test('older status metadata without row labels cannot authorize removing a different endpoint', async () => {
  const [active, other, displayed] = ['A', 'B', 'C'].map(name => `http://192.168.42.16:8080/owned/${name}`)
  const { service, settings } = await makeService(makeCoordinator())
  await settings.update({ allowPlainHttpEndpoints: [active, other, displayed] })
  await service.saveWebDav({ baseUrl: active, username: 'owner', password: 'fixture-local-value' })
  const omitLabels = status => ({ ...status, lanApprovals: status.lanApprovals.map(({ endpoint, ...approval }) => approval) })
  const first = makeRegisteredSlot(service, { mapResponse(method, value) {
    if (method === 'status') return omitLabels(value)
    if (method === 'updateSettings') return { ...value, status: omitLabels(value.status) }
    return value
  } })
  const second = makeRegisteredSlot(service)
  await first.controller.load(); await second.controller.load()
  await nativeClickNode(second, nativeApprovalButton(second, '/B'), 'remove B')
  nativeInput(second, 'baseUrl', 'http://192.168.42.16:8080/owned')
  nativeInput(second, 'collection', 'B')
  await nativeClick(second, 'allowPrivateEndpoint')
  await nativeSwitch(first, 'categorySkills', false)
  assert.deepEqual(settings.get().allowPlainHttpEndpoints, [active, displayed, other])
  assert.equal(nativeApprovalButton(first, '/C').props.disabled, true, 'missing row labels cannot be paired with an old ID')
  assert.equal(nativeApprovalButton(first, '/B').props.disabled, true)
})


async function seedNativeServer(world, content) {
  world.server.seedCollection('/shared')
  const baseUrl = new URL('/shared', world.server.url).href
  const transport = createWebDavTransport({ baseUrl })
  const inspectPublication = publicationInspector({ documents: DOCUMENTS_PORT, snapshots: SNAPSHOT_PORT, passphraseProvider: () => world.passphrase })
  const store = createVaultStore({ transport, vaultId: world.vaultId, deviceId: DEVICE_A, formatVersion: 2, inspectPublication })
  await store.ensureNamespace()
  const engine = createSyncEngine({
    plan: PLAN_PORT, store, snapshots: SNAPSHOT_PORT,
    documents: DOCUMENTS_PORT, desktop: world.desktops[DEVICE_A], stateStore: world.states[DEVICE_A],
    deviceId: DEVICE_A, vaultId: world.vaultId, dshVersion: '0.2.2-rc.5', passphraseProvider: async () => world.passphrase,
    now: world.clock,
  })
  const marker = fileItem('instruction', 'agents-home', 'AGENTS.md', content)
  world.desktops[DEVICE_A].setItem(marker.item, marker.blob)
  await engine.configure({ mode: 'bidirectional' })
  const seeded = await engine.syncNow({ seed: true })
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded))
  return { baseUrl, marker, store }
}

async function makeNativeRealCoordinator(t) {
  const firstWorld = await setupWorld(t)
  const secondWorld = await setupWorld(t)
  const firstServer = await seedNativeServer(firstWorld, 'marker from server A\n')
  const secondServer = await seedNativeServer(secondWorld, 'marker from server B\n')
  const { service, settings, secrets, dir } = await makeService(null)
  const desktop = secondWorld.desktops[DEVICE_B]
  const coordinator = await createSyncCoordinator({
    profileDir: dir, stateDir: dir,
    desktop: { version: '0.2.2-rc.5', hostProtocolVersion: 4 },
    settings: createSettingsPort(settings),
    secrets: { passphrase: () => secrets.readPassphrase(), webdav: () => secrets.readWebDav({ preserveStoredBaseUrl: true }) },
    ports: { state: createMemoryStateStore(createInitialState({ deviceId: DEVICE_B })), desktop },
  })
  t.after(() => coordinator.dispose())
  service.coordinator = { available: true, reason: null, coordinator }
  await service.savePassphrase({ passphrase: firstWorld.passphrase })
  await service.saveWebDav({ baseUrl: firstServer.baseUrl, username: 'owner', password: 'synthetic-fixture', vaultId: firstWorld.vaultId })
  const connected = await service.connect({})
  assert.equal(connected.deviceId, DEVICE_B)
  return { service, coordinator, desktop, firstWorld, secondWorld, firstServer, secondServer }
}

async function republishNativeBackup({ firstServer: { store }, firstWorld: { passphrase } }) {
  const { head, revisionToken } = await store.readHead()
  const { bytes } = await store.readRevision(head.revision)
  const { snapshot } = await DOCUMENTS_PORT.decode(await SNAPSHOT_PORT.unpack(bytes, passphrase))
  const entries = await DOCUMENTS_PORT.encode({
    items: snapshot.items, previous: snapshot, replica: snapshot.replica, categories: snapshot.categories,
    publication: { ...snapshot.publication, parentRevision: head.revision },
  })
  const sealedBytes = await SNAPSHOT_PORT.pack(entries, passphrase)
  const published = await store.publish({ sealedBytes, deviceId: DEVICE_A, expectedEtag: revisionToken })
  assert.equal(published.status, 'applied', JSON.stringify(published))
}

function nativeSavedConnectionBanner(slot) {
  return slot.nodes().find(node => node.type === 'p' && typeof node.props.children === 'string' && node.props.children.startsWith('Password bound to '))?.props.children
}

async function nativeSaveAndConnect(slot, serverUrl) {
  nativeInput(slot, 'baseUrl', serverUrl)
  nativeInput(slot, 'collection', 'shared')
  nativeInput(slot, 'username', 'owner')
  nativeInput(slot, 'password', 'synthetic-fixture')
  await nativeClick(slot, 'saveConnection')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
  const reconnect = slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('reconnectSync'))
  await nativeClick(slot, reconnect ? 'reconnectSync' : 'connectSync')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
  assert.equal(slot.controller.getSnapshot().data.sync.connected, true)
}

test('manual first import overwrites and undoes the selected contents without writing to the v2 vault', async (t) => {
  const { service, desktop, firstServer, firstWorld } = await makeNativeRealCoordinator(t)
  await service.follow({ enabled: false, intervalMinutes: 0 })
  await service.updateSettings({ categories: { plugins: false, instructions: true, skills: false } })
  const previous = fileItem('instruction', 'agents-home', 'AGENTS.md', 'this device before import\n')
  const localOnly = fileItem('instruction', 'dsh-home', 'AGENTS.md', 'remove only in selected scope\n')
  const skill = fileItem('skill', 'agents-home', 'kept/SKILL.md', '# Unselected skill\n')
  for (const { item, blob } of [previous, localOnly, skill]) desktop.setItem(item, blob)
  const { head } = await firstServer.store.readHead()
  firstWorld.server.requests.length = 0
  const remoteWrites = () => firstWorld.server.requests.filter(({ method }) => ['MKCOL', 'PUT', 'DELETE', 'LOCK', 'UNLOCK'].includes(method))
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  await nativeClick(slot, 'connectSync')
  await nativeClick(slot, 'preview')
  assert.equal(desktop.applyCount(), 0)
  assert.deepEqual(remoteWrites(), [])
  const nodes = slot.nodes()
  assert.equal(nodes.some(node => node.type === 'Button' && node.props.children === slot.t('apply')), false)
  const adoption = nodes.find(node => node.type === 'Button' && node.props.children === slot.t('firstAdoption'))
  const describedBy = adoption?.props['aria-describedby']
  assert.ok(describedBy)
  const impact = nodes.find(node => node.props.id === describedBy)
  assert.ok(impact, 'the first import button describes its impact and undo guidance')
  const description = collect(impact)
  assert.ok(description.some(node => node.props.children === 'Replace 1, remove 1 within the selected scope.'))
  assert.ok(description.some(node => node.props.children === slot.t('firstPullConfirm')))
  await nativeClickNode(slot, adoption, 'firstAdoption')
  const imported = desktop.capture()
  assert.deepEqual(imported.items.map(item => item.key), [firstServer.marker.item.key, skill.item.key].sort())
  assert.deepEqual(imported.blobs.get(firstServer.marker.item.value.contentDigest), firstServer.marker.blob)
  await nativeClick(slot, 'undo')
  assert.deepEqual(desktop.capture().items, [previous.item, localOnly.item, skill.item].sort((a, b) => a.key.localeCompare(b.key)))
  assert.equal((await firstServer.store.readHead()).head.revision, head.revision)
  assert.deepEqual(remoteWrites(), [])
})

test('Sync now previews and publishes a daily edit while automatic sync is off', async (t) => {
  const { service, desktop, firstServer, firstWorld } = await makeNativeRealCoordinator(t)
  await service.follow({ enabled: false, intervalMinutes: 0 })
  const inputs = []
  const slot = makeRegisteredSlot(service, { beforeRpc(method, input) { inputs.push([method, input]) } })
  await slot.controller.load()
  await nativeClick(slot, 'firstAdoption')
  assert.equal(slot.controller.getSnapshot().preview, null, 'there is no cached plan after adoption')
  assert.equal(slot.controller.getSnapshot().data.settings.autoIntervalMinutes, 0)
  const edited = fileItem('instruction', 'dsh-home', 'AGENTS.md', 'new daily edit from the joined device\n')
  desktop.setItem(edited.item, edited.blob)
  const existingHead = (await firstServer.store.readHead()).head.revision
  inputs.length = 0
  await nativeClick(slot, 'apply')
  const actions = inputs.filter(([method]) => ['preview', 'apply'].includes(method))
  assert.deepEqual(actions.map(([method]) => method), ['preview', 'apply'])
  assert.equal(Object.hasOwn(actions[0][1], 'expectedHeadGeneration'), false)
  assert.equal(actions[1][1].seed, false)
  assert.equal(actions[1][1].confirmFirstPull, false)
  const head = (await firstServer.store.readHead()).head
  assert.notEqual(head.revision, existingHead)
  const { bytes } = await firstServer.store.readRevision(head.revision)
  const { snapshot } = await DOCUMENTS_PORT.decode(await SNAPSHOT_PORT.unpack(bytes, firstWorld.passphrase))
  assert.ok(snapshot.items.some(item => item.key === edited.item.key))
  assert.deepEqual(snapshot.blobs.get(edited.item.value.contentDigest), edited.blob)
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
})

test('Sync now refreshes a daily stale preview and stops at a newly required import', async () => {
  const coordinator = makeCoordinator()
  const firstImport = coordinator.state.preview
  const dailyPlan = { ...firstImport.plan, firstJoin: false, revision: 'rev-daily' }
  coordinator.state.preview = { ...firstImport, plan: dailyPlan, observation: { ...firstImport.observation, planRevision: dailyPlan.revision }, confirmation: { required: false } }
  const { service } = await makeService(coordinator)
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/shared', username: 'owner', password: 'fixture webdav value' })
  await service.savePassphrase({ passphrase: 'fixture sealing passphrase' })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  coordinator.state.calls.length = 0
  coordinator.apply = async input => {
    coordinator.state.calls.push(['apply', input])
    coordinator.state.preview = firstImport
    return { status: 'stale-preview', code: 'head-changed' }
  }
  await nativeClick(slot, 'apply')
  assert.deepEqual(coordinator.state.calls.filter(([method]) => ['preview', 'apply'].includes(method)).map(([method]) => method), ['preview', 'apply', 'preview'])
  assert.ok(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('firstAdoption') && node.props.disabled === false))
  assert.equal(slot.nodes().some(node => node.type === 'Button' && node.props.children === slot.t('apply')), false)
})

test('settings update reconciles the saved server before a real replacement-server preview and apply', async (t) => {
  const fixture = await makeNativeRealCoordinator(t)
  const first = makeRegisteredSlot(fixture.service)
  const second = makeRegisteredSlot(fixture.service)
  await first.controller.load(); await second.controller.load()
  assert.ok(nativeSavedConnectionBanner(first).includes(fixture.firstServer.baseUrl))
  nativeInput(first, 'baseUrl', 'https://draft.example.test/unsaved')
  nativeInput(first, 'collection', 'draft-folder')
  nativeInput(first, 'username', 'draft-owner')
  await nativeSaveAndConnect(second, fixture.secondWorld.server.url)
  await nativeSwitch(first, 'categorySkills', false)
  await nativeClick(first, 'preview')
  const bannerBeforeApply = nativeSavedConnectionBanner(first)
  const bindingBeforeApply = first.controller.getSnapshot().data.secrets.webdav.bindingId
  const authorizedBeforeApply = await fixture.service.status()
  assert.equal(first.controller.getSnapshot().preview.plan.status, 'ready')
  await nativeClick(first, 'firstAdoption')
  const capture = fixture.desktop.capture()
  assert.deepEqual(capture.blobs.get(fixture.secondServer.marker.item.value.contentDigest), fixture.secondServer.marker.blob)
  assert.equal(capture.blobs.has(fixture.firstServer.marker.item.value.contentDigest), false)
  assert.equal(authorizedBeforeApply.secrets.webdav.baseUrl, fixture.secondServer.baseUrl)
  assert.deepEqual(bindingBeforeApply, authorizedBeforeApply.secrets.webdav.bindingId)
  assert.ok(bannerBeforeApply.includes(authorizedBeforeApply.secrets.webdav.baseUrl), `saved banner must name the applied server: ${bannerBeforeApply}`)
  assert.equal(first.controller.getSnapshot().drafts.baseUrl, 'https://draft.example.test/unsaved')
  assert.equal(first.controller.getSnapshot().drafts.collection, 'draft-folder')
  assert.equal(first.controller.getSnapshot().drafts.username, 'draft-owner')
})


test('a binding change around settings Preview never leaves a ready plan under the older server', async (t) => {
  for (const boundary of ['before-owner-preview', 'during-owner-preview', 'after-owner-preview']) {
    await t.test(boundary, async (subtest) => {
      const fixture = await makeNativeRealCoordinator(subtest)
      let armed = false
      let swapped = false
      let pendingSwap = null
      let second
      const swap = async (method, phase) => {
        if (!armed || swapped || method !== 'preview' || boundary !== phase) return
        swapped = true
        await nativeSaveAndConnect(second, fixture.firstWorld.server.url)
      }
      const first = makeRegisteredSlot(fixture.service, {
        beforeRpc: method => swap(method, 'before-owner-preview'),
        async afterRpc(method) {
          if (method === 'preview' && pendingSwap !== null) await pendingSwap
          else await swap(method, 'after-owner-preview')
        },
      })
      const originalPreview = fixture.coordinator.preview
      fixture.coordinator.preview = async (...args) => {
        const result = await originalPreview(...args)
        if (armed && !swapped && boundary === 'during-owner-preview') {
          swapped = true
          pendingSwap = nativeSaveAndConnect(second, fixture.firstWorld.server.url)
          await Promise.race([pendingSwap, new Promise(resolve => setImmediate(resolve))])
        }
        return result
      }
      second = makeRegisteredSlot(fixture.service)
      await first.controller.load(); await second.controller.load()
      await nativeSaveAndConnect(second, fixture.secondWorld.server.url)
      await nativeClick(first, 'refresh')
      assert.ok(nativeSavedConnectionBanner(first).includes(fixture.secondServer.baseUrl))
      armed = true
      await nativeSwitch(first, 'categorySkills', false)
      assert.equal(swapped, true)
      const actual = await fixture.service.status()
      assert.equal(actual.secrets.webdav.baseUrl, fixture.firstServer.baseUrl)
      const snapshot = first.controller.getSnapshot()
      const plan = snapshot.preview?.plan
      if (plan && ['ready', 'conflict'].includes(plan.status)) {
        assert.ok(nativeSavedConnectionBanner(first).includes(fixture.firstServer.baseUrl), 'an actionable plan must display the current owner binding')
        assert.deepEqual(snapshot.data.secrets.webdav.bindingId, actual.secrets.webdav.bindingId)
        assert.equal(actual.preview.valid, true, 'an actionable plan must still be the owner’s current observation')
        assert.equal(actual.preview.planRevision, snapshot.preview.observation.planRevision)
      } else {
        const actions = ['apply', 'firstAdoption', 'seed'].map(key => first.t(key))
        const enabled = first.nodes().filter(node => node.type === 'Button' && actions.includes(node.props.children) && !node.props.disabled)
        assert.deepEqual(enabled, [], 'a stale observation cannot be applied')
      }
    })
  }
})


test('a settings response adopts the owner-reconciled receipt before a failed preview', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoAvailable: true, undoRevision: 'old-receipt' })
  const { service, settings } = await makeService(coordinator)
  await settings.setUndoRevision('old-receipt')
  let failPreview = false
  const slot = makeRegisteredSlot(service, { beforeRpc(method) {
    if (failPreview && method === 'preview') throw new Error('synthetic preview failure')
  } })
  await slot.controller.load()
  assert.equal(slot.controller.getSnapshot().data.undoRevision, 'old-receipt')
  coordinator.state.status = coordinatorStatus({ undoAvailable: false, undoRevision: null })
  failPreview = true
  await nativeSwitch(slot, 'categorySkills', false)
  const data = slot.controller.getSnapshot().data
  assert.equal(data.undoRevision, null)
  assert.equal(data.settings.undoRevision, null, 'nested settings must use the same authoritative receipt state')
  assert.equal(slot.controller.getSnapshot().preview, null)
})

test('owner Preview rejects supplied stale and malformed credential IDs but keeps legacy calls', async () => {
  const coordinator = makeCoordinator()
  const credentials = createMemoryCredentials()
  const { service } = await makeService(coordinator, { credentials })
  const saved = await service.saveWebDav({ baseUrl: 'https://dav.example.test/owned', username: 'owner', password: 'fixture-local-value' })
  const before = coordinator.state.calls.filter(([method]) => method === 'preview').length
  for (const expectedBindingId of [undefined, null, [], 'invalid', Array(16), Array(16).fill(256)]) {
    await assert.rejects(() => service.preview({ expectedBindingId }), error => error.code === 'DSHSYNC_RECONNECT_REQUIRED')
  }
  assert.equal(coordinator.state.calls.filter(([method]) => method === 'preview').length, before)
  assert.equal((await service.preview({ expectedBindingId: saved.bindingId })).plan.status, 'ready')
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/owned', username: 'owner', password: 'fixture-replacement' })
  await assert.rejects(() => service.preview({ expectedBindingId: saved.bindingId }), error => error.code === 'DSHSYNC_RECONNECT_REQUIRED')
  credentials.records.set('dshsync/webdav', { kind: 'grant', payload: { baseUrl: 'https://dav.example.test/owned', username: 'owner', password: 'legacy-fixture' } })
  assert.equal((await service.preview({})).plan.status, 'ready', 'ID-less legacy owner calls remain valid')
  assert.equal(credentials.records.get('dshsync/webdav').payload.bindingId, undefined, 'Preview does not migrate the legacy record')
})


test('an Apply response cannot restore an old plan or receipt after another slot saves a new binding', async (t) => {
  for (const outcome of ['plan', 'applied']) {
    await t.test(outcome, async () => {
      const coordinator = makeCoordinator()
      if (outcome === 'plan') {
        coordinator.state.apply = {
          status: 'blocked', code: 'unresolved-conflict',
          plan: { status: 'conflict', mode: 'follow-server', revision: 'rev-adopt', firstJoin: false, items: [], conflicts: [{ key: 'plugin:one', reason: 'same-item' }], summary: { conflicts: 1 } },
          observation: { planRevision: 'rev-adopt', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
          confirmation: { required: false },
        }
      }
      const { service } = await makeService(coordinator)
      await service.saveWebDav({ baseUrl: 'https://first.example.test/folder', username: 'owner', password: 'fixture-local-value' })
      let replaced = false
      let second
      const first = makeRegisteredSlot(service, { async afterRpc(method) {
        if (method !== 'apply' || replaced) return
        replaced = true
        nativeInput(second, 'baseUrl', 'https://second.example.test')
        nativeInput(second, 'collection', 'folder')
        nativeInput(second, 'username', 'owner')
        nativeInput(second, 'password', 'fixture-local-value')
        await nativeClick(second, 'saveConnection')
        coordinator.state.status = coordinatorStatus({ undoAvailable: false, undoRevision: null, code: 'connection-changed' })
      } })
      second = makeRegisteredSlot(service)
      await first.controller.load(); await second.controller.load()
      await first.controller.preview({ silent: false })
      await nativeClick(first, 'firstAdoption')
      assert.equal(replaced, true)
      const snapshot = first.controller.getSnapshot()
      assert.equal(snapshot.data.secrets.webdav.baseUrl, 'https://second.example.test/folder')
      assert.equal(snapshot.preview, null, 'the old Apply result cannot arm another plan')
      assert.equal(snapshot.data.undoRevision, null, 'the previous binding cannot restore its undo receipt')
    })
  }
})


test('an unchanged binding retains an owner-confirmed conflict plan returned by Apply', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.apply = {
    status: 'blocked', code: 'unresolved-conflict',
    plan: { status: 'conflict', mode: 'follow-server', revision: 'rev-adopt', firstJoin: false, items: [], conflicts: [{ key: 'plugin:one', reason: 'same-item' }], summary: { conflicts: 1 } },
    observation: { planRevision: 'rev-adopt', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
    confirmation: { required: false },
  }
  const { service } = await makeService(coordinator)
  await service.saveWebDav({ baseUrl: 'https://first.example.test/folder', username: 'owner', password: 'fixture-local-value' })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  await nativeClick(slot, 'firstAdoption')
  assert.equal(slot.controller.getSnapshot().preview.plan.status, 'conflict')
  assert.equal(slot.controller.getSnapshot().preview.plan.conflicts[0].key, 'plugin:one')
})

test('a native legacy credential can still preview and apply without an identity write', async () => {
  const coordinator = makeCoordinator()
  const credentials = createMemoryCredentials()
  credentials.records.set('dshsync/webdav', { kind: 'grant', payload: { baseUrl: 'https://dav.example.test/owned', username: 'owner', password: 'legacy-fixture' } })
  let writes = 0
  const modifyRecord = credentials.modifyRecord
  credentials.modifyRecord = async (...args) => { writes += 1; return await modifyRecord(...args) }
  const { service } = await makeService(coordinator, { credentials })
  const slot = makeRegisteredSlot(service)
  await slot.controller.load()
  await nativeClick(slot, 'preview')
  assert.equal(slot.controller.getSnapshot().preview.plan.status, 'ready')
  await nativeClick(slot, 'firstAdoption')
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
  assert.equal(coordinator.state.calls.filter(([method]) => method === 'apply').length, 1)
  assert.equal(writes, 0)
  assert.equal(credentials.records.get('dshsync/webdav').payload.bindingId, undefined)
})


test('a successful Apply is not repeated or given a stale receipt if status verification fails', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoAvailable: true, undoRevision: 'prior-undo' })
  const { service, settings } = await makeService(coordinator)
  await service.saveWebDav({ baseUrl: 'https://first.example.test/folder', username: 'owner', password: 'fixture-local-value' })
  await settings.setUndoRevision('prior-undo')
  let failStatus = false
  const slot = makeRegisteredSlot(service, {
    beforeRpc(method) { if (method === 'status' && failStatus) throw new Error('synthetic status failure') },
    afterRpc(method) { if (method === 'apply') failStatus = true },
  })
  await slot.controller.load()
  assert.equal(slot.controller.getSnapshot().data.undoRevision, 'prior-undo')
  await nativeClick(slot, 'firstAdoption')
  assert.equal(coordinator.state.calls.filter(([method]) => method === 'apply').length, 1)
  assert.equal(slot.controller.getSnapshot().notice.kind, 'pending')
  assert.equal(slot.controller.getSnapshot().preview, null)
  assert.equal(slot.controller.getSnapshot().data.undoRevision, null)
})


test('Connect requires a fresh explicit action if another slot replaced its displayed connection', async (t) => {
  const fixture = await makeNativeRealCoordinator(t)
  const first = makeRegisteredSlot(fixture.service)
  const second = makeRegisteredSlot(fixture.service)
  await first.controller.load(); await second.controller.load()
  assert.equal(first.controller.getSnapshot().preview.plan.status, 'ready')
  nativeInput(second, 'baseUrl', fixture.secondWorld.server.url)
  nativeInput(second, 'collection', 'shared')
  nativeInput(second, 'username', 'owner')
  nativeInput(second, 'password', 'synthetic-fixture')
  await nativeClick(second, 'saveConnection')
  await nativeClick(first, 'connectSync')
  assert.equal(first.outbound.some(item => item.method === 'connect'), false)
  assert.equal(first.controller.getSnapshot().data.secrets.webdav.baseUrl, fixture.secondServer.baseUrl)
  assert.equal(first.controller.getSnapshot().preview, null)
  assert.equal(first.controller.getSnapshot().notice.kind, 'stale')
  await nativeClick(first, 'reconnectSync')
  assert.equal(first.controller.getSnapshot().preview.plan.status, 'ready')
  assert.equal(fixture.desktop.applyCount(), 0)
})


test('Forget immediately disarms the displayed sync state for its removed connection', async (t) => {
  const fixture = await makeNativeRealCoordinator(t)
  const slot = makeRegisteredSlot(fixture.service)
  await slot.controller.load()
  assert.equal(slot.controller.getSnapshot().data.sync.connected, true)
  assert.equal(slot.controller.getSnapshot().preview.plan.status, 'ready')
  await nativeClick(slot, 'forgetConnection')
  const snapshot = slot.controller.getSnapshot()
  assert.equal(snapshot.data.secrets.webdav.configured, false)
  assert.equal(snapshot.data.sync.connected, false)
  assert.equal(snapshot.data.sync.remote, null)
  assert.equal(snapshot.preview, null)
})


test('a later same-plan Preview cannot authorize the first slot’s stale observation', async (t) => {
  const fixture = await makeNativeRealCoordinator(t)
  let armed = false
  let interleaved = false
  let oldObservation
  let newObservation
  let second
  const first = makeRegisteredSlot(fixture.service, { async afterRpc(method, _input, value) {
    if (!armed || interleaved || method !== 'preview') return
    interleaved = true
    oldObservation = value.observation
    await republishNativeBackup(fixture)
    await second.controller.load()
    newObservation = second.controller.getSnapshot().preview?.observation
    assert.ok(newObservation)
    assert.equal(newObservation.planRevision, oldObservation.planRevision, 'the item plan stays identical')
    assert.notEqual(newObservation.headGeneration, oldObservation.headGeneration)
    assert.notEqual(newObservation.confirmationTag, oldObservation.confirmationTag)
  } })
  second = makeRegisteredSlot(fixture.service)
  await first.controller.load()
  armed = true
  await nativeClick(first, 'preview')
  assert.equal(interleaved, true)
  assert.equal(first.outbound.filter(item => item.method === 'preview').at(-1)?.response.ok, true)
  const current = first.controller.getSnapshot()
  await first.controller.apply({ firstUse: 'confirmFirstPull' })
  assert.equal(fixture.desktop.applyCount(), 0, 'a superseded observation cannot mutate the Desktop')
  assert.ok(current.preview === null || !['ready', 'conflict'].includes(current.preview.plan?.status), 'the older observation is not actionable')
})


test('Apply refuses an adopted observation superseded by another same-plan Preview', async (t) => {
  const fixture = await makeNativeRealCoordinator(t)
  const first = makeRegisteredSlot(fixture.service)
  const second = makeRegisteredSlot(fixture.service)
  await first.controller.load()
  const old = first.controller.getSnapshot().preview.observation
  await republishNativeBackup(fixture)
  await second.controller.load()
  const latest = second.controller.getSnapshot().preview.observation
  assert.equal(latest.planRevision, old.planRevision)
  assert.notEqual(latest.headGeneration, old.headGeneration)
  assert.notEqual(latest.confirmationTag, old.confirmationTag)
  const writesBefore = fixture.firstWorld.server.requests.filter(entry => ['PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY', 'PROPPATCH'].includes(entry.method)).length
  await nativeClick(first, 'firstAdoption')
  assert.equal(fixture.desktop.applyCount(), 0, 'a stale observed head cannot authorize a later cached observation')
  assert.equal(fixture.firstWorld.server.requests.filter(entry => ['PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY', 'PROPPATCH'].includes(entry.method)).length, writesBefore, 'a stale observation performs no DAV writes')
})

test('passphrase changes cannot rearm an in-flight owner Preview', async (t) => {
  for (const action of ['savePassphrase', 'forgetPassphrase']) {
    await t.test(action, async (subtest) => {
      const fixture = await makeNativeRealCoordinator(subtest)
      const first = makeRegisteredSlot(fixture.service)
      const second = makeRegisteredSlot(fixture.service)
      await first.controller.load(); await second.controller.load()
      let armed = true
      let release
      let observed
      const waiting = new Promise(resolve => { observed = resolve })
      const gate = new Promise(resolve => { release = resolve })
      subtest.after(() => release())
      const originalPreview = fixture.coordinator.preview
      fixture.coordinator.preview = async (...args) => {
        const result = await originalPreview(...args)
        if (armed) { armed = false; observed(); await gate }
        return result
      }
      const pendingPreview = nativeClick(first, 'preview')
      await waiting
      if (action === 'savePassphrase') nativeInput(second, 'passphrase', 'synthetic replacement passphrase')
      const changing = nativeClick(second, action)
      await Promise.race([changing, new Promise(resolve => setImmediate(resolve))])
      release()
      await Promise.all([pendingPreview, changing])
      const status = await fixture.service.status()
      assert.equal(status.preview.valid, false, 'passphrase change must leave the prior observation invalid')
      await first.controller.apply({ firstUse: 'confirmFirstPull' })
      assert.equal(fixture.desktop.applyCount(), 0)
    })
  }
})


test('a delayed Apply cannot overwrite a consumed or superseding same-binding receipt', async (t) => {
  for (const outcome of ['consumed', 'superseded']) {
    await t.test(outcome, async (subtest) => {
      const fixture = await makeNativeRealCoordinator(subtest)
      let firstReceipt
      let currentStatus
      let interleaved = false
      let second
      const first = makeRegisteredSlot(fixture.service, { async afterRpc(method, _input, value) {
        if (method !== 'apply' || interleaved) return
        interleaved = true
        firstReceipt = value.undoRevision
        assert.equal(typeof firstReceipt, 'string')
        await second.controller.refreshStatus()
        assert.equal(second.controller.getSnapshot().data.undoRevision, firstReceipt)
        await second.controller.undo()
        assert.equal(second.controller.getSnapshot().notice.kind, 'ok')
        if (outcome === 'superseded') {
          const local = fileItem('instruction', 'dsh-home', 'AGENTS.md', 'a new local before-image\n')
          fixture.desktop.setItem(local.item, local.blob)
          await second.controller.preview({ silent: false })
          assert.ok(['ready', 'conflict'].includes(second.controller.getSnapshot().preview?.plan?.status), JSON.stringify({ preview: second.controller.getSnapshot().preview, notice: second.controller.getSnapshot().notice }))
          const firstUse = second.controller.getSnapshot().preview?.confirmation?.firstPullConfirmationRequired ? 'confirmFirstPull' : null
          await second.controller.apply({ firstUse })
          assert.equal(second.controller.getSnapshot().notice.kind, 'ok')
        }
        currentStatus = await fixture.service.status()
        if (outcome === 'consumed') {
          assert.equal(currentStatus.sync.undoAvailable, false)
          assert.equal(currentStatus.undoRevision, null)
          assert.equal(currentStatus.lastResult.status, 'undone')
        } else {
          assert.equal(currentStatus.sync.undoAvailable, true)
          assert.equal(typeof currentStatus.undoRevision, 'string')
          assert.notEqual(currentStatus.undoRevision, firstReceipt)
        }
      } })
      second = makeRegisteredSlot(fixture.service)
      await first.controller.load(); await second.controller.load()
      await nativeClick(first, 'preview')
      await nativeClick(first, 'firstAdoption')
      assert.equal(interleaved, true)
      assert.ok(currentStatus, JSON.stringify(first.outbound.filter(item => item.method === 'apply').at(-1)?.response))
      const shown = first.controller.getSnapshot().data
      assert.equal(shown.undoRevision, currentStatus.undoRevision)
      assert.equal(shown.sync.undoAvailable, currentStatus.sync.undoAvailable)
      assert.equal(shown.sync.undoRevision ?? null, currentStatus.sync.undoRevision ?? null)
      assert.deepEqual(shown.lastResult, currentStatus.lastResult)
    })
  }
})


test('owner Apply checks and uses an observation before another slot can Preview', async (t) => {
  const fixture = await makeNativeRealCoordinator(t)
  const first = makeRegisteredSlot(fixture.service)
  const second = makeRegisteredSlot(fixture.service)
  await first.controller.load(); await second.controller.load()
  await first.controller.preview({ silent: false })
  assert.ok(first.nodes().some(node => node.type === 'Button' && node.props.children === first.t('firstAdoption')))
  let release
  let notify
  const entered = new Promise(resolve => { notify = resolve })
  const gate = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const events = []
  const originalApply = fixture.coordinator.apply
  const originalPreview = fixture.coordinator.preview
  fixture.coordinator.apply = async (...args) => {
    events.push('apply-enter')
    notify()
    await gate
    const result = await originalApply(...args)
    events.push('apply-complete')
    return result
  }
  fixture.coordinator.preview = async (...args) => {
    events.push('other-preview')
    return await originalPreview(...args)
  }
  const applying = first.controller.apply({ firstUse: 'confirmFirstPull' })
  await entered
  const previewing = second.controller.preview({ silent: false })
  await Promise.race([previewing, new Promise(resolve => setImmediate(resolve))])
  release()
  await Promise.all([applying, previewing])
  assert.ok(events.indexOf('other-preview') > events.indexOf('apply-complete'), `another Preview ran inside Apply: ${events.join(', ')}`)
  assert.equal(fixture.desktop.applyCount(), 1)
})


test('native Restore and restore-Undo use the current real owner observation', async (t) => {
  const fixture = await makeNativeRealCoordinator(t)
  const slot = makeRegisteredSlot(fixture.service)
  await slot.controller.load()
  await nativeClick(slot, 'preview')
  assert.equal(slot.controller.getSnapshot().preview.plan.status, 'ready')
  await slot.controller.restore()
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
  assert.deepEqual(fixture.desktop.capture().blobs.get(fixture.firstServer.marker.item.value.contentDigest), fixture.firstServer.marker.blob)
  const status = await fixture.service.status()
  assert.equal(status.sync.restoreAvailable, true)
  await slot.controller.restoreUndo()
  assert.equal(slot.controller.getSnapshot().notice.kind, 'ok')
  assert.equal((await fixture.service.status()).sync.restoreAvailable, false)
})


test('two identical Previews still require the current owner-issued observation', async (t) => {
  const fixture = await makeNativeRealCoordinator(t)
  let armed = false
  let prior
  let later
  let second
  const first = makeRegisteredSlot(fixture.service, { async afterRpc(method, _input, value) {
    if (!armed || prior !== undefined || method !== 'preview') return
    prior = value
    await second.controller.load()
    later = second.controller.getSnapshot().preview
    assert.equal(later.observation.planRevision, prior.observation.planRevision)
    assert.equal(later.observation.headGeneration, prior.observation.headGeneration)
    assert.equal(later.observation.confirmationTag, prior.observation.confirmationTag)
  } })
  second = makeRegisteredSlot(fixture.service)
  await first.controller.load()
  armed = true
  await nativeClick(first, 'preview')
  assert.ok(prior && later)
  assert.notDeepEqual(prior.observationId, later.observationId)
  assert.equal(first.controller.getSnapshot().preview, null)
  await first.controller.apply()
  assert.equal(fixture.desktop.applyCount(), 0)
})

test('owner actions reject a stale or malformed observation ID while legacy direct calls stay valid', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const first = await service.preview({})
  const second = await service.preview({})
  assert.ok(Array.isArray(first.observationId) && first.observationId.length === 16)
  assert.notDeepEqual(first.observationId, second.observationId)
  assert.deepEqual((await service.status()).preview.observationId, second.observationId)
  for (const expectedObservationId of [first.observationId, undefined, null, [], 'bad', Array(16), Array(16).fill(256)]) {
    await assert.rejects(() => service.apply({ revision: 'rev-adopt', choices: [], expectedObservationId }), error => error.code === 'DSHSYNC_RECONNECT_REQUIRED')
  }
  assert.equal(coordinator.state.calls.filter(([method]) => method === 'apply').length, 0)
  await assert.rejects(() => service.restore({ expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1', expectedObservationId: first.observationId }), error => error.code === 'DSHSYNC_RECONNECT_REQUIRED')
  assert.equal(coordinator.state.calls.filter(([method]) => method === 'restore').length, 0)
  assert.equal((await service.restore({ expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' })).status, 'restored')
  await service.preview({})
  assert.equal((await service.apply({ revision: 'rev-adopt', choices: [] })).status, 'applied')
})
