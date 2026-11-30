import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  parseRemoteEndpoints, parseNoInputMethods, rpcPayload, readInstalledContract,
} from '../../scripts/acceptance/lib/contract.mjs'
import {
  buildFixturePackage, fixtureTarballName, installCommandArguments,
} from '../../scripts/acceptance/lib/fixture-package.mjs'
import {
  parsePatchRows, readRuntimeState, compareRuntimeState,
} from '../../scripts/acceptance/lib/profile-state.mjs'
import {
  vaultPaths, validateVaultId, readRemoteSnapshot, inspectSnapshotArchive,
} from '../../scripts/acceptance/lib/vault-remote.mjs'
import { classifyOutcome, PLANNED_SCENARIO_IDS, PRODUCT_SCENARIO_DRIVERS, PENDING_SCENARIOS } from '../../scripts/acceptance/lib/scenarios-product.mjs'
import { validateTransactionEvidence } from '../../scripts/acceptance/lib/transaction-fixture.mjs'

const SERVICE_SOURCE = `
export const REMOTE_ENDPOINTS = Object.freeze([
  'status',
  'preview',
  'saveConnection',
  'forgetConnection',
])
`

const CLIENT_SOURCE = `
const NO_INPUT = new Set(['status', 'devices', 'forgetPassphrase'])
`

test('the installed contract is read from the package, not hardcoded', () => {
  assert.deepEqual(parseRemoteEndpoints(SERVICE_SOURCE), ['status', 'preview', 'saveConnection', 'forgetConnection'])
  assert.deepEqual(parseRemoteEndpoints('nothing here'), [])
  assert.deepEqual(parseNoInputMethods(CLIENT_SOURCE), ['status', 'devices', 'forgetPassphrase'])
  assert.deepEqual(parseNoInputMethods('const other = 1'), [])
})

test('RPC frames follow the plugin client: no-input methods vs input wrapping', () => {
  assert.deepEqual(rpcPayload('status', {}, true), { args: {} })
  assert.deepEqual(rpcPayload('devices', {}, true), { args: {} })
  assert.deepEqual(rpcPayload('preview', { categories: { plugins: true } }, false), { args: { input: { categories: { plugins: true } } } })
  assert.deepEqual(rpcPayload('saveConnection', { baseUrl: 'http://127.0.0.1' }, false), { args: { input: { baseUrl: 'http://127.0.0.1' } } })
})

