import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, RELEASE, hashPackageTree,
} from './helpers.mjs'
import { createDesktopHostAdapter, createDesktopTransaction, HostAdapterError, PINNED_RELEASE, hostAdapterFromContext } from '../../src/desktop/index.mjs'
import { sourceFromDependencySpec } from '../../src/desktop/host-adapter.mjs'
import { captureSnapshot, createPortablePolicy } from '../../src/snapshot/index.mjs'

function packageName(moduleName) {
  if (typeof moduleName !== 'string') return undefined
  if (moduleName.startsWith('@')) return moduleName.split('/').slice(0, 2).join('/')
  return moduleName.split('/')[0]
}

function makeAdapterServices(fixture, live) {
  const rowIds = new Map([
    ['entry:dsh-old-bundle', 'old-plugin'],
    ['entry:dsh-new-bundle', 'new-row'],
    ['entry:dshsync-plugin', 'dshsync-row'],
  ])
  const services = {
    pluginInventory: {
      async list() {
        const manifest = JSON.parse(await fixture.file('package.json'))
        const entries = [
          { entryId: 'entry:@deepseek-ai/dsh-base', moduleName: '@deepseek-ai/dsh-base', enabled: true, fiberPhase: 'active' },
          { entryId: 'entry:@deepseek-ai/dsh-web-app', moduleName: '@deepseek-ai/dsh-web-app', enabled: true, fiberPhase: 'active' },
        ]
        for (const name of Object.keys(manifest.dependencies ?? {})) {
          const entryId = name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}`
          const disabled = name === 'dsh-old-bundle' && live.state.disabledRows.get('old-plugin') === true
          entries.push({ entryId, moduleName: name, enabled: !disabled && manifest.dsh.profile.bundles.includes(name), fiberPhase: disabled ? 'pending' : 'active' })
        }
        return { entries }
      },
    },
    configEditor: live.configEditor,
    loader: (() => {
      const cache = new Map()
      const stableNamespaces = new Map()
      return {
        internal: { loadCache: cache },
        entries() {
          const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
          const rows = []
          for (const name of Object.keys(manifest.dependencies ?? {})) {
            const id = name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}`
            const namespace = stableNamespaces.get(id) ?? { slot: name }
            stableNamespaces.set(id, namespace)
            cache.set(pathToFileURL(join(fixture.profileDir, 'node_modules', name, 'index.js')).href, {
              module: { getNamespace: () => namespace },
            })
            rows.push({
              id, moduleNamespace: namespace,
              options: { name },
              parent: { tree: { ctx: { baseUrl: pathToFileURL(join(fixture.profileDir, 'package.json')).href } } },
            })
          }
          return rows
        },
      }
    })(),
    pluginPackages: {
      packageOf(moduleName) {
        const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
        const dependencies = manifest.dependencies ?? {}
        const pkg = packageName(moduleName)
        if (pkg === undefined) return undefined
        let slot = Object.hasOwn(dependencies, pkg) ? pkg : undefined
        if (slot === undefined) {
          for (const [dependency, spec] of Object.entries(dependencies)) {
            if (typeof spec === 'string' && spec.startsWith(`npm:${pkg}@`)) { slot = dependency; break }
          }
        }
        if (slot === undefined) return undefined
        try {
          const dir = join(fixture.profileDir, 'node_modules', slot)
          const installed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
          return { name: installed.name ?? slot, version: installed.version, dir }
        } catch { return undefined }
      },
    },
    pluginManager: {
      ...live.pluginManager,
      async listBundles() {
        const manifest = JSON.parse(await fixture.file('package.json'))
        const bundles = manifest.dsh?.profile?.bundles ?? []
        const records = [
          { name: '@deepseek-ai/dsh-base', availability: 'installation', installed: true, enabled: bundles.includes('@deepseek-ai/dsh-base'), version: RELEASE.version,
            rows: [{ rowId: 'base', moduleName: '@deepseek-ai/dsh-base', entryId: 'entry:@deepseek-ai/dsh-base' }] },
          { name: '@deepseek-ai/dsh-web-app', availability: 'installation', installed: true, enabled: bundles.includes('@deepseek-ai/dsh-web-app'), version: RELEASE.version,
            rows: [{ rowId: 'web', moduleName: '@deepseek-ai/dsh-web-app', entryId: 'entry:@deepseek-ai/dsh-web-app' }] },
        ]
        for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
          let version
          try { version = JSON.parse(await readFile(join(fixture.profileDir, 'node_modules', name, 'package.json'), 'utf8')).version } catch { version = undefined }
          const entryId = name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}`
          records.push({
            name, availability: 'profile', installed: true, enabled: bundles.includes(name), version, source: `${name}@${specifier}`,
            rows: [{ rowId: name === 'dsh-old-bundle' ? 'old-plugin' : 'new-row', moduleName: name, entryId }],
          })
        }
        return records
      },
      async listPlugins() {
        const manifest = JSON.parse(await fixture.file('package.json'))
        const plugins = [
          { entryId: 'entry:old-plugin', patchId: 'old-plugin', moduleName: 'dsh-old-bundle', enabled: true },
          { entryId: 'entry:llm-pi-ai', patchId: 'llm-pi-ai', moduleName: '@deepseek-ai/dsh-llm-pi-ai', enabled: true },
        ]
        for (const name of Object.keys(manifest.dependencies ?? {})) {
          const entryId = name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}`
          if (!rowIds.has(entryId)) continue
          const disabled = name === 'dsh-old-bundle' && live.state.disabledRows.get('old-plugin') === true
          plugins.push({ entryId, patchId: rowIds.get(entryId), moduleName: name, enabled: !disabled && manifest.dsh.profile.bundles.includes(name) })
        }
        return plugins
      },
    },
  }
  return services
}

