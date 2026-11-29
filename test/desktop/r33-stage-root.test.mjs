// The exact registry install of a third-party bundle stages into a dedicated
// stage parent. Production hands the transaction a path under the plugin
// state directory whose own directory does not exist yet, so the stage root
// has to be created before the first throwaway profile copy. A stage parent
// that cannot hold the copy at all must fail in a typed way, with the
// profile untouched.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stageInstall } from '../../src/desktop/stage.mjs'
import { stagedPackageFingerprint } from '../../src/desktop/fingerprint.mjs'
import {
  createTransaction, installAction, makeFixture, makeLiveHost, requestWith, snapshotTree,
} from './helpers.mjs'

const ARCHIFY = '@tt-a1i/archify-dsh'
const ARCHIFY_VERSION = '1.1.0'
const PUBLIC_REGISTRY = 'https://registry.npmjs.org/'

/** The transaction's own metadata directory is not part of the profile content. */
function withoutTransaction(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

/** A dedicated stage parent that does not exist yet, under an existing state directory. */
async function pendingStageRoot(fixture) {
  const stateDir = join(fixture.root, 'home', 'state')
  await mkdir(stateDir, { recursive: true })
  fixture.stageRoot = join(stateDir, 'stage')
  return fixture.stageRoot
}

async function archifyRequest(fixture, planRevision, extra = {}) {
  return requestWith({
    planRevision,
    ...extra,
    packages: [installAction(ARCHIFY, ARCHIFY_VERSION, {
      kind: 'registry', name: ARCHIFY, version: ARCHIFY_VERSION,
    }, {
      contentFingerprint: await fixture.packageFingerprint(ARCHIFY, ARCHIFY_VERSION),
    })],
  })
}

test('an exact registry install stages through a stage parent that does not exist yet', async () => {
  const fixture = await makeFixture({
    packages: { [ARCHIFY]: { name: ARCHIFY, version: ARCHIFY_VERSION, bundle: true } },
  })
  await pendingStageRoot(fixture)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const applied = await tx.apply(await archifyRequest(fixture, 'archify-exact-install'))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies[ARCHIFY], ARCHIFY_VERSION)
  assert.equal(JSON.parse(await readFile(join(fixture.profileDir, 'node_modules', ARCHIFY, 'package.json'), 'utf8')).version, ARCHIFY_VERSION)
})

test('the dedicated stage parent is created privately and every throwaway copy is cleaned up', async () => {
  const fixture = await makeFixture({
    packages: { [ARCHIFY]: { name: ARCHIFY, version: ARCHIFY_VERSION, bundle: true } },
  })
  const stageRoot = await pendingStageRoot(fixture)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const applied = await tx.apply(await archifyRequest(fixture, 'archify-stage-root-privacy'))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const info = await stat(stageRoot)
  assert.equal(info.mode & 0o777, 0o700)
  assert.deepEqual(await readdir(stageRoot), [])
})

test('an exact registry install preserves the order of the unrelated bundles', async () => {
  const fixture = await makeFixture({
    packages: { [ARCHIFY]: { name: ARCHIFY, version: ARCHIFY_VERSION, bundle: true } },
  })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles, 'dsh-other-bundle']
  manifest.dependencies['dsh-other-bundle'] = '1.0.0'
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const entries = [
    fixture.runner.recordedEntry('dsh-old-bundle', '1.0.0'),
    fixture.runner.recordedEntry('dsh-other-bundle', '1.0.0'),
  ]
  await fixture.runner.materialize(fixture.profileDir, entries)
  await fixture.runner.writeLockfile(fixture.profileDir, entries)
  const before = [...manifest.dsh.profile.bundles]
  await pendingStageRoot(fixture)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const applied = await tx.apply(await archifyRequest(fixture, 'archify-bundle-order'))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  const after = JSON.parse(await fixture.file('package.json')).dsh.profile.bundles
  assert.deepEqual(after, [...before, ARCHIFY])
  assert.deepEqual(after.filter((name) => name !== ARCHIFY), before)
})

