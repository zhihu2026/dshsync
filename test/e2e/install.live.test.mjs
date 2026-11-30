import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { join } from 'node:path'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { createInstance, launchInstance, waitReady, stopInstance, relaunchInstance } from '../../scripts/acceptance/lib/desktop.mjs'
import { createOwnerClient } from '../../scripts/acceptance/lib/owner.mjs'
import {
  buildFixturePackage, buildBrokenFixturePackage, packFixturePackage,
} from '../../scripts/acceptance/lib/fixture-package.mjs'
import {
  installExactTarball, installRejectedTarball, removePackage, installedPackageState,
} from '../../scripts/acceptance/lib/install.mjs'
import { readRuntimeState, compareRuntimeState } from '../../scripts/acceptance/lib/profile-state.mjs'

const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'
const NAME = 'dshsync-fixture'
const ROW = 'dshsync-fixture'

test('the bundled CLI installs, reinstalls and rejects a broken bundle without losing the usable one', { skip: !LIVE, timeout: 480_000 }, async (t) => {
  const run = createRunRoot({})
  const instance = createInstance({ run, id: 'A' })
  let live = false
  t.after(async () => {
    if (live) await stopInstance(instance).catch(() => {})
    removeRunRoot(run)
  })

  // The Desktop profile must exist before the CLI can install into it.
  launchInstance(instance)
  await waitReady(instance)
  await stopInstance(instance)
  live = true

  const fixtures = join(run.root, 'fixtures')
  const v1 = packFixturePackage(buildFixturePackage({ directory: join(run.root, 'pkg-v1'), name: NAME, version: '0.1.0', rowId: ROW }), fixtures)
  const v2 = packFixturePackage(buildFixturePackage({ directory: join(run.root, 'pkg-v2'), name: NAME, version: '0.2.0', rowId: ROW }), fixtures)
  const broken = packFixturePackage(buildBrokenFixturePackage({ directory: join(run.root, 'pkg-broken'), name: 'dshsync-broken-fixture', version: '0.1.0' }), fixtures)

  const installedV1 = await installExactTarball({ instance, tarball: v1, packageName: NAME })
  assert.equal(installedV1.version, '0.1.0')
  assert.equal(installedV1.dependency !== null, true)
  const firstState = readRuntimeState({ profileDir: instance.profilePath })
  assert.equal(firstState.installed[NAME], '0.1.0')
  assert.ok(firstState.rows.some(row => row.id === ROW && row.disabled === false), 'fixture row is enabled')

  const reinstalled = await installExactTarball({ instance, tarball: v1, packageName: NAME })
  assert.equal(reinstalled.version, '0.1.0', 'exact reinstall keeps the same version')
  const afterReinstall = readRuntimeState({ profileDir: instance.profilePath })
  assert.deepEqual(afterReinstall.rows.map(row => row.id), firstState.rows.map(row => row.id), 'row order is unchanged by reinstall')

  const upgraded = await installExactTarball({ instance, tarball: v2, packageName: NAME })
  assert.equal(upgraded.version, '0.2.0', 'exact second version replaces the first')
  const beforeBroken = readRuntimeState({ profileDir: instance.profilePath })

  const rejected = await installRejectedTarball({ instance, tarball: broken })
  assert.notEqual(rejected.code, 0, `broken bundle was accepted: ${rejected.stderr.slice(-300)}`)
  const afterBroken = readRuntimeState({ profileDir: instance.profilePath })
  assert.equal(compareRuntimeState(beforeBroken, afterBroken).equal, true, 'rejected install changed the usable profile')
  assert.equal(installedPackageState(instance.profilePath, NAME).version, '0.2.0', 'previous fixture version survived rejection')

  // Independent Host proof: the rejected install must leave the prior bundle active in a real Host.
  await relaunchInstance(instance)
  const owner = createOwnerClient({ instance })
  const inventory = await owner.call('pluginInventory/list', {})
  assert.equal(inventory.status, 200)
  const entries = inventory.body.result.value.entries
  const fixtureEntry = entries.find(entry => entry.enabled === true
    && (String(entry.entryId).includes(NAME) || String(entry.moduleName).includes(NAME)))
  assert.ok(fixtureEntry, `the real Host inventory has no active ${NAME} entry: ${JSON.stringify(entries.slice(0, 6))}`)
  assert.equal(fixtureEntry.fiberPhase, 'active', 'the surviving fixture is not an active Host fiber')
  await stopInstance(instance)

  await removePackage({ instance, packageName: NAME })
  const removed = installedPackageState(instance.profilePath, NAME)
  assert.equal(removed.dependency, null)
  assert.equal(removed.bundle, false)
  assert.ok([null, undefined].includes(readRuntimeState({ profileDir: instance.profilePath }).installed[NAME]))
})
