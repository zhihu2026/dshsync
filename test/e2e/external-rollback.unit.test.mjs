import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { measureRollbackOutcome } from '../../scripts/acceptance/lib/external-publish.mjs'

test('rollback measurement records the prior usable version across a failed install and a restart', async () => {
  const installed = []
  let inventory = []
  let runtime = 'sha256:before'
  const measurement = await measureRollbackOutcome({
    installVersion: async version => {
      installed.push(version)
      if (version === '2.0.0') throw new Error('install-failed')
      inventory = [{ slot: 'managed', version: '1.0.0', active: true }]
    },
    readInventory: async () => inventory,
    readRuntimeDigest: async () => runtime,
    restart: async () => { inventory = [{ slot: 'managed', version: '1.0.0', active: true }]; runtime = 'sha256:after-restart' },
  })
  assert.deepEqual(installed, ['1.0.0', '2.0.0'])
  assert.equal(measurement.failedInstall.reason, 'install-failed')
  assert.deepEqual(measurement.before.row, { slot: 'managed', version: '1.0.0', active: true })
  assert.deepEqual(measurement.afterRestart.row, { slot: 'managed', version: '1.0.0', active: true })
})

test('rollback measurement fails when the broken install replaced the usable version', async () => {
  let inventory = []
  await assert.rejects(measureRollbackOutcome({
    installVersion: async version => {
      if (version === '2.0.0') throw new Error('install-failed')
      inventory = [{ slot: 'managed', version: '1.0.0', active: true }]
    },
    readInventory: async () => inventory,
    readRuntimeDigest: async () => 'sha256:x',
    restart: async () => { inventory = [{ slot: 'managed', version: '2.0.0', active: true }] },
  }), /prior usable version/)
})
