import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import {
  DEFAULT_APP, assertDesktopIsolation, launchIsolatedDesktops, stopIsolatedDesktops,
  launchInstance, waitReady,
} from '../../scripts/acceptance/lib/desktop.mjs'
import { createOwnerClient } from '../../scripts/acceptance/lib/owner.mjs'
import { installExactTarball } from '../../scripts/acceptance/lib/install.mjs'
import { readInstalledContract } from '../../scripts/acceptance/lib/contract.mjs'
import { readRuntimeState, compareRuntimeState } from '../../scripts/acceptance/lib/profile-state.mjs'
import { captureScopes, compareScopes } from '../../scripts/acceptance/lib/scenarios-product.mjs'
import { relaunchInstance } from '../../scripts/acceptance/lib/desktop.mjs'
import { snapshotUserSurfaces, diffUserSurfaces } from '../../scripts/acceptance/lib/user-surfaces.mjs'

const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'
const LOWER = process.env.DSH_SYNC_ACCEPTANCE_LOWER_APP

test('a second authentic app release runs beside the installed one at its own version', { skip: !LIVE || LOWER === undefined, timeout: 240_000 }, async (t) => {
  const run = createRunRoot({})
  const before = snapshotUserSurfaces()
  let instances
  try {
    instances = await launchIsolatedDesktops({ run, appPaths: [DEFAULT_APP, LOWER] })
    const problems = assertDesktopIsolation(instances, { withinRoot: run.root })
    assert.deepEqual(problems, [], problems.join('\n'))
    assert.equal(instances[1].appVersion, readExpectedLowerVersion())
    assert.notEqual(instances[0].appVersion, instances[1].appVersion, 'the lower device is a genuinely different release')
    for (const instance of instances) {
      const owner = createOwnerClient({ instance })
      const inventory = await owner.call('pluginInventory/list', {})
      assert.equal(inventory.status, 200, `${instance.id} owner transport answered`)
      assert.ok(Array.isArray(inventory.body.result.value.entries))
      assert.ok(instance.hostPort > 0)
    }
    const tarball = process.env.DSH_SYNC_ACCEPTANCE_TARBALL
    if (tarball !== undefined) {
      const lower = instances[1]
      await stopIsolatedDesktops([lower])
      const installed = await installExactTarball({ instance: lower, tarball, packageName: 'dshsync' })
      assert.equal(installed.version, '0.1.0-rc.1')
      launchInstance(lower)
      await waitReady(lower)
      const lowerStatus = await createOwnerClient({ instance: lower }).call('dshSync/status', {})
      assert.equal(lowerStatus.status, 200, `lower owner status answered ${String(lowerStatus.status)}`)
      assert.equal(lowerStatus.body.result.value.desktop.version, '0.2.2-rc.4', 'lower device reports its real version')
      assert.equal(lowerStatus.body.result.value.desktop.hostProtocolVersion, 4)
      assert.equal(lowerStatus.body.result.value.coordinator.available, false, 'pre-integration package has no coordinator')
      const lowerContract = await readInstalledContract({ profileDir: lower.profilePath })
      assert.equal(lowerContract.version, '0.1.0-rc.1')
      assert.equal(lowerContract.engines.dsh, '>=0.2.2-rc.4 <=0.2.2-rc.5')
      const beforeUpgrade = {
        runtime: readRuntimeState({ profileDir: lower.profilePath }),
        scopes: captureScopes({ instance: lower }),
      }
      await relaunchInstance(lower, { appPath: DEFAULT_APP })
      assert.equal(lower.appVersion, '0.2.2-rc.5', 'the same roots were not relaunched with rc.5')
      assert.equal(compareRuntimeState(beforeUpgrade.runtime, readRuntimeState({ profileDir: lower.profilePath })).equal, true,
        'relaunching rc.5 on the same roots changed profile versions or row order')
      assert.equal(compareScopes(beforeUpgrade.scopes, captureScopes({ instance: lower })).equal, true,
        'relaunching rc.5 on the same roots changed local scope bytes')
      const upgradedStatus = await createOwnerClient({ instance: lower }).call('dshSync/status', {})
      assert.equal(upgradedStatus.body.result.value.desktop.version, '0.2.2-rc.5')
    }
  } finally {
    if (instances !== undefined) await stopIsolatedDesktops(instances)
  }
  const diff = diffUserSurfaces(before, snapshotUserSurfaces())
  assert.equal(diff.userDesktopProcessesStopped, false)
  assert.equal(diff.userDshTouched, false, 'the user harness home was not touched')
  removeRunRoot(run)
})

function readExpectedLowerVersion() {
  return process.env.DSH_SYNC_ACCEPTANCE_LOWER_VERSION ?? null
}
