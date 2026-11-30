import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { createInstance, relaunchInstance, waitReady, launchInstance, stopInstance } from '../../scripts/acceptance/lib/desktop.mjs'
import { installExactTarball } from '../../scripts/acceptance/lib/install.mjs'
import { createOwnerClient } from '../../scripts/acceptance/lib/owner.mjs'

const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'
const FIXTURE = process.env.DSH_SYNC_ACCEPTANCE_HOST_FIXTURE
  ?? (existsSync('/tmp/m5-host-r4/m5hostsmoke-1.0.0-rc.1.tgz')
    ? '/tmp/m5-host-r4/m5hostsmoke-1.0.0-rc.1.tgz'
    : '/tmp/m5-committed-fixture/m5hostsmoke-1.0.0-rc.1.tgz')
const FIXTURE_SHA256 = process.env.DSH_SYNC_ACCEPTANCE_HOST_FIXTURE_SHA256 ?? null
const NAME = 'm5hostsmoke'

test('the real Host executes the M5 fixed rollback action and owner inventory proves v1 active', { skip: !LIVE || !existsSync(FIXTURE), timeout: 480_000 }, async (t) => {
  const run = createRunRoot({})
  const instance = createInstance({ run, id: 'A' })
  let live = false
  t.after(async () => {
    if (live) await stopInstance(instance).catch(() => {})
    removeRunRoot(run)
  })

  if (FIXTURE_SHA256 !== null) {
    assert.equal(createHash('sha256').update(readFileSync(FIXTURE)).digest('hex'), FIXTURE_SHA256, 'fixture tarball hash differs')
  }
  launchInstance(instance)
  await waitReady(instance)
  await stopInstance(instance)
  live = true

  await installExactTarball({ instance, tarball: FIXTURE, packageName: NAME, timeoutMs: 400_000 })
  const patchBefore = readFileSync(join(instance.profilePath, 'cordis.patch.yml'), 'utf8')
  await relaunchInstance(instance)

  const owner = createOwnerClient({ instance })
  const action = await owner.call('m5hostsmoke/run', {}, { payload: { args: {} }, timeoutMs: 240_000 })
  assert.equal(action.status, 200, `host action HTTP ${String(action.status)}`)
  assert.equal(action.body.result.ok, true, JSON.stringify(action.body.result.error ?? null))
  const dto = action.body.result.value
  assert.equal(dto.v1.status, 'committed')
  assert.ok(dto.afterV1.plugins.some(plugin => plugin.version === '1.0.0' && plugin.active === true && plugin.fiberPhase === 'active'),
    'v1 was not independently observed active after install')
  assert.equal(dto.v2.status, 'failed')
  assert.equal(dto.v2.code, 'install-failed')
  assert.equal(dto.v2.rollback.status, 'rolled-back')
  assert.equal(dto.v2.rollback.previousUsable, true)
  assert.equal(dto.v2.rollback.verification?.ok ?? true, true)
  const fixtureAfter = dto.after.plugins.filter(plugin => plugin.name === dto.slot || plugin.slot === dto.slot
    || String(plugin.name).includes(dto.slot) || String(plugin.slot).includes(dto.slot))
  assert.ok(fixtureAfter.length > 0, 'after inventory lost the fixture plugin record')
  assert.ok(fixtureAfter.every(plugin => plugin.version === '1.0.0' && plugin.active === true && plugin.fiberPhase === 'active'),
    'after rollback the fixture is no longer the active 1.0.0 fiber')
  assert.ok(!dto.after.plugins.some(plugin => plugin.version === '2.0.0'), 'v2 survived the rollback')
  assert.deepEqual(dto.afterV1.bundleOrder, dto.after.bundleOrder, 'bundle order changed across rollback')

  const manifestStat = statSync(join(instance.profilePath, 'package.json'))
  const lockStat = statSync(join(instance.profilePath, 'pnpm-lock.yaml'))
  assert.equal(manifestStat.mode & 0o777, 0o600)
  assert.equal(lockStat.mode & 0o777, 0o600)
  assert.equal(readFileSync(join(instance.profilePath, 'cordis.patch.yml'), 'utf8'), patchBefore, 'rollback changed the profile patch')

  const inventory = await owner.call('pluginInventory/list', {})
  assert.equal(inventory.status, 200)
  const entries = inventory.body.result.value.entries
  const active = entries.find(entry => entry.enabled === true && (String(entry.entryId).includes(NAME) || String(entry.moduleName).includes(NAME)))
  assert.ok(active, 'independent owner inventory has no active fixture row')
  await stopInstance(instance)
})
