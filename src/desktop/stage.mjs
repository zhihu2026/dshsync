// Package-manager staging: every exact install resolves in a throwaway profile
// copy first; the live/offline profile is not touched until the staged tree
// version, bundle declaration and full content fingerprint all verify.
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { applyBuildApprovals } from './yaml.mjs'
import { verifyStagedPackage } from './provenance.mjs'
import { optionalText, withStageDirectory } from './util.mjs'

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

function yamlFlowScalar(value) {
  // A flow scalar containing a flow indicator (,[]{}) must be quoted; the
  // pinned pnpm single-quotes exactly those. Spaces stay unquoted.
  if (/^[^\s"'\[\]{}*,]*$/.test(value) && !value.includes(',')) return value
  return `'${value.replace(/'/g, "''")}'`
}

function yamlKeyScalar(value) {
  // The pinned pnpm emits keys as unquoted plain scalars even with spaces or
  // commas; only the `file:` prefix keeps the key from reading as a nested
  // mapping, and that is already part of the key text.
  return value
}

/**
 * pnpm resolves `file:` tarballs relative to the staging directory. Rewrite
 * relative archive references to absolute paths before the lockfile is moved
 * to the target profile, whose depth differs. Both the value references and
 * the mapping keys that embed a `file:` reference are rewritten in lockstep,
 * otherwise pnpm reads a stale relative key against an absolute resolution.
 */
export function absolutizeStagedLockfile(text, baseDir) {
  if (typeof text !== 'string' || typeof baseDir !== 'string') return text
  // Keys of the form `<name>@file:<relative-path>:` are rewritten first, as
  // one quoted plain scalar whose value matches the rewritten resolution.
  let output = text.replace(/^(\s*)([^\s#'"][^:]*?@)file:([^\s:]+)(:\s*)$/gm, (match, indent, prefix, reference, colon) => {
    if (reference.startsWith('/')) return match
    try {
      return `${indent}${yamlKeyScalar(`${prefix}file:${resolve(baseDir, decodeURIComponent(reference))}`)}${colon}`
    } catch { return match }
  })
  output = output.replace(/file:((?:\.\.?\/|\/)[^\s"',}:]+)/g, (match, reference) => {
    if (reference.startsWith('/')) return match
    try {
      return `file:${yamlFlowScalar(resolve(baseDir, decodeURIComponent(reference)))}`
    } catch { return match }
  })
  return output
}

/**
 * Resolve and verify exact installs in a temporary copy of the planned profile.
 * @returns Staged manifest/lockfile text, approvals to persist, and per-package evidence.
 */
export async function stageInstall({
  profileDir, stageRoot, pnpmPath, runner, fingerprintPackage, timeoutMs,
  installPlans, removePlans = [], manifestText, requestedApprovals = [],
}) {
  if (installPlans.length === 0 && removePlans.length === 0) {
    return { ok: true, installPlans, evidence: [], approvals: [], textChanged: false }
  }
  const currentManifest = await optionalText(join(profileDir, 'package.json'))
  const currentLockfile = await optionalText(join(profileDir, 'pnpm-lock.yaml'))
  const currentWorkspace = await optionalText(join(profileDir, 'pnpm-workspace.yaml'))
  if (currentManifest === undefined) {
    return { ok: false, code: 'profile-missing', message: 'the Desktop profile has no package.json; open DeepSeek Harness once to initialize it' }
  }
  return await withStageDirectory(stageRoot, async (stageDir) => {
    await writeFile(join(stageDir, 'package.json'), manifestText, { mode: 0o600 })
    if (currentLockfile !== undefined) await writeFile(join(stageDir, 'pnpm-lock.yaml'), currentLockfile, { mode: 0o600 })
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
    const lockfileText = absolutizeStagedLockfile(await readFile(join(stageDir, 'pnpm-lock.yaml'), 'utf8').catch(() => currentLockfile ?? ''), stageDir)
    return {
      ok: true, installPlans, evidence,
      approvals: requestedApprovals,
      rootManifestText: manifestText,
      lockfileText,
      workspaceText: applyBuildApprovals(baseWorkspace, requestedApprovals, { allowAdd: true }).text,
      textChanged: lockfileText !== currentLockfile,
    }
  })
}
