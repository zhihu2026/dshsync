import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import {
  DEFAULT_APP, assertDesktopIsolation, launchIsolatedDesktops, stopIsolatedDesktops,
} from '../../scripts/acceptance/lib/desktop.mjs'
import { createOwnerClient } from '../../scripts/acceptance/lib/owner.mjs'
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