test('a fixture plugin package is a real Cordis bundle with two versions', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dshsync-fixture-'))
  try {
    const first = buildFixturePackage({ directory, name: 'dshsync-fixture', version: '0.1.0', rowId: 'fixture-a' })
    const second = buildFixturePackage({ directory, name: 'dshsync-fixture', version: '0.2.0', rowId: 'fixture-a' })
    assert.equal(first.version, '0.1.0')
    assert.equal(second.version, '0.2.0')
    assert.equal(fixtureTarballName('dshsync-fixture', '0.1.0'), 'dshsync-fixture-0.1.0.tgz')
    assert.equal(installCommandArguments('/tmp/pkg.tgz').join(' '), 'plugin --profile desktop add /tmp/pkg.tgz')
    const manifest = JSON.parse(process.getBuiltinModule('node:fs').readFileSync(join(second.directory, 'package.json'), 'utf8'))
    assert.equal(manifest.name, 'dshsync-fixture')
    assert.equal(manifest.dsh.bundle.platforms[0], 'darwin')
    const patch = process.getBuiltinModule('node:fs').readFileSync(join(second.directory, 'cordis.patch.yml'), 'utf8')
    assert.match(patch, /fixture-a/u)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('profile patch rows and exact dependency versions are read independently of the product', () => {
  const rows = parsePatchRows(`
- insert:
    - id: dshsync
      name: dshsync
      disabled: !!js "process.platform !== 'darwin'"
- insert:
    - id: fixture-a
      name: fixture-a
- insert:
    - id: dshsync-fixture
      name: dshsync-fixture
      disabled: false
`)
  assert.deepEqual(rows.map(row => row.id), ['dshsync', 'fixture-a', 'dshsync-fixture'])
  assert.deepEqual(rows.map(row => row.disabled), [true, false, false])

  const directory = mkdtempSync(join(tmpdir(), 'dshsync-profile-'))
  try {
    const profile = join(directory, 'profile')
    mkdirSync(join(profile, 'node_modules', 'pkg-a'), { recursive: true })
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      dependencies: { 'pkg-a': '0.1.0', 'pkg-b': 'npm:other@0.2.0' },
      dsh: { profile: { bundles: ['base', 'web-app', 'pkg-a'] } },
    }))
    writeFileSync(join(profile, 'cordis.patch.yml'), '- insert:\n    - id: pkg-a\n      name: pkg-a\n')
    writeFileSync(join(profile, 'node_modules', 'pkg-a', 'package.json'), JSON.stringify({ name: 'pkg-a', version: '0.1.0' }))
    const state = readRuntimeState({ profileDir: profile })
    assert.equal(state.bundles.at(-1), 'pkg-a')
    assert.equal(state.dependencies['pkg-a'], '0.1.0')
    assert.equal(state.installed['pkg-a'], '0.1.0')
    assert.equal(state.rows[0].id, 'pkg-a')
    assert.equal(typeof state.digest, 'string')
    assert.deepEqual(state.manifestDigest.length, 64)
    assert.equal(compareRuntimeState(state, state).equal, true)
    const changed = { ...state, dependencies: { ...state.dependencies, 'pkg-a': '0.2.0' } }
    assert.equal(compareRuntimeState(state, changed).equal, false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('remote vault paths and archive inspection are namespace-bound and independent', () => {
  assert.deepEqual(vaultPaths('vault-1'), {
    base: '/dshsync/v1/vault-1',
    head: '/dshsync/v1/vault-1/snapshots/head.json',
    revisions: '/dshsync/v1/vault-1/snapshots/revisions/',
    peers: '/dshsync/v1/vault-1/peers/',
  })
  assert.throws(() => validateVaultId('../../escape'), /vault id/)
  assert.throws(() => validateVaultId('a'), /vault id/)
})

test('planned cases are all backed by drivers and none is silently optional', () => {
  const driven = new Set(PRODUCT_SCENARIO_DRIVERS.map(scenario => scenario.id))
  const missing = PLANNED_SCENARIO_IDS.filter(id => !driven.has(id))
  assert.deepEqual(missing, [])
  assert.deepEqual(Object.keys(PENDING_SCENARIOS), [], 'pending duplicates would be recorded twice')
  assert.equal(PLANNED_SCENARIO_IDS.length >= 19, true)
})

test('M5 fixture transaction evidence must prove the prior target usable', () => {
  const good = {
    status: 'failed', targetUntouched: true, previousUsable: true,
    profileDigestBefore: 'sha256:a', profileDigestAfter: 'sha256:a',
    oldVersion: '0.1.0',
    enabledOrderBefore: ['a'], enabledOrderAfter: ['a'], remoteWrites: 0,
    journal: { recorded: true },
    selectedOnDisk: { version: '0.1.0', present: true },
  }
  assert.deepEqual(validateTransactionEvidence(good), { ok: true, missing: [] })
  assert.equal(validateTransactionEvidence({ ...good, profileDigestAfter: 'sha256:b' }).ok, false)
  assert.equal(validateTransactionEvidence({ ...good, enabledOrderAfter: ['b'] }).ok, false)
  assert.equal(validateTransactionEvidence({ ...good, remoteWrites: 1 }).ok, false)
  assert.equal(validateTransactionEvidence({ ...good, journal: {} }).ok, false)
  assert.equal(validateTransactionEvidence({ ...good, oldVersion: '9.9.9' }).ok, false)
  assert.equal(validateTransactionEvidence({ ...good, selectedOnDisk: { ...good.selectedOnDisk, present: false } }).ok, false)
  assert.equal(validateTransactionEvidence({ ...good, selectedOnDisk: { ...good.selectedOnDisk, version: '9.9.9' } }).ok, false)
})

test('outcomes distinguish product failures from harness defects and blocks', () => {
  assert.equal(classifyOutcome({ thrown: false, status: 'pass' }), 'pass')
  assert.equal(classifyOutcome({ thrown: true, error: { code: 'DSHSYNC_COORDINATOR_UNAVAILABLE' } }), 'package-failure')
  assert.equal(classifyOutcome({ thrown: true, error: { code: 'DSHSYNC_PLAN_REVISION_REQUIRED' } }), 'product-failure')
  assert.equal(classifyOutcome({ thrown: true, error: { code: 'gateway/bad-request' } }), 'harness-defect')
  assert.equal(classifyOutcome({ thrown: true, error: { code: 'ECONNREFUSED' } }), 'harness-defect')
  assert.equal(classifyOutcome({ thrown: false, status: 'blocked', reason: 'surface missing' }), 'blocked')
  assert.equal(classifyOutcome({ thrown: false, status: 'fail', reason: 'mismatch' }), 'product-failure')
})