function makeAdapter(fixture, live, overrides = {}) {
  return createDesktopHostAdapter({
    services: makeAdapterServices(fixture, live),
    profileContext: {
      dir: fixture.profileDir, home: fixture.dshHome, patchPath: join(fixture.profileDir, 'cordis.patch.yml'),
      installAnchor: fixture.descriptorPath, packageManager: { command: fixture.pnpmPath, args: [], env: {} },
    },
    dshVersion: RELEASE.version,
    hostProtocolVersion: RELEASE.hostProtocolVersion,
    hmr: true, bootId: 'boot-live-1',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome },
    fingerprintPackage: hashPackageTree,
    ...overrides,
  })
}

test('the Host adapter assembles the trusted inventory from real service shapes', async () => {
  const fixture = await makeFixture({
    packages: { 'dshsync-plugin': { name: 'dshsync-plugin', version: '0.1.0', bundle: true } },
    initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dshsync-plugin': '0.1.0' },
  })
  const live = makeLiveHost(fixture)
  const adapter = makeAdapter(fixture, live)
  const inventory = await adapter.readInventory()
  assert.equal(inventory.dshVersion, RELEASE.version)
  assert.deepEqual(inventory.bundleOrder, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle'])
  assert.deepEqual(inventory.rowOrder, ['old-plugin'])
  assert.deepEqual(inventory.rows.map((row) => row.id), ['old-plugin'])
  assert.ok(inventory.plugins.some((plugin) => plugin.name === '@deepseek-ai/dsh-base' && plugin.source.kind === 'built-in'))
  assert.ok(!inventory.plugins.some((plugin) => plugin.name === 'dshsync-plugin'), 'the sync plugin itself must be excluded')
  const old = inventory.plugins.find((plugin) => plugin.name === 'dsh-old-bundle')
  assert.deepEqual(old.source, { kind: 'registry', name: 'dsh-old-bundle', version: '1.0.0' })
  assert.equal(old.contentFingerprint, await hashPackageTree(join(fixture.profileDir, 'node_modules', 'dsh-old-bundle')))
  const configs = await adapter.pluginConfigs()
  assert.ok(configs.some((config) => config.id === 'old-plugin' && config.config.deviceWidget === 'keep-me'))
  assert.deepEqual(adapter.facts.roots, { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome })
})

test('a Profile declaration must resolve to the exact managed slot directory', async () => {
  const fixture = await makeFixture({ patch: [
    '- insert:', '    - id: own-old', '      name: dsh-old-bundle', '',
  ].join('\n') })
  const live = makeLiveHost(fixture)
  const services = makeAdapterServices(fixture, live)
  const own = { entryId: 'include:own-old', moduleName: 'dsh-old-bundle', enabled: true, fiberPhase: 'active' }
  const inventoryList = services.pluginInventory.list
  services.pluginInventory.list = async () => ({ entries: [...(await inventoryList()).entries, own] })
  const listPlugins = services.pluginManager.listPlugins
  services.pluginManager.listPlugins = async () => [...await listPlugins(), { ...own, patchId: 'own-old' }]
  const loadEntries = services.loader.entries
  const baseUrl = pathToFileURL(join(fixture.dshHome, 'other', 'package.json')).href
  services.loader.entries = () => [...loadEntries(), { id: own.entryId, options: { id: 'own-old', name: own.moduleName },
    parent: { tree: { ctx: { baseUrl } } } }]
  const packageOf = services.pluginPackages.packageOf
  services.pluginPackages.packageOf = (module, anchor) => anchor === baseUrl
    ? { name: module, version: '1.0.0', dir: fixture.dshHome }
    : packageOf(module, anchor)
  const adapter = makeAdapter(fixture, live, { services })
  const inventory = await adapter.readInventory()
  assert.equal(inventory.rows.some((row) => row.id === 'own-old'), false)
  assert.equal(inventory.rowOmissions.some((row) => row.reason === 'row-slot-ambiguous' && row.slot === 'dsh-old-bundle'), true)
})

test('the Host adapter refuses unvalidated facts and missing services', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  assert.throws(() => makeAdapter(fixture, live, { hostProtocolVersion: 3 }), (error) => error instanceof HostAdapterError && error.code === 'invalid-facts')
  assert.throws(() => createDesktopHostAdapter({
    services: { pluginManager: live.pluginManager, configEditor: live.configEditor },
    profileContext: { dir: fixture.profileDir },
    dshVersion: RELEASE.version, hostProtocolVersion: 4, hmr: true, bootId: 'boot-live-1',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome },
  }), (error) => error instanceof HostAdapterError && error.code === 'missing-service')
})

