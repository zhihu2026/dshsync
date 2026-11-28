import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDesktopHostAdapter, createDesktopTransaction, PINNED_RELEASE } from '../../src/desktop/index.mjs'
import {
  createTransaction, digestFile, hashPackageTree, installAction, makeFixture, makeLiveHost, RELEASE, requestWith,
} from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

function makeAdapterServices(fixture, live) {
  const rowIds = new Map([
    ['entry:dsh-old-bundle', 'old-plugin'],
    ['entry:dsh-new-bundle', 'new-row'],
  ])
  function packageName(moduleName) {
    if (typeof moduleName !== 'string') return undefined
    return moduleName.startsWith('@') ? moduleName.split('/').slice(0, 2).join('/') : moduleName.split('/')[0]
  }
  return {
    pluginInventory: {
      async list() {
        const manifest = JSON.parse(await fixture.file('package.json'))
        const entries = [
          { entryId: 'entry:@deepseek-ai/dsh-base', moduleName: '@deepseek-ai/dsh-base', enabled: true, fiberPhase: 'active' },
          { entryId: 'entry:@deepseek-ai/dsh-web-app', moduleName: '@deepseek-ai/dsh-web-app', enabled: true, fiberPhase: 'active' },
        ]
        for (const name of Object.keys(manifest.dependencies ?? {})) {
          const entryId = name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}`
          entries.push({ entryId, moduleName: name, enabled: manifest.dsh.profile.bundles.includes(name), fiberPhase: 'active' })
        }
        return { entries }
      },
    },
    configEditor: live.configEditor,
    loader: (() => {
      const cache = new Map()
      const namespaces = new Map()
      return {
        internal: { loadCache: cache },
        entries() {
          const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
          const rows = []
          for (const name of Object.keys(manifest.dependencies ?? {})) {
            const id = name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}`
            const namespace = namespaces.get(id) ?? { slot: name }
            namespaces.set(id, namespace)
            cache.set(`file://${join(fixture.profileDir, 'node_modules', name, 'index.js')}`, { module: { getNamespace: () => namespace } })
            rows.push({ id, moduleNamespace: namespace, options: { name }, parent: { tree: { ctx: { baseUrl: `file://${join(fixture.profileDir, 'package.json')}` } } } })
          }
          return rows
        },
      }
    })(),
    pluginPackages: {
      packageOf(moduleName) {
        const pkg = packageName(moduleName)
        if (pkg === undefined) return undefined
        try {
          const dir = join(fixture.profileDir, 'node_modules', pkg)
          const installed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
          return { name: installed.name ?? pkg, version: installed.version, dir }
        } catch { return undefined }
      },
    },
    pluginManager: {
      ...live.pluginManager,
      async listBundles() {
        const manifest = JSON.parse(await fixture.file('package.json'))
        const bundles = manifest.dsh?.profile?.bundles ?? []
        return [
          { name: '@deepseek-ai/dsh-base', availability: 'installation', installed: true, enabled: bundles.includes('@deepseek-ai/dsh-base'), version: RELEASE.version, rows: [{ rowId: 'base', moduleName: '@deepseek-ai/dsh-base', entryId: 'entry:@deepseek-ai/dsh-base' }] },
          { name: '@deepseek-ai/dsh-web-app', availability: 'installation', installed: true, enabled: bundles.includes('@deepseek-ai/dsh-web-app'), version: RELEASE.version, rows: [{ rowId: 'web', moduleName: '@deepseek-ai/dsh-web-app', entryId: 'entry:@deepseek-ai/dsh-web-app' }] },
          ...Object.entries(manifest.dependencies ?? {}).map(([name, specifier]) => ({
            name, availability: 'profile', installed: true, enabled: bundles.includes(name), version: JSON.parse(readFileSync(join(fixture.profileDir, 'node_modules', name, 'package.json'), 'utf8')).version,
            source: `${name}@${specifier}`,
            rows: [{ rowId: name === 'dsh-old-bundle' ? 'old-plugin' : 'new-row', moduleName: name, entryId: name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}` }],
          })),
        ]
      },
      async listPlugins() {
        const manifest = JSON.parse(await fixture.file('package.json'))
        const plugins = [
          { entryId: 'entry:old-plugin', patchId: 'old-plugin', moduleName: 'dsh-old-bundle', enabled: true },
          { entryId: 'entry:llm-pi-ai', patchId: 'llm-pi-ai', moduleName: '@deepseek-ai/dsh-llm-pi-ai', enabled: true },
        ]
        for (const name of Object.keys(manifest.dependencies ?? {})) {
          const entryId = name === 'dsh-old-bundle' ? 'entry:old-plugin' : `entry:${name}`
          plugins.push({ entryId, patchId: rowIds.get(entryId) ?? 'new-row', moduleName: name, enabled: manifest.dsh.profile.bundles.includes(name) })
        }
        return plugins
      },
    },
  }
}

function makeAdapter(fixture, live) {
  return createDesktopHostAdapter({
    services: makeAdapterServices(fixture, live),
    profileContext: { dir: fixture.profileDir, home: fixture.dshHome, patchPath: join(fixture.profileDir, 'cordis.patch.yml'), installAnchor: fixture.descriptorPath, packageManager: { command: fixture.pnpmPath, args: [], env: {} } },
    dshVersion: RELEASE.version, hostProtocolVersion: RELEASE.hostProtocolVersion, hmr: true, bootId: 'boot-r2',
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome }, fingerprintPackage: hashPackageTree,
  })
}

test('production shaped live adapter commit exposes proof', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  const adapter = makeAdapter(fixture, live)
  const tx = createDesktopTransaction(adapter.transactionOptions({ stageRoot: fixture.stageRoot, runner: fixture.runner }))
  const applied = await tx.apply({
    ...requestWith({ dshVersion: PINNED_RELEASE.version, packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })] }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const fresh = createDesktopTransaction(adapter.transactionOptions({ stageRoot: fixture.stageRoot, runner: fixture.runner }))
  const status = await fresh.status()
  assert.equal(status.lastCommitted.proof.verificationState, 'verified', JSON.stringify(status.lastCommitted))
})

test('file-only live commit exposes proof', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const data = '# file only\n'
  const applied = await tx.apply({
    ...requestWith({ files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data, contentDigest: digestFile(data), mode: 0o644 }] } }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted.proof.verificationState, 'verified')
})

test('canonical git source commit exposes proof', async () => {
  const fixture = await makeFixture({ packages: { 'dsh-new-bundle': { name: 'dsh-new-bundle', version: '2.0.0', bundle: true, gitCommit: 'd'.repeat(40), url: 'https://example.test/bundle.git' } } })
  const rawSource = { kind: 'git', url: 'git+https://example.test/bundle.git', commit: 'D'.repeat(40) }
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const applied = await tx.apply({
    ...requestWith({ packages: [installAction('dsh-new-bundle', '2.0.0', rawSource, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })] }),
    semanticIdentity,
  })
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  assert.equal((await tx.status()).lastCommitted.proof.verificationState, 'verified')
})

test('legacy no-identity record has no proof property', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  assert.equal((await tx.apply(requestWith())).status, 'committed')
  const status = await tx.status()
  assert.equal(Object.hasOwn(status.lastCommitted, 'proof'), false, JSON.stringify(status.lastCommitted))
})

test('multi-target omissions fail closed', async () => {
  const fixture = await makeFixture({ packages: { 'dsh-other-bundle': { name: 'dsh-other-bundle', version: '1.0.0', bundle: true } } })
  const first = installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0') })
  const second = installAction('dsh-other-bundle', '1.0.0', { kind: 'registry', name: 'dsh-other-bundle', version: '1.0.0' }, { contentFingerprint: await fixture.packageFingerprint('dsh-other-bundle', '1.0.0') })
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture, { bundleReorder: true }) })
  assert.equal((await tx.apply({ ...requestWith({
    packages: [first, second],
    rows: [{ row: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { zai: { reasoning: 'max' } } } }, change: { id: 'llm-pi-ai', changed: true, patch: 'update' } }],
    files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: '# multi-target\n', contentDigest: digestFile('# multi-target\n'), mode: 0o644 }] },
    order: { bundles: ['dsh-new-bundle', 'dsh-other-bundle'], rows: [] },
  }), semanticIdentity })).status, 'committed')
  const path = join(fixture.profileDir, '.dshsync', 'last-committed.json')
  const original = JSON.parse(await readFile(path, 'utf8'))
  for (const [name, mutate] of [
    ['drop plugin', (record) => { record.after.inventory.plugins.shift() }],
    ['drop source', (record) => { delete record.after.inventory.plugins[0].source }],
    ['drop effect version', (record) => { delete record.effects.dependencies[0].afterVersion }],
    ['drop order', (record) => { record.after.inventory.bundleOrder = null; record.verification.actual.bundleOrder = [] }],
    ['drop file effects', (record) => { record.effects.files = [] }],
  ]) {
    const record = structuredClone(original)
    mutate(record)
    await writeFile(path, JSON.stringify(record))
    const proof = (await tx.status()).lastCommitted.proof
    assert.ok(proof === undefined || proof.verificationState === 'unverified', name)
  }
})
