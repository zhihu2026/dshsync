import test from 'node:test'
import assert from 'node:assert/strict'

const DAV_PASSWORD = 'dav-draft-u2jv70'
const PASS_DRAFT = 'pass-draft-w8lq3m'
const BINDING_ID = Array.from({ length: 16 }, (_, index) => index)

const registered = []
globalThis.window = {
  __ModuleLoader__: {
    load(definition) { registered.push(definition) },
  },
}

await import('../../src/client/client.js?test=1')

function fakeReact() {
  const createElement = (type, props, ...children) => {
    const merged = { ...(props ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children }
    if (typeof type === 'function') return type(merged)
    return { type, props: merged }
  }
  return {
    createElement,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: (effect) => { effect() },
    useMemo: (factory) => factory(),
    useRef: (value) => ({ current: value }),
    useId: () => 'test-id',
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
}

function fakePrimitives() {
  const component = (name) => (props) => ({ type: name, props })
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
  assert.ok(definition, 'client.js must register one module factory')
  assert.equal(definition.id, 'dshsync')
  const primitives = fakePrimitives()
  return definition.factory((name) => {
    if (name === 'react') return fakeReact()
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${name}`)
  })
}

function responseTable() {
  const status = {
    desktop: { profile: 'desktop', platform: 'darwin', supported: true, version: '0.2.2-rc.5', hostProtocolVersion: 4 },
    mode: 'follow-server',
    settings: {
      version: 1,
      mode: 'follow-server',
      follow: true,
      autoIntervalMinutes: 3,
      categories: { plugins: true, instructions: true, skills: true },
      lastResult: { at: '2026-11-28T00:00:00.000Z', status: 'applied', undoRevision: 'undo-1', replacement: { local: 1, remote: 0 } },
      lastRestore: null,
    },
    // The owner stores the effective base URL, which already names the collection.
    secrets: { passphrase: { configured: true }, webdav: { configured: true, baseUrl: 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD', username: 'alice', bindingId: BINDING_ID } },
    coordinator: { available: true, reason: null },
    sync: {
      vaultId: 'vault-1', deviceId: 'device-A', connected: true, paired: true,
      devices: [
        { id: 'device-A', name: 'MacBook', version: '0.2.2-rc.5', current: true, upgradeRequired: false },
        { id: 'device-B', name: 'Mac mini', version: '0.2.2-rc.4', current: false, upgradeRequired: true },
      ],
      upgradeFirst: 'device-B',
      remote: { valid: false, headGeneration: 'hg-1', confirmationTag: 'tag-1', invalid: { reason: 'schema-invalid' } },
      transaction: { state: 'restart-required', reason: 'no-hmr', restartRequired: true },
    },
    lastResult: { at: '2026-11-28T00:00:00.000Z', status: 'applied', undoRevision: 'undo-1', replacement: { local: 1, remote: 0 } },
    lastRestore: null,
    undoRevision: 'undo-1',
    transaction: { state: 'restart-required', reason: 'no-hmr', restartRequired: true },
  }
  const preview = {
    plan: {
      status: 'conflict', mode: 'follow-server', revision: 'rev-1', firstJoin: false,
      items: [{ key: 'plugin:alpha', kind: 'plugin', action: 'pull', previousLocal: null, previousRemote: { name: 'alpha' } }],
      conflicts: [{ key: 'plugin:beta', kind: 'plugin', reason: 'same-item' }],
      summary: { added: 1, updated: 0, removed: 0, kept: 0, conflicts: 1, localOnly: 0 },
      digests: { base: 'b', local: 'l', remote: 'r' },
    },
    confirmation: { required: false, headGeneration: 'hg-1', tag: 'tag-1' },
    localOnly: [{ key: 'plugin-config:llm#apiKey', label: 'API key', reason: 'device-local-field' }],
  }
  return {
    status,
    preview,
    // The real service stores the effective base URL, which already names the
    // collection as its last segment.
    saveWebDav: { baseUrl: 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD', username: 'alice', bindingId: BINDING_ID, collection: 'dsh备份' },
    provisionWebDavCollection: { collection: 'dsh备份', collectionUrl: 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD', parentUrl: 'https://dav.example.test/dav', created: true, alreadyExisted: false },
    savePassphrase: { passphrase: { configured: true } },
    forgetPassphrase: { passphrase: { configured: false } },
    forgetWebDav: { webdav: { configured: false } },
    updateSettings: { settings: status.settings, status },
    apply: { status: 'pending', transaction: { state: 'pending', restartRequired: true } },
    undo: { status: 'undone' },
    restore: { status: 'restored', revision: 'rev-restore', undoRevision: 'undo-restore' },
    restoreUndo: { status: 'undone' },
    repairRemote: { status: 'repaired', quarantineId: 'q-1' },
    devices: [],
    clearLastResult: { lastResult: null },
    connect: { vaultId: 'vault-1', deviceId: 'device-A', paired: true, devices: [] },
    backupStatus: { available: false, reason: 'not-installed', directoryConfigured: false, passphraseConfigured: false, versions: [], settings: { enabled: false, frequency: 'off', retain: 7 } },
    follow: { enabled: true, intervalMinutes: 15, nextPollAt: null, mode: 'follow-server' },
  }
}

function harness() {
  const plugin = loadPlugin()
  const calls = []
  const table = responseTable()
  let previewSequence = 0
  const call = async (method, args) => {
    calls.push([method, args])
    if (method === 'preview') {
      const observationId = Array(16).fill(++previewSequence)
      table.status = { ...table.status, preview: { valid: true, invalidated: false, observationId, planRevision: table.preview.observation?.planRevision ?? null } }
      return { ...table.preview, observationId }
    }
    if (method === 'restore' && table.restore?.status === 'restored') {
      const restoreRevision = table.restore.restoreRevision ?? table.restore.undoRevision
      table.status = { ...table.status, preview: { valid: false, invalidated: true }, lastRestore: { status: 'restored', revision: table.restore.revision, restoreRevision }, sync: { ...table.status.sync, restoreAvailable: true, restoreRevision } }
    }
    if (method === 'updateSettings') {
      const settings = { ...table.status.settings, ...args, categories: { ...table.status.settings.categories, ...args?.categories } }
      table.status = { ...table.status, settings, mode: settings.mode }
      return { ...table.updateSettings, settings, status: table.status }
    }
    if (method === 'saveWebDav') {
      // The owner stores the effective base URL: the address with the named
      // collection as its last segment, and the address itself when it
      // already names that collection.
      const raw = String(args?.baseUrl ?? '').trim()
      const name = String(args?.collection ?? '').trim()
      let effective = raw
      if (raw !== '' && name !== '') {
        const url = new URL(raw)
        const segments = url.pathname.split('/').filter((segment) => segment.length > 0)
        const last = segments.at(-1)
        let decodedLast = ''
        try { decodedLast = decodeURIComponent(last ?? '') } catch { decodedLast = last ?? '' }
        const root = `${url.origin}${url.pathname.replace(/\/+$/u, '')}`
        effective = decodedLast === name ? root : `${root}/${encodeURIComponent(name)}`
      }
      return { ...table[method], baseUrl: effective, collection: name === '' ? undefined : name }
    }
    return table[method]
  }
  const controller = plugin.__test.createController({ call })
  return { plugin, controller, calls, table }
}

test('the client plugin registers a native Plugins tab with DSH services', () => {
  const plugin = loadPlugin()
  assert.equal(plugin.name, 'dshsync')
  assert.ok(plugin.inject.includes('connection'))
  assert.ok(plugin.inject.includes('slots'))
  assert.ok(plugin.inject.includes('locale'))

  let registration
  const ctx = {
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    slots: {
      inject(name, factory) {
        assert.equal(name, 'settings.plugins.tab')
        factory()
      },
      register(options, component) { registration = { options, component } },
    },
    locale: {
      register() {},
      bind() { return (key) => key },
    },
    effect() {},
  }
  plugin.apply(ctx)
  assert.equal(registration.options.id, 'dshsync')
  assert.equal(registration.options.label(), 'tab')
  assert.equal(typeof registration.component, 'function')
})

test('the wire wrapper sends one named input argument per Host method', async () => {
  const plugin = loadPlugin()
  const payloads = []
  const table = responseTable()
  const observationId = Array(16).fill(1)
  let injectedController
  const ctx = {
    connection: { rpc: { call: async (channel, endpoint, payload) => {
      payloads.push([channel, endpoint, payload])
      if (endpoint === 'dshSync/preview') {
        table.status.preview = { valid: true, invalidated: false, observationId }
        return { ok: true, value: { ...table.preview, observationId } }
      }
      return { ok: true, value: endpoint === 'dshSync/status' ? table.status : table.preview }
    } } },
    slots: {
      inject(_name, factory) { factory() },
      register(options) { injectedController = options.inject().controller },
    },
    locale: { register() {}, bind() { return (key) => key } },
    effect() {},
  }
  plugin.apply(ctx)
  await injectedController.load()
  assert.deepEqual(payloads[0], ['/api', 'dshSync/status', { args: {} }])
  assert.deepEqual(payloads.find(([, endpoint]) => endpoint === 'dshSync/preview'), ['/api', 'dshSync/preview', {
    args: { input: {
      silent: true,
      categories: { plugins: true, instructions: true, skills: true },
      mode: 'follow-server',
      expectedBindingId: BINDING_ID,
    } },
  }])
  injectedController.selectConflict('plugin:beta', 'remote')
  await injectedController.apply()
  const applyCall = payloads.find(([, endpoint]) => endpoint === 'dshSync/apply')
  assert.equal(applyCall[2].args.input.revision, 'rev-1')
  assert.deepEqual(applyCall[2].args.input.expectedObservationId, observationId)
  await injectedController.forgetConnection()
  const forgetCall = payloads.find(([, endpoint]) => endpoint === 'dshSync/forgetWebDav')
  assert.deepEqual(forgetCall[2], { args: {} })
})

test('opening the page loads status and a silent read-only preview', async () => {
  const { controller, calls } = harness()
  await controller.load()
  assert.deepEqual(calls.map(([method]) => method), ['status', 'backupStatus', 'preview', 'status'])
  assert.deepEqual(calls.find(([method]) => method === 'preview')[1], {
    silent: true,
    categories: { plugins: true, instructions: true, skills: true },
    mode: 'follow-server',
    expectedBindingId: BINDING_ID,
  })
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.phase, 'ready')
  assert.equal(snapshot.data.sync.upgradeFirst, 'device-B')
  assert.equal(snapshot.preview.plan.conflicts.length, 1)
})

test('connection and passphrase saves call the host with typed drafts and clear password fields', async () => {
  const { controller, calls } = harness()
  await controller.load()
  controller.setDraft('baseUrl', 'https://dav.example.test/dav')
  controller.setDraft('username', 'alice')
  controller.setDraft('password', DAV_PASSWORD)
  await controller.saveConnection()
  // The owner typed an explicit address, so the collection draft stays as it
  // is and an explicit edit remains possible.
  assert.deepEqual(calls.at(-1), ['saveWebDav', {
    baseUrl: 'https://dav.example.test/dav',
    collection: 'dsh备份',
    username: 'alice',
    password: DAV_PASSWORD,
    vaultId: 'default',
  }])
  assert.equal(controller.getSnapshot().drafts.password, '')

  controller.setDraft('passphrase', PASS_DRAFT)
  await controller.savePassphrase()
  assert.deepEqual(calls.at(-1), ['savePassphrase', { passphrase: PASS_DRAFT }])
  assert.equal(controller.getSnapshot().drafts.passphrase, '')
})

test('category changes persist device-locally and refresh the silent preview', async () => {
  const { controller, calls } = harness()
  await controller.load()
  calls.length = 0
  await controller.setCategory('skills', false)
  assert.deepEqual(calls[0], ['updateSettings', { categories: { skills: false } }])
  assert.equal(calls[1][0], 'preview')
  assert.equal(calls[1][1].categories.skills, false)
  assert.equal(calls[1][1].silent, true)
})

test('ordinary Apply sends the revision and conflict choices while a restart remains pending', async () => {
  const { controller, calls } = harness()
  await controller.load()
  controller.selectConflict('plugin:beta', 'remote')
  calls.length = 0
  await controller.apply()
  const [method, args] = calls.find(([name]) => name === 'apply')
  assert.equal(method, 'apply')
  assert.equal(args.revision, 'rev-1')
  assert.equal(args.seed, false)
  assert.deepEqual(args.choices, [{ key: 'plugin:beta', choice: 'remote' }])
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.notice.kind, 'pending')
  assert.match(snapshot.notice.message, /quit|reopen|restart/i)
})

test('a blocked apply notice shows safe refusal codes, never a path or value', async () => {
  const { controller, table } = harness()
  table.apply = {
    status: 'blocked',
    code: 'projection-incomplete',
    message: 'the projection omitted a changed protected file',
    refusals: [
      { area: 'file', reason: 'private-profile', path: 'skills/example/linked-profile.yml' },
      { area: 'config', key: 'plugin-config:llm#apiKey', reason: 'device-local-field', value: 'secret-value' },
    ],
  }
  await controller.load()
  controller.selectConflict('plugin:beta', 'remote')
  await controller.apply()
  const notice = controller.getSnapshot().notice
  assert.equal(notice.kind, 'error')
  assert.match(notice.message, /projection-incomplete/)
  assert.match(notice.message, /file:private-profile/)
  assert.match(notice.message, /config:device-local-field/)
  assert.equal(notice.message.includes('skills/example'), false)
  assert.equal(notice.message.includes('secret-value'), false)
})

function harnessWithPreview(preview, statusOverrides = {}) {
  const plugin = loadPlugin()
  const calls = []
  const base = responseTable()
  const table = { ...base, status: { ...base.status, ...statusOverrides }, preview }
  let previewSequence = 0
  const call = async (method, args) => {
    calls.push([method, args])
    if (method === 'preview') {
      const observationId = Array(16).fill(++previewSequence)
      table.status = { ...table.status, preview: { valid: true, invalidated: false, observationId, planRevision: preview.observation?.planRevision ?? null } }
      return { ...preview, observationId }
    }
    return table[method]
  }
  const controller = plugin.__test.createController({ call })
  return { plugin, controller, calls }
}

function renderNodes(controller, t = key => key) {
  const { Page } = loadPlugin().__test
  const tree = Page({ t, controller })
  const nodes = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node === 'object' && node.props) {
      nodes.push(node)
      walk(node.props.children)
    }
  }
  walk(tree)
  return { tree, nodes }
}

test('Sync now reads and applies when the current preview was consumed', async () => {
  const { controller, calls, table } = harness()
  table.status.transaction = { state: 'confirmed' }
  table.status.sync.transaction = table.status.transaction
  table.status.settings = { ...table.status.settings, follow: false, autoIntervalMinutes: 0 }
  table.preview = { plan: { status: 'noop', mode: 'follow-server', revision: 'rev-open', firstJoin: false, conflicts: [] } }
  await controller.load()
  table.status.preview = { valid: false, invalidated: true, observationId: null }
  await controller.refreshStatus()
  assert.equal(controller.getSnapshot().preview, null)
  table.preview.plan = { ...table.preview.plan, status: 'ready', revision: 'rev-fresh' }
  table.apply = { status: 'applied' }
  calls.length = 0
  await clickButton(controller, renderNodes(controller).nodes.find(node => node.type === 'Button' && node.props.children === 'apply'))
  const actions = calls.filter(([method]) => ['preview', 'apply'].includes(method))
  assert.deepEqual(actions.map(([method]) => method), ['preview', 'apply'])
  assert.equal(actions[1][1].revision, 'rev-fresh')
  assert.equal(actions[1][1].confirmFirstPull, false)
  assert.equal(actions[1][1].seed, false)
})

test('a pending write leaves preview and recovery available but disables immediate sync', async () => {
  const status = responseTable().status
  const preview = { plan: { status: 'ready', revision: 'rev-pull', items: [], conflicts: [] } }
  for (const state of ['unknown', 'pending', 'restart-required', 'confirmed']) {
    const transaction = { state, reason: null, restartRequired: state === 'restart-required' }
    const { controller } = harnessWithPreview(preview, { transaction, sync: { ...status.sync, transaction } })
    await controller.load()
    const { nodes } = renderNodes(controller)
    const button = label => nodes.find(node => node.type === 'Button' && node.props.children === label)
    assert.equal(Boolean(button('preview').props.disabled), false, state)
    assert.equal(button('apply').props.disabled, state !== 'confirmed', state)
    assert.equal(button('recover').props.disabled, state === 'confirmed', state)
  }
})

test('a receive-only device waiting for the initial server backup cannot publish', async () => {
  const preview = {
    plan: { status: 'noop', mode: 'follow-server', revision: 'rev-wait', firstJoin: true, items: [], conflicts: [], summary: { total: 0, push: 0 }, digests: { base: null, local: 'l', remote: null } },
    confirmation: { required: false, kind: 'waiting-for-initial-snapshot', waitingForInitialSnapshot: true, seedRequired: false },
    guidance: { code: 'waiting-for-initial-snapshot', message: 'Waiting for an initial server snapshot' },
    firstSeed: { code: 'first-seed-requires-bidirectional', serverEmpty: true, configuredMode: 'follow-server', requiredMode: 'bidirectional', modeChangeRequired: true, seedAllowed: false },
  }
  const { controller, calls } = harnessWithPreview(preview)
  await controller.load()
  const { tree, nodes } = renderNodes(controller)
  assert.ok(JSON.stringify(tree).includes('firstSeedModeRequired'), 'the mode requirement is visible')
  assert.equal(nodes.some(node => node.type === 'Button' && node.props.children === 'seed'), false)
  assert.equal(calls.some(([method]) => method === 'apply'), false)
  assert.equal(controller.getSnapshot().data.settings.mode, 'follow-server', 'the configured mode stays unchanged')
})

test('a bidirectional empty server only publishes on the explicit initial backup button', async () => {
  const preview = {
    plan: { status: 'ready', mode: 'bidirectional', revision: 'rev-seed', firstJoin: true, items: [{ key: 'file:AGENTS.md', kind: 'instruction', action: 'push' }], conflicts: [], summary: { total: 1, push: 1 }, digests: { base: null, local: 'l', remote: null } },
    confirmation: { required: true, kind: 'initialize-publish', seedRequired: true, requiredInput: 'seed', headGeneration: 'hg-2', tag: 'tag-2' },
    firstSeed: { code: 'first-seed-bidirectional', serverEmpty: true, configuredMode: 'bidirectional', requiredMode: 'bidirectional', modeChangeRequired: false, seedAllowed: true },
  }
  const { controller, calls } = harnessWithPreview(preview, {
    mode: 'bidirectional',
    settings: { ...responseTable().status.settings, mode: 'bidirectional' },
    transaction: { state: 'confirmed' },
  })
  await controller.load()
  const { tree, nodes } = renderNodes(controller)
  assert.equal(JSON.stringify(tree).includes('firstSeedModeRequired'), false)
  assert.equal(calls.some(([method]) => method === 'apply'), false)
  const seed = nodes.find(node => node.type === 'Button' && node.props.children === 'seed')
  assert.ok(seed, 'initial publication has an explicit button')
  await clickButton(controller, seed)
  const applyCall = calls.find(([method]) => method === 'apply')
  assert.equal(applyCall[1].seed, true)
  assert.equal(applyCall[1].confirmFirstPull, false)
  assert.equal(applyCall[1].revision, 'rev-seed')
})

function clickButton(controller, button) {
  assert.ok(button, 'the action is visible')
  assert.notEqual(button.props.disabled, true, 'the action is enabled')
  return new Promise((resolve, reject) => {
    let busy = false
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('action did not finish')) }, 2000)
    const unsubscribe = controller.subscribe(() => {
      if (controller.getSnapshot().busy !== null) busy = true
      else if (busy) { clearTimeout(timer); unsubscribe(); resolve() }
    })
    button.props.onClick()
  })
}

test('a manual first import shows replacement and removal counts and only sends local adoption consent', async () => {
  const preview = {
    plan: { status: 'ready', mode: 'bidirectional', revision: 'rev-adopt', firstJoin: true, firstJoinAuthority: 'server',
      items: [{ key: 'instruction:existing', action: 'pull', overwritesLocal: true }], conflicts: [],
      summary: { pull: 2, deleteLocal: 1, overwritesLocal: 2, push: 0 }, digests: { base: null, local: 'l', remote: 'r' } },
    confirmation: { kind: 'first-join-server-authority', requiredInput: 'confirmFirstPull', firstPullConfirmationRequired: true },
  }
  const status = responseTable().status
  const { controller, calls } = harnessWithPreview(preview, {
    settings: { ...status.settings, mode: 'bidirectional', follow: false, autoIntervalMinutes: 0 },
    transaction: { state: 'confirmed' },
    sync: { ...status.sync, writeStrategy: 'unsupported', transaction: { state: 'confirmed' } },
  })
  await controller.load()
  const { tree, nodes } = renderNodes(controller, key => key === 'firstImportImpact' ? 'Replace {replaced}, remove {removed}' : key)
  assert.match(JSON.stringify(tree), /Replace 1, remove 1/u)
  assert.equal(nodes.some(node => node.type === 'Switch' && node.props.label === 'firstAdoption'), false)
  assert.equal(calls.some(([method]) => method === 'apply'), false)
  const adopt = nodes.find(node => node.type === 'Button' && node.props.children === 'firstAdoption')
  await clickButton(controller, adopt)
  assert.deepEqual(calls.find(([method]) => method === 'apply')[1], {
    revision: 'rev-adopt', choices: [], seed: false, confirmFirstPull: true, expectedObservationId: Array(16).fill(1),
  })
})

test('a first-publication CAS refusal previews the winner without a second write', async () => {
  const { controller, calls, table } = harness()
  const seed = {
    plan: { status: 'ready', mode: 'bidirectional', revision: 'rev-seed', firstJoin: true, conflicts: [], digests: { remote: null } },
    confirmation: { kind: 'initialize-publish', requiredInput: 'seed', seedRequired: true },
  }
  table.status = { ...table.status, mode: 'bidirectional', settings: { ...table.status.settings, mode: 'bidirectional' },
    sync: { ...table.status.sync, transaction: { state: 'confirmed' } }, transaction: { state: 'confirmed' } }
  table.preview = seed
  await controller.load()
  table.preview = {
    plan: { ...seed.plan, revision: 'rev-winner', firstJoinAuthority: 'server', digests: { remote: 'winner' }, summary: { pull: 1 } },
    confirmation: { kind: 'first-join-server-authority', requiredInput: 'confirmFirstPull', firstPullConfirmationRequired: true },
  }
  table.apply = { ...table.preview, status: 'blocked', code: 'confirmation-required' }
  await clickButton(controller, renderNodes(controller).nodes.find(node => node.type === 'Button' && node.props.children === 'seed'))
  assert.equal(calls.filter(([method]) => method === 'apply').length, 1)
  assert.equal(controller.getSnapshot().preview.plan.revision, 'rev-winner')
  assert.ok(renderNodes(controller).nodes.some(node => node.type === 'Button' && node.props.children === 'firstAdoption'))
})

test('sync progress shows both revisions and gives a recovery action after remote publication', async () => {
  const { controller, table } = harness()
  table.status.sync = {
    ...table.status.sync, transaction: { state: 'pending', reason: 'local-write-pending' },
    syncProgress: { phase: 'pending-local', remoteRevision: 'server-r2', appliedRevision: 'this-r1', code: 'local-write-pending' },
  }
  table.status.transaction = table.status.sync.transaction
  await controller.load()
  const labels = {
    syncProgressRemotePending: 'Server published, local application pending',
    syncProgressRemotePendingHint: 'Recover the pending local application',
    syncProgressRevisions: 'Server {remote} · Applied {applied}',
  }
  const { tree, nodes } = renderNodes(controller, key => labels[key] ?? key)
  const text = JSON.stringify(tree)
  assert.match(text, /Server published, local application pending/u)
  assert.match(text, /Recover the pending local application/u)
  assert.match(text, /server-r2/u)
  assert.match(text, /this-r1/u)
  assert.match(text, /local-write-pending/u)
  assert.equal(nodes.find(node => node.type === 'Button' && node.props.children === 'recover').props.disabled, false)
})

test('legacy archive cleanup status is a read-only hint', async () => {
  const { controller, calls, table } = harness()
  const hints = [
    ['legacy-cleanup-pending', 'legacyCleanupPending', 'Old server files await cleanup.'],
    ['legacy-cleanup-unproven-files', 'legacyCleanupRetained', 'Some old server files were kept.'],
    ['legacy-cleanup-source-changed', 'legacyCleanupSourceChanged', 'The legacy sync space changed.'],
    ['legacy-cleanup-conditional-delete-unsupported', 'legacyCleanupDeleteUnsupported', 'Conditional delete was refused.'],
  ]
  for (const [code, labelKey, label] of hints) {
    table.status.sync = { ...table.status.sync, code }
    await controller.load()
    const { nodes } = renderNodes(controller, key => key === labelKey ? label : key)
    assert.ok(nodes.some(node => node.props.role === 'status' && node.props.children === label))
    assert.ok(nodes.every(node => node.type !== 'Button' || node.props.children !== label))
  }
  assert.ok(calls.every(([method]) => ['status', 'preview', 'backupStatus'].includes(method)))
})

test('single-file preview and confirmation are usable without a configured backup directory or WebDAV', async () => {
  const { controller, calls, table } = harness()
  table.status = { ...table.status, coordinator: { available: false }, secrets: { webdav: { configured: false }, passphrase: { configured: false } } }
  table.backupImportPreview = { ok: true, status: 'ready', confirmationTag: 'confirm-a', preview: { itemCount: 4, fileCount: 3 }, summary: { added: 1, replaced: 2, removed: 1, skipped: 0 } }
  table.backupImportApply = { status: 'applied', undoTag: 'undo-a' }
  table.backupImportUndo = { status: 'undone' }
  await controller.load()
  const labels = { backupImportImpact: 'Add {added}, replace {replaced}, remove {removed}' }
  const rendered = () => renderNodes(controller, key => labels[key] ?? key)
  const select = label => rendered().nodes.find(node => node.type === 'Button' && node.props.children === label)
  const path = '/tmp/owned-one.seal'
  controller.setDraft('backupImportPath', path)
  controller.setDraft('backupImportPassphrase', PASS_DRAFT)
  await clickButton(controller, select('backupPreview'))
  assert.deepEqual(calls.find(([method]) => method === 'backupImportPreview'), ['backupImportPreview', { path, passphrase: PASS_DRAFT }])
  assert.equal(calls.some(([method]) => method === 'backupImportApply'), false)
  assert.match(JSON.stringify(rendered().tree), /Add 1, replace 2, remove 1/u)
  assert.equal(JSON.stringify(rendered().tree).includes(PASS_DRAFT), false)
  await clickButton(controller, select('backupImportApply'))
  assert.deepEqual(calls.find(([method]) => method === 'backupImportApply'), ['backupImportApply', { confirmationTag: 'confirm-a' }])
  await clickButton(controller, select('backupImportUndo'))
  assert.deepEqual(calls.find(([method]) => method === 'backupImportUndo'), ['backupImportUndo', { undoTag: 'undo-a' }])
  assert.equal(select('backupImportUndo'), undefined)
})

test('a restart-pending file import exposes recovery immediately', async () => {
  const { controller, table } = harness()
  table.status.coordinator.available = false
  table.status.transaction = { state: 'confirmed' }
  table.status.sync = null
  table.backupImportPreview = { ok: true, status: 'ready', confirmationTag: 'confirm-next', preview: { itemCount: 1, fileCount: 1 } }
  table.backupImportApply = { ok: false, status: 'pending', code: 'restart-pending', transaction: { state: 'pending', restartRequired: true } }
  await controller.load()
  controller.setDraft('backupImportPath', '/tmp/owned.dshbackup')
  await controller.previewBackupImport()
  const select = label => renderNodes(controller).nodes.find(node => node.type === 'Button' && node.props.children === label)
  await clickButton(controller, select('backupImportApply'))
  assert.equal(controller.getSnapshot().notice.kind, 'pending')
  assert.equal(select('recover').props.disabled, false)
})

test('a freshly opened page offers undo for the retained file import receipt', async () => {
  const { controller, calls, table } = harness()
  table.backupStatus.import = { status: 'applied', ok: true, undoTag: 'retained-file-import' }
  table.backupImportUndo = { status: 'undone', ok: true }
  await controller.load()
  const undo = renderNodes(controller).nodes.find(node => node.type === 'Button' && node.props.children === 'backupImportUndo')
  await clickButton(controller, undo)
  assert.deepEqual(calls.find(([method]) => method === 'backupImportUndo'), ['backupImportUndo', { undoTag: 'retained-file-import' }])
})

test('changing the single-file path disarms the old import confirmation', async () => {
  const { controller, calls, table } = harness()
  table.backupStatus.available = true
  table.backupImportPreview = { ok: true, confirmationTag: 'confirm-a', preview: { itemCount: 1, fileCount: 1 } }
  await controller.load()
  controller.setDraft('backupImportPath', '/tmp/owned-one.dshbackup')
  await controller.previewBackupImport()
  const select = () => renderNodes(controller).nodes.find(node => node.type === 'Button' && node.props.children === 'backupImportApply')
  const oldButton = select()
  assert.ok(oldButton)
  controller.setDraft('backupImportPath', '/tmp/owned-two.dshbackup')
  assert.equal(select(), undefined)
  oldButton.props.onClick()
  assert.equal(calls.some(([method]) => method === 'backupImportApply'), false)
})

test('restore and repair send the validated head generation and opaque tag', async () => {
  const { controller, calls } = harness()
  await controller.load()
  const observationId = controller.getSnapshot().preview.observationId
  calls.length = 0
  await controller.restore()
  assert.deepEqual(calls.find(([method]) => method === 'restore'), ['restore', { expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1', expectedObservationId: observationId }])
  assert.equal(controller.getSnapshot().notice.kind, 'ok')

  controller.setRepairConfirmed(false)
  await controller.repair()
  assert.equal(calls.some(([method]) => method === 'repairRemote'), false)
  controller.setRepairConfirmed(true)
  await controller.repair()
  assert.deepEqual(calls.find(([method]) => method === 'repairRemote'), ['repairRemote', { expectedHeadGeneration: 'hg-1', confirmationTag: 'tag-1' }])
})

test('a pending repair refreshes status so the recovery control appears immediately', async () => {
  const { controller, calls, table } = harness()
  await controller.load()
  table.repairRemote = { status: 'pending', transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true } }
  controller.setRepairConfirmed(true)
  calls.length = 0
  await controller.repair()
  assert.equal(calls[0][0], 'repairRemote')
  assert.ok(calls.some(([method]) => method === 'status'), 'pending repair refreshes authoritative status')
  assert.notEqual(controller.getSnapshot().data.transaction.state, 'confirmed')
})

test('undo and undo-restore use recorded revisions; clear result removes the summary', async () => {
  const { controller, calls } = harness()
  await controller.load()
  calls.length = 0
  await controller.undo()
  assert.deepEqual(calls.find(([method]) => method === 'undo'), ['undo', { revision: 'undo-1' }])
  await controller.restoreUndo()
  assert.deepEqual(calls.find(([method]) => method === 'restoreUndo'), ['restoreUndo', {}])

  await controller.clearLastResult()
  assert.equal(calls.at(-1)[0], 'clearLastResult')
})

test('the page renders DSH controls, password fields and restart guidance', async () => {
  const { controller } = harness()
  await controller.load()
  const { Page } = loadPlugin().__test
  const tree = Page({ t: (key) => key, controller })
  const nodes = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node === 'object' && node.props) {
      nodes.push(node)
      walk(node.props.children)
    }
  }
  walk(tree)
  const types = new Set(nodes.map(node => node.type).filter(type => typeof type === 'string'))
  assert.ok(types.has('h3'))
  assert.ok(nodes.some(node => node.type === 'Button'))
  assert.ok(nodes.some(node => node.type === 'Switch'))
  assert.ok(nodes.some(node => node.type === 'SegmentedControl'))
  const passwordInputs = nodes.filter(node => node.type === 'Input' && node.props.type === 'password')
  assert.deepEqual(passwordInputs.map(node => node.props['aria-label']), ['password', 'passphrase', 'backupImportPassphrase'])
  assert.equal(JSON.stringify(tree).includes(DAV_PASSWORD), false)
  assert.ok(JSON.stringify(tree).includes('restart'))
})

test('the connection page shows LAN HTTP approval, namespace help and saved-secret state without values', async () => {
  const { plugin, controller, calls, table } = harness()
  table.status.settings.allowPlainHttpEndpoints = ['http://192.168.233.200:8080']
  table.status.secrets.webdav.allowInsecureHttp = true
  table.status.secrets.webdav.baseUrl = 'http://192.168.233.200:8080/'
  table.status.secrets.webdav.vaultId = 'default'
  table.status.secrets.webdav.namespace = 'dshsync/v1/default/'
  await controller.load()
  const { Page } = plugin.__test
  const tree = Page({ t: key => key, controller })
  const nodes = []
  const walk = node => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node === 'object' && node.props) { nodes.push(node); walk(node.props.children) }
  }
  walk(tree)
  const text = JSON.stringify(tree)
  assert.ok(text.includes('namespaceHint'), 'the single-file help is visible')
  assert.ok(text.includes('http://192.168.233.200:8080/dshsync.seal'))
  assert.doesNotMatch(text, /dshsync\/v[12]\//u)
  assert.ok(text.includes('passwordSaved'), 'the saved WebDAV password state is shown without the value')
  assert.ok(text.includes('passphraseSaved'), 'the saved passphrase state is shown without the value')
  assert.ok(text.includes('allowedPrivateEndpoints'))
  const remove = nodes.find(node => node.type === 'Button' && node.props.children === 'removeEndpoint')
  assert.equal(remove.props.disabled, true, 'the current connection endpoint cannot revoke itself in place')
  assert.equal(text.includes('http://192.168.233.200:8080'), true)
  assert.equal(text.includes(DAV_PASSWORD), false)
  assert.equal(text.includes(PASS_DRAFT), false)

  controller.setDraft('baseUrl', 'http://192.168.233.201:8080')
  const needing = Page({ t: key => key, controller })
  assert.ok(JSON.stringify(needing).includes('allowPrivateEndpoint'), 'an unapproved private-LAN endpoint offers explicit approval')
  assert.equal(calls.some(([method]) => method === 'saveWebDav'), false)
})

test('the backup section renders settings and bounded versions before any import is armed', async () => {
  const { plugin, controller, table } = harness()
  table.backupStatus = {
    available: true,
    directoryConfigured: true,
    directoryName: 'DSHSYNC-Backups',
    passphraseConfigured: true,
    settings: { enabled: true, frequency: '6h', retain: 14 },
    schedule: { enabled: true, frequency: '6h', nextDueAt: '2026-01-01T06:00:00.000Z', due: false },
    versions: [
      { id: 'ok-1', createdAtIso: '2026-01-01T00:00:00.000Z', sizeBytes: 100, status: 'ok' },
      { id: 'locked-1', createdAtIso: '2025-12-01T00:00:00.000Z', sizeBytes: 50, status: 'locked' },
    ],
  }
  await controller.load()
  const { Page } = plugin.__test
  const tree = Page({ t: key => key, controller })
  const text = JSON.stringify(tree)
  for (const key of ['backupHeading', 'backupChooseFolder', 'backupPassphraseSaved', 'backupFrequency', 'backupRetain', 'backupNow', 'backupVersions', 'backupImportPath', 'backupPreview', 'backupPreviewHint']) {
    assert.ok(text.includes(key), `${key} is visible`)
  }
  const nodes = []
  const walk = node => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node === 'object' && node.props) { nodes.push(node); walk(node.props.children) }
  }
  walk(tree)
  const exportButtons = nodes.filter(node => node.type === 'Button' && node.props.children === 'backupExport')
  assert.equal(exportButtons.length, 2)
  assert.equal(exportButtons[0].props.disabled, false)
  assert.equal(exportButtons[1].props.disabled, true, 'locked versions are preserved but not exportable')
})

test('an inconclusive backup cadence shows verification-needed and only Verify on unclassified rows', async () => {
  const { plugin, controller, table } = harness()
  table.backupStatus = {
    available: true,
    directoryConfigured: true,
    directoryName: 'Backups',
    passphraseConfigured: true,
    settings: { enabled: true, frequency: '1h', retain: 7 },
    schedule: { enabled: true, frequency: '1h', due: false, nextDueAt: null, verificationRequired: true, cadence: { status: 'inconclusive', scanned: 200, total: 201, limit: 200 } },
    versions: [{ id: 'old-1', createdAtIso: '2026-01-01T00:00:00.000Z', sizeBytes: 10, status: 'unclassified' }],
    versionsTotal: 201,
    versionsOffset: 0,
    versionsLimit: 50,
  }
  await controller.load()
  const { Page } = plugin.__test
  const tree = Page({ t: key => key, controller })
  const text = JSON.stringify(tree)
  assert.ok(text.includes('backupVerificationNeeded'), 'no false next deadline; verification-needed is shown')
  assert.ok(text.includes('backupOlder'), 'older rows remain selectable')
  const nodes = []
  const walk = node => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node === 'object' && node.props) { nodes.push(node); walk(node.props.children) }
  }
  walk(tree)
  const buttons = nodes.filter(node => node.type === 'Button')
  assert.ok(buttons.some(node => node.props.children === 'backupVerify'))
  assert.equal(buttons.find(node => node.props.children === 'backupExport').props.disabled, true)
})

test('the native Connect flow saves the connection and provisions its own saved destination', async () => {
  const { controller, calls } = harness()
  await controller.load()
  controller.setDraft('baseUrl', 'https://dav.example.test/dav')
  controller.setDraft('collection', 'dsh备份')
  controller.setDraft('username', 'alice')
  controller.setDraft('password', DAV_PASSWORD)
  await controller.connectAndProvision()
  const saved = calls.find(([method]) => method === 'saveWebDav')
  const provisioned = calls.find(([method]) => method === 'provisionWebDavCollection')
  assert.ok(saved !== undefined)
  assert.ok(provisioned !== undefined)
  assert.equal(saved[1].collection, 'dsh备份')
  assert.equal(provisioned[1].collection, 'dsh备份')
  assert.equal(provisioned[1].expectedUrl, 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD')
  assert.deepEqual(provisioned[1].expectedBindingId, BINDING_ID)
  assert.equal(controller.getSnapshot().drafts.password, '')
})

test('the native Connect asserts the destination the saved connection actually names', async () => {
  const { controller, calls } = harness()
  await controller.load()
  controller.setDraft('baseUrl', 'https://dav.example.test/dav')
  controller.setDraft('collection', 'dsh备份')
  controller.setDraft('username', 'alice')
  controller.setDraft('password', DAV_PASSWORD)
  await controller.connectAndProvision()
  const provisioned = calls.find(([method]) => method === 'provisionWebDavCollection')
  assert.ok(provisioned !== undefined)
  // The saved base URL already names the collection, so the asserted
  // destination must be that URL and not the collection appended twice.
  assert.equal(provisioned[1].expectedUrl, 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD')
  assert.equal(provisioned[1].collection, 'dsh备份')
})

test('the native Connect reports an existing collection as usable rather than newly created', async () => {
  const { controller, calls, table } = harness()
  await controller.load()
  table.provisionWebDavCollection = {
    collection: 'dsh备份',
    collectionUrl: 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD',
    parentUrl: 'https://dav.example.test/dav',
    created: false,
    alreadyExisted: true,
  }
  controller.setDraft('baseUrl', 'https://dav.example.test/dav')
  controller.setDraft('collection', 'dsh备份')
  controller.setDraft('username', 'alice')
  controller.setDraft('password', DAV_PASSWORD)
  await controller.connectAndProvision()
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.collection?.alreadyExisted, true)
  assert.equal(snapshot.collection?.created, false)
  assert.equal(snapshot.notice?.kind, 'ok')
  assert.equal(calls.some(([method]) => method === 'provisionWebDavCollection'), true)
})

test('the plain-HTTP approval covers the effective child of a private-LAN root', async () => {
  const { controller, calls } = harness()
  await controller.load()
  controller.setDraft('baseUrl', 'http://192.168.233.200:8080/')
  controller.setDraft('collection', 'dsh备份')
  const before = calls.length
  await controller.approvePlainHttpEndpoint()
  const approved = calls.slice(before).find(([method]) => method === 'updateSettings')
  assert.ok(approved !== undefined, 'the approval must reach the owner')
  assert.equal(approved[1].approvePlainHttpEndpoint, 'http://192.168.233.200:8080/dsh%E5%A4%87%E4%BB%BD')
})

test('the plain-HTTP approval of a saved child URL is the child, not the root', async () => {
  const { controller, calls } = harness()
  await controller.load()
  controller.setDraft('baseUrl', 'http://192.168.233.200:8080/owned')
  controller.setDraft('collection', 'dsh备份')
  const before = calls.length
  await controller.approvePlainHttpEndpoint()
  const approved = calls.slice(before).find(([method]) => method === 'updateSettings')
  assert.ok(approved !== undefined)
  assert.equal(approved[1].approvePlainHttpEndpoint, 'http://192.168.233.200:8080/owned/dsh%E5%A4%87%E4%BB%BD')
})

test('the user root plus a Unicode folder approves, saves and provisions one child', async () => {
  const { controller, calls } = harness()
  await controller.load()
  controller.setDraft('baseUrl', 'http://192.168.233.200:8080/')
  controller.setDraft('collection', 'dsh备份')
  controller.setDraft('username', 'owner')
  controller.setDraft('password', DAV_PASSWORD)

  await controller.approvePlainHttpEndpoint()
  const approved = calls.find(([method]) => method === 'updateSettings')
  assert.ok(approved !== undefined)
  assert.equal(approved[1].approvePlainHttpEndpoint, 'http://192.168.233.200:8080/dsh%E5%A4%87%E4%BB%BD')

  await controller.connectAndProvision()
  const saved = calls.find(([method]) => method === 'saveWebDav')
  const provisioned = calls.find(([method]) => method === 'provisionWebDavCollection')
  assert.ok(saved !== undefined && provisioned !== undefined)
  assert.equal(saved[1].baseUrl, 'http://192.168.233.200:8080/')
  assert.equal(saved[1].collection, 'dsh备份')
  // One derivation: the asserted destination is the same child that was approved.
  assert.equal(provisioned[1].expectedUrl, 'http://192.168.233.200:8080/dsh%E5%A4%87%E4%BB%BD')
  assert.equal(provisioned[1].collection, 'dsh备份')
})

test('refreshing a saved binding adopts its collection and never doubles it', async () => {
  const { controller, calls } = harness()
  await controller.load()
  // The harness stores the effective base URL, exactly as the owner does.
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.drafts.baseUrl, 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD')
  assert.equal(snapshot.drafts.collection, 'dsh备份')
  await controller.connectAndProvision()
  const saved = calls.find(([method]) => method === 'saveWebDav')
  const provisioned = calls.find(([method]) => method === 'provisionWebDavCollection')
  assert.equal(saved[1].baseUrl, 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD')
  assert.equal(saved[1].collection, 'dsh备份')
  assert.equal(provisioned[1].expectedUrl, 'https://dav.example.test/dav/dsh%E5%A4%87%E4%BB%BD')
  assert.equal(provisioned[1].expectedUrl.includes('dsh备份/dsh备份'), false)
})

test('a saved custom folder is never silently given a second child', async () => {
  const { controller, calls, table } = harness()
  table.status = { ...table.status, secrets: { ...table.status.secrets, webdav: { configured: true, baseUrl: 'https://dav.example.test/my-own-folder', username: 'alice' } } }
  await controller.load()
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.drafts.collection, 'my-own-folder')
  await controller.saveConnection()
  const saved = calls.find(([method]) => method === 'saveWebDav')
  assert.equal(saved[1].baseUrl, 'https://dav.example.test/my-own-folder')
  assert.equal(saved[1].collection, 'my-own-folder')
})

test('a combined Connect that changes the binding clears cached receipts and preview consent', async () => {
  const { controller, calls, table } = harness()
  await controller.load()
  // Establish a preview state that the page is holding consent for.
  controller.setDraft('baseUrl', 'http://192.168.233.200:8080/')
  controller.setDraft('collection', 'dsh备份')
  controller.setDraft('username', 'owner')
  controller.setDraft('password', DAV_PASSWORD)
  const before = controller.getSnapshot()
  assert.ok(before.data?.undoRevision !== undefined)
  await controller.connectAndProvision()
  const after = controller.getSnapshot()
  // The harness saved a different base URL than the one already configured,
  // so the cached receipts and preview consent are dropped.
  assert.equal(after.preview, null)
  assert.equal(after.data?.undoRevision, null)
  assert.equal(calls.filter(([method]) => method === 'provisionWebDavCollection').length, 1)
})


test('Create this folder refuses an invalid draft instead of provisioning the prior binding', async () => {
  const { controller, calls } = harness()
  await controller.load()
  controller.setDraft('baseUrl', 'https://dav.example.test/owned//other')
  const before = calls.length
  await controller.provisionCollection()
  assert.equal(calls.slice(before).some(([method]) => method === 'provisionWebDavCollection'), false)
  assert.equal(controller.getSnapshot().notice.kind, 'error')
})


test('explicit unavailable or null owner undo state never falls back to an old receipt', async (t) => {
  for (const undoAvailable of [false, true]) {
    await t.test(`undoAvailable=${undoAvailable}`, async () => {
      const { controller, calls, table } = harness()
      table.status.undoRevision = 'stale-receipt'
      table.status.sync = { ...table.status.sync, undoAvailable, undoRevision: null }
      await controller.load()
      const { nodes } = renderNodes(controller)
      const undo = nodes.find(node => node.type === 'Button' && node.props.children === 'undo')
      assert.equal(undo.props.disabled, true)
      calls.length = 0
      await controller.undo()
      assert.equal(calls.some(([method]) => method === 'undo'), false)
    })
  }
})


test('explicit top-level unavailable undo status blocks a stale receipt without sync details', async () => {
  const { controller, calls, table } = harness()
  table.status.undoAvailable = false
  table.status.undoRevision = 'stale-receipt'
  table.status.sync = null
  await controller.load()
  const { nodes } = renderNodes(controller)
  assert.equal(nodes.find(node => node.type === 'Button' && node.props.children === 'undo').props.disabled, true)
  calls.length = 0
  await controller.undo()
  assert.equal(calls.some(([method]) => method === 'undo'), false)
})


function backupPickerHarness(pick) {
  const calls = []
  const table = responseTable()
  table.status.coordinator = { available: false }
  table.backupStatus = {
    available: true,
    directoryConfigured: true,
    directoryName: 'Previous Backups',
    passphraseConfigured: true,
    versions: [{ id: 'version-1', status: 'ok' }],
  }
  table.backupSetDirectory = { ...table.backupStatus, directoryName: 'New Backups' }
  table.backupExport = { filename: 'version-1.dshbackup', sizeBytes: 42 }
  let controller
  loadPlugin().apply({
    connection: { rpc: { call: async (channel, endpoint, payload) => {
      calls.push([channel, endpoint, payload])
      if (endpoint === 'directoryPicker/pick') return pick()
      const result = table[endpoint.replace('dshSync/', '')]
      if (result instanceof Error) return { ok: false, error: { code: result.code, message: result.message } }
      return { ok: true, value: result }
    } } },
    slots: {
      inject(_name, factory) { factory() },
      register(options) { controller = options.inject().controller },
    },
    locale: { register() {}, bind() { return key => key } },
    effect() {},
  })
  return { controller, calls, table }
}

const pickerUnavailableMessage = 'typert gateway: directoryPicker/pick: active Service "directoryPickerController" is unavailable'
const pickerCall = ['/api', 'directoryPicker/pick', { args: {} }]

test('rc.5 picker unavailability offers explicit backup and export paths through owner RPC', async () => {
  const { controller, calls } = backupPickerHarness(() => ({ ok: false, error: { code: 'directoryPickerController', message: pickerUnavailableMessage } }))
  await controller.load()
  calls.length = 0
  await controller.chooseBackupFolder()

  assert.deepEqual(calls, [pickerCall], 'the unavailable picker must not submit a path')
  assert.equal(controller.getSnapshot().notice.code, 'backupPickerUnavailable', controller.getSnapshot().notice.message)
  assert.equal(controller.getSnapshot().backup.directoryName, 'Previous Backups')
  const { nodes } = renderNodes(controller)
  const backupPath = nodes.find(node => node.type === 'Input' && node.props['aria-label'] === 'backupDirectoryPath')
  const exportPath = nodes.find(node => node.type === 'Input' && node.props['aria-label'] === 'backupExportDirectoryPath')
  assert.ok(backupPath && exportPath)
  assert.ok(nodes.some(node => node.type === 'Button' && node.props.children === 'backupSaveDirectory'))

  backupPath.props.onChange({ target: { value: '/fixture/New Backups' } })
  exportPath.props.onChange({ target: { value: '/fixture/Exports' } })
  assert.deepEqual(calls, [pickerCall], 'typing a path is not consent to save or export')
  await controller.chooseBackupFolder()
  await controller.exportBackupVersion('version-1')
  assert.deepEqual(calls, [
    pickerCall,
    ['/api', 'dshSync/backupSetDirectory', { args: { input: { path: '/fixture/New Backups' } } }],
    ['/api', 'dshSync/backupExport', { args: { input: { id: 'version-1', destinationDir: '/fixture/Exports' } } }],
  ])
  assert.equal(controller.getSnapshot().backup.directoryName, 'New Backups')
  assert.equal(controller.getSnapshot().notice.kind, 'ok')
})

test('export can discover a missing picker and show an owner path rejection separately', async () => {
  const { controller, calls, table } = backupPickerHarness(() => { throw new Error(pickerUnavailableMessage) })
  await controller.load()
  calls.length = 0
  await controller.exportBackupVersion('version-1')
  assert.deepEqual(calls, [pickerCall])
  assert.equal(controller.getSnapshot().notice.code, 'backupPickerUnavailable', controller.getSnapshot().notice.message)

  const message = 'The export destination is not a directory'
  table.backupExport = Object.assign(new Error(message), { code: 'DSHSYNC_BACKUP_EXPORT_INVALID' })
  controller.setDraft('backupExportDirectory', '/fixture/an-existing-file')
  await controller.exportBackupVersion('version-1')
  assert.deepEqual(calls[1], ['/api', 'dshSync/backupExport', { args: { input: { id: 'version-1', destinationDir: '/fixture/an-existing-file' } } }])
  assert.equal(controller.getSnapshot().notice.kind, 'error')
  assert.equal(controller.getSnapshot().notice.message, message)
  assert.equal(controller.getSnapshot().drafts.backupExportDirectory, '/fixture/an-existing-file')
})

test('an available picker routes both selected folders through the owner and treats cancellation as a no-op', async () => {
  let picked = '/fixture/New Backups'
  const { controller, calls } = backupPickerHarness(() => ({ ok: true, value: picked }))
  await controller.load()
  calls.length = 0
  await controller.chooseBackupFolder()
  picked = '/fixture/Exports'
  await controller.exportBackupVersion('version-1')
  assert.deepEqual(calls, [
    pickerCall,
    ['/api', 'dshSync/backupSetDirectory', { args: { input: { path: '/fixture/New Backups' } } }],
    pickerCall,
    ['/api', 'dshSync/backupExport', { args: { input: { id: 'version-1', destinationDir: '/fixture/Exports' } } }],
  ])
  const { backup, notice } = controller.getSnapshot()
  picked = null
  calls.length = 0
  await controller.chooseBackupFolder()
  await controller.exportBackupVersion('version-1')
  assert.deepEqual(calls, [pickerCall, pickerCall])
  assert.equal(controller.getSnapshot().backup, backup)
  assert.equal(controller.getSnapshot().notice, notice)
  assert.ok(!renderNodes(controller).nodes.some(node => node.props['aria-label'] === 'backupDirectoryPath'))
})

test('a valid no-change WebDAV preview omits the absent confirmation and retains real confirmation prompts', async () => {
  const { controller, table } = harness()
  table.preview = {
    plan: { status: 'noop', mode: 'follow-server', revision: 'rev-noop', firstJoin: false, items: [], conflicts: [] },
    confirmation: { required: false, kind: null },
  }
  await controller.load()
  const { nodes } = renderNodes(controller)
  assert.ok(nodes.some(node => node.props.children === 'planNoop'))
  assert.ok(!nodes.some(node => node.props.children === 'null'))

  table.preview = {
    plan: { status: 'noop', mode: 'follow-server', revision: 'rev-first', firstJoin: true, items: [], conflicts: [] },
    confirmation: { required: true, requiredInput: 'confirmFirstPull', firstPullConfirmationRequired: true },
  }
  await controller.preview()
  assert.ok(renderNodes(controller).nodes.some(node => node.type === 'Button' && node.props.children === 'firstAdoption'))
})

test('follow toggle recovers from interval=0 deadlock and settings edits stay silent before WebDAV/passphrase setup', async () => {
  const { controller, calls, table } = harness()
  table.preview = new Error('not configured')
  let settings = { ...table.status.settings, follow: false, autoIntervalMinutes: 0 }
  const customCall = async (method, args) => {
    calls.push([method, args])
    if (method === 'status') return { ...table.status, settings, secrets: { passphrase: { configured: false }, webdav: { configured: false } } }
    if (method === 'backupStatus') return table.backupStatus
    if (method === 'preview') throw Object.assign(new Error('口令缺失。'), { code: 'dshsync/passphrase' })
    if (method === 'follow') {
      if (args.enabled && args.intervalMinutes === 0) return { enabled: false, intervalMinutes: 0, mode: settings.mode }
      settings = { ...settings, follow: args.enabled, autoIntervalMinutes: args.intervalMinutes }
      return { status: 'blocked', code: 'passphrase', enabled: args.enabled, intervalMinutes: args.intervalMinutes, mode: settings.mode }
    }
    if (method === 'updateSettings') {
      settings = { ...settings, ...args, ...(args.autoIntervalMinutes === 0 && args.follow === undefined ? { follow: false } : {}) }
      return { settings, status: { ...table.status, settings } }
    }
    return table[method]
  }
  const ctrl = loadPlugin().__test.createController({ call: customCall })
  await ctrl.load()
  calls.length = 0

  await ctrl.setFollow(true)
  const followCall = calls.find(([m]) => m === 'follow')
  assert.deepEqual(followCall[1], { enabled: true, intervalMinutes: 3 })
  assert.equal(ctrl.getSnapshot().data.settings.follow, true)
  assert.equal(ctrl.getSnapshot().data.settings.autoIntervalMinutes, 3)

  await ctrl.setMode('bidirectional')
  assert.equal(ctrl.getSnapshot().notice, null, 'unconfigured preview error must not surface as a settings save failure')
  assert.equal(ctrl.getSnapshot().data.settings.mode, 'bidirectional')

  await ctrl.setInterval(0)
  assert.equal(ctrl.getSnapshot().data.settings.follow, false)
  await ctrl.setInterval(15)
  assert.equal(ctrl.getSnapshot().data.settings.follow, true)
  assert.equal(ctrl.getSnapshot().data.settings.autoIntervalMinutes, 15)
})

test('backup error hides empty-list claim, failed import omits zero counts, and unsupported write strategy disables apply and repair', async () => {
  const { controller, table } = harness()
  table.status.sync.writeStrategy = 'unsupported'
  table.status.sync.capabilities = { reasons: ['weak-etag'] }
  table.preview = {
    plan: { status: 'ready', mode: 'bidirectional', revision: 'rev-ready', items: [], conflicts: [] },
    observation: { planRevision: 'rev-ready', headGeneration: 'hg-1', confirmationTag: 'tag-1' },
    confirmation: { required: false },
    localOnly: [
      { key: 'plugin-config:llm#apiKey', label: 'API key', reason: 'device-local-field' },
      { key: 'plugin-config:alpha#theme', label: 'Theme', reason: 'local-override', action: 'resumeFollow' },
    ],
  }
  table.backupStatus = {
    available: true,
    directoryConfigured: true,
    directoryName: 'BrokenBackups',
    passphraseConfigured: true,
    versions: [],
    error: { code: 'INVALID_SETTINGS_FILE', message: 'Backup settings cannot be read from this folder' },
  }
  table.backupImportPreview = { ok: false, code: 'WRONG_PASSPHRASE', issues: ['bad passphrase'], preview: null }
  await controller.load()
  controller.setRepairConfirmed(true)
  controller.setDraft('backupImportPath', '/tmp/test.dshbackup')
  await controller.previewBackupImport()

  const { tree, nodes } = renderNodes(controller)
  const text = JSON.stringify(tree)
  assert.ok(text.includes('backupErrorTitle'))
  assert.ok(text.includes('INVALID_SETTINGS_FILE'))
  assert.equal(text.includes('backupEmpty'), false)
  assert.ok(text.includes('WRONG_PASSPHRASE'))
  assert.equal(text.includes('0 items'), false)
  assert.equal(nodes.some(n => n.type === 'Button' && n.props.children === 'refollow'), false)
  assert.equal(nodes.some(n => n.type === 'Button' && n.props.children === 'resumeFollow'), true)
  assert.equal(nodes.find(n => n.type === 'Button' && n.props.children === 'apply').props.disabled, true)
  assert.equal(nodes.find(n => n.type === 'Button' && n.props.children === 'repair').props.disabled, true)
})

test('overlapping controller.run calls retain busy until all operations settle', async () => {
  let releaseFirst
  let releaseSecond
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  const secondGate = new Promise(resolve => { releaseSecond = resolve })
  const { controller } = harness()
  const p1 = controller.run('first', () => firstGate)
  const p2 = controller.run('second', () => secondGate)
  assert.notEqual(controller.getSnapshot().busy, null)
  releaseFirst()
  await p1
  assert.notEqual(controller.getSnapshot().busy, null, 'busy stays active while second run is still pending')
  releaseSecond()
  await p2
  assert.equal(controller.getSnapshot().busy, null)
})
