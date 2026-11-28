import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { assertExternalScenarioOrder, externalRunPlan, resolveExternalScenarios } from '../../scripts/acceptance/lib/external-run.mjs'

const BASE = [
  { id: 'F0', title: 'first connection', run: async () => ({}) },
  { id: 'F1', title: 'first adoption', run: async () => ({}) },
  { id: 'P3', title: 'publish then pull', run: async () => ({}) },
  { id: 'P7', title: 'version skew', run: async () => ({}) },
  { id: 'P21', title: 'approved roots', run: async () => ({}) },
]

test('a selected F3 resolves to a real executable driver', () => {
  const drivers = resolveExternalScenarios(['F0', 'F1', 'F3'], BASE)
  assert.deepEqual(drivers.map(driver => driver.id), ['F0', 'F1', 'F3'])
  assert.equal(typeof drivers[2].run, 'function')
  assert.equal(drivers[2].id, 'F3')
})

test('an unknown selected scenario is refused instead of silently skipped', () => {
  assert.throws(() => resolveExternalScenarios(['F0', 'F9'], BASE), /unknown external scenario/)
})

test('the first publish proof must precede publication and version-skew cases', () => {
  assert.throws(() => assertExternalScenarioOrder(['F0', 'P3', 'F3']), /F3 must run before P3/)
  assert.throws(() => assertExternalScenarioOrder(['F0', 'P7', 'F3']), /separate sessions/)
  assert.deepEqual(assertExternalScenarioOrder(['F0', 'F1', 'F3', 'P3']), ['F0', 'F1', 'F3', 'P3'])
})

test('binding-changing cases run last and cannot share one run', () => {
  assert.throws(() => assertExternalScenarioOrder(['F0', 'F1', 'P21', 'P3']), /P21 must be the last/)
  assert.throws(() => assertExternalScenarioOrder(['F0', 'F1', 'P14', 'P3']), /P14 must be the last/)
  assert.throws(() => assertExternalScenarioOrder(['F0', 'F1', 'P14', 'P21']), /separate runs/)
  assert.throws(() => assertExternalScenarioOrder(['F1', 'F3']), /F3 requires F0/)
})

test('the external run plan dispatches F3 and keeps the named folder under the owned collection', () => {
  const plan = externalRunPlan({
    requested: ['F0', 'F1', 'F3'],
    baseScenarios: BASE,
    origin: 'http://192.168.1.22:8080',
    namespace: 'dshsync-acc-0123456789abcdef0123456789abcdef',
    folder: 'dsh备份',
  })
  assert.deepEqual(plan.requestedIds, ['F0', 'F1', 'F3'])
  assert.deepEqual(plan.drivers.map(driver => driver.id), ['F0', 'F1', 'F3'])
  assert.equal(plan.baseUrl, 'http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef/dsh备份')
  assert.equal(plan.endpoint, 'http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef/dsh%E5%A4%87%E4%BB%BD')
  assert.equal(plan.folder, 'dsh备份')
})

test('F3 and the version-skew case must run in separate sessions', () => {
  assert.throws(() => assertExternalScenarioOrder(['F0', 'F1', 'F3', 'P7']), /separate sessions/)
  assert.throws(() => assertExternalScenarioOrder(['F0', 'P7', 'P3']), /P7 must run in its own session/)
  assert.deepEqual(assertExternalScenarioOrder(['F0', 'F1', 'F3', 'P4']), ['F0', 'F1', 'F3', 'P4'])
})
