import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { managedFixtureContract, verifyManagedEvidence, verifyRollbackEvidence } from '../../scripts/acceptance/lib/managed-contract.mjs'

const wrapper = {
  name: 'acceptance-managed-agent-instructions',
  version: '0.1.0',
  realName: '@deepseek-ai/dsh-agent-instructions',
  realVersion: '0.2.2-rc.5',
  rowId: 'acceptance-agent-instructions',
  field: 'maxBytes',
  value: 2000000,
}
const fingerprint = `sha256:${'a'.repeat(64)}`

function goodEvidence() {
  return {
    version: '0.1.0',
    bundle: true,
    managedRow: true,
    rowOrderBefore: ['row-a', wrapper.rowId, 'row-b'],
    rowOrderAfter: ['row-a', wrapper.rowId, 'row-b'],
    fingerprint,
    config: { field: 'maxBytes', value: 2000000 },
    omissions: [],
  }
}

test('the managed fixture contract fixes version, row and byte fingerprint', () => {
  const contract = managedFixtureContract({ wrapper, fingerprint })
  assert.equal(contract.version, '0.1.0')
  assert.equal(contract.rowId, wrapper.rowId)
  assert.equal(contract.field, 'maxBytes')
  assert.equal(contract.value, 2000000)
  assert.equal(contract.fingerprint, fingerprint)
  assert.deepEqual(verifyManagedEvidence(goodEvidence(), contract), { ok: true, problems: [] })
})

test('a drifted version, order, fingerprint or provenance omission is reported', () => {
  const contract = managedFixtureContract({ wrapper, fingerprint })
  const drifted = goodEvidence()
  drifted.version = '0.2.0'
  drifted.rowOrderAfter = ['row-b', 'row-a', wrapper.rowId]
  drifted.fingerprint = `sha256:${'b'.repeat(64)}`
  drifted.omissions = [{ category: 'plugin', scope: wrapper.name, reason: 'provenance-unverified' }]
  const verdict = verifyManagedEvidence(drifted, contract)
  assert.equal(verdict.ok, false)
  assert.deepEqual(verdict.problems, ['version', 'rowOrder', 'fingerprint', 'provenance'])
  // the managed row must keep its slot across an exact transition
  const reordered = goodEvidence()
  reordered.rowOrderAfter = ['row-b', 'row-a', wrapper.rowId]
  assert.deepEqual(verifyManagedEvidence(reordered, contract).problems, ['rowOrder'])
})

test('a rollback proof must show the prior usable version after a failed install', () => {
  const good = {
    v1: 'committed',
    v2: 'failed',
    code: 'install-failed',
    rollback: 'rolled-back',
    previousUsable: true,
    versionAfter: '1.0.0',
    versionBefore: '1.0.0',
    orderBefore: ['a'],
    orderAfter: ['a'],
    profileDigestBefore: 'sha256:x',
    profileDigestAfter: 'sha256:x',
    active: true,
  }
  const contract = { version: '1.0.0' }
  assert.deepEqual(verifyRollbackEvidence(good, contract), { ok: true, problems: [] })
  const bad = { ...good, versionAfter: '2.0.0', rollback: 'none', active: false, profileDigestAfter: 'sha256:y' }
  assert.deepEqual(verifyRollbackEvidence(bad, contract).problems.sort(), ['digest', 'rollback', 'version', 'active'].sort())
})
