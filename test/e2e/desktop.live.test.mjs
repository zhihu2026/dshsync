import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { assertDesktopIsolation, launchIsolatedDesktops, stopIsolatedDesktops } from '../../scripts/acceptance/lib/desktop.mjs'
import { createOwnerClient } from '../../scripts/acceptance/lib/owner.mjs'
import { snapshotUserSurfaces, diffUserSurfaces } from '../../scripts/acceptance/lib/user-surfaces.mjs'

const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'

test('two packaged Desktop instances run with disjoint roots and real owner transport', { skip: !LIVE, timeout: 240_000 }, async (t) => {
  const run = createRunRoot({})
  const before = snapshotUserSurfaces()
  let instances
  try {
    instances = await launchIsolatedDesktops({ run, timeoutMs: 120_000 })
    assert.equal(instances.length, 2)
    const problems = assertDesktopIsolation(instances)
    assert.deepEqual(problems, [], problems.join('\n'))
    for (const instance of instances) {
      assert.ok(instance.hostPort > 0)
      assert.ok(instance.hostPid > 0)
      const owner = createOwnerClient({ instance })
      const inventory = await owner.call('pluginInventory/list', {})
      assert.equal(inventory.status, 200, 'owner transport accepted the instance credential')
      assert.equal(inventory.body.result.ok, true)
      assert.ok(Array.isArray(inventory.body.result.value.entries))
      instance.inventory = inventory.body.result.value.entries
      const status = await owner.call('notARealEndpoint/list', {})
      assert.equal(status.status, 404, 'unknown endpoints are rejected, not answered')
    }
    assert.notEqual(instances[0].credentialsSecret, instances[1].credentialsSecret)
    assert.equal(instances[0].appVersion, '0.2.2-rc.5')
    assert.equal(instances[1].appVersion, '0.2.2-rc.5')
  } finally {
    if (instances) await stopIsolatedDesktops(instances)
  }
  const after = snapshotUserSurfaces()
  const diff = diffUserSurfaces(before, after)
  assert.equal(diff.userDesktopProcessesStopped, false, 'the user instance was never stopped')
  assert.ok(diff.sharedSurfaces.every(s => s.touchedByAcceptance !== 'content'), 'no shared user content rewritten by acceptance')
  trace(run, after)
  removeRunRoot(run)
})

function trace(run, after) {
  if (process.env.DSH_SYNC_ACCEPTANCE_TRACE !== '1') return
  console.log(JSON.stringify({ runRoot: run.root, shared: after.shared }, null, 2))
}
