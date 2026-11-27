// Package-manager staging: every exact install resolves in a throwaway profile
// copy first; the live/offline profile is not touched until the staged tree
// version, bundle declaration and full content fingerprint all verify.
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
  const keys = []
  let inBuilds = false
  for (const line of String(output).split('\n')) {
    if (/allowBuilds:\s*$/.test(line)) { inBuilds = true; continue }
    if (inBuilds) {
      const match = /^\s{2}(.+?):\s*true\s*$/.exec(line)
      if (match !== null) { keys.push(match[1].trim()); continue }
      if (/^\S/.test(line)) inBuilds = false
    }
  }
  return keys
}

export function installSpecs(installPlans) {
  return installPlans.map((plan) => plan.spec)
}

/**
 * Resolve and verify exact installs in a temporary copy of the planned profile.
 * @returns Staged manifest/lockfile text, approvals to persist, and per-package evidence.
 */
export async function stageInstall({
  profileDir, stageRoot, pnpmPath, runner, fingerprintPackage, timeoutMs,
  installPlans, manifestText, requestedApprovals = [],
}) {
  if (installPlans.length === 0) return { ok: true, installPlans, evidence: [], approvals: [], textChanged: false }
  const currentManifest = await optionalText(join(profileDir, 'package.json'))
  const currentLockfile = await optionalText(join(profileDir, 'pnpm-lock.yaml'))
  const currentWorkspace = await optionalText(join(profileDir, 'pnpm-workspace.yaml'))
  if (currentManifest === undefined) {
    return { ok: false, code: 'profile-missing', message: 'the Desktop profile has no package.json; open DeepSeek Harness once to initialize it' }
  }
  const workspaceWithApprovals = applyBuildApprovals(currentWorkspace ?? 'packages:\n  - .\n', requestedApprovals)
  return await withStageDirectory(stageRoot, async (stageDir) => {
    await writeFile(join(stageDir, 'package.json'), manifestText, { mode: 0o600 })
    if (currentLockfile !== undefined) await writeFile(join(stageDir, 'pnpm-lock.yaml'), currentLockfile, { mode: 0o600 })
    await writeFile(join(stageDir, 'pnpm-workspace.yaml'), workspaceWithApprovals.text, { mode: 0o600 })
    const run = await runner.run({
      command: pnpmPath,
      args: ['add', '--save-exact', ...installSpecs(installPlans)],
      cwd: stageDir,
      env: cleanEnvironment(),
      timeoutMs,
    })
    if (run.exitCode !== 0) {
      const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
      const pendingBuilds = pendingBuildKeys(output)
      if (pendingBuilds.length > 0) {
        return { ok: false, code: 'build-approval-required', pendingBuilds, message: 'pnpm blocks build scripts until each exact allowBuilds key is approved' }
      }
      const unavailable = /ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_FETCH_404|ERR_PNPM_NO_PKG_MANIFEST/.test(output)
      return {
        ok: false, code: 'install-failed', detail: unavailable ? 'source-unavailable' : 'package-manager',
        message: `the staged install failed: ${output.trim().split('\n').slice(-3).join(' | ')}`,
        log: output,
      }
    }
    const evidence = []
    for (const plan of installPlans) {
      const verified = await verifyStagedPackage(plan, join(stageDir, 'node_modules', plan.name), fingerprintPackage)
      if (verified.ok === false) return verified
      evidence.push({ name: plan.name, version: verified.version, fingerprint: verified.fingerprint })
    }
    const lockfileText = await readFile(join(stageDir, 'pnpm-lock.yaml'), 'utf8').catch(() => currentLockfile)
    return {
      ok: true, installPlans, evidence,
      approvals: workspaceWithApprovals.added,
      rootManifestText: manifestText,
      lockfileText,
      workspaceText: workspaceWithApprovals.text,
      textChanged: lockfileText !== currentLockfile,
    }
  })
}
