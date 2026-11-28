import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { access, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stagedPackageFingerprint } from '../../src/desktop/fingerprint.mjs'

const app = process.env.DSH_DESKTOP_APP ?? '/Applications/DeepSeek Harness.app'
const node = join(app, 'Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node')
const pnpm = join(app, 'Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs')
const cli = join(app, 'Contents/Resources/runtime/cli/bin/dsh')
const here = dirname(fileURLToPath(import.meta.url))

for (const variant of ['profile', 'hash']) test(`full offline transaction preserves ${variant} relative tarball across both linkers`, { timeout: 180000 }, async (t) => {
  try { await Promise.all([access(node), access(pnpm), access(cli)]) } catch { return t.skip('requires packaged rc.5 Desktop and bundled pnpm (DSH_DESKTOP_APP)') }
  const root = await mkdtemp(join(tmpdir(), 'dsh-r14-driver-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const sharedName of ['run local', 'run, local']) {
    for (const linker of ['hoisted', 'isolated']) {
      const shared = join(root, `${sharedName}-${linker}`)
      const home = join(shared, 'home')
      const fixtures = join(home, 'fixtures')
      const profile = join(home, 'profiles', 'desktop')
      const stageRoot = join(home, 'state', 'acceptance-stage')
      const localSource = join(shared, 'local-keep')
      await Promise.all([mkdir(fixtures, { recursive: true }), mkdir(profile, { recursive: true }), mkdir(stageRoot, { recursive: true }), mkdir(localSource, { recursive: true })])
      await writeFile(join(localSource, 'package.json'), JSON.stringify({ name: 'local-keep', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
      await writeFile(join(localSource, 'cordis.patch.yml'), '[]\n')
      await writeFile(join(localSource, 'index.js'), 'module.exports = 1\n')
      const pack = (path) => execFileSync('npm', ['pack', path, '--pack-destination', fixtures, '--silent'], { encoding: 'utf8' }).trim()
      const keepArchive = pack(localSource)
      const v1 = pack(join(here, 'host-fixture', 'fixture-packages', 'v1'))
      const v2 = pack(join(here, 'host-fixture', 'fixture-packages', 'v2'))
      let keepSpec
      if (variant === 'profile') {
        await mkdir(join(profile, 'archives'), { recursive: true })
        await copyFile(join(fixtures, keepArchive), join(profile, 'archives', 'keep.tgz'))
        keepSpec = 'file:archives/keep.tgz'
      } else {
        await copyFile(join(fixtures, keepArchive), join(fixtures, 'keep #2.tgz'))
        keepSpec = 'file:../../fixtures/keep #2.tgz'
      }
      await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'profile', private: true, dependencies: { 'local-keep': keepSpec }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'local-keep'] } } }, null, 2) + '\n')
      await writeFile(join(profile, 'pnpm-workspace.yaml'), `packages:\n  - .\nnodeLinker: ${linker}\n`)
      await writeFile(join(profile, 'cordis.patch.yml'), '[]\n')
      const store = join(shared, 'pnpm-store')
      const env = { ...process.env, HOME: home, CI: 'true', pnpm_config_store_dir: store, pnpm_config_offline: 'true' }
      const configuredStore = execFileSync(node, [pnpm, 'config', 'get', 'store-dir'], { cwd: profile, env, encoding: 'utf8' }).trim()
      assert.equal(configuredStore, store)
      assert.equal(execFileSync(node, [pnpm, 'config', 'get', 'offline'], { cwd: profile, env, encoding: 'utf8' }).trim(), 'true')
      await assert.rejects(access(store))
      execFileSync(node, [pnpm, 'install', '--ignore-scripts'], { cwd: profile, env, encoding: 'utf8', timeout: 60000 })
      await access(store)
      const beforeFingerprint = await stagedPackageFingerprint(join(profile, 'node_modules', 'local-keep'))
      const args = JSON.stringify({ profileDir: profile, home, agents: join(home, '.agents'), appPath: app, cliPath: cli, stageRoot, packageTarballs: [join(fixtures, v1), join(fixtures, v2)] })
      let output
      try { output = execFileSync(process.execPath, [join(here, 'fixture-transaction-driver.mjs'), args], { env, encoding: 'utf8', timeout: 120000 }) }
      catch (error) { assert.fail(`${sharedName}/${linker}: ${String(error.stdout ?? '')} ${String(error.stderr ?? '')}`) }
      const result = JSON.parse(output)
      assert.equal(result.v1Status, 'committed', `${sharedName}/${linker}: ${output}`)
      assert.equal(result.status, 'rolled-back', output)
      assert.equal(result.previousUsable, true, output)
      assert.equal(result.targetUntouched, true, output)
      assert.equal(result.profileDigestBefore, result.profileDigestAfter, output)
      assert.equal(result.selectedOnDisk.version, '1.0.0', output)
      assert.equal(result.selectedOnDisk.contentFingerprint, await stagedPackageFingerprint(join(here, 'host-fixture', 'fixture-packages', 'v1')), output)
      assert.deepEqual(result.enabledOrderBefore, result.enabledOrderAfter, output)
      assert.equal(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies['local-keep'], keepSpec)
      assert.equal(await stagedPackageFingerprint(join(profile, 'node_modules', 'local-keep')), beforeFingerprint)
      const finalManifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
      const fixtureName = JSON.parse(await readFile(join(here, 'host-fixture', 'fixture-packages', 'v1', 'package.json'), 'utf8')).name
      assert.deepEqual(finalManifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'local-keep', fixtureName])
    }
  }
})
