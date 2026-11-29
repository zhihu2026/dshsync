// Package-manager staging: every exact install resolves in a throwaway profile
// copy first; the live/offline profile is not touched until the staged tree
// version, bundle declaration and full content fingerprint all verify.
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { applyBuildApprovals } from './yaml.mjs'
import { verifyStagedPackage } from './provenance.mjs'
import { optionalLstat, optionalText, prepareStageDirectory, removeStageDirectory } from './util.mjs'

function cleanEnvironment() {
  const environment = { ...process.env }
  for (const key of Object.keys(environment)) {
    if (key.startsWith('DSH_') || key.startsWith('ELECTRON_')) delete environment[key]
  }
  return environment
}

function pendingBuildKeys(output) {
  const text = String(output)
  const keys = []
  const ignored = /Ignored build scripts:\s*([^\n]+)/.exec(text)
  if (ignored !== null) {
    for (const name of ignored[1].split(',')) {
      const key = name.trim().replace(/[.;]+$/, '')
      if (key.length > 0 && !/[*?]/.test(key)) keys.push(key)
    }
  }
  const git = /ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED[\s\S]*?^allowBuilds:\r?\n[ \t]+(.+?): true$/m.exec(text)
  if (git !== null && !/[*?]/.test(git[1].trim())) keys.push(git[1].trim())
  let inBuilds = false
  for (const line of text.split('\n')) {
    if (/^\s*allowBuilds:\s*$/.test(line)) { inBuilds = true; continue }
    if (inBuilds) {
      const match = /^\s{2}(.+?):\s*true\s*$/.exec(line)
      if (match !== null) { const key = match[1].trim(); if (!/[*?]/.test(key)) keys.push(key); continue }
      if (/^\S/.test(line)) inBuilds = false
    }
  }
  return [...new Set(keys)]
}

export function installSpecs(installPlans) {
  return installPlans.map((plan) => plan.spec)
}

