import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { registerHooks } from 'node:module'
import { rename, symlink, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { createMemoryCredentials } from './helpers.mjs'
import { makeProfile, writeJson, writeText } from '../snapshot/helpers.mjs'

async function nextScan(observations) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(new Error('no local scan was observed')), 3000)
  try {
    const [scan] = await once(observations, 'scan', { signal: abort.signal })
    return scan
  } finally {
    clearTimeout(timer)
  }
}

test('Desktop mount observes offline host edits and approved file saves until disposal', async (t) => {
  const profile = await makeProfile(t)
  const stateDir = join(profile.home, 'sync-state')
  const runtimePath = join(profile.home, 'runtime.json')
  const library = join(profile.home, 'library')
  const skill = join(library, 'alpha', 'SKILL.md')
  const skillKey = 'file:skill/dsh-home/alpha/SKILL.md'
  const host = new EventEmitter()
  const observations = new EventEmitter()
  const disposers = []
  const services = {
    profileContext: { name: 'desktop', home: profile.dshHome, dir: profile.profileDir, packageManager: { command: process.execPath } },
    pluginManager: { installBundle() {}, listPlugins: () => [], listBundles: () => [] },
    configEditor: { edit() {}, entries: () => [] },
    pluginInventory: { list: () => ({ entries: [] }) },
    pluginPackages: { packageOf() {} },
  }
  const ctx = {
    credentials: createMemoryCredentials(),
    get: key => services[key],
    effect: factory => { disposers.push(factory()) },
    on(name, handler) {
      host.on(name, handler)
      return () => host.off(name, handler)
    },
    reflect: { provide(name, service) { services[name] = service }, props: {} },
  }
  const originalAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_AGENTS_HOME = profile.agentsHome
  const fixture = Symbol.for('dshsync.edit-observer-mount.node-test')
  globalThis[fixture] = ({ ports, secrets }) => ({
    async observeLocal(...args) {
      try {
        assert.deepEqual(args, [], 'host event arguments must not enter capture')
        assert.equal(await secrets.webdav(), undefined, 'local observation needs no DAV connection')
        observations.emit('scan', await ports.desktop.capture())
      } catch (error) {
        observations.emit('error', error)
      }
    },
  })
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-typert-protocol') {
        return { url: new URL('./helpers/typert-protocol-stub.mjs', import.meta.url).href, shortCircuit: true }
      }
      if (context.parentURL?.endsWith('/src/plugin/coordinator.mjs') && specifier.endsWith('/src/sync/index.mjs')) {
        const stub = 'export const createSyncCoordinator = (...args) => globalThis[Symbol.for("dshsync.edit-observer-mount.node-test")](...args)'
        return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
  async function dispose() {
    while (disposers.length) await disposers.pop()()
  }
  t.after(async () => {
    await dispose()
    hook.deregister()
    delete globalThis[fixture]
    if (originalAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = originalAgents
  })
  await writeText(skill, '# Alpha\n')
  await symlink(library, join(profile.dshHome, 'skills'))
  await writeJson(join(stateDir, 'settings.json'), {
    mode: 'bidirectional', follow: false, autoIntervalMinutes: 0, approvedSourceRoots: [library],
  })
  await writeJson(runtimePath, { release: { version: '0.2.2-rc.5', hostProtocolVersion: 4 } })
  const { apply } = await import('../../src/plugin/index.mjs')
  const startup = nextScan(observations)
  await Promise.all([startup, apply(ctx, { stateDir, desktopRuntime: runtimePath })])
  assert.ok((await startup).snapshot.editTimes[skillKey] > 0)

  const config = nextScan(observations)
  host.emit('loader/config-update', { password: 'fixture-secret' })
  assert.equal((await config).snapshot.items.some(item => item.key === skillKey), true)

  const saved = nextScan(observations)
  await writeText(`${skill}.tmp`, '# Updated\n')
  const editTime = new Date(1_700_000_000_125)
  await utimes(`${skill}.tmp`, editTime, editTime)
  await rename(`${skill}.tmp`, skill)
  assert.equal((await saved).snapshot.editTimes[skillKey], editTime.getTime())

  await dispose()
  assert.equal(host.listenerCount('loader/config-update'), 0)
  assert.equal(host.listenerCount('plugin-manager/changed'), 0)
})
