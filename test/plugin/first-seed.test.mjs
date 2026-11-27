import test from 'node:test'
import assert from 'node:assert/strict'
import { firstSeedOf } from '../../src/plugin/first-seed.mjs'

function plan(overrides = {}) {
  return {
    status: 'noop',
    mode: 'follow-server',
    firstJoin: true,
    digests: { base: null, local: 'l', remote: null },
    summary: { total: 0 },
    ...overrides,
  }
}

test('follow mode with an empty remote requires an explicit Two-way switch', () => {
  const fact = firstSeedOf({ plan: plan() }, 'follow-server')
  assert.deepEqual(fact, {
    code: 'first-seed-requires-bidirectional',
    serverEmpty: true,
    configuredMode: 'follow-server',
    requiredMode: 'bidirectional',
    modeChangeRequired: true,
    seedAllowed: false,
  })
})

test('bidirectional mode allows the explicit seed', () => {
  const fact = firstSeedOf({ plan: plan({ status: 'ready', mode: 'bidirectional' }) }, 'bidirectional')
  assert.deepEqual(fact, {
    code: 'first-seed-bidirectional',
    serverEmpty: true,
    configuredMode: 'bidirectional',
    requiredMode: 'bidirectional',
    modeChangeRequired: false,
    seedAllowed: true,
  })
})

test('the fact is absent when the remote is non-empty or the plan cannot proceed', () => {
  assert.equal(firstSeedOf({ plan: plan({ digests: { base: null, local: 'l', remote: 'r' } }) }, 'follow-server'), null)
  assert.equal(firstSeedOf({ plan: plan({ firstJoin: false }) }, 'follow-server'), null)
  assert.equal(firstSeedOf({ plan: plan({ status: 'blocked' }) }, 'follow-server'), null)
  assert.equal(firstSeedOf({ plan: plan({ status: 'conflict' }) }, 'follow-server'), null)
  assert.equal(firstSeedOf({}, 'follow-server'), null)
  assert.equal(firstSeedOf({ plan: null }, 'follow-server'), null)
})

test('deriving the fact never changes the configured mode', () => {
  const preview = { plan: plan() }
  const before = JSON.stringify(preview)
  firstSeedOf(preview, 'follow-server')
  assert.equal(JSON.stringify(preview), before)
})
