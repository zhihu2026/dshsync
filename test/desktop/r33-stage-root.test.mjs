// The exact registry install of a third-party bundle stages into a dedicated
// stage parent. Production hands the transaction a path under the plugin
// state directory whose own directory does not exist yet, so the stage root
// has to be created before the first throwaway profile copy.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stageInstall } from '../../src/desktop/stage.mjs'
import { stagedPackageFingerprint } from '../../src/desktop/fingerprint.mjs'
import {
  createTransaction, installAction, makeFixture, makeLiveHost, requestWith, snapshotTree,
} from './helpers.mjs'

const ARCHIFY = '@tt-a1i/archify-dsh'
const ARCHIFY_VERSION = '1.1.0'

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

const bundledRuntime = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies'
const bundledNode = join(bundledRuntime, 'node/bin/node')
const bundledPnpm = join(bundledRuntime, 'pnpm/bin/pnpm.cjs')

test('the real registry package installs exactly into a stage parent that does not exist yet', async (t) => {
  try {
    await access(bundledNode)
    await access(bundledPnpm)
  } catch {
    return t.skip('requires the bundled Desktop node and pnpm')
  }
  const root = await mkdtemp(join(tmpdir(), 'dshsync-archify-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profile = join(root, 'home', 'profiles', 'desktop')
  const stateDir = join(root, 'home', 'state')
  await mkdir(profile, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  const stageRoot = join(stateDir, 'stage')
  const manifest = { name: 'dsh-profile-desktop', private: true, dependencies: {} }
  await writeFile(join(profile, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  const env = { ...process.env, HOME: root, CI: 'true' }
  const reference = join(root, 'reference')
  await mkdir(reference, { recursive: true })
  await writeFile(join(reference, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(reference, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  try {
    execFileSync(bundledNode, [bundledPnpm, 'add', '--save-exact', `${ARCHIFY}@${ARCHIFY_VERSION}`], {
      cwd: reference, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return t.skip(`the registry install is unavailable: ${String(error.stderr ?? error.message)}`)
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
})
