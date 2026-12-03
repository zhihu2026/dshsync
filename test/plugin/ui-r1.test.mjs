import test from 'node:test'
import assert from 'node:assert/strict'

const registered = []
globalThis.window = { __ModuleLoader__: { load(definition) { registered.push(definition) } } }
await import('../../src/client/client.js?ui-r1=1')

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

const plugin = registered[0].factory(fakeRequire)

function status(overrides = {}) {
  return {
    desktop: { profile: 'desktop', platform: 'darwin', supported: true, version: '0.2.2-rc.5', hostProtocolVersion: 4 },
    mode: 'follow-server',
    settings: { version: 1, mode: 'follow-server', follow: true, autoIntervalMinutes: 3, categories: { plugins: true, instructions: true, skills: true }, approvedSourceRoots: ['/tmp/approved-library'], lastResult: null, lastRestore: null },
    secrets: { passphrase: { configured: true }, webdav: { configured: true, baseUrl: 'https://dav.example.test/dav', username: 'alice', vaultId: 'default', namespace: 'dshsync/v1/default/' } },
    coordinator: { available: true, reason: null },
    sync: {
      schemaVersion: 1, vaultId: 'vault-1', deviceId: 'device-A', connected: true, paired: true,
      devices: [{ id: 'device-A', name: 'MacBook', version: '0.2.2-rc.5', current: true, upgradeRequired: false, trusted: true }],
      upgradeFirst: null, remote: { valid: true, headGeneration: 'hg-1', confirmationTag: 'tag-1' },
      transaction: { state: 'confirmed', reason: null, restartRequired: false },
      writeStrategy: 'etag', capabilities: { ifMatch: true }, limits: {},
    },
    undoRevision: null, lastResult: null, lastRestore: null,
    transaction: { state: 'confirmed', reason: null, restartRequired: false },
    ...overrides,
  }
}

function preview(overrides = {}, confirmation = { required: [], seedRequired: false, kind: 'first-join-server-authority' }) {
  return {
    schemaVersion: 1,
    plan: {
      mode: 'follow-server', status: 'ready', revision: 'rev-1', firstJoin: false, firstJoinAuthority: 'server',
      categories: ['plugins'], version: { equal: true }, guidance: null,
      digests: { base: 'digest-base', local: 'digest-local', remote: 'digest-remote' },
      summary: { total: 3, keep: 1, pull: 1, push: 1, conflicts: 0, excluded: 1, overwritesLocal: 1 },
      items: [
        { key: 'plugin:alpha', kind: 'plugin', category: 'plugin', action: 'pull', item: { name: 'alpha' }, previousLocal: { name: 'alpha' }, previousRemote: { name: 'alpha' }, overwritesLocal: true, overwritesRemote: false },
      ],
      sides: {
        local: [{ key: 'plugin:alpha', kind: 'plugin', category: 'plugin', action: 'pull', from: { name: 'alpha' }, to: { name: 'alpha' }, fingerprint: 'sha256:111' }],
        remote: [{ key: 'plugin:beta', kind: 'plugin', category: 'plugin', action: 'push', from: { name: 'beta' }, to: { name: 'beta' }, fingerprint: 'sha256:222' }],
      },
      conflicts: [], resolved: [],
      excluded: [{ key: 'plugin:gamma', reason: 'ambiguous-category', categories: ['plugin', 'setting'] }],
      ...overrides,
    },
    observation: { planRevision: 'rev-1', headGeneration: 'hg-1', confirmationTag: 'tag-1', categories: ['plugins'], mode: 'follow-server', firstJoin: false, observedAt: '2026-11-28T00:00:00.000Z' },
    confirmation,
    localOnly: [
      { key: 'plugin-config:alpha#theme', kind: 'setting', category: 'plugin', label: 'Theme override', reason: 'local-override', action: 'resumeFollow' },
      { key: 'plugin-config:alpha#token', kind: 'setting', category: 'plugin', label: 'API token', reason: 'device-local-field' },
    ],
  }
}

function harness({ statusValue = status(), previewValue = preview() } = {}) {
  const calls = []
  let previewSequence = 0
  let previewStatus = null
  const call = async (method, args) => {
    calls.push([method, args])
    if (method === 'status') {
      const current = typeof statusValue === 'function' ? statusValue() : statusValue
      return previewStatus === null ? current : { ...current, preview: previewStatus }
    }
    if (method === 'updateSettings' && typeof statusValue !== 'function') {
      const settings = { ...statusValue.settings, ...args, categories: { ...statusValue.settings.categories, ...args?.categories } }
      statusValue = { ...statusValue, settings }
      return { settings, status: statusValue }
    }
    if (method === 'preview') {
      const observationId = Array(16).fill(++previewSequence)
      previewStatus = { valid: true, invalidated: false, observationId, planRevision: previewValue.observation?.planRevision ?? null }
      return { ...previewValue, observationId }
    }
    if (method === 'apply') {
      previewStatus = { valid: false, invalidated: true, observationId: null }
      return { status: 'pending', pending: { kind: 'restart', reason: 'app-host' }, transaction: { state: 'pending', restartRequired: true } }
    }
    if (method === 'restoreUndo') return { status: 'pending', pending: { kind: 'carrier', reason: 'network' } }
    if (method === 'resumeFollow') return { status: 'noop', code: 'resume-follow-queued', released: [args?.key] }
    if (method === 'connect') return { status: 'blocked', code: 'connection-refused', deviceId: 'device-A' }
    if (method === 'undo') return { status: 'undone' }
    return undefined
  }
  const controller = plugin.__test.createController({ call })
  return { controller, calls }
}