test('a failed exact registry install writes nothing to the profile', async () => {
  const fixture = await makeFixture({
    packages: { [ARCHIFY]: { name: ARCHIFY, version: ARCHIFY_VERSION, bundle: true } },
  })
  const stageRoot = await pendingStageRoot(fixture)
  fixture.runner.failAdd.push({ message: 'ERR_PNPM_NO_MATCHING_VERSION: @tt-a1i/archify-dsh@1.1.0\n' })
  const before = withoutTransaction(await snapshotTree(fixture.profileDir))
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const applied = await tx.apply(await archifyRequest(fixture, 'archify-install-failure'))
  assert.equal(applied.status, 'failed', JSON.stringify(applied))
  assert.equal(applied.code, 'install-failed')
  assert.equal(applied.targetUntouched, true)
  assert.deepEqual(withoutTransaction(await snapshotTree(fixture.profileDir)), before)
  assert.deepEqual(await readdir(stageRoot), [])
})

test('an unavailable stage parent fails the install without touching the profile', async () => {
  const fixture = await makeFixture({
    packages: { [ARCHIFY]: { name: ARCHIFY, version: ARCHIFY_VERSION, bundle: true } },
  })
  // The stage parent cannot become a directory: it is occupied by a file.
  const stateDir = join(fixture.root, 'home', 'state')
  await mkdir(stateDir, { recursive: true })
  fixture.stageRoot = join(stateDir, 'stage')
  await writeFile(fixture.stageRoot, 'not a directory\n')
  const before = withoutTransaction(await snapshotTree(fixture.profileDir))
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const applied = await tx.apply(await archifyRequest(fixture, 'archify-stage-root-unavailable'))
  assert.equal(applied.status, 'failed', JSON.stringify(applied))
  assert.equal(applied.code, 'install-failed')
  assert.equal(applied.targetUntouched, true)
  assert.deepEqual(withoutTransaction(await snapshotTree(fixture.profileDir)), before)
})

test('an existing read-only stage parent fails the install without touching the profile', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return t.skip('a root ignores the directory mode; the refusal needs an ordinary user')
  }
  const fixture = await makeFixture({
    packages: { [ARCHIFY]: { name: ARCHIFY, version: ARCHIFY_VERSION, bundle: true } },
  })
  // The stage parent exists and cannot hold the throwaway copy: it has no
  // write permission for its owner.
  const stateDir = join(fixture.root, 'home', 'state')
  await mkdir(stateDir, { recursive: true })
  fixture.stageRoot = join(stateDir, 'stage')
  await mkdir(fixture.stageRoot, { recursive: true })
  await chmod(fixture.stageRoot, 0o500)
  t.after(() => chmod(fixture.stageRoot, 0o700).catch(() => undefined))
  const before = withoutTransaction(await snapshotTree(fixture.profileDir))
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const applied = await tx.apply(await archifyRequest(fixture, 'archify-read-only-stage-root'))
  assert.equal(applied.status, 'failed', JSON.stringify(applied))
  assert.equal(applied.code, 'install-failed')
  assert.equal(applied.targetUntouched, true)
  assert.deepEqual(withoutTransaction(await snapshotTree(fixture.profileDir)), before)
  // The existing parent keeps its own mode and holds no leftover copy.
  assert.equal((await stat(fixture.stageRoot)).mode & 0o777, 0o500)
  assert.deepEqual(await readdir(fixture.stageRoot), [])
})

test('an existing stage parent keeps its own mode', async () => {
  const fixture = await makeFixture({
    packages: { [ARCHIFY]: { name: ARCHIFY, version: ARCHIFY_VERSION, bundle: true } },
  })
  // The caller owns the stage parent; preparing it must not change the mode
  // of a directory that already exists.
  const stateDir = join(fixture.root, 'home', 'state')
  await mkdir(stateDir, { recursive: true })
  fixture.stageRoot = join(stateDir, 'stage')
  await mkdir(fixture.stageRoot, { recursive: true })
  await chmod(fixture.stageRoot, 0o755)
  const tx = await createTransaction(fixture, { host: makeLiveHost(fixture) })
  const applied = await tx.apply(await archifyRequest(fixture, 'archify-existing-stage-mode'))
  assert.equal(applied.status, 'committed', JSON.stringify(applied))
  assert.equal((await stat(fixture.stageRoot)).mode & 0o777, 0o755)
  assert.deepEqual(await readdir(fixture.stageRoot), [])
})

