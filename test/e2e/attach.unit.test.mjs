import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { describeAttachedCandidate, findAcceptanceInstanceCandidates, findOwnerHostProcess, validateAttachedPair } from '../../scripts/acceptance/lib/attach.mjs'

const PS = [
  '  14056     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  ' 37836     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=/private/tmp/dshsync-acc-ZHWdfb/instances/A/user-data --disk-cache-dir=/private/tmp/dshsync-acc-ZHWdfb/instances/A/cache --use-mock-keychain',
  '37837     1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=/private/tmp/dshsync-acc-ZHWdfb/instances/B/user-data --disk-cache-dir=/private/tmp/dshsync-acc-ZHWdfb/instances/B/cache --use-mock-keychain',
  '37871 37837 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh /private/tmp/dshsync-acc-ZHWdfb/instances/B/home/profiles/desktop',
  '37880 37836 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh /private/tmp/dshsync-acc-ZHWdfb/instances/A/home/profiles/desktop',
].join('\n')

const LSOF = [
  'com.apple  37871 root  21u  IPv4 12345  0t0  TCP 127.0.0.1:61687 (LISTEN)',
  'com.apple  37880 root  22u  IPv4 12346  0t0  TCP 127.0.0.1:61688 (LISTEN)',
  'com.apple  14056 root  23u  IPv4 12347  0t0  TCP 127.0.0.1:59999 (LISTEN)',
].join('\n')

test('only the acceptance-root instances are candidates, and the user app is not', () => {
  const candidates = findAcceptanceInstanceCandidates(PS, { acceptanceRoot: '/private/tmp/dshsync-acc-ZHWdfb' })
  assert.deepEqual(candidates.map(candidate => candidate.pid), [37836, 37837])
  assert.deepEqual(candidates.map(candidate => candidate.instance), ['A', 'B'])
  assert.equal(candidates.some(candidate => candidate.userData.includes('user-data') === false), false)
})

test('the owner host process and its own listening port are identified per instance', () => {
  const candidates = findAcceptanceInstanceCandidates(PS, { acceptanceRoot: '/private/tmp/dshsync-acc-ZHWdfb' })
  const a = describeAttachedCandidate({ psText: PS, lsofText: LSOF, candidate: candidates[0] })
  const b = describeAttachedCandidate({ psText: PS, lsofText: LSOF, candidate: candidates[1] })
  assert.equal(a.hostPid, 37880)
  assert.deepEqual(a.hostPorts, [61688])
  assert.equal(b.hostPid, 37871)
  assert.deepEqual(b.hostPorts, [61687])
})

test('a missing owner host process is reported as unknown rather than guessed', () => {
  assert.equal(findOwnerHostProcess(PS, { pid: 99999 }), undefined)
})

test('an acceptance root is required so the user instance can never be selected', () => {
  assert.throws(() => findAcceptanceInstanceCandidates(PS, { acceptanceRoot: 'relative' }), /absolute acceptance root/)
})

test('a complete pair validates and a missing owner host is a concrete blocker', () => {
  const candidates = findAcceptanceInstanceCandidates(PS, { acceptanceRoot: '/private/tmp/dshsync-acc-ZHWdfb' })
  const described = candidates.map(candidate => describeAttachedCandidate({ psText: PS, lsofText: LSOF, candidate }))
  const verdict = validateAttachedPair(described, { acceptanceRoot: '/private/tmp/dshsync-acc-ZHWdfb' })
  assert.deepEqual(verdict, { ok: true, problems: [], pair: { A: described[0], B: described[1] } })
  const missingHost = [{ ...described[0], hostPid: null, hostPorts: [] }, described[1]]
  const broken = validateAttachedPair(missingHost, { acceptanceRoot: '/private/tmp/dshsync-acc-ZHWdfb' })
  assert.equal(broken.ok, false)
  assert.deepEqual(broken.problems, ['instance A has no owner host process', 'instance A does not expose exactly one owner port'])
})

test('a pair outside the acceptance root or sharing ports is refused', () => {
  const verdict = validateAttachedPair([
    { instance: 'A', userData: '/Users/someone/Library/Application Support/@deepseek-ai/dsh-desktop', hostPid: 1, hostPorts: [65028] },
    { instance: 'B', userData: '/private/tmp/dshsync-acc-ZHWdfb/instances/B/user-data', hostPid: 2, hostPorts: [65028] },
  ], { acceptanceRoot: '/private/tmp/dshsync-acc-ZHWdfb' })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.problems.includes('instances share one owner port'), true)
  assert.equal(verdict.problems.some(problem => problem.includes('instance A does not use its own acceptance user-data directory')), true)
})
