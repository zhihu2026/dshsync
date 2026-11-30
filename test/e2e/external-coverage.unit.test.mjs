import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { aggregateExternalCoverage } from '../../scripts/acceptance/lib/coverage.mjs'

const SHA = 'a'.repeat(64)
const PLANNED = ['F0', 'F1', 'F3', 'P3', 'P9']

function externalReport({ cases, cleanup, packaging, sha = SHA }) {
  return {
    runId: `run-${cases.map(entry => entry.id).join('-')}`,
    install: { packageSha256: sha, installed: true, profiles: [{ id: 'A', installed: true, packageSha256: sha }, { id: 'B', installed: true, packageSha256: sha }] },
    scenarios: [
      { id: 'S6', title: 'installed', status: 'pass', evidence: [{ source: 'observed', detail: 'installed' }] },
      ...cases.map(entry => ({
        id: entry.id,
        title: entry.id,
        status: entry.status,
        evidence: entry.status === 'pass' ? [{ source: 'observed', detail: `observed ${entry.id}` }] : [],
        ...(entry.status === 'pass' ? {} : { reason: `${entry.id} ${entry.status}` }),
      })),
      { id: 'S12', title: 'owned external collection cleanup', status: cleanup, evidence: cleanup === 'pass' ? [{ source: 'observed', detail: 'ownership marker verified and the collection deletion was confirmed' }] : [], ...(cleanup === 'pass' ? {} : { reason: 'cleanup not confirmed' }) },
    ],
    packaging: packaging === true
      ? { nativeBundle: { profile: 'desktop', bytes: 1024, digest: `sha256:${'c'.repeat(64)}` }, profiles: [{ id: 'A', nativeBundle: true }, { id: 'B', nativeBundle: true }] }
      : { nativeBundle: null, profiles: [{ id: 'A', nativeBundle: false }, { id: 'B', nativeBundle: false }] },
    notes: [],
  }
}

test('external coverage counts only live passes with confirmed cleanup and packaging evidence', () => {
  const summary = aggregateExternalCoverage({
    planned: PLANNED,
    packageSha256: SHA,
    reports: [
      externalReport({ cases: [{ id: 'F0', status: 'pass' }, { id: 'F1', status: 'pass' }], cleanup: 'pass', packaging: true }),
      externalReport({ cases: [{ id: 'F3', status: 'pass' }], cleanup: 'pass', packaging: true }),
      externalReport({ cases: [{ id: 'P3', status: 'blocked' }], cleanup: 'fail', packaging: false }),
    ],
  })
  assert.deepEqual(summary.passed, ['F0', 'F1', 'F3'])
  assert.deepEqual(summary.missing, ['P3', 'P9'])
  assert.deepEqual(summary.blocked, ['P3'])
  assert.deepEqual(summary.unverifiedRuns, ['run-P3'])
  assert.equal(summary.complete, false)
})

test('a run without confirmed owned cleanup or native packaging evidence contributes nothing', () => {
  const summary = aggregateExternalCoverage({
    planned: PLANNED,
    packageSha256: SHA,
    reports: [externalReport({ cases: [{ id: 'F0', status: 'pass' }], cleanup: 'fail', packaging: false })],
  })
  assert.deepEqual(summary.passed, [])
  assert.equal(summary.unverifiedRuns.length, 1)
  assert.equal(summary.complete, false)
})

test('a run from another package build contributes nothing', () => {
  const summary = aggregateExternalCoverage({
    planned: PLANNED,
    packageSha256: SHA,
    reports: [externalReport({ cases: [{ id: 'F0', status: 'pass' }], cleanup: 'pass', packaging: true, sha: 'b'.repeat(64) })],
  })
  assert.deepEqual(summary.passed, [])
  assert.equal(summary.unverifiedRuns.length, 1)
})

test('coverage is complete only when every planned case passed in verified runs', () => {
  const summary = aggregateExternalCoverage({
    planned: ['F0'],
    packageSha256: SHA,
    reports: [externalReport({ cases: [{ id: 'F0', status: 'pass' }], cleanup: 'pass', packaging: true })],
  })
  assert.deepEqual(summary.passed, ['F0'])
  assert.equal(summary.complete, true)
  assert.deepEqual(summary.missing, [])
})
