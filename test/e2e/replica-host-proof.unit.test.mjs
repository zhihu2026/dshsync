import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import * as drivers from '../../scripts/acceptance/lib/scenarios-replica.mjs'
import * as managed from '../../scripts/acceptance/lib/managed-fixture.mjs'
import { openAsar } from '../../scripts/acceptance/lib/asar.mjs'
import { packFixturePackage } from '../../scripts/acceptance/lib/fixture-package.mjs'
import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { parse } from '../../src/desktop/vendor/yaml/dist/index.js'
import { isDshSyncPackage } from '../../src/snapshot/facts.mjs'

const appArchive = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'

test('periodic acceptance waits for every observed Host to adopt the same published revision', async () => {
  assert.ok(drivers.REPLICA_SCENARIO_DRIVERS.some(driver => driver.id === 'P26'), 'P26 is not registered')
  assert.equal(typeof drivers.waitForScheduledRevision, 'function')
  let time = 0
  let reads = 0
  const old = 'old'
  const current = 'new'
  const sample = await drivers.waitForScheduledRevision({
    before: old, earliestMs: 180_000, timeoutMs: 210_000, pollMs: 1_000,
    now: () => time, delay: async ms => { time += ms },
    read: async () => {
      reads += 1
      return {
        revision: time >= 181_000 ? current : old,
        hosts: [181_000, 184_000, 187_000].map((at, index) => ({
          id: 'ABC'[index], applied: time >= at ? current : old, phase: 'synced',
        })),
      }
    },
  })
  assert.equal(sample.revision, current)
  assert.equal(time, 187_000)
  assert.equal(reads, 188)
})

test('periodic acceptance rejects early publication and reports a timed-out Host phase', async () => {
  assert.equal(typeof drivers.waitForScheduledRevision, 'function')
  let time = 0
  const clock = { now: () => time, delay: async ms => { time += ms } }
  const hosts = [{ id: 'A', applied: 'new', phase: 'synced' }, { id: 'B', applied: 'old', phase: 'pending-local' }]
  await assert.rejects(drivers.waitForScheduledRevision({
    before: 'old', earliestMs: 180_000, timeoutMs: 200_000, ...clock,
    read: async () => ({ revision: 'new', hosts }),
  }), /published before the 3-minute timer/u)
  await assert.rejects(drivers.waitForScheduledRevision({
    before: 'old', earliestMs: 0, timeoutMs: 2_000.5, pollMs: 1_000, ...clock,
    read: async ms => { AbortSignal.timeout(ms); return { revision: 'new', hosts } },
  }), /timed out.*B.*pending-local/u)
  assert.equal(time, 2_000.5)
})

test('P5 permits only the offline edit to be queued on the original adopted baseline after restart', t => {
  const run = createRunRoot({})
  t.after(() => removeRunRoot(run))
  const host = { id: 'B', home: run.paths.homeB }
  const directory = join(host.home, 'state', 'dshsync')
  mkdirSync(directory, { recursive: true })
  const prior = 'a'.repeat(64)
  const baseline = { appliedRevision: prior, remoteRevision: prior, adopted: { instruction: prior, skill: prior } }
  const persist = pending => writeFileSync(join(directory, 'coordinator.json'), JSON.stringify({ replicaSync: { ...baseline, pending } }))
  persist({ instruction: {} })
  drivers.assertBaseline(host, prior, ['instruction', 'skill'], { permittedPending: ['instruction'] })
  assert.throws(() => drivers.assertBaseline(host, prior), /pending edits/u)
  assert.throws(() => drivers.assertBaseline(host, 'b'.repeat(64), ['instruction'], { permittedPending: ['instruction'] }), /applied revision/u)
  persist({ instruction: {}, skill: {} })
  assert.throws(() => drivers.assertBaseline(host, prior, ['instruction', 'skill'], { permittedPending: ['instruction'] }), /pending edits/u)
})

test('P27 fixture slot is outside the shipped self-exclusion', () => {
  assert.equal(isDshSyncPackage(managed.managedReplicaSlot), false)
})

test('P27 builds a managed slot with the actual packaged portable module and an inherited row', { skip: !existsSync(appArchive) }, t => {
  assert.ok(drivers.REPLICA_SCENARIO_DRIVERS.some(driver => driver.id === 'P27'), 'P27 is not registered')
  const run = createRunRoot({})
  t.after(() => removeRunRoot(run))
  const asar = openAsar(appArchive)
  const directory = join(run.root, 'managed')
  const pkg = managed.buildManagedReplicaBundle({ asar, directory, version: '0.2.2-p27.1' })
  const actual = asar.read(['dsh', 'node_modules', '@deepseek-ai', 'dsh-agent-instructions', 'lib', 'index.js'])
  assert.deepEqual(readFileSync(join(directory, 'lib', 'index.js')), actual)
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@deepseek-ai/dsh-agent-instructions')
  assert.equal(manifest.version, '0.2.2-p27.1')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  const patch = parse(readFileSync(join(directory, 'cordis.patch.yml'), 'utf8'))
  assert.deepEqual(patch, [{ insert: [{ id: 'p27-inherited', name: managed.managedReplicaSlot, config: { maxBytes: 20_000, maxSourceBytes: 4_000 } }] }])
  assert.equal(pkg.name, manifest.name)
  const tarball = packFixturePackage(pkg, join(run.root, 'packed'))
  assert.equal(tarball, join(run.root, 'packed', 'deepseek-ai-dsh-agent-instructions-0.2.2-p27.1.tgz'))
})