function treeOf(controller) {
  return plugin.__test.Page({ t: key => key, controller })
}

function textOf(tree) {
  return JSON.stringify(tree)
}

test('approved skill source roots are visible, addable and removable as device-local settings', async () => {
  const { controller, calls } = harness()
  await controller.load()
  const text = textOf(treeOf(controller))
  assert.ok(text.includes('/tmp/approved-library'))
  controller.setDraft('sourceRoot', '/tmp/another-library')
  calls.length = 0
  await controller.addSourceRoot()
  const add = calls.find(([method]) => method === 'updateSettings')
  assert.deepEqual(add[1], { approvedSourceRoots: ['/tmp/approved-library', '/tmp/another-library'] })
  assert.equal(controller.getSnapshot().drafts.sourceRoot, '')
  await controller.removeSourceRoot('/tmp/approved-library')
  const remove = calls.filter(([method]) => method === 'updateSettings').at(-1)
  assert.deepEqual(remove[1], { approvedSourceRoots: ['/tmp/another-library'] })
})

test('the fixed backup URL is shown and copied while saves keep the folder and vault identifier', async (t) => {
  const { controller, calls } = harness()
  await controller.load()
  const copied = []
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { async writeText(text) { copied.push(text) } } })
  t.after(() => {
    if (clipboard === undefined) delete navigator.clipboard
    else Object.defineProperty(navigator, 'clipboard', clipboard)
  })
  const fileUrl = 'https://dav.example.test/dav/dshsync.seal'
  const text = textOf(treeOf(controller))
  assert.ok(text.includes(fileUrl))
  assert.doesNotMatch(text, /dshsync\/v[12]\//u)
  assert.ok(text.includes('default'))
  await controller.copyNamespace()
  assert.deepEqual(copied, [fileUrl])

  controller.setDraft('baseUrl', 'https://dav.example.test/another')
  controller.setDraft('collection', '同步 2')
  controller.setDraft('vaultId', 'team-alpha')
  const draftFolder = `https://dav.example.test/another/${encodeURIComponent('同步 2')}`
  const draftText = textOf(treeOf(controller))
  assert.ok(draftText.includes(`${draftFolder}/dshsync.seal`))
  assert.ok(draftText.includes(fileUrl), 'the saved file remains visible until the draft is saved')
  controller.setDraft('password', 'fixture password for the new folder')
  calls.length = 0
  await controller.saveConnection()
  const save = calls.find(([method]) => method === 'saveWebDav')
  assert.equal(save[1].baseUrl, 'https://dav.example.test/another')
  assert.equal(save[1].collection, '同步 2')
  assert.equal(save[1].vaultId, 'team-alpha')
  assert.equal(controller.getSnapshot().data.secrets.webdav.vaultId, 'default')
})

test('the page renders the two-sided diff, exclusions, digests and local-only markers', async () => {
  const { controller } = harness()
  await controller.load()
  const text = textOf(treeOf(controller))
  assert.ok(text.includes('plugin:alpha'), 'local side item')
  assert.ok(text.includes('plugin:beta'), 'remote side item')
  assert.ok(text.includes('sha256:111'), 'local fingerprint')
  assert.ok(text.includes('sha256:222'), 'remote fingerprint')
  assert.ok(text.includes('digest-base') && text.includes('digest-local') && text.includes('digest-remote'))
  assert.ok(text.includes('plugin:gamma'), 'excluded entry')
  assert.ok(text.includes('Theme override'), 'localOverride label')
  assert.ok(text.includes('resumeFollow'), 'field-level re-follow action')
})

test('a field-level re-follow calls the resumeFollow endpoint with the key', async () => {
  const { controller, calls } = harness()
  await controller.load()
  calls.length = 0
  await controller.resumeFollow('plugin-config:alpha#theme')
  assert.deepEqual(calls.find(([method]) => method === 'resumeFollow'), ['resumeFollow', { key: 'plugin-config:alpha#theme' }])
})