test('a live apply through the production adapter reaches a verified commit', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  const adapter = makeAdapter(fixture, live)
  const tx = createDesktopTransaction(adapter.transactionOptions({ stageRoot: fixture.stageRoot, runner: fixture.runner }))
  const request = requestWith({
    dshVersion: PINNED_RELEASE.version,
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  })
  const result = await tx.apply(request)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'committed')
  assert.equal(result.application.application, 'applied')
  const inventory = await adapter.readInventory()
  const installed = inventory.plugins.find((plugin) => plugin.name === 'dsh-new-bundle')
  assert.equal(installed.version, '2.0.0')
  assert.deepEqual(installed.source, { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' })
  // No direct profile write by M5: the Host manager was called and staging was isolated.
  assert.ok(live.calls.some((call) => call.method === 'installBundle'))
  assert.ok(fixture.runner.log().every((call) => call.cwd.startsWith(fixture.stageRoot)))
})

test('the offline rc.4/rc.5 release descriptor field names are both accepted', async () => {
  const fixture = await makeFixture()
  // rc.4/rc.5 packaged descriptors name pnpmVersion/nodeVersion; the fixture uses that shape.
  const descriptor = JSON.parse(await readFile(fixture.descriptorPath, 'utf8'))
  assert.equal(descriptor.release.pnpmVersion, RELEASE.pnpm)
  assert.equal(descriptor.release.nodeVersion, '24.21.0')
  const tx = await createTransaction(fixture)
  const preflight = await tx.preflight(requestWith())
  assert.equal(preflight.ok, true, JSON.stringify(preflight.refusals))
})


test('a lower rc.4 Host is reported truthfully and the transaction refuses to write', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  const rc4 = makeAdapter(fixture, live, { dshVersion: '0.2.2-rc.4' })
  const inventory = await rc4.readInventory()
  assert.equal(inventory.dshVersion, '0.2.2-rc.4')
  const tx = createDesktopTransaction(rc4.transactionOptions({ stageRoot: fixture.stageRoot, runner: fixture.runner }))
  const result = await tx.preflight(requestWith({ dshVersion: '0.2.2-rc.5' }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'version-mismatch')
  assert.equal(fixture.runner.log().length, 0)
})


test('a managed row that is turned off stays captured and comes back in order when enabled', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  live.state.disabledRows.set('old-plugin', true)
  const oldEntry = live.entries.find((entry) => entry.options.id === 'old-plugin')
  oldEntry.options.disabled = true
  const adapter = makeAdapter(fixture, live)

  const off = await adapter.readInventory()
  assert.deepEqual(off.rowOrder, [])
  assert.deepEqual(off.rows, [{ id: 'old-plugin', entryId: 'entry:old-plugin', slot: 'dsh-old-bundle', name: 'dsh-old-bundle', managed: true, origin: 'bundle', moduleName: 'dsh-old-bundle', disabled: true, config: { enabled: true, deviceWidget: 'keep-me' } }])
  const configsOff = await adapter.pluginConfigs()
  const oldConfig = configsOff.find((config) => config.id === 'old-plugin')
  assert.equal(oldConfig.config.deviceWidget, 'keep-me')
  assert.equal(oldConfig.disabled, true)

  live.state.disabledRows.delete('old-plugin')
  oldEntry.options.disabled = false
  const on = await adapter.readInventory()
  assert.deepEqual(on.rowOrder, ['old-plugin'])
  assert.deepEqual(on.rows, [{ id: 'old-plugin', entryId: 'entry:old-plugin', slot: 'dsh-old-bundle', name: 'dsh-old-bundle', managed: true, origin: 'bundle', moduleName: 'dsh-old-bundle', disabled: false, config: { enabled: true, deviceWidget: 'keep-me' } }])
  const configsOn = await adapter.pluginConfigs()
  assert.equal(configsOn.find((config) => config.id === 'old-plugin').disabled, false)
})

test('an unresolvable managed row is an explicit omission, never silently dropped', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  const adapter = makeAdapter(fixture, live, {
    services: {
      ...makeAdapterServices(fixture, live),
      pluginInventory: {
        async list() {
          return { entries: [{ entryId: 'entry:dsh-old-bundle', moduleName: 'dsh-old-bundle', enabled: true, fiberPhase: 'active' }] }
        },
      },
      configEditor: live.configEditor,
      pluginManager: {
        ...live.pluginManager,
        async listPlugins() { return [] },
        async listBundles() {
          return [
            { name: 'dsh-old-bundle', availability: 'profile', installed: true, enabled: true, version: '1.0.0', source: 'dsh-old-bundle@1.0.0',
              rows: [{ rowId: 'old-plugin', moduleName: 'dsh-old-bundle', entryId: 'entry:dsh-old-bundle' }] },
          ]
        },
      },
    },
  })
  const inventory = await adapter.readInventory()
  assert.deepEqual(inventory.rows, [])
  assert.deepEqual(inventory.rowOrder, [])
  assert.deepEqual(inventory.rowOmissions, [{ entryId: 'entry:dsh-old-bundle', slot: 'dsh-old-bundle', name: 'dsh-old-bundle', reason: 'row-id-unresolved' }])
})


