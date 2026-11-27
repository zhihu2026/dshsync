// Exact package provenance: the four origins the mission distinguishes
// (built-in, npm registry, commit-pinned Git, verified local mapping) plus a
// content-verified tarball. Nothing here guesses from a manifest spec.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isPlainObject } from './util.mjs'

const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const GIT_COMMIT = /^[0-9a-f]{40,64}$/i
const HTTP_USER_INFO = /^(?:git\+)?https?:\/\/[^/]*@/i

export function isExactVersion(value) {
  return typeof value === 'string' && EXACT_VERSION.test(value)
}

export function sourceFamily(source) {
  return source?.kind === 'registry' ? 'registry'
    : source?.kind === 'git' ? 'git'
      : source?.kind === 'tarball' ? 'tarball'
        : source?.kind === 'local' ? 'local'
          : source?.kind === 'built-in' ? 'built-in'
            : null
}

/** Normalize a projected source into an install spec, or a structured refusal. */
export function normalizeSource(source, plugin) {
  if (!isPlainObject(source)) {
    return { ok: false, code: 'unsupported-source', message: 'the plugin has no portable source descriptor' }
  }
  if (source.kind === 'built-in') {
    return { ok: false, code: 'built-in-mismatch', message: `${plugin.name} is supplied by the installation and cannot be installed into the profile` }
  }
  if (source.kind === 'registry') {
    if (typeof source.name !== 'string' || source.name.length === 0) {
      return { ok: false, code: 'unsupported-source', message: 'a registry source must name its package' }
    }
    if (!isExactVersion(source.version)) {
      return { ok: false, code: 'unsupported-source', message: `registry version ${String(source.version)} is not an exact release` }
    }
    if (source.version !== plugin.version) {
      return { ok: false, code: 'version-mismatch', message: `${plugin.name}@${plugin.version} does not match registry source ${source.name}@${source.version}` }
    }
    if (!(source.name === plugin.name || (typeof plugin.alias === 'string' && plugin.alias === source.name))) {
      return { ok: false, code: 'unsupported-source', message: `registry source ${source.name} does not name ${plugin.name}` }
    }
    return { ok: true, family: 'registry', spec: `${plugin.name}@${source.version}`, version: source.version, name: plugin.name }
  }
  if (source.kind === 'git') {
    if (typeof source.url !== 'string' || source.url.length === 0) {
      return { ok: false, code: 'unsupported-source', message: 'a Git source must carry a repository URL' }
    }
    if (HTTP_USER_INFO.test(source.url)) {
      return { ok: false, code: 'unsupported-source', message: 'a Git URL must not carry credentials' }
    }
    const withoutGit = source.url.replace(/^git\+/, '')
    if (!/^https:\/\//i.test(withoutGit)) {
      return { ok: false, code: 'unsupported-source', message: 'only an HTTPS Git origin is portable; SSH/SCP origins stay device-local' }
    }
    if (!GIT_COMMIT.test(source.commit ?? '')) {
      return { ok: false, code: 'unsupported-source', message: 'a Git source must be pinned to a full 40-64 character commit' }
    }
    const hash = withoutGit.indexOf('#')
    if (hash !== -1) {
      const fragment = withoutGit.slice(hash + 1)
      if (fragment !== source.commit) {
        return { ok: false, code: 'unsupported-source', message: 'the Git URL fragment must be the pinned commit' }
      }
    }
    const base = (hash === -1 ? withoutGit : withoutGit.slice(0, hash)).replace(/\/+$/, '')
    return { ok: true, family: 'git', spec: `git+${base}#${source.commit.toLowerCase()}`, version: plugin.version, url: base, commit: source.commit.toLowerCase() }
  }
  if (source.kind === 'tarball') {
    if (source.requiresContentVerification !== true) {
      return {
        ok: false, code: 'unsupported-source',
        message: 'a tarball source is portable only with explicit content verification; otherwise it is a mutable source',
      }
    }
    if (typeof source.url !== 'string' || !/^https:\/\//i.test(source.url) || HTTP_USER_INFO.test(source.url)) {
      return { ok: false, code: 'unsupported-source', message: 'a tarball URL must be credential-free HTTPS' }
    }
    if (source.url.includes('?') || source.url.includes('#')) {
      return { ok: false, code: 'unsupported-source', message: 'a tarball URL must not carry a query or fragment' }
    }
    return { ok: true, family: 'tarball', spec: source.url, version: plugin.version, url: source.url }
  }
  if (source.kind === 'local') {
    return { ok: false, code: 'local-mapping-missing', message: `${plugin.name} has a local source without a verified target mapping` }
  }
  return { ok: false, code: 'unsupported-source', message: `unsupported package source kind: ${String(source.kind)}` }
}

function findInstalled(inventory, name) {
  return inventory.plugins?.find((plugin) => plugin.name === name)
}

function findMapping(target, name) {
  return target?.localMappings?.find((mapping) => mapping.name === name)
}

/**
 * Preflight one projected package action against trusted inventory and the
 * verified target mappings. Read-only; returns a refusal or the exact install plan.
 */
