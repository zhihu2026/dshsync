import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadDesktopPort } from '../../src/plugin/ports.mjs'

function facts(overrides = {}) {
  const services = {
    pluginManager: { listPlugins: async () => [] },
    configEditor: { entries: async () => [] },
    pluginPackages: { packageOf: () => ({ name: 'installed' }), replace: async () => {} },
    pluginInventory: { list: async () => ({ entries: [] }) },
    loader: { internal: { loadCache: new Map() } },
  }
  const ctx = {
    get(key) {
      if (key === 'pluginManager') return services.pluginManager
      if (key === 'configEditor') return services.configEditor
      if (key === 'pluginInventory') return services.pluginInventory
      if (key === 'pluginPackages') return services.pluginPackages
      if (key === 'loader') return services.loader
      return undefined
    },
  }
  return {
    ctx,
    profile: { dir: '/tmp/profile', home: '/tmp/home', patchPath: '/tmp/profile/cordis.patch.yml', installAnchor: '/tmp/app/package.json', startedBundles: [] },
    desktop: { version: '0.2.2-rc.5', hostProtocolVersion: 4 },
    stateDir: '/tmp/home/state/dshsync',
    ...overrides,
  }
}

function moduleTable(calls) {
  return {
    desktop: {
      async hostAdapterFromContext(input) {
        calls.push(['hostAdapterFromContext', input])
        return { readInventory: async () => ({ rows: [] }) }
      },
      async createDesktopHostAdapter(input) {
        calls.push(['createDesktopHostAdapter', input])
        return {
          readInventory: async () => ({ rows: [] }),
          facts: { bootId: input.bootId },
          host: { bootId: input.bootId },
          transactionOptions: () => ({ bootId: input.bootId }),
        }
      },
    },
    snapshot: {
      captureSnapshot() {},
      projectSnapshot() {},
    },
    sync: {
      async createDesktopPort(input) {
        calls.push(['createDesktopPort', input])
        return { kind: 'desktop-port', capture: input.capture }
      },
    },
  }
}

test('the real Host facts are passed through M5 adapter and M6 createDesktopPort', async () => {
  const base = facts({ approvedSourceRoots: ['/tmp/approved-library'], hostCwd: '/tmp/host-cwd', hostHome: '/tmp/host-home' })
  const calls = []
  const table = moduleTable(calls)
  const result = await loadDesktopPort({
    ...base,
    approvedSourceRoots: base.approvedSourceRoots,
    importModule: async (url) => {
      if (url.includes('/desktop/index.mjs')) return table.desktop
      if (url.includes('/snapshot/index.mjs')) return table.snapshot
      if (url.includes('/sync/index.mjs')) return table.sync
      throw new Error(`unexpected module ${url}`)
    },
  })
  assert.equal(result.available, true)
  assert.equal(result.reason, null)
  assert.equal(result.port.kind, 'desktop-port')
  assert.equal(typeof result.port.capture, 'function')

  const adapterInput = calls.find(([name]) => name === 'createDesktopHostAdapter' || name === 'hostAdapterFromContext')[1]
  assert.equal(adapterInput.profileContext, base.profile)
  assert.equal(adapterInput.dshVersion, '0.2.2-rc.5')
  assert.equal(adapterInput.hostProtocolVersion, 4)
  assert.equal(adapterInput.hmr(), undefined)
  assert.deepEqual(adapterInput.roots, { 'dsh-home': '/tmp/home', 'agents-home': adapterInput.roots['agents-home'] })
  assert.ok(Array.isArray(adapterInput.excludePackages))
  assert.equal(adapterInput.hostCwd, '/tmp/host-cwd')
  assert.equal(adapterInput.hostHome, '/tmp/host-home')
  assert.equal(adapterInput.services.pluginManager, base.ctx.get('pluginManager'))
  assert.equal(adapterInput.services.loader, base.ctx.get('loader'), 'the real Loader, never a copy, reaches M5')
  assert.equal(adapterInput.services.loader.internal.loadCache, base.ctx.get('loader').internal.loadCache)
  assert.equal(adapterInput.services.pluginPackages.packageOf, base.ctx.get('pluginPackages').packageOf, 'the installed-action resolver reaches M5')
  assert.equal(adapterInput.services.pluginPackages.replace, base.ctx.get('pluginPackages').replace)
  assert.equal(typeof adapterInput.bootId, 'string')
  assert.ok(adapterInput.bootId.length > 0)
  assert.equal(adapterInput.bootId, adapterInput.bootId.trim())
  assert.notEqual(adapterInput.bootId, 'undefined')

  const portInput = calls.find(([name]) => name === 'createDesktopPort')[1]
  assert.equal(typeof portInput.hostAdapter.readInventory, 'function')
  assert.equal(typeof portInput.hostAdapter.facts.bootId, 'string')
  assert.equal(portInput.hostAdapter.host.bootId, portInput.hostAdapter.facts.bootId)
  assert.equal(portInput.hostAdapter.transactionOptions().bootId, portInput.hostAdapter.facts.bootId)
  assert.equal(portInput.stageRoot, '/tmp/home/state/dshsync/stage')
  assert.equal(portInput.profileDir, '/tmp/profile')
  assert.deepEqual(portInput.roots, adapterInput.roots)
  assert.equal(portInput.hostCwd, '/tmp/host-cwd')
  assert.equal(portInput.hostHome, '/tmp/host-home')
  assert.equal(typeof portInput.capture, 'function')
  assert.deepEqual(await portInput.capture(), { approvedSourceRoots: [base.approvedSourceRoots[0]], hostCwd: '/tmp/host-cwd', hostHome: '/tmp/host-home' })
})

