import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import {
  assertNoLifecycleActions,
  attachPlan,
  collectAttachedInstances,
  guardLifecycleCase,
} from '../../scripts/acceptance/lib/attach-run.mjs'

const ROOT_A = '/private/tmp/dshsync-acc-000001'
const ROOT_B = '/private/tmp/dshsync-acc-000002'

const PS = [
  `31006     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=${ROOT_A}/instances/A/user-data --disk-cache-dir=${ROOT_A}/instances/A/cache --use-mock-keychain`,
  `31007 31006 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh ${ROOT_A}/instances/A/home/profiles/desktop`,
  `31003     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=${ROOT_B}/instances/B/user-data --disk-cache-dir=${ROOT_B}/instances/B/cache --use-mock-keychain`,
  `31004 31003 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh ${ROOT_B}/instances/B/home/profiles/desktop`,
  '31001     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
].join('\n')

const LSOF = [
  'DeepSeek  31004 fixture 21u  IPv4 0x1  0t0  TCP 127.0.0.1:43004 (LISTEN)',
  'DeepSeek  31007 fixture 21u  IPv4 0x2  0t0  TCP 127.0.0.1:43005 (LISTEN)',
  'DeepSeek  31001 fixture 21u  IPv4 0x3  0t0  TCP 127.0.0.1:43003 (LISTEN)',
].join('\n')

test('only explicitly named instance descriptors are collected, never a discovered one', () => {
  const { instances, problems } = collectAttachedInstances(PS, LSOF, {
    descriptors: [
      { role: 'A', root: ROOT_A, instance: 'A', pid: 31006, hostPid: 31007, hostPort: 43005 },
      { role: 'B', root: ROOT_B, instance: 'B', pid: 31003, hostPid: 31004, hostPort: 43004 },
    ],
  })
  assert.deepEqual(problems, [])
  assert.equal(instances.length, 2)
  assert.deepEqual(instances.map(entry => entry.role), ['A', 'B'])
  assert.equal(instances[0].home, `${ROOT_A}/instances/A/home`)
  assert.equal(instances[1].profilePath, `${ROOT_B}/instances/B/home/profiles/desktop`)
  assert.equal(instances.every(entry => entry.attached === true), true)
})

test('a descriptor whose process, host or port does not match the observation is refused', () => {
  const result = collectAttachedInstances(PS, LSOF, {
    descriptors: [
      { role: 'A', root: ROOT_A, instance: 'A', pid: 31006, hostPid: 31007, hostPort: 99999 },
      { role: 'B', root: ROOT_B, instance: 'B', pid: 31003, hostPid: 31004, hostPort: 43004 },
    ],
  })
  assert.equal(result.problems.length, 1)
  assert.match(result.problems[0], /role A/)
  assert.equal(result.instances.length, 1)
})

test('the attach plan never launches, installs, stops or cleans a profile', () => {
  const plan = attachPlan({
    instances: [{ role: 'A', attached: true, root: ROOT_A }, { role: 'B', attached: true, root: ROOT_B }],
    cases: ['F0', 'F1', 'F3', 'P3'],
  })
  assert.deepEqual(plan.actions, [])
  assert.deepEqual(plan.supported, ['F0', 'F1', 'F3', 'P3'])
  assert.deepEqual(plan.blocked, [])
  assert.equal(plan.lifecycle, 'none')
})

test('cases that need a restart or a new package are blocked with a concrete reason', () => {
  const plan = attachPlan({
    instances: [{ role: 'A', attached: true, root: ROOT_A }, { role: 'B', attached: true, root: ROOT_B }],
    cases: ['F0', 'P7', 'P8', 'N0'],
  })
  assert.deepEqual(plan.supported, ['F0'])
  assert.deepEqual(plan.blocked, [
    { id: 'P7', reason: 'the version-upgrade case needs a lifecycle action on the attached instance' },
    { id: 'P8', reason: 'the rollback case needs an in-product transaction and a restart' },
    { id: 'N0', reason: 'the native page case needs an interactive window on the attached instance' },
  ])
  assert.equal(plan.lifecycle, 'none')
})

test('the lifecycle guard refuses every mutating operation', () => {
  for (const action of ['launch', 'quit', 'kill', 'relaunch', 'install', 'upgrade', 'cleanupProfile', 'forgetWebDav']) {
    assert.throws(() => assertNoLifecycleActions([action]), /lifecycle action is not allowed/)
  }
  assert.doesNotThrow(() => assertNoLifecycleActions([]))
})
