import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createWebDavTransport } from '../../src/vault/index.mjs'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createDesktopFacts, createMemoryCredentials, tempDir } from './helpers.mjs'

const registered = []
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
    vaultId: 'vault-1', deviceId: 'device-local', connected: true, paired: true, mode: 'follow-server',
    devices: [], upgradeFirst: false,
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
    async apply(input) { state.calls.push(['apply', input]); return state.apply },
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
    async undo(input) { state.calls.push(['undo', input]); return { status: 'undone' } },
    async recover() { state.calls.push(['recover']); return state.recover },
    async repairRemote(input) { state.calls.push(['repairRemote', input]); return state.repairRemote },
    async updateSettings(input) { state.calls.push(['updateSettings', input]); return input },
    async automaticTick() { state.calls.push(['automaticTick']); return state.tick ?? { status: 'noop' } },
    async connect(input) {
      state.calls.push(['connect', input])
      const result = { paired: true, ...(state.connectResult ?? {}), deviceId: 'device-local', vaultId: state.connectResult?.vaultId ?? 'vault-1' }
      if (result.paired === false) {
        state.status = { ...state.status, paired: false }
        return result
      }
      if (state.status.vaultId !== result.vaultId) {
        state.status = coordinatorStatus({ vaultId: result.vaultId, deviceId: result.deviceId, paired: true, undoAvailable: false, undoRevision: null, restoreAvailable: false, restoreRevision: null })
      } else {
        state.status = { ...state.status, paired: true, deviceId: result.deviceId }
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
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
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
  const switches = nodes.filter(node => node.type === 'Switch')
  assert.ok(switches.some(node => node.props.label === 'firstAdoption'), 'the adoption switch has its own accessible label')
  assert.equal(switches.some(node => node.props.label === 'seed'), false, 'no seed switch for a server-first adoption')
  assert.ok(switches.some(node => node.props.label === 'firstAdoption'))

  controller.setSeed(true)
  await controller.apply()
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
  const switches = collect(tree).filter(node => node.type === 'Switch')
  assert.ok(switches.some(node => node.props.label === 'firstAdoption'))
  controller.setSeed(true)
  await controller.apply()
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
  const applyButton = collect(tree).find(node => node.type === 'Button' && node.props.children === 'apply')
  assert.equal(applyButton.props.disabled, false, 'a confirmable noop adoption enables Apply')
  controller.setSeed(true)
  await controller.apply()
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
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  const { Page } = loadPlugin().__test
  const applyButton = collect(Page({ t: key => key, controller })).find(node => node.type === 'Button' && node.props.children === 'apply')
  assert.equal(applyButton.props.disabled, true, 'the waiting noop is not an actionable adoption')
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
  controller.setSeed(true)
  await controller.apply()
  const preview = controller.getSnapshot().preview
  assert.equal(preview.confirmation.firstPullConfirmationRequired, true, 'the resolved confirmation replaces the unresolved preview')
  assert.equal(preview.plan.status, 'ready')
  assert.equal(controller.getSnapshot().resolvedChoices.length, 1)
  controller.setSeed(true)
  await controller.apply()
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
  controller.setSeed(true)
  await controller.apply()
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
  assert.equal(snapshot.seed, false)
  const { Page } = loadPlugin().__test
  const applyButton = collect(Page({ t: key => key, controller })).find(node => node.type === 'Button' && node.props.children === 'apply')
  assert.equal(applyButton.props.disabled, true)
  await controller.preview({ silent: false })
  const lastPreview = coordinator.state.calls.filter(([method]) => method === 'preview').at(-1)
  assert.equal(Object.hasOwn(lastPreview[1], 'planRevision'), false, 'a fresh preview after invalidation is unbound')
  assert.equal(Object.hasOwn(lastPreview[1], 'expectedHeadGeneration'), false)
})

test('a stale/reconnect Apply rejection clears preview and consent before any M6 apply', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  controller.setSeed(true)
  service.invalidatePreview()
  await controller.apply()
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.preview, null)
  assert.equal(snapshot.consentKey, null)
  assert.equal(coordinator.state.calls.some(([method]) => method === 'apply'), false, 'M7 refused before M6 apply')
  assert.equal(snapshot.notice.kind, 'stale')
})

test('a binding edit or successful pairing clears both action receipts immediately', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoRevision: 'undo-current', undoAvailable: true, restoreAvailable: true, restoreRevision: 'restore-current' })
  const { service, settings, secrets } = await makeService(coordinator)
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

  coordinator.state.connectResult = { paired: true, deviceId: 'device-local', vaultId: 'vault-2' }
  controller.setDraft('pairWith', 'device-peer')
  await controller.pairDevice()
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

test('same-binding Pair retains both independent receipts after its automatic refresh; changed binding clears', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ undoRevision: 'undo-current', undoAvailable: true, restoreAvailable: true, restoreRevision: 'restore-current' })
  coordinator.state.connectResult = { paired: true, deviceId: 'device-local', vaultId: 'vault-1' }
  const { service, settings } = await makeService(coordinator)
  await settings.recordLastRestore({ status: 'restored', restoreRevision: 'restore-current' })
  const controller = makeController(service)
  await controller.load()
  controller.setDraft('pairWith', 'device-peer')
  await controller.pairDevice()
  const { Page } = loadPlugin().__test
  const buttons = collect(Page({ t: key => key, controller })).filter(node => node.type === 'Button')
  assert.equal(controller.getSnapshot().data.sync.undoRevision, 'undo-current')
  assert.equal(controller.getSnapshot().data.sync.restoreRevision, 'restore-current')
  assert.equal(buttons.find(node => node.props.children === 'undo').props.disabled, false)
  assert.equal(buttons.find(node => node.props.children === 'restoreUndo').props.disabled, false)

  coordinator.state.connectResult = { paired: true, deviceId: 'device-local', vaultId: 'vault-2' }
  controller.setDraft('pairWith', 'device-peer')
  await controller.pairDevice()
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
  controller.setSeed(true)
  coordinator.state.apply = { status: 'pending', code: 'restart-pending', transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true } }
  coordinator.state.status = coordinatorStatus({ transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true } })
  await controller.apply()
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