test('npm-aliased dependencies map their real module back to the profile dependency key', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  const aliasSpec = 'dsh-alias-bundle@npm:dsh-new-bundle@2.0.0'
  assert.deepEqual(sourceFromDependencySpec(aliasSpec, 'dsh-alias-bundle'), {
    kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0', alias: 'dsh-alias-bundle',
  })
  const adapter = makeAdapter(fixture, live, {
    services: {
      ...makeAdapterServices(fixture, live),
      pluginInventory: {
        async list() { return { entries: [{ entryId: 'entry:alias', moduleName: 'dsh-new-bundle', enabled: true, fiberPhase: 'active' }] } },
      },
      configEditor: live.configEditor,
      pluginManager: {
        ...live.pluginManager,
        async listPlugins() { return [{ entryId: 'entry:alias', patchId: 'alias-row', moduleName: 'dsh-new-bundle', enabled: true }] },
        async listBundles() {
          return [{ name: 'dsh-alias-bundle', availability: 'profile', installed: true, enabled: true, version: '2.0.0', source: aliasSpec,
            rows: [{ rowId: 'alias-row', moduleName: 'dsh-new-bundle', entryId: 'entry:alias' }] }]
        },
      },
    },
    excludePackages: [],
  })
  // The manifest must actually record the alias for the adapter to address it.
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dependencies = { 'dsh-alias-bundle': 'npm:dsh-new-bundle@2.0.0' }
  manifest.dsh.profile.bundles = ['dsh-alias-bundle']
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const inventory = await adapter.readInventory()
  const plugin = inventory.plugins.find((entry) => entry.name === 'dsh-alias-bundle')
  assert.deepEqual(plugin.source, { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0', alias: 'dsh-alias-bundle' })
  assert.deepEqual(inventory.rows, [{ id: 'alias-row', entryId: 'entry:alias', slot: 'dsh-alias-bundle', name: 'dsh-alias-bundle', managed: true, origin: 'bundle', moduleName: 'dsh-new-bundle', disabled: false }])
  assert.deepEqual(inventory.rowOrder, ['alias-row'])
})


test('raw Cordis disabled conditions are forwarded separately and block projected flattening', async () => {
  const fixture = await makeFixture({ patch: [
    '- id: old-plugin',
    '  name: "dsh-old-bundle"',
    '  disabled: !!js "ctx.get(\'profileContext\').name !== \'desktop\'"',
    '  config:',
    '    enabled: true',
    '',
  ].join('\n') })
  const live = makeLiveHost(fixture)
  const services = makeAdapterServices(fixture, live)
  services.loader = { entries() { return [{ id: 'entry:old-plugin', options: { id: 'old-plugin', name: 'dsh-old-bundle', disabled: '!!js condition' } }] } }
  live.entries[0].options.disabled = '!!js condition'
  const adapter = createDesktopHostAdapter({
    services,
    profileContext: {
      dir: fixture.profileDir, home: fixture.dshHome, patchPath: join(fixture.profileDir, 'cordis.patch.yml'),
      installAnchor: fixture.descriptorPath, packageManager: { command: fixture.pnpmPath, args: [], env: {} },
    },
    dshVersion: RELEASE.version, hostProtocolVersion: RELEASE.hostProtocolVersion, hmr: true, bootId: 'boot-live-1',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome },
    fingerprintPackage: hashPackageTree,
  })
  const inventory = await adapter.readInventory()
  const row = inventory.rows.find((candidate) => candidate.id === 'old-plugin')
  assert.equal(row.disabledRaw, '!!js condition')
  assert.equal(row.managed, true)
  const configs = await adapter.pluginConfigs()
  assert.equal(configs.find((config) => config.id === 'old-plugin').disabledRaw, '!!js condition')
  const tx = createDesktopTransaction(adapter.transactionOptions({ stageRoot: fixture.stageRoot, runner: fixture.runner }))
  const refused = await tx.preflight(requestWith({
    rows: [{ row: { id: 'old-plugin', name: 'dsh-old-bundle', config: {}, disabled: false }, change: { id: 'old-plugin', changed: true, patch: 'update' } }],
  }))
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'row-conditional')
})


test('bootId facts are exposed and carried into transaction options', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  const adapter = makeAdapter(fixture, live, { bootId: 'boot-process-1' })
  assert.equal(adapter.facts.bootId, 'boot-process-1')
  assert.equal(adapter.host.bootId, 'boot-process-1')
  const options = adapter.transactionOptions({ stageRoot: fixture.stageRoot, runner: fixture.runner })
  assert.equal(options.bootId, 'boot-process-1')
  assert.throws(() => makeAdapter(fixture, live, { bootId: '' }), (error) => error instanceof HostAdapterError && error.code === 'invalid-facts')
})


