import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'

import { runAttachEntry } from '../../scripts/acceptance/lib/attach-entry.mjs'

const ROOT_A = '/private/tmp/dshsync-acc-oFJ9hl'
const ROOT_B = '/private/tmp/dshsync-acc-ZHWdfb'

const PS = [
  `94645     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=${ROOT_A}/instances/A/user-data --disk-cache-dir=${ROOT_A}/instances/A/cache --use-mock-keychain`,
  `94663 94645 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh ${ROOT_A}/instances/A/home/profiles/desktop`,
  `37837     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=${ROOT_B}/instances/B/user-data --disk-cache-dir=${ROOT_B}/instances/B/cache --use-mock-keychain`,
  `37871 37837 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh ${ROOT_B}/instances/B/home/profiles/desktop`,
].join('\n')

const LSOF = [
  'DeepSeek  37871 orion   21u  IPv4 0x1  0t0  TCP 127.0.0.1:65028 (LISTEN)',
  'DeepSeek  94663 orion   21u  IPv4 0x2  0t0  TCP 127.0.0.1:62020 (LISTEN)',
].join('\n')

const DESCRIPTORS = [
  { role: 'A', root: ROOT_A, instance: 'A', pid: 94645, hostPid: 94663, hostPort: 62020 },
  { role: 'B', root: ROOT_B, instance: 'B', pid: 37837, hostPid: 37871, hostPort: 65028 },
]

function deps({ digest = 'sha256:' + 'a'.repeat(64), lifecycle = [] } = {}) {
  // The dependency seam mirrors the real measurement contract: a digest or a reason.
  const record = name => (...args) => { lifecycle.push(name); throw new Error(`lifecycle ${name} must not run`) }
  return {
    readPs: () => PS,
    readLsof: () => LSOF,
    packageDigest: () => ({ digest, reason: null }),
    launch: record('launch'), stop: record('stop'), install: record('install'),
    upgrade: record('upgrade'), relaunch: record('relaunch'), deleteRemote: record('deleteRemote'),
    forgetWebDav: record('forgetWebDav'),
    lifecycle,
  }
}

test('the attach entry plans ordinary cases without any lifecycle or remote deletion', async () => {
  const d = deps()
  const result = await runAttachEntry({
    descriptors: DESCRIPTORS,
    cases: ['F0', 'F1', 'P3', 'P7', 'P8'],
    expectedDigest: 'sha256:' + 'a'.repeat(64),
    execute: false,
  }, d)
  assert.equal(result.status, 'ready')
  assert.deepEqual(result.plan.supported, ['F0', 'F1', 'P3'])
  assert.deepEqual(result.plan.blocked.map(entry => entry.id), ['P7', 'P8'])
  assert.deepEqual(d.lifecycle, [])
})

test('execution cannot pass when the requested case needs a restart', async () => {
  const result = await runAttachEntry({
    descriptors: DESCRIPTORS,
    cases: ['P7'],
    expectedDigest: 'sha256:' + 'a'.repeat(64),
    execute: true,
  }, { ...deps(), dispatch: () => { throw new Error('a lifecycle case must not be dispatched') } })
  assert.equal(result.status, 'blocked')
  assert.deepEqual(result.plan.blocked.map(entry => entry.id), ['P7'])
})

test('execution cannot pass with an empty case list', async () => {
  const result = await runAttachEntry({
    descriptors: DESCRIPTORS,
    cases: [],
    expectedDigest: 'sha256:' + 'a'.repeat(64),
    execute: true,
  }, { ...deps(), dispatch: () => { throw new Error('an empty plan must not be dispatched') } })
  assert.equal(result.status, 'blocked')
  assert.ok(result.problems.length > 0)
})

test('a profile whose installed package is absent is a concrete blocker, not a pass', async () => {
  const d = deps({ digest: null })
  const result = await runAttachEntry({
    descriptors: DESCRIPTORS,
    cases: ['F0'],
    expectedDigest: 'sha256:' + 'a'.repeat(64),
    execute: false,
  }, d)
  assert.equal(result.status, 'blocked')
  assert.match(result.problems.join(' '), /installed package content is not observable/)
  assert.deepEqual(d.lifecycle, [])
})

test('an installed package digest that differs from the approved one is refused', async () => {
  const d = deps({ digest: 'sha256:' + 'b'.repeat(64) })
  const result = await runAttachEntry({
    descriptors: DESCRIPTORS,
    cases: ['F0'],
    expectedDigest: 'sha256:' + 'a'.repeat(64),
    execute: false,
  }, d)
  assert.equal(result.status, 'blocked')
  assert.match(result.problems.join(' '), /does not match the approved package content/)
})

test('a descriptor set that does not match the observed processes is refused before any case', async () => {
  const d = deps()
  const result = await runAttachEntry({
    descriptors: [{ ...DESCRIPTORS[0], pid: 111 }, DESCRIPTORS[1]],
    cases: ['F0'],
    expectedDigest: 'sha256:' + 'a'.repeat(64),
    execute: false,
  }, d)
  assert.equal(result.status, 'blocked')
  assert.match(result.problems.join(' '), /role A/)
})

test('the real entry point refuses a non-running pid without launching anything', () => {
  const result = spawnSync(process.execPath, ['scripts/acceptance/run-attach.mjs', '--plan',
    `--a-root=${ROOT_A}`, '--a-pid=999999', '--a-host-pid=999998', '--a-port=1',
    `--b-root=${ROOT_B}`, '--b-pid=999997', '--b-host-pid=999996', '--b-port=2',
    '--cases=F0', '--expected-digest=sha256:' + 'a'.repeat(64)], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stdout + result.stderr, /role A/)
  assert.doesNotMatch(result.stdout + result.stderr, /launched|relaunched/)
})

test('the attach entry graph never imports install, launch or profile-cleanup code', async () => {
  const { readFileSync } = await import('node:fs')
  for (const file of ['scripts/acceptance/run-attach.mjs', 'scripts/acceptance/lib/attach-entry.mjs', 'scripts/acceptance/lib/attach-run.mjs']) {
    const source = readFileSync(file, 'utf8')
    for (const forbidden of ['lib/install.mjs', 'lib/desktop.mjs', 'rmSync', 'forgetWebDav(', 'deleteRemote(']) {
      assert.equal(source.includes(forbidden), false, `${file} must not reference ${forbidden}`)
    }
  }
})

test('the real entry reports the observed profile facts without writing anything', () => {
  const result = spawnSync(process.execPath, ['scripts/acceptance/run-attach.mjs', '--plan',
    '--a-root=/private/tmp/dshsync-acc-oFJ9hl', '--a-pid=94645', '--a-host-pid=94663', '--a-port=62020',
    '--b-root=/private/tmp/dshsync-acc-ZHWdfb', '--b-pid=37837', '--b-host-pid=37871', '--b-port=65028',
    '--cases=F0,F1,P3', '--expected-digest=sha256:' + 'a'.repeat(64)], { encoding: 'utf8' })
  const output = JSON.parse(result.stdout)
  // The live observation decides which roles are attachable; either way the
  // entry must refuse with role-scoped problems and never touch a lifecycle.
  assert.equal(output.status, 'blocked')
  assert.equal(output.problems.length > 0, true)
  assert.equal(output.lifecycle, 'none')
  assert.equal(output.supported.every(id => ['F0', 'F1', 'P3'].includes(id)), true)
})