const bundledRuntime = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies'
const bundledNode = join(bundledRuntime, 'node/bin/node')
const bundledPnpm = join(bundledRuntime, 'pnpm/bin/pnpm.cjs')

/**
 * A credential-free environment for the bundled pnpm: the public registry is
 * pinned, the home, the store, the cache and every config directory live
 * inside the fixture, and no host configuration is inherited.
 */
function isolatedPnpmEnvironment(root) {
  const home = join(root, 'pnpm', 'home')
  const store = join(root, 'pnpm', 'store')
  const config = join(root, 'pnpm', 'config')
  const cache = join(root, 'pnpm', 'cache')
  const data = join(root, 'pnpm', 'data')
  for (const directory of [home, store, config, cache, data]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  const emptyConfig = join(config, 'npmrc')
  writeFileSync(emptyConfig, '')
  writeFileSync(join(home, '.npmrc'), '')
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    CI: 'true',
    // the public registry is the only one the test may talk to
    pnpm_config_registry: PUBLIC_REGISTRY,
    npm_config_registry: PUBLIC_REGISTRY,
    // the store and every config location stay inside the fixture
    pnpm_config_store_dir: store,
    pnpm_config_cache_dir: join(cache, 'pnpm'),
    npm_config_cache: join(cache, 'npm'),
    npm_config_userconfig: emptyConfig,
    npm_config_globalconfig: emptyConfig,
    npm_config_update_notifier: 'false',
    XDG_DATA_HOME: data,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    PNPM_HOME: join(home, 'pnpm'),
  }
}

