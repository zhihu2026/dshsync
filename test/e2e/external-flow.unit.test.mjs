import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { createFakeDav } from './fake-dav.mjs'
import { createExternalDav } from '../../scripts/acceptance/lib/external-dav.mjs'
import { externalRunPlan } from '../../scripts/acceptance/lib/external-run.mjs'
import { logicalPathname } from '../../scripts/acceptance/lib/external-paths.mjs'

const BASE = [{ id: 'F0', title: 'first connection', run: async () => ({}) }]

test('the named folder flow wires the external session with logical paths and an encoded approval key', async () => {
  const dav = createFakeDav()
  const owned = await createExternalDav({ origin: 'http://dav.test', username: 'fake', password: 'dummy', fetchImpl: dav.fetch })
  try {
    const plan = externalRunPlan({
      requested: ['F0', 'F3'],
      baseScenarios: BASE,
      origin: 'http://dav.test',
      namespace: owned.namespace,
      folder: 'dsh备份',
    })
    assert.equal(plan.baseUrl, `http://dav.test/${owned.namespace}/dsh备份`)
    assert.equal(plan.endpoint, `http://dav.test/${owned.namespace}/dsh%E5%A4%87%E4%BB%BD`)

    const logical = logicalPathname(plan.baseUrl)
    assert.equal(logical, `/${owned.namespace}/dsh备份`)
    const created = await owned.request({ method: 'MKCOL', path: logical })
    assert.equal(created.status, 201)
    assert.equal(dav.calls.at(-1).path, `/${owned.namespace}/dsh%E5%A4%87%E4%BB%BD`)

    await assert.rejects(owned.request({ method: 'GET', path: `/${owned.namespace}/dsh%E5%A4%87%E4%BB%BD/head.json` }),
      /outside owned scope/)
  } finally {
    await owned.stop()
  }
})
