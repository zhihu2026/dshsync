/**
 * Aggregate live acceptance coverage across several isolated runs of the
 * same final package. Only a case that actually ran (status `pass`), in a run
 * whose installed package matches the expected build and carries verified
 * install evidence, counts as covered. Blocked, failed and not-run cases never
 * count as a pass.
 */
export function aggregateCoverage({ planned, packageSha256, reports }) {
  if (typeof packageSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(packageSha256)) {
    throw new Error('coverage needs the expected package SHA-256')
  }
  const passed = []
  const blocked = []
  const failed = []
  const foreign = []
  for (const report of reports ?? []) {
    for (const scenario of report?.scenarios ?? []) {
      const id = String(scenario.id ?? '').split('/')[0]
      if (!planned.includes(id)) continue
      const install = report?.install ?? null
      const isReplicaRun = install?.formatVersion === 2
      const installed = install !== null
        && install.packageSha256 === packageSha256
        && install.installed === true
        && Array.isArray(install.profiles) && install.profiles.length === (isReplicaRun ? 3 : 2)
        && (!isReplicaRun || ['A', 'B', 'C'].every(id => install.profiles.some(profile => profile?.id === id)))
        && install.profiles.every(profile => profile?.installed === true && profile?.packageSha256 === packageSha256
          && (!isReplicaRun || (typeof install.version === 'string' && profile.version === install.version)))
      if (scenario.status !== 'pass') {
        if (scenario.status === 'blocked') blocked.push(id)
        else if (scenario.status === 'fail') failed.push(id)
        continue
      }
      if (!installed) {
        foreign.push(id)
        continue
      }
      if (!passed.includes(id)) passed.push(id)
    }
  }
  const missing = planned.filter(id => !passed.includes(id)).sort()
  return {
    packageSha256,
    passed: passed.sort(),
    missing,
    blocked: [...new Set(blocked)].sort(),
    failed: [...new Set(failed)].sort(),
    unverified: [...new Set(foreign)].sort(),
    complete: missing.length === 0,
  }
}

/**
 * Coverage across real external runner reports. A run contributes only when it
 * used the expected package build, its owned collection cleanup was confirmed
 * (S12) and the native packaging evidence is present for both installed
 * profiles; otherwise the run is listed as unverified and contributes nothing.
 */
export function aggregateExternalCoverage({ planned, packageSha256, reports }) {
  if (typeof packageSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(packageSha256)) {
    throw new Error('external coverage needs the expected package SHA-256')
  }
  const passed = []
  const blocked = []
  const failed = []
  const unverifiedRuns = []
  for (const report of reports ?? []) {
    const install = report?.install ?? null
    const packaging = report?.packaging ?? null
    const cleanup = (report?.scenarios ?? []).find(scenario => String(scenario?.id ?? '').startsWith('S12'))
    const samePackage = install !== null && install.packageSha256 === packageSha256 && install.installed === true
      && Array.isArray(install.profiles) && install.profiles.length === 2
      && install.profiles.every(profile => profile?.installed === true && profile?.packageSha256 === packageSha256)
    const packaged = packaging !== null && typeof packaging.nativeBundle?.digest === 'string'
      && Array.isArray(packaging.profiles) && packaging.profiles.length === 2
      && packaging.profiles.every(profile => profile?.nativeBundle === true)
    const cleaned = cleanup?.status === 'pass'
    // Blocked and failed cases stay visible even from an unverified run.
    for (const scenario of report?.scenarios ?? []) {
      const id = String(scenario.id ?? '').split('/')[0]
      if (!planned.includes(id) || id.startsWith('S')) continue
      if (scenario.status === 'blocked') blocked.push(id)
      else if (scenario.status === 'fail') failed.push(id)
    }
    if (!samePackage || !packaged || !cleaned) {
      unverifiedRuns.push(String(report?.runId ?? 'unknown'))
      continue
    }
    for (const scenario of report?.scenarios ?? []) {
      const id = String(scenario.id ?? '').split('/')[0]
      if (!planned.includes(id) || id.startsWith('S')) continue
      if (scenario.status === 'pass' && !passed.includes(id)) passed.push(id)
    }
  }
  const missing = planned.filter(id => !passed.includes(id)).sort()
  return {
    packageSha256,
    passed: passed.sort(),
    missing,
    blocked: [...new Set(blocked)].sort(),
    failed: [...new Set(failed)].sort(),
    unverifiedRuns: unverifiedRuns.sort(),
    complete: missing.length === 0 && unverifiedRuns.length === 0,
  }
}