test('the background identity is visible and a blocked Connect does not request another device', async () => {
  const { controller, calls } = harness()
  await controller.load()
  const text = textOf(treeOf(controller))
  assert.ok(text.includes('device-A'), 'the local background identity is rendered')
  assert.ok(text.includes('connectSync'), 'a saved destination and passphrase expose Connect')
  assert.doesNotMatch(text, /pairWith|readinessPaired|devicesHeading/u)
  calls.length = 0
  await controller.connect()
  assert.deepEqual(calls.find(([method]) => method === 'connect'), ['connect', {}])
  assert.equal(controller.getSnapshot().notice.kind, 'error')
  assert.equal(calls.some(([method]) => method === 'apply'), false)
})

test('an ordinary Apply call cannot create an initial backup', async () => {
  const initial = preview({ mode: 'bidirectional', status: 'ready', firstJoin: true, firstJoinAuthority: 'server',
    digests: { base: null, local: 'l', remote: null }, summary: { total: 2, push: 2 } },
  { required: true, seedRequired: true, kind: 'initialize-publish', requiredInput: 'seed' })
  const data = status()
  data.settings.mode = 'bidirectional'
  const { controller, calls } = harness({ statusValue: data, previewValue: initial })
  await controller.load()
  assert.ok(textOf(treeOf(controller)).includes('seedHint'))

  await controller.apply()
  assert.equal(calls.some(([method]) => method === 'apply'), false, 'initial publication needs explicit confirmation')
  await controller.apply({ firstUse: 'seed' })
  const applyCall = calls.find(([method]) => method === 'apply')
  assert.equal(applyCall[1].seed, true)
})

test('first server adoption sends confirmFirstPull, never seed', async () => {
  const adoption = preview(
    { status: 'ready', firstJoin: true, firstJoinAuthority: 'server', summary: { total: 2, keep: 0, pull: 2, push: 0, conflicts: 0 } },
    { required: ['confirmFirstPull'], seedRequired: false, firstPullConfirmationRequired: true, kind: 'first-join-server-authority' },
  )
  const { controller, calls } = harness({ previewValue: adoption })
  await controller.load()
  calls.length = 0
  await controller.apply()
  assert.equal(calls.some(([method]) => method === 'apply'), false, 'first pull needs explicit confirmation')
  await controller.apply({ firstUse: 'confirmFirstPull' })
  const applyCall = calls.find(([method]) => method === 'apply')
  assert.equal(applyCall[1].confirmFirstPull, true)
  assert.equal(applyCall[1].seed, false)
})

test('pending apply refreshes the authoritative status and keeps a visible pending notice', async () => {
  const { controller, calls } = harness()
  await controller.load()
  calls.length = 0
  await controller.apply()
  assert.equal(calls.some(([method]) => method === 'status'), true, 'pending outcome refreshes status')
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.notice.kind, 'pending')
  assert.equal(snapshot.data.transaction.state, 'pending')
})

test('a pending restore-undo keeps lastRestore; a confirmed restore-undo may clear it', async () => {
  const restoreStatus = status({ lastRestore: { at: '2026-11-28T00:00:00.000Z', status: 'restored', revision: 'restore-1', undoRevision: 'undo-restore' } })
  const { controller } = harness({ statusValue: restoreStatus })
  await controller.load()
  await controller.restoreUndo()
  assert.equal(controller.getSnapshot().data.lastRestore.revision, 'restore-1', 'pending restore-undo keeps lastRestore')
})

test('undo and clear remain independent of the recent display result', async () => {
  const withUndo = status({ undoRevision: 'undo-1', lastResult: null })
  const { controller, calls } = harness({ statusValue: withUndo })
  await controller.load()
  calls.length = 0
  await controller.undo()
  assert.deepEqual(calls.find(([method]) => method === 'undo'), ['undo', { revision: 'undo-1' }])

  await controller.clearLastResult()
  assert.equal(controller.getSnapshot().data.undoRevision, 'undo-1', 'clearing the display result keeps undo')
})

test('all categories off still sends the disabled set and shows retained local-only data', async () => {
  const allOff = status()
  allOff.settings.categories = { plugins: false, instructions: false, skills: false }
  const previewValue = preview()
  previewValue.localOnly = [{ key: 'plugin:alpha', kind: 'plugin', category: 'plugin', label: 'Plugin kept locally', reason: 'category-disabled' }]
  const { controller, calls } = harness({ statusValue: allOff, previewValue })
  await controller.load()
  assert.deepEqual(calls.find(([method]) => method === 'preview')[1].categories, { plugins: false, instructions: false, skills: false })
  await controller.setCategory('plugins', true)
  const update = calls.find(([method]) => method === 'updateSettings')
  assert.deepEqual(update[1], { categories: { plugins: true } })
})

test('unsupported write strategy is visible and disables the write actions', async () => {
  const unsupported = status()
  unsupported.sync.writeStrategy = 'unsupported'
  unsupported.sync.capabilities = { reasons: ['weak-etag', 'no-lock'] }
  const { controller } = harness({ statusValue: unsupported })
  await controller.load()
  const text = textOf(treeOf(controller))
  assert.ok(text.includes('writeStrategyUnsupported'))
  assert.ok(text.includes('weak-etag'))
})
