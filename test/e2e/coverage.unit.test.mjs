import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { aggregateCoverage } from '../../scripts/acceptance/lib/coverage.mjs'

const PLANNED = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10', 'P11', 'P12', 'P13', 'P14', 'P15', 'P16', 'P17', 'P18', 'P19', 'P20', 'P21']

function report({ id, status, packageSha256, installed }) {
  return {
    runId: `run-${id}`,
    install: installed === true ? {
      packageSha256,
      installed: true,
      profiles: [{ id: 'A', installed: true, packageSha256 }, { id: 'B', installed: true, packageSha256 }],
    } : { packageSha256, installed: false, profiles: [] },
    scenarios: [{
      id,
      title: id,
      status,
      evidence: status === 'pass' ? [{ source: 'observed', detail: `observed ${id}` }] : [],
      ...(status === 'pass' ? {} : { reason: `${id} ${status}` }),
    }],
    notes: [],
  }
}

test('coverage counts only live passes from one package and lists what is missing', () => {
  const sha = 'a'.repeat(64)
  const summary = aggregateCoverage({
    planned: PLANNED,
    packageSha256: sha,
    reports: [
      report({ id: 'P1', status: 'pass', packageSha256: sha, installed: true }),
      report({ id: 'P2', status: 'pass', packageSha256: sha, installed: true }),
      report({ id: 'P3', status: 'blocked', packageSha256: sha, installed: true }),
    ],
  })
  assert.deepEqual(summary.passed, ['P1', 'P2'])
  assert.deepEqual(summary.missing, ['P10', 'P11', 'P12', 'P13', 'P14', 'P15', 'P16', 'P17', 'P18', 'P19', 'P20', 'P21', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9'])
  assert.equal(summary.missing.length, PLANNED.length - 2)
  assert.equal(summary.complete, false)
  assert.deepEqual(summary.blocked, ['P3'])
})

test('a pass from a different package build is never counted', () => {
  const sha = 'a'.repeat(64)
  const summary = aggregateCoverage({
    planned: PLANNED,
    packageSha256: sha,
    reports: [report({ id: 'P1', status: 'pass', packageSha256: 'b'.repeat(64), installed: true })],
  })
  assert.deepEqual(summary.passed, [])
  assert.deepEqual(summary.unverified, ['P1'])
  assert.equal(summary.complete, false)
})

test('a pass without verified installed evidence is never counted', () => {
  const sha = 'a'.repeat(64)
  const summary = aggregateCoverage({
    planned: PLANNED,
    packageSha256: sha,
    reports: [report({ id: 'P1', status: 'pass', packageSha256: sha, installed: false })],
  })
  assert.deepEqual(summary.passed, [])
  assert.equal(summary.complete, false)
})

test('a planned case without any report stays missing', () => {
  const sha = 'a'.repeat(64)
  const summary = aggregateCoverage({ planned: PLANNED, packageSha256: sha, reports: [] })
  assert.deepEqual(summary.passed, [])
  assert.equal(summary.missing.length, PLANNED.length)
  assert.equal(summary.complete, false)
})
