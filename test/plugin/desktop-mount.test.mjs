import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('../../', import.meta.url)

async function readJson(relative) {
  return JSON.parse(await readFile(new URL(relative, root), 'utf8'))
}

async function readPatch() {
  return await readFile(new URL('cordis.patch.yml', root), 'utf8')
}

/** Evaluate the one `!!js` guard this plugin's row carries, the way the Loader would. */
function disabledExpression(patch) {
  const row = patch.slice(patch.indexOf('id: dshsync'))
  const match = /disabled:\s*!!js\s+"([^"]+)"/.exec(row)
  assert.ok(match, 'cordis.patch.yml must carry a !!js disabled expression for the dshsync row')
  return match[1]
}

function evaluate(expression, { profileName, platform = 'darwin' } = {}) {
  const ctx = {
    get: (key) => key === 'profileContext'
      ? (profileName === undefined ? undefined : { name: profileName })
      : undefined,
  }
  return new Function('ctx', 'process', `return (${expression})`)(ctx, { platform })
}

test('bundle manifest admits only macOS Desktop and is an installable Cordis bundle', async () => {
  const pkg = await readJson('package.json')
  assert.equal(pkg.name, 'dshsync')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'src/plugin/index.mjs')
  assert.deepEqual(pkg.dsh.bundle.platforms, ['darwin'])
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(Array.isArray(pkg.dsh.client.inject))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.equal(pkg.dependencies, undefined, 'root package carries no runtime dependencies')
  assert.equal(pkg.private, undefined, 'the package must be installable')
  assert.match(pkg.engines.dsh, /0\.2\.2-rc\.4/)
  assert.match(pkg.peerDependencies['@deepseek-ai/dsh-typert-protocol'], /0\.2\.2-rc\.4/)
})

test('bundle patch mounts one row and disables it outside macOS Desktop', async () => {
  const patch = await readPatch()
  const rows = [...patch.matchAll(/^\s*-\s+id:\s*(\S+)\s*$/gm)].map(match => match[1])
  assert.deepEqual(rows, ['dshsync'])

  const expression = disabledExpression(patch)
  assert.equal(evaluate(expression, { profileName: 'desktop', platform: 'darwin' }), false, 'enabled on Desktop')
  assert.equal(evaluate(expression, { profileName: 'web', platform: 'darwin' }), true, 'disabled on web')
  assert.equal(evaluate(expression, { profileName: 'headless', platform: 'darwin' }), true, 'disabled on headless')
  assert.equal(evaluate(expression, { profileName: 'desktop', platform: 'linux' }), true, 'disabled off macOS')
  assert.equal(evaluate(expression, { profileName: undefined, platform: 'darwin' }), true, 'disabled without a profile')
})

test('mountDecision is the same admission the patch expresses', async () => {
  const { mountDecision, isDesktopProfile, isSupportedPlatform, DESKTOP_PLATFORM } = await import('../../src/plugin/desktop.mjs')
  assert.equal(DESKTOP_PLATFORM, 'darwin')
  assert.equal(isDesktopProfile('desktop'), true)
  assert.equal(isDesktopProfile('web'), false)
  assert.equal(isSupportedPlatform('darwin'), true)
  assert.equal(isSupportedPlatform('win32'), false)

  assert.equal(mountDecision({ profileName: 'desktop', platform: 'darwin' }).mount, true)
  assert.equal(mountDecision({ profileName: 'web', platform: 'darwin' }).mount, false)
  assert.equal(mountDecision({ profileName: 'desktop', platform: 'linux' }).mount, false)
  assert.equal(mountDecision({ profileName: undefined, platform: 'darwin' }).mount, false)
  assert.equal(mountDecision({ profileName: 'desktop', platform: 'darwin' }).reason, null)
  assert.equal(mountDecision({ profileName: 'web', platform: 'darwin' }).reason, 'not-desktop-profile')
  assert.equal(mountDecision({ profileName: 'desktop', platform: 'linux' }).reason, 'not-macos')
})

test('the installed desktop-runtime descriptor supplies the trusted version and protocol', async () => {
  const { readDesktopRuntime } = await import('../../src/plugin/desktop.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'dshsync-runtime-'))
  const path = join(dir, 'desktop-runtime.json')
  await writeFile(path, JSON.stringify({ schemaVersion: 1, release: { version: '0.2.2-rc.5', hostProtocolVersion: 4 } }))
  const facts = await readDesktopRuntime({ explicitPath: path })
  assert.deepEqual(facts, { version: '0.2.2-rc.5', hostProtocolVersion: 4 })

  const missing = await readDesktopRuntime({ explicitPath: join(dir, 'absent.json') })
  assert.equal(missing, null)
})