/** Run the bundled pnpm and return its output. */
function pnpmProbe(args, env, cwd) {
  return execFileSync(bundledNode, [bundledPnpm, ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/**
 * A connectivity failure is the only reason the online case may be skipped;
 * every other failure of the reference install is an acceptance failure.
 */
function registryUnreachable(error) {
  const text = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|socket hang up/i.test(text)
}

/** Host configuration that must never reach the fixture. */
function poisonedHostEnvironment(outside) {
  return {
    pnpm_config_registry: 'http://127.0.0.1:9/loopback-registry/',
    npm_config_registry: 'http://127.0.0.1:9/loopback-registry/',
    pnpm_config_store_dir: join(outside, 'host-store'),
    npm_config_store_dir: join(outside, 'host-store'),
    XDG_DATA_HOME: join(outside, 'host-xdg-data'),
    XDG_CONFIG_HOME: join(outside, 'host-xdg-config'),
    npm_config_userconfig: join(outside, 'host-npmrc'),
  }
}

function withHostEnvironment(host) {
  const saved = new Map()
  for (const [key, value] of Object.entries(host)) {
    saved.set(key, process.env[key])
    process.env[key] = value
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('the online environment pins the public registry and keeps the store and config inside the fixture', async (t) => {
  try {
    await access(bundledNode)
    await access(bundledPnpm)
  } catch {
    return t.skip('requires the bundled Desktop node and pnpm')
  }
  const root = await mkdtemp(join(tmpdir(), 'dshsync-pnpm-env-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const outside = join(root, 'outside')
  await mkdir(outside, { recursive: true })
  const restore = withHostEnvironment(poisonedHostEnvironment(outside))
  t.after(restore)
  const env = isolatedPnpmEnvironment(root)
  // The host configuration does not reach the fixture.
  assert.equal(env.pnpm_config_registry, PUBLIC_REGISTRY)
  assert.equal(env.npm_config_registry, PUBLIC_REGISTRY)
  assert.equal(env.pnpm_config_store_dir, join(root, 'pnpm', 'store'))
  assert.equal(env.XDG_DATA_HOME, join(root, 'pnpm', 'data'))
  assert.equal(env.XDG_CONFIG_HOME, join(root, 'pnpm', 'config'))
  assert.equal(env.npm_config_userconfig, join(root, 'pnpm', 'config', 'npmrc'))
  assert.equal(env.HOME.startsWith(`${root}/`), true)
  assert.deepEqual(Object.keys(env).filter((key) => /auth|token|password|secret/i.test(key)), [])
  // The package manager agrees about the registry and the store.
  assert.equal(pnpmProbe(['config', 'get', 'registry'], env, root), PUBLIC_REGISTRY)
  assert.equal(pnpmProbe(['store', 'path'], env, root).startsWith(`${root}/`), true)
  // Nothing was written outside the fixture.
  assert.deepEqual(await readdir(outside), [])
})

test('the real registry package installs exactly into a stage parent that does not exist yet', async (t) => {
  try {
    await access(bundledNode)
    await access(bundledPnpm)
  } catch {
    return t.skip('requires the bundled Desktop node and pnpm')
  }
  const root = await mkdtemp(join(tmpdir(), 'dshsync-archify-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const outside = join(root, 'outside')
  await mkdir(outside, { recursive: true })
  const restore = withHostEnvironment(poisonedHostEnvironment(outside))
  t.after(restore)
  const profile = join(root, 'home', 'profiles', 'desktop')
  const stateDir = join(root, 'home', 'state')
  await mkdir(profile, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  const stageRoot = join(stateDir, 'stage')
  const manifest = { name: 'dsh-profile-desktop', private: true, dependencies: {} }
  await writeFile(join(profile, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  // The package manager only ever sees the isolated environment: the public
  // registry, a store and a config inside the fixture, and no credentials.
  const env = isolatedPnpmEnvironment(root)
  const reference = join(root, 'reference')
  await mkdir(reference, { recursive: true })
  await writeFile(join(reference, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(reference, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  try {
    execFileSync(bundledNode, [bundledPnpm, 'add', '--save-exact', `${ARCHIFY}@${ARCHIFY_VERSION}`], {
      cwd: reference, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const detail = String(error.stderr ?? error.message).trim()
    if (registryUnreachable(error)) {
      process.stderr.write(`r33: the public registry is unreachable, the online case is skipped: ${detail.split('\n')[0]}\n`)
      return t.skip(`the public npm registry is unreachable: ${detail.split('\n')[0]}`)
    }
    assert.fail(`${ARCHIFY}@${ARCHIFY_VERSION} must install from ${PUBLIC_REGISTRY}: ${detail}`)
  }
  const fingerprint = await stagedPackageFingerprint(join(reference, 'node_modules', ARCHIFY))
  const runner = {
    async run({ command, args, cwd }) {
      try {
        return {
          exitCode: 0,
          stdout: execFileSync(command, [bundledPnpm, ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
          stderr: '',
        }
      } catch (error) {
        return {
          exitCode: error.status ?? 1,
          stdout: String(error.stdout ?? ''),
          stderr: String(error.stderr ?? error.message),
        }
      }
    },
  }
  const before = await snapshotTree(profile)
  const result = await stageInstall({
    profileDir: profile,
    stageRoot,
    pnpmPath: bundledNode,
    runner,
    fingerprintPackage: stagedPackageFingerprint,
    installPlans: [{
      slot: ARCHIFY,
      name: ARCHIFY,
      version: ARCHIFY_VERSION,
      family: 'registry',
      fingerprint,
      spec: `${ARCHIFY}@${ARCHIFY_VERSION}`,
    }],
    removePlans: [],
    manifestText: `${JSON.stringify({ ...manifest, dependencies: { [ARCHIFY]: ARCHIFY_VERSION } }, null, 2)}\n`,
    requestedApprovals: [],
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.evidence.length, 1)
  assert.equal(result.evidence[0].version, ARCHIFY_VERSION)
  assert.equal(result.evidence[0].fingerprint, fingerprint)
  const info = await stat(stageRoot)
  assert.equal(info.mode & 0o777, 0o700)
  assert.deepEqual(await readdir(stageRoot), [])
  assert.deepEqual(await snapshotTree(profile), before)
  // The store and the config stayed inside the fixture.
  assert.deepEqual(await readdir(outside), [])
})
