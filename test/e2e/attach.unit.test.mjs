import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { describeAttachedCandidate, findAcceptanceInstanceCandidates, findOwnerHostProcess, validateAttachedPair } from '../../scripts/acceptance/lib/attach.mjs'

const PS = [
  '  31001     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  ' 31002     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=/private/tmp/dshsync-acc-000001/instances/A/user-data --disk-cache-dir=/private/tmp/dshsync-acc-000001/instances/A/cache --use-mock-keychain',
  '31003     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=/private/tmp/dshsync-acc-000001/instances/B/user-data --disk-cache-dir=/private/tmp/dshsync-acc-000001/instances/B/cache --use-mock-keychain',
  '31004 31003 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh /private/tmp/dshsync-acc-000001/instances/B/home/profiles/desktop',
  '31005 31002 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh /private/tmp/dshsync-acc-000001/instances/A/home/profiles/desktop',
].join('\n')

const LSOF = [
  'com.apple  31004 root  21u  IPv4 12345  0t0  TCP 127.0.0.1:43001 (LISTEN)',
  'com.apple  31005 root  22u  IPv4 12346  0t0  TCP 127.0.0.1:43002 (LISTEN)',
  'com.apple  31001 root  23u  IPv4 12347  0t0  TCP 127.0.0.1:43003 (LISTEN)',
].join('\n')

test('only the acceptance-root instances are candidates, and the user app is not', () => {
  const candidates = findAcceptanceInstanceCandidates(PS, { acceptanceRoot: '/private/tmp/dshsync-acc-000001' })
  assert.deepEqual(candidates.map(candidate => candidate.pid), [31002, 31003])
  assert.deepEqual(candidates.map(candidate => candidate.instance), ['A', 'B'])
  assert.equal(candidates.some(candidate => candidate.userData.includes('user-data') === false), false)
})

test('the owner host process and its own listening port are identified per instance', () => {
  const candidates = findAcceptanceInstanceCandidates(PS, { acceptanceRoot: '/private/tmp/dshsync-acc-000001' })
  const a = describeAttachedCandidate({ psText: PS, lsofText: LSOF, candidate: candidates[0] })
  const b = describeAttachedCandidate({ psText: PS, lsofText: LSOF, candidate: candidates[1] })
  assert.equal(a.hostPid, 31005)
  assert.deepEqual(a.hostPorts, [43002])
  assert.equal(b.hostPid, 31004)
  assert.deepEqual(b.hostPorts, [43001])
})

test('a missing owner host process is reported as unknown rather than guessed', () => {
  assert.equal(findOwnerHostProcess(PS, { pid: 99999 }), undefined)
})

test('an acceptance root is required so the user instance can never be selected', () => {
  assert.throws(() => findAcceptanceInstanceCandidates(PS, { acceptanceRoot: 'relative' }), /absolute acceptance root/)
})

test('a complete pair validates and a missing owner host is a concrete blocker', () => {
  const candidates = findAcceptanceInstanceCandidates(PS, { acceptanceRoot: '/private/tmp/dshsync-acc-000001' })
  const described = candidates.map(candidate => describeAttachedCandidate({ psText: PS, lsofText: LSOF, candidate }))
  const verdict = validateAttachedPair(described, { acceptanceRoot: '/private/tmp/dshsync-acc-000001' })
  assert.deepEqual(verdict, { ok: true, problems: [], pair: { A: described[0], B: described[1] } })
  const missingHost = [{ ...described[0], hostPid: null, hostPorts: [] }, described[1]]
  const broken = validateAttachedPair(missingHost, { acceptanceRoot: '/private/tmp/dshsync-acc-000001' })
  assert.equal(broken.ok, false)
  assert.deepEqual(broken.problems, ['instance A has no owner host process', 'instance A does not expose exactly one owner port'])
})

test('a pair outside the acceptance root or sharing ports is refused', () => {
  const verdict = validateAttachedPair([
    { instance: 'A', userData: '/Users/someone/Library/Application Support/@deepseek-ai/dsh-desktop', hostPid: 1, hostPorts: [43004] },
    { instance: 'B', userData: '/private/tmp/dshsync-acc-000001/instances/B/user-data', hostPid: 2, hostPorts: [43004] },
  ], { acceptanceRoot: '/private/tmp/dshsync-acc-000001' })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.problems.includes('instances share one owner port'), true)
  assert.equal(verdict.problems.some(problem => problem.includes('instance A does not use its own acceptance user-data directory')), true)
})