test('the existing Desktop port sees HMR when the provider becomes active', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dshsync-desktop-port-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const atomicWrite = join(dir, 'node_modules', '@deepseek-ai', 'dsh-atomic-write')
  await mkdir(atomicWrite, { recursive: true })
  await writeFile(join(atomicWrite, 'index.js'), '')
  const base = facts({
    profile: { dir, home: dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: join(dir, 'package.json'),
      packageManager: { command: join(dir, 'pnpm') } },
  })
  const get = base.ctx.get
  get('pluginManager').installBundle = async () => {}
  get('configEditor').edit = async () => {}
  let hmr
  base.ctx.get = key => key === 'hmr' ? hmr : get(key)

  const { available, hostAdapter, error } = await loadDesktopPort(base)
  assert.equal(available, true, error?.stack)
  const { host } = hostAdapter.transactionOptions({ stageRoot: join(dir, 'stage') })
  assert.equal(host.hmr, false)
  assert.equal(host.profilePatch, undefined)

  hmr = { runExclusive: async task => task(), reconcileProfile: async () => ({}) }
  assert.equal(host.hmr, true)
  assert.equal(typeof host.profilePatch?.replace, 'function')

  hmr = undefined
  assert.equal(host.hmr, false)
  assert.equal(host.profilePatch, undefined)
})

test('missing host services or dependency modules are explicit unavailable facts, not fake ports', async () => {
  const noServices = facts({ ctx: { get: () => undefined } })
  const missing = await loadDesktopPort({ ...noServices, importModule: async () => { throw new Error('should not import') } })
  assert.deepEqual(missing, { available: false, reason: 'host-services-unavailable' })

  const base = facts({ approvedSourceRoots: ['/tmp/approved-library'], hostCwd: '/tmp/host-cwd', hostHome: '/tmp/host-home' })
  const result = await loadDesktopPort({
    ...base,
    approvedSourceRoots: base.approvedSourceRoots,
    importModule: async (url) => {
      if (url.includes('/desktop/index.mjs')) throw Object.assign(new Error('missing'), { code: 'ERR_MODULE_NOT_FOUND' })
      return {}
    },
  })
  assert.equal(result.available, false)
  assert.equal(result.reason, 'desktop-adapter-not-installed')
  assert.equal(result.port, undefined)
})
