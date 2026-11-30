import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'

const ENV = {
  ...process.env,
  DSH_ACCEPTANCE_DAV_ORIGIN: 'http://example.test',
  DSH_ACCEPTANCE_DAV_USERNAME: 'fake',
  DSH_ACCEPTANCE_DAV_PASSWORD: 'dummy',
  DSH_ACCEPTANCE_PACKAGE_SHA256: 'a'.repeat(64),
}

function run(args) {
  return spawnSync(process.execPath, ['scripts/acceptance/run-acceptance.mjs', '--external-dav', '--layers=desktop,product', '--tarball=absent.tgz', ...args], { env: ENV, encoding: 'utf8' })
}

test('provisioning without a named folder is refused before any server or package access', () => {
  const result = run(['--drivers=F0', '--external-provision'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /provisioning requires an explicit --external-folder/)
  assert.doesNotMatch(result.stderr, /ENOENT/)
})

test('provisioning without the external mode is refused', () => {
  const result = spawnSync(process.execPath, ['scripts/acceptance/run-acceptance.mjs', '--layers=', '--tarball=absent.tgz', '--drivers=F0', '--external-provision', '--external-folder=dsh备份'], { env: ENV, encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /external provisioning requires --external-dav/)
  assert.equal(result.stdout, '')
})
