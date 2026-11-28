import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { sealEnvelope, zipArchive } from './fake-dav.mjs'
import { prepareQuarantineEvidence } from '../../scripts/acceptance/lib/external-quarantine.mjs'

test('the exact invalid bytes reach quarantine and the replacement head stays readable', () => {
  const invalid = Buffer.from('{ not json — synthetic invalid head\n')
  const store = new Map()
  const passphrase = '{{SECRET_qx3n4vbw}}'
  const replacement = sealEnvelope(zipArchive({ 'snapshot.json': '{"schema":"synthetic"}', 'head.json': '{"revision":"r1"}' }), passphrase)
  const evidence = prepareQuarantineEvidence({
    invalidBytes: invalid,
    quarantineStore: { put: (path, bytes) => store.set(path, bytes), get: path => store.get(path) },
    quarantinePath: '/owned/quarantine/heads/head.json',
    replacementRevisionBytes: replacement,
    passphrase,
  })
  assert.equal(evidence.quarantinedBytes, invalid.length)
  assert.equal(evidence.quarantinedExact, true)
  assert.equal(evidence.quarantinedDigest, evidence.originalDigest)
  assert.equal(evidence.replacementReadable, true)
  assert.equal(evidence.replacementEntries.includes('head.json'), true)
  assert.equal(store.get('/owned/quarantine/heads/head.json').equals(invalid), true)
})

test('a quarantine that changes the bytes is rejected', () => {
  const invalid = Buffer.from('{ not json\n')
  const evidence = prepareQuarantineEvidence({
    invalidBytes: invalid,
    quarantineStore: { put: () => {}, get: () => Buffer.from('{ different\n') },
    quarantinePath: '/owned/quarantine/heads/head.json',
    replacementRevisionBytes: sealEnvelope(zipArchive({ 'snapshot.json': '{}' }), '{{SECRET_qx3n4vbw}}'),
    passphrase: '{{SECRET_qx3n4vbw}}',
  })
  assert.equal(evidence.quarantinedExact, false)
  assert.notEqual(evidence.quarantinedDigest, evidence.originalDigest)
})