test('the context wrapper forwards loader so direct and wrapper adapters agree on raw conditions', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  live.entries[0].options.disabled = '!!js condition'
  const services = makeAdapterServices(fixture, live)
  services.loader = { entries() { return [{ id: 'entry:old-plugin', options: { id: 'old-plugin', name: 'dsh-old-bundle', disabled: '!!js condition' } }] } }
  const direct = createDesktopHostAdapter({
    services,
    profileContext: {
      dir: fixture.profileDir, home: fixture.dshHome, patchPath: join(fixture.profileDir, 'cordis.patch.yml'),
      installAnchor: fixture.descriptorPath, packageManager: { command: fixture.pnpmPath, args: [], env: {} },
    },
    dshVersion: RELEASE.version, hostProtocolVersion: RELEASE.hostProtocolVersion, hmr: true, bootId: 'boot-ctx',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome }, fingerprintPackage: hashPackageTree,
  })
  const wrapper = hostAdapterFromContext({
    ctx: { pluginManager: services.pluginManager, configEditor: services.configEditor, pluginInventory: services.pluginInventory, loader: services.loader, pluginPackages: services.pluginPackages, profileContext: {
      dir: fixture.profileDir, home: fixture.dshHome, patchPath: join(fixture.profileDir, 'cordis.patch.yml'), installAnchor: fixture.descriptorPath,
      packageManager: { command: fixture.pnpmPath, args: [], env: {} },
    }, get(key) { return this[key] } },
    dshVersion: RELEASE.version, hostProtocolVersion: RELEASE.hostProtocolVersion, hmr: true, bootId: 'boot-ctx',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome }, fingerprintPackage: hashPackageTree,
  })
  const a = await direct.readInventory()
  const b = await wrapper.readInventory()
  assert.deepEqual(a.rows, b.rows)
  assert.equal(b.rows.find((row) => row.id === 'old-plugin').disabledRaw, '!!js condition')
})


test('tagged alias Git specs parse to a pinned Git source with subdirectory', () => {
  const commit = 'a'.repeat(40)
  const parsed = sourceFromDependencySpec(`alias-slot@git+https://forge.example.com/a/b.git#${commit}&path:packages/mod`, 'alias-slot')
  assert.deepEqual(parsed, {
    kind: 'git', url: 'https://forge.example.com/a/b.git', commit, alias: 'alias-slot', subdirectory: 'packages/mod',
  })
  assert.deepEqual(
    sourceFromDependencySpec(`git+https://git.example.com/repo.git#${commit}`, 'repo'),
    { kind: 'git', url: 'https://git.example.com/repo.git', commit },
  )
  assert.deepEqual(
    sourceFromDependencySpec(`git+https://git.example.com/repo.git#${commit}&path:packages/mod`, 'repo'),
    { kind: 'git', url: 'https://git.example.com/repo.git', commit, subdirectory: 'packages/mod' },
  )
  // An alias prefix must name the item slot itself.
  assert.equal(sourceFromDependencySpec(`alias@git+https://git.example.com/repo.git#${commit}`, 'repo'), null)
})

test('Git sources refuse raw whitespace, control characters, auth, query, fragment and unsafe subdirectories', () => {
  const commit = 'a'.repeat(40)
  for (const spec of [
    `git+https://forge.example.com/a/b.git#${commit} `,
    ` git+https://forge.example.com/a/b.git#${commit}`,
    `git+https://forge.example.com/a/b.git?x=1#${commit}`,
    `git+https://forge.example.com/a/b.git?#${commit}`,
    `git+https://user@forge.example.com/a/b.git#${commit}`,
    `git+https://forge.example.com/a/b.git/#${commit}`,
    `git+https://forge.example.com/a/b.git#${commit}&path:../x`,
    `git+https://forge.example.com/a/b.git#${commit}&path:a b`,
    `git+https://forge.example.com/a/b.git#${commit}&path:a//b`,
    `https:forge.example.com/a/b.git#${commit}`,
  ]) {
    assert.equal(sourceFromDependencySpec(spec, 'repo'), null, spec)
  }
})

test('tagged HTTPS tarball specs retain the exact slot and require content verification', () => {
  for (const [slot, url] of [
    ['managed-slot', 'https://127.0.0.1:43121/releases/app.tgz'],
    ['@fixture/managed-slot', 'https://packages.example/releases/app.tar.gz'],
  ]) {
    const source = { kind: 'tarball', url, requiresContentVerification: true }
    assert.deepEqual(sourceFromDependencySpec(`${slot}@${url}`, slot), { ...source, alias: slot })
    assert.deepEqual(sourceFromDependencySpec(url, slot), source)
    assert.equal(sourceFromDependencySpec(`${slot}@${url}`, 'different-slot'), null)
  }
})