export function verifyPackageAction(action, { inventory, target, expectedVersion }) {
  const name = action.name
  if (typeof name !== 'string' || name.length === 0) {
    return { ok: false, code: 'invalid-request', message: 'a package action must name its package' }
  }
  const installed = findInstalled(inventory, name)
  const isBuiltIn = installed?.source?.kind === 'built-in'
    || target?.installed?.some((record) => record.name === name && record.origin === 'built-in')

  if (action.action === 'blocked') {
    return { ok: false, code: 'projection-blocked', message: `${action.reason ?? 'the projection blocked'} ${name}` }
  }
  if (action.action === 'keep-local') {
    const mapping = findMapping(target, name)
    if (mapping === undefined) {
      return { ok: false, code: 'local-mapping-missing', message: `${name} has no verified local mapping on this device` }
    }
    if (mapping.version !== action.version || mapping.contentFingerprint !== action.contentFingerprint) {
      return {
        ok: false, code: 'local-mapping-mismatch',
        message: `${name} local mapping ${String(mapping.version)} does not match the portable ${String(action.version)} content`,
      }
    }
    return { ok: true, action: 'keep-local', family: 'local', version: mapping.version, fingerprint: mapping.contentFingerprint, mapping }
  }
  if (action.action === 'keep') {
    if (isBuiltIn) {
      if (installed?.version !== undefined && installed.version !== expectedVersion) {
        return { ok: false, code: 'built-in-mismatch', message: `${name} is built-in at ${installed.version}, not ${expectedVersion}` }
      }
      return { ok: true, action: 'keep', family: 'built-in', version: installed?.version ?? expectedVersion }
    }
    if (installed === undefined || installed.version === null || installed.version === undefined) {
      return { ok: false, code: 'plan-mismatch', message: `${name} is not installed but the projection asked to keep it` }
    }
    if (installed.version !== action.version) {
      return { ok: false, code: 'plan-mismatch', message: `${name} is installed at ${installed.version}, not the previewed ${action.version}` }
    }
    if (action.contentFingerprint !== undefined && installed.contentFingerprint !== undefined
      && action.contentFingerprint !== installed.contentFingerprint) {
      return { ok: false, code: 'plan-mismatch', message: `${name} installed content moved since the preview` }
    }
    return { ok: true, action: 'keep', family: sourceFamily(installed.source) ?? 'registry', version: installed.version, fingerprint: installed.contentFingerprint }
  }
  if (action.action !== 'install') {
    return { ok: false, code: 'invalid-request', message: `unsupported package action: ${String(action.action)}` }
  }
  if (isBuiltIn) {
    return { ok: false, code: 'built-in-mismatch', message: `${name} is supplied by the installation and cannot be installed into the profile` }
  }
  const normalized = normalizeSource(action.source, action)
  if (normalized.ok === false) return normalized
  const fingerprint = action.contentFingerprint
  if (typeof fingerprint !== 'string' || !fingerprint.startsWith('sha256:')) {
    return { ok: false, code: 'missing-content-fingerprint', message: `${name} install has no verified content fingerprint` }
  }
  if (action.version !== undefined && normalized.version !== action.version) {
    return { ok: false, code: 'version-mismatch', message: `${name}@${String(action.version)} does not match ${String(normalized.version)}` }
  }
  return {
    ok: true, action: 'install', family: normalized.family, spec: normalized.spec,
    version: normalized.version, name, fingerprint, source: normalized,
    previous: installed === undefined ? undefined : { version: installed.version, source: installed.source },
  }
}

/** Validate the staged package tree against the exact version, bundle declaration and verified fingerprint. */
export async function verifyStagedPackage(actionPlan, stagedDirectory, fingerprintPackage) {
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(stagedDirectory, 'package.json'), 'utf8'))
  } catch (error) {
    return { ok: false, code: 'not-bundle', message: `${actionPlan.name} staged no readable package manifest: ${String(error.message ?? error)}` }
  }
  if (manifest?.name !== actionPlan.name && actionPlan.source?.name !== manifest?.name) {
    return { ok: false, code: 'install-failed', message: `staged package is ${String(manifest?.name)}, not ${actionPlan.name}` }
  }
  if (manifest.version !== actionPlan.version) {
    return { ok: false, code: 'verify-failed', message: `${actionPlan.name} staged ${String(manifest.version)}, not ${actionPlan.version}` }
  }
  if (manifest.dsh?.bundle === undefined) {
    return { ok: false, code: 'not-bundle', message: `${actionPlan.name} declares no bundle and cannot be activated` }
  }
  if (actionPlan.family === 'git' && typeof manifest.gitHead === 'string'
    && manifest.gitHead.toLowerCase() !== actionPlan.source.commit.toLowerCase()) {
    return { ok: false, code: 'verify-failed', message: `${actionPlan.name} was installed from ${manifest.gitHead}, not ${actionPlan.source.commit}` }
  }
  const fingerprint = await fingerprintPackage(stagedDirectory)
  if (fingerprint !== actionPlan.fingerprint) {
    return { ok: false, code: 'staged-content-mismatch', message: `${actionPlan.name} staged content ${fingerprint} does not match the portable ${actionPlan.fingerprint}` }
  }
  return { ok: true, version: manifest.version, fingerprint }
}
