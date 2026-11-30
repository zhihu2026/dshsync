import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import {
  assertNoLifecycleActions,
  attachPlan,
  collectAttachedInstances,
  guardLifecycleCase,
} from '../../scripts/acceptance/lib/attach-run.mjs'

const ROOT_A = '/private/tmp/dshsync-acc-oFJ9hl'
const ROOT_B = '/private/tmp/dshsync-acc-ZHWdfb'

const PS = [
  `94645     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=${ROOT_A}/instances/A/user-data --disk-cache-dir=${ROOT_A}/instances/A/cache --use-mock-keychain`,
  `94663 94645 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh ${ROOT_A}/instances/A/home/profiles/desktop`,
  `37837     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=${ROOT_B}/instances/B/user-data --disk-cache-dir=${ROOT_B}/instances/B/cache --use-mock-keychain`,
  `37871 37837 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh ${ROOT_B}/instances/B/home/profiles/desktop`,
  '14056     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
].join('\n')

const LSOF = [
  'DeepSeek  37871 orion   21u  IPv4 0x1  0t0  TCP 127.0.0.1:65028 (LISTEN)',
  'DeepSeek  94663 orion   21u  IPv4 0x2  0t0  TCP 127.0.0.1:62020 (LISTEN)',
  'DeepSeek  14056 orion   21u  IPv4 0x3  0t0  TCP 127.0.0.1:59999 (LISTEN)',
].join('\n')

test('only explicitly named instance descriptors are collected, never a discovered one', () => {
  const { instances, problems } = collectAttachedInstances(PS, LSOF, {
    descriptors: [
      { role: 'A', root: ROOT_A, instance: 'A', pid: 94645, hostPid: 94663, hostPort: 62020 },
      { role: 'B', root: ROOT_B, instance: 'B', pid: 37837, hostPid: 37871, hostPort: 65028 },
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
      { role: 'A', root: ROOT_A, instance: 'A', pid: 94645, hostPid: 94663, hostPort: 99999 },
      { role: 'B', root: ROOT_B, instance: 'B', pid: 37837, hostPid: 37871, hostPort: 65028 },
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
