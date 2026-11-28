import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stageInstall } from '../../src/desktop/stage.mjs'
import { stagedPackageFingerprint } from '../../src/desktop/fingerprint.mjs'

const app = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies'
const node = join(app, 'node/bin/node')
const pnpm = join(app, 'pnpm/bin/pnpm.cjs')

test('staging preserves an existing relative tarball dependency', async (t) => {
  const { access } = await import('node:fs/promises')
  try { await access(node); await access(pnpm) } catch { return t.skip('requires bundled Desktop node and pnpm') }
  const root = await mkdtemp(join(tmpdir(), 'dsh-r14-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixtures = join(root, 'fixtures')
  const profile = join(root, 'home', 'profiles', 'desktop')
  const stageRoot = join(root, 'home', 'state', 'acceptance-stage')
  await Promise.all([mkdir(fixtures, { recursive: true }), mkdir(profile, { recursive: true }), mkdir(stageRoot, { recursive: true })])
  const source = join(dirname(fileURLToPath(import.meta.url)), 'host-fixture', 'fixture-packages', 'v1')
  const archive = execFileSync('npm', ['pack', source, '--pack-destination', fixtures, '--silent'], { encoding: 'utf8' }).trim()
  const relativeSpec = `file:../../../fixtures/${archive}`
  const manifest = { name: 'test-profile', private: true, dependencies: { 'local-keep': relativeSpec } }
  const manifestText = JSON.stringify(manifest, null, 2) + '\n'
  await writeFile(join(profile, 'package.json'), manifestText)
  await writeFile(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  const env = { ...process.env, HOME: root, CI: 'true' }
  execFileSync(node, [pnpm, 'install', '--ignore-scripts'], { cwd: profile, env, encoding: 'utf8' })
  let stagedKeepPath
  const runner = { async run({ args, cwd }) {
    const stagedManifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
    const stagedSpec = stagedManifest.dependencies['local-keep']
    stagedKeepPath = (await import('node:path')).resolve(cwd, stagedSpec.slice(5))
    try { await access(stagedKeepPath) } catch { return { exitCode: 1, stdout: '', stderr: `existing archive not found: ${stagedKeepPath}` } }
    try { return { exitCode: 0, stdout: execFileSync(node, [pnpm, ...args], { cwd, env, encoding: 'utf8' }), stderr: '' } }
    catch (error) { return { exitCode: error.status ?? 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? error.message) } }
  } }
  const nextManifestText = JSON.stringify({ ...manifest, dependencies: { ...manifest.dependencies, 'm5host-fixture': `file:${join(fixtures, archive)}` } }, null, 2) + '\n'
  const priorFingerprint = await stagedPackageFingerprint(join(profile, 'node_modules', 'local-keep'))
  const result = await stageInstall({ profileDir: profile, stageRoot, pnpmPath: node, runner, fingerprintPackage: stagedPackageFingerprint, installPlans: [{ slot: 'm5host-fixture', name: 'm5host-fixture', version: '1.0.0', family: 'tarball', fingerprint: await stagedPackageFingerprint(source), spec: `file:${join(fixtures, archive)}` }], removePlans: [], manifestText: nextManifestText, requestedApprovals: [] })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(JSON.parse(result.rootManifestText).dependencies['local-keep'], relativeSpec)
  await writeFile(join(profile, 'package.json'), result.rootManifestText)
  await writeFile(join(profile, 'pnpm-lock.yaml'), result.lockfileText)
  try {
    execFileSync(node, [pnpm, 'install', '--frozen-lockfile', '--ignore-scripts'], { cwd: profile, env, encoding: 'utf8' })
  } catch (error) {
    assert.fail(`frozen install: ${String(error.stdout ?? '')} ${String(error.stderr ?? '')}`)
  }
  assert.equal(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies['local-keep'], relativeSpec)
  assert.equal(await stagedPackageFingerprint(join(profile, 'node_modules', 'local-keep')), priorFingerprint)
  assert.equal(JSON.parse(await readFile(join(profile, 'node_modules', 'm5host-fixture', 'package.json'), 'utf8')).version, '1.0.0')
})