test('tagged and bare remote tarball specs reject ambiguous authorities, credentials, queries and fragments', () => {
  const slot = 'managed-slot'
  for (const url of [
    '//packages.example/app.tgz',
    'http://packages.example/app.tgz',
    'ftp://packages.example/app.tar.gz',
    'https:packages.example/app.tgz',
    'https:///packages.example/app.tgz',
    'https://packages.example.tgz',
    'https://packages.example:invalid/app.tgz',
    'https://packages.example/app.tgz?download=1',
    'https://packages.example/download?file=app.tgz',
    'https://packages.example/app.tgz?',
    'https://packages.example/download#app.tgz',
    'https://packages.example/app.tgz#',
    'https://fixture:password@packages.example/app.tgz',
    'https://@packages.example/app.tgz',
    'https://packages.example\\app.tgz',
    'https://packages.example/app .tgz',
    'https://packages.example/app\t.tgz',
    'https://packages.example/app.zip',
  ]) {
    for (const spec of [url, `${slot}@${url}`]) {
      assert.equal(sourceFromDependencySpec(spec, slot), null, spec)
    }
  }
  const url = 'https://packages.example/1.0.0.tgz'
  for (const invalidSlot of ['INVALID-slot', '.hidden', 'not/a/slot', 'x'.repeat(215)]) {
    assert.equal(sourceFromDependencySpec(`${invalidSlot}@${url}`, invalidSlot), null)
  }
  assert.equal(sourceFromDependencySpec(`${slot}@file:/tmp/app.tgz`, slot), null)
})

test('Host inventory captures an aliased tagged tarball with its loaded bytes and row slot', async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const slot = 'dsh-old-bundle'
  const name = '@deepseek-ai/dsh-agent-instructions'
  const url = 'https://packages.example/agent-instructions-1.0.0.tgz'
  const profile = JSON.parse(await fixture.file('package.json'))
  profile.dependencies[slot] = url
  await fixture.write('package.json', JSON.stringify(profile))
  const installedDir = join(fixture.profileDir, 'node_modules', slot)
  const installedManifest = JSON.parse(await readFile(join(installedDir, 'package.json'), 'utf8'))
  await fixture.write(`node_modules/${slot}/package.json`, JSON.stringify({ ...installedManifest, name }))

  const adapter = makeAdapter(fixture, makeLiveHost(fixture))
  const inventory = await adapter.readInventory()
  const installed = inventory.plugins.find(plugin => plugin.slot === slot)
  assert.equal(installed.loadedOriginVerified, true)
  const snapshot = await captureSnapshot({ ...fixture, inventory, dshVersion: RELEASE.version })
  const pkg = snapshot.items.find(item => item.key === `plugin:${slot}`)
  assert.deepEqual(pkg?.value, { name, slot, version: '1.0.0',
    source: { kind: 'tarball', url, requiresContentVerification: true, alias: slot },
    contentFingerprint: await hashPackageTree(installedDir) })
  const row = snapshot.items.find(item => item.key === `plugin-row:old-plugin#${name}`)
  assert.deepEqual(row?.value, { name, disabled: false, slot })
})

test('a proven installation-owned row does not publish coverage for its canonical plugin name', async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const live = makeLiveHost(fixture)
  const services = makeAdapterServices(fixture, live)
  const name = '@deepseek-ai/dsh-agent-instructions'
  const patchId = 'agent-instructions'
  const entryId = `include:${patchId}`
  const builtinRow = { entryId, moduleName: name, enabled: true, fiberPhase: 'active' }
  const { listBundles, listPlugins } = services.pluginManager
  const { list } = services.pluginInventory
  services.pluginManager.listBundles = async () => (await listBundles()).map(bundle => bundle.name === '@deepseek-ai/dsh-base'
    ? { ...bundle, rows: [...bundle.rows, { rowId: patchId, entryId, moduleName: name }] } : bundle)
  services.pluginManager.listPlugins = async () => [...await listPlugins(), { ...builtinRow, patchId }]
  services.pluginInventory.list = async () => ({ entries: [...(await list()).entries, builtinRow] })
  services.configEditor = { ...services.configEditor, entries: () => [
    ...live.configEditor.entries(), { id: entryId, options: { id: patchId, name, config: { maxBytes: 20_000 } } },
  ] }
  const adapter = makeAdapter(fixture, live, { services })
  const inventory = await adapter.readInventory()
  const pluginConfigs = await adapter.pluginConfigs(inventory)
  const snapshot = await captureSnapshot({ ...fixture, inventory, pluginConfigs, dshVersion: RELEASE.version })
  assert.equal(snapshot.items.some(item => item.key.includes(`#${name}`)), false)
  assert.deepEqual(snapshot.omissions.filter(omission => omission.scope === name), [])
})