test('P27 treats a saved disabled row with an active fiber and wrong Loader order as regressions', () => {
  assert.equal(typeof managed.verifyManagedReplicaRows, 'function')
  const rows = [
    { id: 'p27-inherited', enabled: true, fiberPhase: 'active' },
    { id: 'p27-own-a', enabled: false, fiberPhase: null },
    { id: 'p27-own-b', enabled: true, fiberPhase: 'active' },
  ]
  const expected = { order: ['p27-inherited', 'p27-own-b'], disabled: ['p27-own-a'] }
  managed.verifyManagedReplicaRows('A', rows, expected)
  assert.throws(() => managed.verifyManagedReplicaRows('A', [...rows].reverse(), expected), /Loader order/u)
  assert.throws(() => managed.verifyManagedReplicaRows('B', [rows[0], { ...rows[1], fiberPhase: 'active' }, rows[2]], expected), /disabled row.*active/u)
})

test('P27 checks live recomposition order when the inventory still enumerates entries by creation order', () => {
  const rows = ['p27-inherited', 'p27-own-a', 'p27-own-b'].map(id => ({ id, enabled: true, fiberPhase: 'active' }))
  const recomposed = ['p27-inherited', 'p27-own-b', 'p27-own-a']
  const expected = { order: recomposed, disabled: [] }
  managed.verifyManagedReplicaRows('B', rows, expected, recomposed)
  assert.throws(() => managed.verifyManagedReplicaRows('B', rows, expected, rows.map(row => row.id)), /Loader order/u)
  assert.throws(() => managed.verifyManagedReplicaRows('B', [rows[0], { ...rows[1], enabled: false }, rows[2]], expected, recomposed), /no active fiber/u)
})

test('isolated Desktop enters a valid workspace on first boot and retains actual workspace state on restart', async t => {
  const { preseedWorkspace } = await import('../../scripts/acceptance/lib/desktop.mjs')
  const run = createRunRoot({})
  t.after(() => removeRunRoot(run))
  const instance = { home: run.paths.homeA, workspace: run.paths.workspaceA }
  const path = join(instance.home, 'storages', 'workspace.json')
  preseedWorkspace(instance)
  const seed = JSON.parse(readFileSync(path))
  const row = seed.tables.workspaces['ws-acceptance']
  assert.ok(Number.isFinite(Date.parse(row.createdAt)), 'workspace createdAt is required by the shipped Host schema')
  assert.ok(Number.isFinite(Date.parse(row.updatedAt)), 'workspace updatedAt is required by the shipped Host schema')
  row.title = 'Workspace after the real first boot'
  writeFileSync(path, JSON.stringify(seed))
  preseedWorkspace(instance)
  assert.equal(JSON.parse(readFileSync(path)).tables.workspaces['ws-acceptance'].title, row.title)
})

test('packaged Host status waits for late owner endpoint activation within a bounded readiness window', async () => {
  const harness = await import('../../scripts/acceptance/lib/owner.mjs')
  assert.equal(typeof harness.waitForProductStatus, 'function')
  let now = 0
  let attempts = 0
  const clock = { now: () => now, delay: async ms => { now += ms } }
  const status = await harness.waitForProductStatus({ hostId: 'C', timeoutMs: 1_000, ...clock,
    read: async ms => {
      AbortSignal.timeout(ms)
      now += 0.125
      if (++attempts <= 2) throw Object.assign(new Error('not mounted yet'), { code: 'rpc/http-404' })
      return { coordinator: { available: true } }
    },
  })
  assert.equal(status.coordinator.available, true)
  assert.equal(attempts, 3)
  await assert.rejects(harness.waitForProductStatus({ hostId: 'C', timeoutMs: 250, ...clock,
    read: async () => { throw Object.assign(new Error('not mounted yet'), { code: 'rpc/http-404' }) },
  }), /C.*rpc\/http-404/u)
  await assert.rejects(harness.waitForProductStatus({ hostId: 'C', ...clock,
    read: async () => { throw Object.assign(new Error('owner access denied'), { code: 'rpc/http-403' }) },
  }), /owner access denied/u)
})
