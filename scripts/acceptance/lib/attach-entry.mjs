import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import { profilePathFromHostLine } from './process-scan.mjs'
import { verifyPackageContainment } from './attach-containment.mjs'
import { attachPlan, collectAttachedInstances } from './attach-run.mjs'

const PACKAGE_NAME = 'dshsync'

/** Deterministic digest over a package tree: relative path, mode and bytes. */
export function packageContentDigest(packageDir) {
  const files = []
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      const stat = statSync(absolute)
      if (stat.isDirectory()) walk(absolute)
      else if (stat.isFile()) files.push({ path: relative(packageDir, absolute).split(sep).join('/'), bytes: readFileSync(absolute), mode: stat.mode & 0o777 })
    }
  }
  walk(packageDir)
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(`${file.path}\0${file.mode.toString(8)}\0`)
    hash.update(file.bytes)
  }
  return `sha256:${hash.digest('hex')}`
}

function profileFromHostArgs(psText, home, hostPid) {
  const line = psText.split('\n').find(entry => entry.trim().startsWith(`${String(hostPid)} `))
  if (line === undefined) return null
  return profilePathFromHostLine(line, { home }) ?? null
}

/**
 * Attach-only entry. Descriptors are explicit; the profile path comes from the
 * observed Host argv; the installed package content must match the approved
 * digest. Nothing here launches, stops, installs, upgrades, forgets a binding
 * or deletes a remote collection.
 */
export async function runAttachEntry({ descriptors, cases, expectedDigest, execute = false }, deps = {}) {
  const readPs = deps.readPs ?? (() => readPsText())
  const readLsof = deps.readLsof ?? (() => readLsofText())
  const digestOf = deps.packageDigest ?? ((profilePath, expectedRoot) => {
    const containment = verifyPackageContainment({ profilePath, expectedRoot, packageName: PACKAGE_NAME })
    if (containment.ok !== true) return { digest: null, reason: containment.reason }
    const hash = createHash('sha256')
    for (const file of containment.files) {
      hash.update(`${file.path}\0${file.mode.toString(8)}\0`)
      hash.update(file.bytes)
    }
    return { digest: `sha256:${hash.digest('hex')}`, reason: null }
  })
  if (!Array.isArray(descriptors) || descriptors.length !== 2) return { status: 'blocked', problems: ['exactly two explicit instance descriptors are required'] }
  if (typeof expectedDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(expectedDigest)) {
    return { status: 'blocked', problems: ['an approved package content digest is required'] }
  }
  const psText = readPs()
  const lsofText = readLsof()
  const { instances, problems } = collectAttachedInstances(psText, lsofText, { descriptors })
  const resolved = instances.map(instance => ({
    ...instance,
    profilePath: profileFromHostArgs(psText, instance.home, instance.hostPid),
  }))
  const missingProfile = resolved.filter(instance => instance.profilePath === null)
    .map(instance => `role ${instance.role}: the Host argv does not name an acceptance profile`)
  const digests = resolved.map(instance => {
    if (instance.profilePath === null) return { role: instance.role, digest: null, reason: 'the profile path is unknown' }
    const measured = digestOf(instance.profilePath, instance.root)
    return { role: instance.role, digest: measured?.digest ?? null, reason: measured?.reason ?? null }
  })
  const unobservable = digests.filter(entry => entry.digest === null)
    .map(entry => `role ${entry.role}: the installed package content is not observable at ${PACKAGE_NAME} (${String(entry.reason ?? 'unknown')})`)
  const mismatched = digests.filter(entry => entry.digest !== null && entry.digest !== expectedDigest)
    .map(entry => `role ${entry.role}: installed content ${String(entry.digest)} does not match the approved package content`)
  const plan = attachPlan({ instances: resolved, cases })
  const allProblems = [...problems, ...missingProfile, ...unobservable, ...mismatched]
  if (allProblems.length > 0) return { status: 'blocked', problems: allProblems, plan, instances: resolved }
  if (!execute) return { status: 'ready', problems: [], plan, instances: resolved, digests }
  if (typeof deps.dispatch !== 'function') {
    return { status: 'blocked', problems: ['no execution dispatcher is available in attach mode'], plan, instances: resolved, digests }
  }
  if (plan.blocked.length > 0) {
    const problems = plan.blocked.map(({ id, reason }) => `${id}: ${reason}`)
    return { status: 'blocked', problems, plan, instances: resolved, digests }
  }
  if (plan.supported.length === 0) {
    return { status: 'blocked', problems: ['no acceptance cases were requested'], plan, instances: resolved, digests }
  }
  const results = []
  for (const id of plan.supported) results.push(await deps.dispatch(id, { instances: resolved, digests }))
  return { status: results.every(entry => entry?.status === 'pass') ? 'pass' : 'blocked', problems: [], plan, instances: resolved, digests, results }
}

function readPsText() {
  try { return process.getBuiltinModule('node:child_process').execFileSync('ps', ['-Ao', 'pid,ppid,command'], { encoding: 'utf8' }) } catch { return '' }
}

function readLsofText() {
  try { return process.getBuiltinModule('node:child_process').execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' }) } catch { return '' }
}
