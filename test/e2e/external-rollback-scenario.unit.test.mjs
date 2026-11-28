import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { externalRollbackMeasurementScenario } from '../../scripts/acceptance/lib/external-publish.mjs'

function session(entries) {
  const restarted = []
  return {
    restarted,
    session: {
      hostRollbackAction: async () => ({
        dto: { v1: { status: 'committed' }, v2: { status: 'failed', code: 'install-failed', rollback: { status: 'rolled-back', previousUsable: true } } },
        inventory: { entries },
      }),
      readOwnerInventory: async () => ({ entries }),
      restartInstance: async instance => { restarted.push(instance) },
    },
  }
}

test('rollback measurement stays blocked but reports the measured prior usable row', async () => {
  const entries = [{ moduleName: 'm5hostsmoke', enabled: true, version: '1.0.0' }]
  const { session: fake, restarted } = session(entries)
  const result = await externalRollbackMeasurementScenario.run(fake)
  assert.equal(result.status, 'blocked')
  assert.match(result.reason, /in-product transaction/)
  assert.equal(result.evidence.length, 2)
  assert.equal(restarted.length, 1)
})

test('rollback measurement fails when the prior usable row is not active after the restart', async () => {
  const { session: fake } = session([{ moduleName: 'm5hostsmoke', enabled: false, version: '1.0.0' }])
  await assert.rejects(externalRollbackMeasurementScenario.run(fake), /prior usable fixture row is not active/)
})
