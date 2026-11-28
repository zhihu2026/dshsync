import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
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
  }
  const coordinator = {
    state,
    async status() { state.calls.push(['status']); return state.status },
    async preview(input) { state.calls.push(['preview', input]); return state.preview },
    async apply(input) { state.calls.push(['apply', input]); return state.apply },
    async restore(input) { state.calls.push(['restore', input]); return state.restore },
    async restoreUndo(input) { state.calls.push(['restoreUndo', input]); return state.restoreUndo },
    async recover() { state.calls.push(['recover']); return state.recover },
    async updateSettings(input) { state.calls.push(['updateSettings', input]); return input },
    async follow(input) { state.calls.push(['follow', input]); return input },
    async devices() { state.calls.push(['devices']); return state.status.devices },
  }
  return coordinator
}

async function makeService(coordinator) {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: createMemoryCredentials() })
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings, secrets, desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator },
  })
  return { service, settings, dir }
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
    coordinator.state.status = coordinatorStatus({ transaction: { state: 'confirmed', reason: null, restartRequired: false }, undoRevision: 'undo-recovered', restoreAvailable: true, restoreRevision: 'restore-after-recover' })
    return coordinator.state.recover
  }
  await controller.recover()
  assert.ok(coordinator.state.calls.some(([method]) => method === 'recover'))
  assert.equal(settings.get().undoRevision, 'undo-recovered')
  assert.equal(settings.get().lastRestore.restoreRevision, 'restore-after-recover')
  assert.equal(controller.getSnapshot().data.sync.transaction.state, 'confirmed')
  assert.equal(controller.getSnapshot().notice.kind, 'ok')
})

test('the page names the lower version peer instead of this device', async () => {
  const { Page } = loadPlugin().__test
  const cases = [
    { name: 'local is lower', lower: 'local', devices: [{ id: 'device-local', name: 'This Mac', version: '0.2.2-rc.4', current: true, upgradeRequired: false, trusted: true }, { id: 'device-peer', name: 'Peer Mac', version: '0.2.2-rc.5', current: false, upgradeRequired: true, trusted: true }], expectKey: 'upgradeSelfRow', absentKey: 'upgradePeerRow' },
    { name: 'peer is lower', lower: 'remote', devices: [{ id: 'device-local', name: 'This Mac', version: '0.2.2-rc.5', current: true, upgradeRequired: false, trusted: true }, { id: 'device-peer', name: 'Peer Mac', version: '0.2.2-rc.4', current: false, upgradeRequired: true, trusted: true }], expectKey: 'upgradePeerRow', absentKey: 'upgradeSelfRow' },
    { name: 'direction unknown', lower: null, devices: [{ id: 'device-local', name: 'This Mac', version: '0.2.2-rc.5', current: true, upgradeRequired: false, trusted: true }, { id: 'device-peer', name: 'Peer Mac', version: '0.2.2-rc.5-internal', current: false, upgradeRequired: true, trusted: true }], expectKey: 'versionUnknown', absentKey: 'upgradeSelfRow' },
  ]
  for (const entry of cases) {
    const coordinator = makeCoordinator()
    coordinator.state.status = coordinatorStatus({
      devices: entry.devices, upgradeFirst: entry.lower === null,
      version: { local: entry.devices[0].version, remote: entry.devices[1].version, comparison: null, equal: false, lowerDevice: entry.lower },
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