test('R3-1 loaded origin needs a real Loader entry for every required row', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifestWithBundle = JSON.parse(await fixture.file('package.json'))
  manifestWithBundle.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifestWithBundle, null, 2)}\n`)
  const live = makeLiveHost(fixture)
  const services = makeAdapterServices(fixture, live)
  services.loader = { entries() { return [] } }
  const adapter = createDesktopHostAdapter({
    services,
    profileContext: {
      dir: fixture.profileDir, home: fixture.dshHome, patchPath: join(fixture.profileDir, 'cordis.patch.yml'),
      installAnchor: fixture.descriptorPath, packageManager: { command: fixture.pnpmPath, args: [], env: {} },
    },
    dshVersion: RELEASE.version, hostProtocolVersion: RELEASE.hostProtocolVersion, hmr: true, bootId: 'boot-live-1',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome }, fingerprintPackage: hashPackageTree,
  })
  const inventory = await adapter.readInventory()
  const plugin = inventory.plugins.find((candidate) => candidate.slot === 'dsh-new-bundle')
  assert.equal(plugin.loadedOriginVerified, false)
  assert.equal(plugin.loadedVersion, undefined)
})

test('R3-1 loaded origin rejects a resolver directory outside the installed slot', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifestWithBundle = JSON.parse(await fixture.file('package.json'))
  manifestWithBundle.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifestWithBundle, null, 2)}\n`)
  const live = makeLiveHost(fixture)
  const services = makeAdapterServices(fixture, live)
  const original = services.pluginPackages.packageOf
  services.pluginPackages.packageOf = (moduleName) => {
    const resolved = original(moduleName)
    return resolved === undefined ? undefined : { ...resolved, dir: fixture.stageRoot }
  }
  const adapter = createDesktopHostAdapter({
    services,
    profileContext: {
      dir: fixture.profileDir, home: fixture.dshHome, patchPath: join(fixture.profileDir, 'cordis.patch.yml'),
      installAnchor: fixture.descriptorPath, packageManager: { command: fixture.pnpmPath, args: [], env: {} },
    },
    dshVersion: RELEASE.version, hostProtocolVersion: RELEASE.hostProtocolVersion, hmr: true, bootId: 'boot-live-1',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome }, fingerprintPackage: hashPackageTree,
  })
  const inventory = await adapter.readInventory()
  const plugin = inventory.plugins.find((candidate) => candidate.slot === 'dsh-new-bundle')
  assert.equal(plugin.loadedOriginVerified, false)
})

test('a bundle verifies an active row contributed by its patch but loaded from another package', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const services = makeAdapterServices(fixture, makeLiveHost(fixture))
  const entryId = 'entry:dsh-new-bundle'
  const provider = 'dsh-old-bundle'
  let declaredModule = provider
  let duplicateOwner = false
  const listBundles = services.pluginManager.listBundles
  services.pluginManager.listBundles = async () => (await listBundles()).map(bundle => {
    if (bundle.name === 'dsh-new-bundle') {
      return { ...bundle, rows: [{ entryId, rowId: 'new-row', moduleName: declaredModule }] }
    }
    if (duplicateOwner && bundle.name === provider) {
      return { ...bundle, rows: [...bundle.rows, { entryId, rowId: 'new-row', moduleName: provider }] }
    }
    return bundle
  })
  const listEntries = services.pluginInventory.list
  services.pluginInventory.list = async () => ({
    entries: (await listEntries()).entries.map(entry => entry.entryId === entryId ? { ...entry, moduleName: provider } : entry),
  })
  const providerURL = pathToFileURL(join(fixture.profileDir, 'node_modules', provider, 'package.json')).href
  const namespace = {}
  const loader = services.loader.entries
  services.loader.entries = () => loader().map(entry => {
    if (entry.id !== entryId) return entry
    services.loader.internal.loadCache.set(providerURL, { module: { getNamespace: () => namespace } })
    return { ...entry, options: { name: provider }, moduleNamespace: namespace }
  })
  const adapter = makeAdapter(fixture, makeLiveHost(fixture), { services })
  const installed = async () => (await adapter.readInventory()).plugins.find(plugin => plugin.slot === 'dsh-new-bundle')
  let plugin = await installed()
  assert.equal(plugin.loadedOriginVerified, true, plugin.loadedEvidence)
  assert.equal(plugin.loadedVersion, '2.0.0')
  assert.equal(plugin.loadedPackageName, 'dsh-new-bundle')

  const configEntries = services.configEditor.entries
  services.configEditor.entries = () => [...configEntries(), {
    options: { id: 'new-row', name: provider, config: { watch: true, devicePath: '/private/local-only' } },
  }]
  const inventory = await adapter.readInventory()
  const snapshot = await captureSnapshot({
    profileDir: fixture.profileDir, dshHome: fixture.dshHome, agentsHome: fixture.agentsHome,
    inventory, pluginConfigs: await adapter.pluginConfigs(inventory),
    policy: createPortablePolicy({ pluginSchemas: { [provider]: { fields: {
      watch: { portability: 'portable', type: 'boolean' }, devicePath: { portability: 'device-local' },
    } } } }),
  })
  assert.equal(snapshot.items.find(item => item.key === 'plugin-config:new-row#dsh-old-bundle#watch')?.value, true)
  assert.equal(snapshot.items.some(item => item.key.endsWith('#devicePath')), false)

  declaredModule = 'different-provider'
  plugin = await installed()
  assert.equal(plugin.loadedOriginVerified, false)

  declaredModule = provider
  duplicateOwner = true
  plugin = await installed()
  assert.equal(plugin.loadedOriginVerified, false)
})