test('an unconfirmed Pair clears the page and keeps the failure notice', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.connectResult = { paired: false, code: 'peer-unregistered', vaultId: 'vault-1' }
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  controller.setDraft('pairWith', 'device-unknown')
  await controller.pairDevice()
  assert.equal(controller.getSnapshot().preview, null, 'an unconfirmed Pair can still discard the observation')
  assert.equal(controller.getSnapshot().data.sync.paired, false)
  assert.equal(controller.getSnapshot().notice.kind, 'error')
  assert.match(controller.getSnapshot().notice.message, /peer-unregistered/)
})

test('saving or forgetting the passphrase immediately disarms the plan and consent', async () => {
  const coordinator = makeCoordinator()
  const { service } = await makeService(coordinator)
  const controller = makeController(service)
  await controller.load()
  await controller.preview({ silent: false })
  controller.setSeed(true)
  controller.setDraft('passphrase', 'pass-draft-w8lq3m')
  await controller.savePassphrase()
  assert.equal(controller.getSnapshot().preview, null)
  assert.equal(controller.getSnapshot().consentKey, null)

  await controller.preview({ silent: false })
  controller.setSeed(true)
  await controller.forgetPassphrase()
  assert.equal(controller.getSnapshot().preview, null)
  assert.equal(controller.getSnapshot().consentKey, null)
  assert.equal((await service.status()).preview.valid, false)
})

test('the page names the lower version peer instead of this device', async () => {
  const { Page } = loadPlugin().__test
  const cases = [
    { name: 'local is lower', lower: 'local', comparison: -1, expectKey: 'upgradeSelfRow', absentKey: 'upgradePeerRow', devices: [{ id: 'device-local', name: 'This Mac', version: '0.2.2-rc.4', current: true, upgradeRequired: false, trusted: true }, { id: 'device-peer', name: 'Peer Mac', version: '0.2.2-rc.5', current: false, upgradeRequired: true, trusted: true }] },
    { name: 'peer is lower', lower: 'remote', comparison: 1, expectKey: 'upgradePeerRow', absentKey: 'upgradeSelfRow', devices: [{ id: 'device-local', name: 'This Mac', version: '0.2.2-rc.5', current: true, upgradeRequired: false, trusted: true }, { id: 'device-peer', name: 'Peer Mac', version: '0.2.2-rc.4', current: false, upgradeRequired: true, trusted: true }] },
    { name: 'equal precedence identity difference', lower: 'remote', comparison: 0, equal: false, expectKey: 'versionUnknown', absentKey: 'upgradePeerRow', devices: [{ id: 'device-local', name: 'This Mac', version: '0.2.2-rc.5', current: true, upgradeRequired: false, trusted: true }, { id: 'device-peer', name: 'Peer Mac', version: '0.2.2-rc.5-internal', current: false, upgradeRequired: true, trusted: true }] },
    { name: 'untrusted peer is never named', lower: 'remote', comparison: 1, expectKey: 'versionUnknown', absentKey: 'upgradePeerRow', devices: [{ id: 'device-local', name: 'This Mac', version: '0.2.2-rc.5', current: true, upgradeRequired: false, trusted: true }, { id: 'device-peer', name: 'Peer Mac', version: '0.2.2-rc.4', current: false, upgradeRequired: true, trusted: false }] },
  ]
  for (const entry of cases) {
    const coordinator = makeCoordinator()
    coordinator.state.status = coordinatorStatus({
      devices: entry.devices, upgradeFirst: true,
      version: { local: entry.devices[0].version, remote: entry.devices[1].version, comparison: entry.comparison, equal: entry.equal ?? (entry.comparison !== 0), lowerDevice: entry.lower },
    })
    const { service } = await makeService(coordinator)
    const controller = makeController(service)
    await controller.load()
    const text = JSON.stringify(Page({ t: key => key, controller }))
    assert.ok(text.includes(entry.expectKey), `${entry.name}: shows ${entry.expectKey}`)
    assert.equal(text.includes(entry.absentKey), false, `${entry.name}: must not show ${entry.absentKey}`)
    assert.equal(text.includes('upgradeFirst'), false, `${entry.name}: never names this device via the old string`)
  }
})

test('a saved connection still says the seal passphrase and pairing are needed', async () => {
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

test('the next-steps hint disappears once the passphrase is saved and a device is paired', async () => {
  const coordinator = makeCoordinator()
  coordinator.state.status = coordinatorStatus({ paired: true })
  const { service } = await makeService(coordinator)
  await service.saveWebDav({ baseUrl: 'https://dav.example.test/dav', collection: 'dsh备份', username: 'alice', password: 'dav-password-value' })
  await service.savePassphrase({ passphrase: 'seal-passphrase-value' })
  const controller = makeController(service)
  await controller.load()
  const { Page } = loadPlugin().__test
  const nodes = collect(Page({ t: key => key, controller }))
  const hints = nodes.filter(node => node.type === 'p' && node.props.children === 'connectionNextSteps')
  assert.equal(hints.length, 0, 'a fully set up connection needs no further step')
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
  controller.setSeed(true)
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
