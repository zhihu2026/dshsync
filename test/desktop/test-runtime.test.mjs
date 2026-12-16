import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolvePnpmRuntime } from './test-runtime.mjs'

test('isolated CI can supply a paired Node and pnpm runtime without the desktop app', () => {
  const env = { DSH_TEST_NODE: '/ci/node', DSH_TEST_PNPM: '/ci/pnpm.cjs' }
  assert.deepEqual(resolvePnpmRuntime(env), { node: env.DSH_TEST_NODE, pnpm: env.DSH_TEST_PNPM })
})

test('an incomplete or relative runtime pair fails without mixing installations', () => {
  for (const env of [{ DSH_TEST_NODE: '/ci/node' }, { DSH_TEST_PNPM: '/ci/pnpm.cjs' },
    { DSH_TEST_NODE: 'node', DSH_TEST_PNPM: '/ci/pnpm.cjs' },
    { DSH_TEST_NODE: '/ci/node', DSH_TEST_PNPM: '' }]) {
    assert.throws(() => resolvePnpmRuntime(env), /DSH_TEST_NODE.*DSH_TEST_PNPM/)
  }
})

test('desktop regression tests use the packaged toolchain by default or from DSH_DESKTOP_APP', () => {
  for (const env of [{}, { DSH_DESKTOP_APP: '/custom/Test.app' }]) {
    const app = env.DSH_DESKTOP_APP ?? '/Applications/DeepSeek Harness.app'
    const base = app + '/Contents/Resources/runtime/primary-runtime/dependencies/'
    assert.deepEqual(resolvePnpmRuntime(env), { node: base + 'node/bin/node', pnpm: base + 'pnpm/bin/pnpm.cjs' })
  }
})
