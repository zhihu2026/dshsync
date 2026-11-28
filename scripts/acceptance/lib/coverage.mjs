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
      const evidence = (scenario.evidence ?? []).map(row => String(row.detail ?? '')).join(' ')
      // The report carries a structured install record; prose is not accepted.
      const install = report?.install ?? null
      const installed = install !== null
        && install.packageSha256 === packageSha256
        && install.installed === true
        && Array.isArray(install.profiles) && install.profiles.length === 2
        && install.profiles.every(profile => profile?.installed === true && profile?.packageSha256 === packageSha256)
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
