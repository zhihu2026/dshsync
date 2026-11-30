/**
 * Contract for the synthetic HTTPS managed fixture used by the exact-source
 * (P15), portable-config (P20) and rollback (P8) cases. The fixture itself is
 * test-only; the verifier only describes the measurements a live run must
 * produce, so it can never turn a blocked case into a pass on its own.
 */
export function managedFixtureContract({ wrapper, fingerprint }) {
  if (!wrapper || typeof wrapper.name !== 'string' || typeof wrapper.rowId !== 'string') {
    throw new Error('a managed wrapper definition is required')
  }
  if (typeof fingerprint !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(fingerprint)) {
    throw new Error('an exact package fingerprint is required')
  }
  return {
    name: wrapper.name,
    version: wrapper.version,
    realName: wrapper.realName,
    realVersion: wrapper.realVersion,
    rowId: wrapper.rowId,
    field: wrapper.field,
    value: wrapper.value,
    fingerprint,
  }
}

/** Check measured managed-install evidence against the fixture contract. */
export function verifyManagedEvidence(measured, contract) {
  const problems = []
  if (measured?.version !== contract.version) problems.push('version')
  if (measured?.bundle !== true) problems.push('bundle')
  if (measured?.managedRow !== true) problems.push('managedRow')
  const orderBefore = measured?.rowOrderBefore ?? measured?.rowOrder ?? []
  const orderAfter = measured?.rowOrderAfter ?? orderBefore
  const beforeIndex = orderBefore.indexOf(contract.rowId)
  const afterIndex = orderAfter.indexOf(contract.rowId)
  if (beforeIndex < 0 || afterIndex < 0) problems.push('rowMissing')
  else if (beforeIndex !== afterIndex) problems.push('rowOrder')
  if (measured?.fingerprint !== contract.fingerprint) problems.push('fingerprint')
  if (measured?.config?.field !== contract.field || measured?.config?.value !== contract.value) problems.push('config')
  const provenance = (measured?.omissions ?? []).some(entry => entry?.reason === 'provenance-unverified')
  if (provenance) problems.push('provenance')
  return { ok: problems.length === 0, problems }
}

/** Check a rollback proof: the prior usable version must survive a failed install. */
export function verifyRollbackEvidence(measured, contract) {
  const problems = []
  if (measured?.v1 !== 'committed') problems.push('v1')
  if (measured?.v2 !== 'failed' || measured?.code !== 'install-failed') problems.push('v2')
  if (measured?.rollback !== 'rolled-back' || measured?.previousUsable !== true) problems.push('rollback')
  if (measured?.versionAfter !== contract.version || measured?.versionBefore !== contract.version) problems.push('version')
  if (measured?.active !== true) problems.push('active')
  if (JSON.stringify(measured?.orderBefore) !== JSON.stringify(measured?.orderAfter)) problems.push('order')
  if (measured?.profileDigestBefore !== measured?.profileDigestAfter) problems.push('digest')
  return { ok: problems.length === 0, problems }
}