test('R3-1 every declared bundle row must resolve to an active Loader fiber', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifestWithBundle = JSON.parse(await fixture.file('package.json'))
  manifestWithBundle.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifestWithBundle, null, 2)}\n`)
  const live = makeLiveHost(fixture)
  const services = makeAdapterServices(fixture, live)
  const entryIds = ['entry:row-a', 'entry:row-b']
  services.pluginInventory = {
    async list() {
      const manifest = JSON.parse(await fixture.file('package.json'))
      const entries = []
      for (const name of Object.keys(manifest.dependencies ?? {})) {
        if (name === 'dsh-new-bundle') {
          entries.push({ entryId: entryIds[0], moduleName: name, enabled: true, fiberPhase: 'active' })
          continue
        }
        entries.push({ entryId: name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}`, moduleName: name, enabled: true, fiberPhase: 'active' })
      }
      return entries
    },
  }
  services.pluginManager = {
    ...services.pluginManager,
    async listBundles() {
      const bundles = await makeAdapterServices(fixture, live).pluginManager.listBundles()
      return bundles.map((bundle) => bundle.name === 'dsh-new-bundle'
        ? { ...bundle, rows: [{ rowId: 'a', entryId: entryIds[0] }, { rowId: 'b', entryId: entryIds[1] }] }
        : bundle)
    },
  }
  services.loader = {
    entries() {
      return [{ id: entryIds[0], options: { name: 'dsh-new-bundle' }, parent: { tree: { ctx: { baseUrl: pathToFileURL(join(fixture.profileDir, 'package.json')).href } } } }]
    },
  }
  const adapter = createDesktopHostAdapter({
    services,
    profileContext: {
      dir: fixture.profileDir, home: fixture.dshHome, patchPath: join(fixture.profileDir, 'cordis.patch.yml'),
      installAnchor: fixture.descriptorPath, packageManager: { command: fixture.pnpmPath, args: [], env: {} },
    },
    dshVersion: RELEASE.version, hostProtocolVersion: RELEASE.hostProtocolVersion, hmr: true, bootId: 'boot-live-1',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome }, fingerprintPackage: hashPackageTree,
  })
  const inventory = await adapter.readInventory()
  const plugin = inventory.plugins.find((candidate) => candidate.slot === 'dsh-new-bundle')
  assert.equal(plugin.active, false)
  assert.equal(plugin.enabled, false)
  assert.equal(plugin.loadedOriginVerified, false)
})

test('R4-1 resolver metadata moving without a new module namespace is not the loaded version', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0' } })
  const live = makeLiveHost(fixture)
  const adapter = makeAdapter(fixture, live)
  const first = await adapter.readInventory()
  const before = first.plugins.find((plugin) => plugin.slot === 'dsh-old-bundle')
  assert.equal(before.loadedOriginVerified, true)
  assert.equal(before.loadedVersion, '1.0.0')

  const manifestPath = join(fixture.profileDir, 'node_modules', 'dsh-old-bundle', 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.version = '1.1.0'
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  const second = await adapter.readInventory()
  const after = second.plugins.find((plugin) => plugin.slot === 'dsh-old-bundle')
  assert.equal(after.loadedOriginVerified, false)
  assert.equal(after.loadedVersion, undefined)
  const third = await adapter.readInventory()
  const again = third.plugins.find((plugin) => plugin.slot === 'dsh-old-bundle')
  assert.equal(again.loadedOriginVerified, false)
  assert.equal(again.loadedVersion, undefined)
})

test('R5-1 a same-version reinstall needs an advanced module generation', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-new-bundle': '2.0.0' } })
  const manifestWithBundle = JSON.parse(await fixture.file('package.json'))
  manifestWithBundle.dsh.profile.bundles.push('dsh-new-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifestWithBundle, null, 2)}\n`)
  const live = makeLiveHost(fixture)
  const adapter = makeAdapter(fixture, live)
  const tx = createDesktopTransaction(adapter.transactionOptions({ stageRoot: fixture.stageRoot, runner: fixture.runner }))
  const result = await tx.apply(requestWith({
    dshVersion: PINNED_RELEASE.version,
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
      replacesVersion: '2.0.0',
      replacesFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'verify-failed')
  assert.ok(result.verification.mismatches.some((mismatch) => mismatch.code === 'loaded-generation-unverified'))
  assert.equal(result.rollback.previousUsable, true)
})

test('R8-M8 an installed dependency outside bundle selection still carries trusted provenance', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const live = makeLiveHost(fixture)
  const adapter = makeAdapter(fixture, live)
  const inventory = await adapter.readInventory()
  const plugin = inventory.plugins.find((candidate) => candidate.slot === 'dsh-other-bundle')
  assert.equal(plugin.source.kind, 'registry')
  assert.equal(plugin.version, '1.0.0')
  assert.equal(plugin.contentFingerprint, await hashPackageTree(join(fixture.profileDir, 'node_modules', 'dsh-other-bundle')))
  assert.equal(plugin.active, false)
})
