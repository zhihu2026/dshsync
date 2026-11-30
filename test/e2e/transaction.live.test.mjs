import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { join } from 'node:path'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { createInstance, launchInstance, waitReady, stopInstance, relaunchInstance } from '../../scripts/acceptance/lib/desktop.mjs'
import { buildFixturePackage, packFixturePackage } from '../../scripts/acceptance/lib/fixture-package.mjs'
import { runTransactionFixtureDriver } from '../../scripts/acceptance/lib/transaction-fixture.mjs'
import { createOwnerClient } from '../../scripts/acceptance/lib/owner.mjs'
import { readRuntimeState } from '../../scripts/acceptance/lib/profile-state.mjs'

const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'
const DRIVER = process.env.DSH_SYNC_ACCEPTANCE_TRANSACTION_DRIVER
const NAME = 'dshsync-fixture'

test('M5 fixture transaction rolls back a target-only failure and the real Host keeps the old fiber', { skip: !LIVE || DRIVER === undefined, timeout: 480_000 }, async (t) => {
  const run = createRunRoot({})
  const instance = createInstance({ run, id: 'A' })
  let live = false
  t.after(async () => {
    if (live) await stopInstance(instance).catch(() => {})
    removeRunRoot(run)
  })

  launchInstance(instance)
  await waitReady(instance)
  await stopInstance(instance)
  live = true

  const destination = join(run.root, 'fixtures')
  const v1 = packFixturePackage(buildFixturePackage({ directory: join(run.root, 'txn-v1'), name: NAME, version: '1.0.0', rowId: NAME }), destination)
  const v2 = packFixturePackage(buildFixturePackage({ directory: join(run.root, 'txn-v2'), name: NAME, version: '2.0.0', rowId: NAME }), destination)
  process.env.DSH_SYNC_ACCEPTANCE_TXN_TARBALLS = `${v1},${v2}`

  const result = await runTransactionFixtureDriver({
    entry: DRIVER,
    instance,
    packageName: NAME,
    stageRoot: join(run.root, 'stage'),
  })
  assert.equal(result.status, 'rolled-back')
  assert.equal(result.targetUntouched, true)
  assert.equal(result.previousUsable, true)
  assert.equal(result.oldVersion, '1.0.0')
  assert.deepEqual(result.enabledOrderBefore, result.enabledOrderAfter)
  assert.equal(result.profileDigestBefore, result.profileDigestAfter)
  assert.equal(result.remoteWrites, 0)
  assert.equal(result.selectedOnDisk.version, '1.0.0')
  assert.equal(result.selectedOnDisk.present, true)
  assert.equal(result.proofKind, 'offline-selected-on-disk')
  assert.equal(result.activeFiberProof, null)
  assert.equal(readRuntimeState({ profileDir: instance.profilePath }).installed[NAME], '1.0.0')

  // Independent Host proof: after the rollback the real owner inventory still has the old bundle active.
  await relaunchInstance(instance)
  const inventory = await createOwnerClient({ instance }).call('pluginInventory/list', {})
  assert.equal(inventory.status, 200)
  const entry = inventory.body.result.value.entries.find(candidate => candidate.enabled === true
    && (String(candidate.entryId).includes(NAME) || String(candidate.moduleName).includes(NAME)))
  assert.ok(entry, `the real Host inventory has no active ${NAME} entry after rollback`)
  assert.equal(entry.fiberPhase, 'active', 'the surviving bundle is not an active Host fiber')
  await stopInstance(instance)
})
