import { createHash } from 'node:crypto'

import { listZipEntries, unsealEnvelope } from './privacy.mjs'

/**
 * Prepare the invalid-head repair evidence on a disposable synthetic fixture:
 * the exact bytes that were replaced must reach quarantine unchanged, and the
 * replacement revision must stay readable (decryptable with an intact head).
 */
export function prepareQuarantineEvidence({ invalidBytes, quarantineStore, quarantinePath, replacementRevisionBytes, passphrase }) {
  if (!Buffer.isBuffer(invalidBytes) || invalidBytes.length === 0) throw new Error('invalid head bytes are required')
  quarantineStore.put(quarantinePath, invalidBytes)
  const stored = quarantineStore.get(quarantinePath)
  if (!Buffer.isBuffer(stored)) throw new Error('the quarantine copy could not be read back')
  const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
  const entries = listZipEntries(unsealEnvelope(replacementRevisionBytes, passphrase).plaintext)
  return {
    quarantinedBytes: stored.length,
    quarantinedDigest: digest(stored),
    originalDigest: digest(invalidBytes),
    quarantinedExact: stored.equals(invalidBytes),
    replacementReadable: entries.length > 0,
    replacementEntries: entries.map(entry => entry.name),
  }
}
