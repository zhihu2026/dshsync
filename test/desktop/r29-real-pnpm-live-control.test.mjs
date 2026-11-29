// Live control contract: a real bundled pnpm install, an independent lockfile
// edit detected afterwards, and the evidence the refusal must leave behind.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { createDesktopHostAdapter, createDesktopTransaction } from '../../src/desktop/index.mjs'
import { stagedPackageFingerprint } from '../../src/desktop/fingerprint.mjs'
import { makeFixture, requestWith, installAction, RELEASE } from './helpers.mjs'

const execAsync = promisify(execFile)
const BUNDLED = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies'
const node = join(BUNDLED, 'node', 'bin', 'node')
const pnpm = join(BUNDLED, 'pnpm', 'bin', 'pnpm.cjs')
const realPnpmAvailable = existsSync(node) && existsSync(pnpm)

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

async function pack(root, name, version) {
  const source = join(root, `${name}-${version}`)
  const packageDir = join(source, 'package')
  await mkdir(packageDir, { recursive: true })
  await writeFile(join(packageDir, 'package.json'), `${JSON.stringify({ name, version, main: 'index.js', dsh: { bundle: { patch: 'cordis.patch.yml' } } }, null, 2)}\n`)
  await writeFile(join(packageDir, 'index.js'), `module.exports = '${name}-${version}'\n`)
  await writeFile(join(packageDir, 'cordis.patch.yml'), '[]\n')
  const archive = join(root, `${name}-${version}.tgz`)
  execFileSync('/usr/bin/tar', ['-czf', archive, '-C', source, 'package'], { env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' } })
  return { name, version, spec: `file:${archive}`, fingerprint: await stagedPackageFingerprint(packageDir) }
}

function buildLiveHost(fixture, root, { mutation = null } = {}) {
  const hostCalls = []
  const loadCache = new Map()
  const namespaces = new Map()
  const manifest = () => JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
  const installed = (name) => JSON.parse(readFileSync(join(fixture.profileDir, 'node_modules', name, 'package.json'), 'utf8'))
  const names = () => Object.keys(manifest().dependencies ?? {})
  const bundleOrder = () => manifest().dsh.profile.bundles
  const run = async (cwd, args) => (await execAsync(node, [pnpm, ...args], {
    cwd,
    env: { PATH: '/usr/bin:/bin', HOME: root, XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'), CI: '1', pnpm_config_store_dir: join(root, 'store'), pnpm_config_fetch_retries: '0' },
    encoding: 'utf8',
  })).stdout
  const record = (name, version, spec) => ({ name, availability: spec === undefined ? 'installation' : 'profile', installed: true, enabled: bundleOrder().includes(name), version, source: spec, rows: [{ rowId: `row:${name}`, moduleName: name, entryId: `entry:${name}` }] })
  const writeOrder = async (transform) => {
    const value = manifest()
    value.dsh.profile.bundles = transform(value.dsh.profile.bundles)
    await fixture.write('package.json', `${JSON.stringify(value, null, 2)}\n`)
  }
  const services = {
    pluginInventory: { async list() { return { entries: bundleOrder().map((name) => ({ entryId: `entry:${name}`, moduleName: name, enabled: true, fiberPhase: 'active' })) } } },
    configEditor: { entries: () => [], async edit() { throw new Error('unexpected fixture edit') } },
    pluginPackages: { packageOf(name) { try { return { name, version: installed(name).version, dir: join(fixture.profileDir, 'node_modules', name) } } catch { return undefined } } },
    loader: {
      internal: { loadCache },
      entries() {
        return names().filter((name) => bundleOrder().includes(name)).map((name) => {
          const id = `entry:${name}`
          const version = installed(name).version
          const namespace = namespaces.get(`${name}:${version}`) ?? { name, version }
          namespaces.set(`${name}:${version}`, namespace)
          loadCache.set(pathToFileURL(join(fixture.profileDir, 'node_modules', name, 'index.js')).href, { module: { getNamespace: () => namespace } })
          return { id, moduleNamespace: namespace, options: { name }, parent: { tree: { ctx: { baseUrl: pathToFileURL(join(fixture.profileDir, 'package.json')).href } } } }
        })
      },
    },
    pluginManager: {
      async listBundles() { return [...fixture.builtins.map((name) => record(name, RELEASE.version)), ...names().map((name) => record(name, installed(name).version, manifest().dependencies[name]))] },
      async listPlugins() { return [] },
      async installBundle(spec, options) {
        const name = options?.expected?.name ?? spec.split('/').at(-1).replace(/-\d+\.\d+\.\d+\.tgz$/, '')
        hostCalls.push(`install:${name}`)
        await run(fixture.profileDir, ['add', '--save-exact', spec])
        await writeOrder((order) => (order.includes(name) ? order : [...order, name]))
        if (mutation !== null) await mutation(name)
        return { changed: true, application: 'applied', stage: 'enable', target: name, bundle: name, version: installed(name).version }
      },
      async removeBundle(name) {
        hostCalls.push(`remove:${name}`)
        if (Object.hasOwn(manifest().dependencies ?? {}, name)) await run(fixture.profileDir, ['remove', name])
        await writeOrder((order) => order.filter((slot) => slot !== name))
        return { changed: true, application: 'applied', stage: 'remove', target: name }
      },
      async setBundleEnabled(name, enabled) {
        hostCalls.push(`toggle:${name}:${enabled}`)
        await writeOrder((order) => (enabled ? [...order.filter((slot) => slot !== name), name] : order.filter((slot) => slot !== name)))
        return { changed: true, application: 'applied', stage: 'enable', target: name }
      },
    },
  }
  const runner = {
    async run({ command, args = [], cwd }) {
      assert.equal(command, pnpm)
      try { return { exitCode: 0, stdout: await run(cwd, args), stderr: '' } } catch (error) { return { exitCode: error.status ?? 1, stdout: String(error.stdout), stderr: String(error.stderr) } }
    },
  }
  const newTransaction = (bootId = 'boot-1') => {
    const adapter = createDesktopHostAdapter({
      services,
      profileContext: {
        dir: fixture.profileDir,
        home: fixture.dshHome,
        patchPath: join(fixture.profileDir, 'cordis.patch.yml'),
        installAnchor: fixture.descriptorPath,
        packageManager: { command: pnpm, args: [], env: {} },
      },
      dshVersion: RELEASE.version,
      hostProtocolVersion: RELEASE.hostProtocolVersion,
      hmr: true,
      bootId,
      roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome },
      fingerprintPackage: stagedPackageFingerprint,
    })
    return createDesktopTransaction({ ...adapter.transactionOptions({ stageRoot: fixture.stageRoot, runner }) })
  }
  return { hostCalls, newTransaction, run }
}

test('a real pnpm install commits and an independent lockfile edit is preserved without an inverse', { skip: realPnpmAvailable ? false : 'bundled pnpm unavailable' }, async () => {
  const fixture = await makeFixture({ initialDependencies: {} })
  const root = join(fixture.root, 'archives')
  await mkdir(root, { recursive: true })
  const older = await pack(root, 'dsh-old-bundle', '1.0.0')
  const newer = await pack(root, 'dsh-new-bundle', '2.0.0')
  const other = await pack(root, 'dsh-other-bundle', '1.0.0')
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles = [...fixture.builtins, older.name]
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const lockPath = join(fixture.profileDir, 'pnpm-lock.yaml')
  const live = buildLiveHost(fixture, root)
  await live.run(fixture.profileDir, ['add', '--save-exact', older.spec])

  const positive = await live.newTransaction('boot-1').apply({
    ...requestWith({
      planRevision: 'live-install',
      packages: [installAction(newer.name, newer.version, { kind: 'tarball', url: newer.spec, requiresContentVerification: true }, { contentFingerprint: newer.fingerprint })],
    }),
    semanticIdentity,
  })
  assert.equal(positive.status, 'committed', JSON.stringify(positive))
  const installed = await readFile(lockPath, 'utf8')
  assert.match(installed, /^settings:/m)
  assert.match(installed, /^packages:/m)
  assert.match(installed, /^snapshots:/m)

  const edited = buildLiveHost(fixture, root, {
    mutation: async () => {
      const before = await readFile(lockPath, 'utf8')
      const after = before.replace('autoInstallPeers: false', 'autoInstallPeers: true')
      assert.notEqual(before, after)
      await writeFile(lockPath, after)
    },
  })
  const refused = await edited.newTransaction('boot-1').apply({
    ...requestWith({
      planRevision: 'live-install-independent-edit',
      packages: [installAction(other.name, other.version, { kind: 'tarball', url: other.spec, requiresContentVerification: true }, { contentFingerprint: other.fingerprint })],
    }),
    semanticIdentity,
  })
  assert.equal(refused.status, 'needs-attention', JSON.stringify(refused))
  assert.equal(refused.code, 'control-file-independent-edit')
  assert.equal(refused.rollback.status, 'rollback-failed')
  // The inverse must not run: the independent bytes and the journal survive.
  assert.equal(edited.hostCalls.some((call) => call.startsWith('remove:')), false, edited.hostCalls.join(','))
  const after = await readFile(lockPath, 'utf8')
  assert.match(after, /autoInstallPeers: true/)
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
  const committed = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'last-committed.json'), 'utf8'))
  assert.equal(committed.id, positive.transactionId, 'the refused transaction must not replace the committed record')
})