function lockScalarValue(raw) {
  const value = raw.trim()
  if (value.startsWith('"')) {
    try { return JSON.parse(value) } catch { return undefined }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  return value
}

/**
 * pnpm resolves `file:` tarballs relative to the directory that reads the
 * lockfile. The staged lock carries references relative to the staging
 * directory; rewrite every `file:` reference (values, package keys and
 * snapshot keys) to the path pnpm will compute from the target profile,
 * where the manifest specifier is absolute. Keys stay pnpm's unquoted plain
 * scalars; flow values with commas are single-quoted exactly like pnpm's
 * own emission.
 */
/**
 * A pnpm reference can be compound: `file:bundle.tgz(peer@file:provider.tgz)`.
 * Every archive inside it is its own path, so each one is resolved on its own
 * and the peer association stays exactly as pnpm wrote it.
 */
function resolveArchive(path, baseDir) {
  const decoded = decodeURIComponent(path)
  return decoded.startsWith('/') ? decoded : resolve(baseDir, decoded)
}

function resolveReference(reference, baseDir) {
  const open = reference.indexOf('(')
  const head = open === -1 ? reference : reference.slice(0, open)
  const tail = open === -1 ? '' : reference.slice(open)
  const resolvedHead = resolveArchive(head, baseDir)
  const resolvedTail = tail.replace(/file:([^()'\"\[\]{},]+)/g, (match, path) => `file:${resolveArchive(path, baseDir)}`)
  return resolvedHead + resolvedTail
}

export function absolutizeStagedLockfile(text, baseDir, targetDir = baseDir) {
  if (typeof text !== 'string' || typeof baseDir !== 'string' || typeof targetDir !== 'string') return text
  const rewrite = (reference, quoted) => {
    try {
      const resolved = reference.startsWith("'") && reference.endsWith("'")
        ? reference.slice(1, -1)
        : reference
      const absolute = resolveReference(resolved, baseDir)
      return serializeFileReference(absolute, { quoted })
    } catch { return `file:${reference}` }
  }
  const rewriteKey = (match, indent, prefix, reference, colon) => {
    // Keys stay pnpm's unquoted plain scalars — a quoted key is invalid YAML
    // in a block mapping and pnpm never emits one, so the key reference is
    // rewritten to the absolute path without quoting.
    try {
      const resolved = reference.startsWith("'") && reference.endsWith("'")
        ? reference.slice(1, -1)
        : reference
      const absolute = resolveReference(resolved, baseDir)
      return `${indent}${prefix}file:${absolute}${colon}`
    } catch { return match }
  }
  // Per line: a package/snapshot key line uses the key rewrite; every other
  // line uses the value rewrite (flow context decides quoting). Doing this
  // per line prevents the value pass from re-processing rewritten keys.
  const keyLineSnapshot = /^(\s*)([^\s#][^:]*?@)file:(.+):(\s*\{\}\s*)$/
  const keyLinePlain = /^(\s*)([^\s#][^:]*?@)file:(.+):(\s*)$/
  const versionLine = /^(\s*version:\s*)([^\s#][^:]*?@)file:(.+)$/
  const valueLine = /'file:([^']+)'|(?<![\w'/])file:(.+)$/
  const output = text.split('\n').map((line) => {
    const version = versionLine.exec(line)
    if (version !== null) {
      const rewritten = rewriteKey(line, version[1], version[2], version[3], '')
      return rewritten
    }
    const snapshot = keyLineSnapshot.exec(line)
    if (snapshot !== null) {
      return `${rewriteKey(line, snapshot[1], snapshot[2], snapshot[3], ':')}${snapshot[4]}`
    }
    const plain = keyLinePlain.exec(line)
    if (plain !== null) return rewriteKey(line, plain[1], plain[2], plain[3], ':')
    const value = valueLine.exec(line)
    if (value === null) return line
    if (value[1] !== undefined) return line.slice(0, value.index) + rewrite(value[1], true) + line.slice(value.index + value[0].length)
    const structural = /[:}]\s*$/.exec(value[2])?.[0] ?? ''
    const reference = value[2].slice(0, value[2].length - structural.length).trimEnd()
    if (reference.length === 0) return line
    return line.slice(0, value.index) + rewrite(reference, false) + structural
  }).join('\n')
  return output
}

function serializeFileReference(reference, { quoted }) {
  // The whole reference is one scalar: pnpm resolves a quote after `file:`
  // as a literal path segment, so quoting must wrap the entire reference.
  // Only flow indicators (a comma inside a flow mapping) force quotes;
  // spaces stay unquoted exactly as pnpm emits them.
  if (quoted || /[,"'\[\]{}]/.test(reference)) return `'file:${reference.replace(/'/g, "''")}'`
  return `file:${reference}`
}

/**
 * Resolve and verify exact installs in a temporary copy of the planned profile.
 * @returns Staged manifest/lockfile text, approvals to persist, and per-package evidence.
 */
export async function stageInstall({
  profileDir, stageRoot, pnpmPath, runner, fingerprintPackage, timeoutMs,
  installPlans, removePlans = [], manifestText, requestedApprovals = [],
  baseLockfileText, baseLockfileProvided = false, baseWorkspaceText, baseWorkspaceProvided = false,
  refreshInstall = false,
}) {
  if (installPlans.length === 0 && removePlans.length === 0 && !refreshInstall) {
    return { ok: true, installPlans, evidence: [], approvals: [], textChanged: false }
  }
  const currentManifest = await optionalText(join(profileDir, 'package.json'))
  // An intermediate state is staged from the approved before-image, not from
  // the lockfile the profile already carries.
  // The stage inputs are the approved before-image. An absent file is an
  // explicit absence, never a re-read of what the profile carries now.
  const currentLockfile = baseLockfileProvided ? baseLockfileText : await optionalText(join(profileDir, 'pnpm-lock.yaml'))
  const currentWorkspace = baseWorkspaceProvided ? baseWorkspaceText : await optionalText(join(profileDir, 'pnpm-workspace.yaml'))
  if (currentManifest === undefined) {
    return { ok: false, code: 'profile-missing', message: 'the Desktop profile has no package.json; open DeepSeek Harness once to initialize it' }
  }
  // Preparing the staging parent and allocating the throwaway copy are one
  // boundary: a parent that does not exist yet, or that cannot hold a
  // child, fails here as a typed staging failure. The profile stays
  // untouched and no filesystem error escapes the transaction. The staging
  // work itself runs outside this boundary.
  let stageDirectory
  try {
    stageDirectory = await prepareStageDirectory(stageRoot)
  } catch (error) {
    return {
      ok: false, code: 'install-failed', detail: 'stage-unavailable',
      message: `the staging area is unavailable: ${String(error.message ?? error)}`,
    }
  }
  try {
    return await stageInstallInto(stageDirectory, {
      profileDir, currentLockfile, currentWorkspace, installPlans, removePlans,
      manifestText, requestedApprovals, pnpmPath, runner, fingerprintPackage, timeoutMs,
    })
  } finally {
    await removeStageDirectory(stageDirectory)
  }
}

/**
 * Resolve and verify the planned installs inside the prepared staging copy.
 */
async function stageInstallInto(stageDir, {
  profileDir, currentLockfile, currentWorkspace, installPlans, removePlans,
  manifestText, requestedApprovals, pnpmPath, runner, fingerprintPackage, timeoutMs,
}) {
  const stagedManifest = JSON.parse(manifestText)
  const relativeSpecs = new Map()
  for (const [name, spec] of Object.entries(stagedManifest.dependencies ?? {})) {
    if (typeof spec === 'string' && spec.startsWith('file:') && spec.length > 5 && !isAbsolute(spec.slice(5))) {
      relativeSpecs.set(name, spec)
      stagedManifest.dependencies[name] = `file:${resolve(profileDir, spec.slice(5))}`
    }
  }
  await writeFile(join(stageDir, 'package.json'), `${JSON.stringify(stagedManifest, null, 2)}\n`, { mode: 0o600 })
  if (currentLockfile !== undefined) await writeFile(join(stageDir, 'pnpm-lock.yaml'), absolutizeStagedLockfile(currentLockfile, profileDir), { mode: 0o600 })
  const baseWorkspace = currentWorkspace ?? 'packages:\n  - .\n'
  await writeFile(join(stageDir, 'pnpm-workspace.yaml'), baseWorkspace, { mode: 0o600 })
  const runOnce = async (approvals) => {
    const workspace = applyBuildApprovals(baseWorkspace, approvals, { allowAdd: true })
    if (workspace.ok === false) return { workspaceRefusal: workspace }
    await writeFile(join(stageDir, 'pnpm-workspace.yaml'), workspace.text, { mode: 0o600 })
    return await runner.run({
      command: pnpmPath,
      args: installPlans.length > 0
        ? ['add', '--save-exact', ...installSpecs(installPlans)]
        : ['install', '--lockfile-only'],
      cwd: stageDir,
      env: cleanEnvironment(),
      timeoutMs,
    })
  }
  // Bind approvals to the current resolution: first discover pending keys
  // without approvals, then permit only those exact keys.
  let run = await runOnce([])
  let pendingBuilds = []
  if (run.workspaceRefusal !== undefined) return { ok: false, code: run.workspaceRefusal.code, message: run.workspaceRefusal.message }
  if (run.exitCode !== 0) {
    pendingBuilds = pendingBuildKeys(`${run.stdout ?? ''}\n${run.stderr ?? ''}`)
    if (pendingBuilds.length > 0) {
      if (requestedApprovals.length === 0) {
        return { ok: false, code: 'build-approval-required', pendingBuilds, message: 'pnpm blocks build scripts until each exact allowBuilds key is approved' }
      }
      const stale = requestedApprovals.filter((key) => !pendingBuilds.includes(key))
      if (stale.length > 0) {
        return { ok: false, code: 'stale-approval', pendingBuilds, message: `these approvals are not pending for the current resolution: ${stale.join(', ')}` }
      }
      run = await runOnce(requestedApprovals)
      if (run.workspaceRefusal !== undefined) return { ok: false, code: run.workspaceRefusal.code, message: run.workspaceRefusal.message }
    }
  } else if (requestedApprovals.length > 0) {
    return { ok: false, code: 'stale-approval', pendingBuilds: [], message: 'the staged resolution needs no build approval' }
  }
  if (run.exitCode !== 0) {
    const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
    const unavailable = /ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_FETCH_404|ERR_PNPM_NO_PKG_MANIFEST/.test(output)
    return {
      ok: false, code: 'install-failed', detail: unavailable ? 'source-unavailable' : 'package-manager',
      message: `the staged install failed: ${output.trim().split('\n').slice(-3).join(' | ')}`,
      log: output,
    }
  }
  const evidence = []
  for (const plan of installPlans) {
    const verified = await verifyStagedPackage(plan, join(stageDir, 'node_modules', plan.slot ?? plan.name), fingerprintPackage)
    if (verified.ok === false) return verified
    evidence.push({ slot: plan.slot ?? plan.name, name: plan.name, version: verified.version, fingerprint: verified.fingerprint })
  }
  let lockfileText = absolutizeStagedLockfile(await readFile(join(stageDir, 'pnpm-lock.yaml'), 'utf8').catch(() => currentLockfile ?? ''), stageDir)
  let importerDependency
  lockfileText = lockfileText.split('\n').map((line) => {
    const dependency = /^ {6}(['"]?)([^:'"]+)\1:\s*$/.exec(line)
    if (dependency !== null) importerDependency = dependency[2]
    const match = /^( {8}specifier:\s*)(.*)$/.exec(line)
    if (match === null || !relativeSpecs.has(importerDependency)) return line
    const value = lockScalarValue(match[2])
    return value === stagedManifest.dependencies[importerDependency] ? `${match[1]}${JSON.stringify(relativeSpecs.get(importerDependency))}` : line
  }).join('\n')
  const lockfileMode = await optionalLstat(join(stageDir, 'pnpm-lock.yaml')).then((info) => info?.mode & 0o777)
  return {
    ok: true, installPlans, evidence,
    approvals: requestedApprovals,
    rootManifestText: manifestText,
    lockfileText, lockfileMode,
    workspaceText: applyBuildApprovals(baseWorkspace, requestedApprovals, { allowAdd: true }).text,
    textChanged: lockfileText !== currentLockfile,
  }
}
