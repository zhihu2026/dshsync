// Exact package provenance by slot: the four origins the mission distinguishes
// (built-in, npm registry, commit-pinned Git, verified local mapping) plus a
// content-verified tarball. A slot is the dependency key the profile installs;
// the package name it contains is validated separately.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isPlainObject } from './util.mjs'

const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const GIT_COMMIT = /^[0-9a-f]{40}$/i
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const CANONICAL_HTTPS_GIT = /^https:\/\/[^/?#]+\/[^/?#]+(?:\/[^/?#]+)*(?:\.git)?$/
const HTTP_USER_INFO = /^(?:git\+)?https?:\/\/[^/]*@/i
const SAFE_SUBDIRECTORY = /^(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/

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

function slotOf(action) {
  return typeof action?.slot === 'string' && action.slot.length > 0
    ? action.slot
    : action?.name
}

/** Normalize a projected source into exact install/recorded specs, or a refusal. */
export function normalizeSource(source, plugin) {
  const slot = slotOf(plugin)
  const name = plugin.name ?? slot
  if (typeof slot !== 'string' || slot.length === 0 || typeof name !== 'string' || name.length === 0) {
    return { ok: false, code: 'invalid-request', message: 'a package action needs a slot and a canonical name' }
  }
  if (!isPlainObject(source)) {
    return { ok: false, code: 'unsupported-source', message: 'the plugin has no portable source descriptor' }
  }
  if (source.kind === 'built-in') {
    return { ok: false, code: 'built-in-mismatch', message: `${name} is supplied by the installation and cannot be installed into the profile` }
  }
  if (source.kind === 'registry') {
    if (typeof source.name !== 'string' || source.name.length === 0) {
      return { ok: false, code: 'unsupported-source', message: 'a registry source must name its package' }
    }
    if (source.name !== name) {
      return { ok: false, code: 'unsupported-source', message: `registry source ${source.name} does not name the canonical package ${name}` }
    }
    if (!isExactVersion(source.version)) {
      return { ok: false, code: 'unsupported-source', message: `registry version ${String(source.version)} is not an exact release` }
    }
    if (source.version !== plugin.version) {
      return { ok: false, code: 'version-mismatch', message: `${name}@${plugin.version} does not match registry source ${source.version}` }
    }
    if (slot !== name && source.alias !== slot) {
      return { ok: false, code: 'unsupported-source', message: `registry alias descriptor must name slot ${slot}` }
    }
    if (slot !== name && (!NPM_NAME.test(slot) || !NPM_NAME.test(name) || slot.length > 214 || name.length > 214)) {
      return { ok: false, code: 'unsupported-source', message: 'registry alias and canonical name must be valid npm package names within 214 characters' }
    }
    const aliased = slot !== name
    return {
      ok: true, family: 'registry', slot, name, version: source.version,
      installSpec: aliased ? `${slot}@npm:${name}@${source.version}` : `${name}@${source.version}`,
      spec: aliased ? `${slot}@npm:${name}@${source.version}` : `${name}@${source.version}`,
      recorded: aliased ? `npm:${name}@${source.version}` : source.version,
      source: { kind: 'registry', name, version: source.version, ...(aliased ? { alias: slot } : {}) },
    }
  }
  if (source.kind === 'git') {
    if (typeof source.url !== 'string' || source.url.length === 0) {
      return { ok: false, code: 'unsupported-source', message: 'a Git source must carry a repository URL' }
    }
    if (/[\u0000-\u0020\u007f]/.test(source.url)) {
      return { ok: false, code: 'unsupported-source', message: 'a Git URL must not carry whitespace or control characters' }
    }
    if (HTTP_USER_INFO.test(source.url)) {
      return { ok: false, code: 'unsupported-source', message: 'a Git URL must not carry credentials' }
    }
    const withoutGit = source.url.replace(/^git\+/, '')
    if (!CANONICAL_HTTPS_GIT.test(withoutGit)) {
      return { ok: false, code: 'unsupported-source', message: 'only a canonical HTTPS Git origin is portable (no query, fragment, trailing slash or credentials)' }
    }
    if (!GIT_COMMIT.test(source.commit ?? '')) {
      return { ok: false, code: 'unsupported-source', message: 'a Git source must be pinned to exactly one full 40-character commit' }
    }
    const hash = withoutGit.indexOf('#')
    if (hash !== -1 && withoutGit.slice(hash + 1) !== source.commit) {
      return { ok: false, code: 'unsupported-source', message: 'the Git URL fragment must be the pinned commit' }
    }
    const base = (hash === -1 ? withoutGit : withoutGit.slice(0, hash)).replace(/\/+$/, '')
    let subdirectory
    if (source.subdirectory !== undefined) {
      if (typeof source.subdirectory !== 'string' || !SAFE_SUBDIRECTORY.test(source.subdirectory)
        || /[&#?]/.test(source.subdirectory)
        || source.subdirectory.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
        return { ok: false, code: 'unsupported-source', message: 'a Git subdirectory must be a safe relative path' }
      }
      subdirectory = source.subdirectory
    }
    const pinned = `git+${base}#${source.commit.toLowerCase()}${subdirectory === undefined ? '' : `&path:${subdirectory}`}`
    const installSpec = slot === name ? pinned : `${slot}@${pinned}`
    return {
      ok: true, family: 'git', slot, name, version: plugin.version,
      installSpec, spec: installSpec, recorded: pinned,
      source: { kind: 'git', url: base, commit: source.commit.toLowerCase(), ...(subdirectory === undefined ? {} : { subdirectory }), ...(slot === name ? {} : { alias: slot }) },
    }
  }
  if (source.kind === 'tarball') {
    if (source.requiresContentVerification !== true) {
      return {
        ok: false, code: 'unsupported-source',
        message: 'a tarball source is portable only with explicit content verification; otherwise it is a mutable source',
      }
    }
    const isHttps = typeof source.url === 'string' && /^https:\/\//i.test(source.url) && !HTTP_USER_INFO.test(source.url)
    const isFile = typeof source.url === 'string' && /^file:\/[^?#]+$/.test(source.url) && !HTTP_USER_INFO.test(source.url)
    if (!isHttps && !isFile) {
      return { ok: false, code: 'unsupported-source', message: 'a tarball URL must be credential-free HTTPS (or an absolute file: artifact in an isolated transaction)' }
    }
    if (source.url.includes('?') || source.url.includes('#')) {
      return { ok: false, code: 'unsupported-source', message: 'a tarball URL must not carry a query or fragment' }
    }
    if (isHttps && !/\.(?:tgz|tar\.gz)$/i.test(source.url)) {
      return { ok: false, code: 'unsupported-source', message: 'an HTTPS tarball URL must end in .tgz or .tar.gz' }
    }
    return {
      ok: true, family: 'tarball', slot, name, version: plugin.version,
      installSpec: slot === name ? source.url : `${slot}@${source.url}`, spec: slot === name ? source.url : `${slot}@${source.url}`, recorded: source.url,
      source: { kind: 'tarball', url: source.url, requiresContentVerification: true },
    }
  }
  if (source.kind === 'local') {
    return { ok: false, code: 'local-mapping-missing', message: `${name} has a local source without a verified target mapping` }
  }
  return { ok: false, code: 'unsupported-source', message: `unsupported package source kind: ${String(source.kind)}` }
}

function findPlugin(inventory, slot, name) {
  const plugins = inventory.plugins ?? []
  return plugins.find((plugin) => (plugin.slot ?? plugin.name) === slot)
    ?? plugins.find((plugin) => plugin.name === name)
}

function findMapping(target, slot) {
  return target?.localMappings?.find((mapping) => (mapping.slot ?? mapping.name) === slot)
}

function findTargetInstalled(target, slot, name) {
  return target?.installed?.find((record) => (record.slot ?? record.name) === slot)
    ?? target?.installed?.find((record) => record.name === name)
}

function previousRecord(action, slot, name, inventory, target) {
  return findPlugin(inventory, slot, name) ?? findTargetInstalled(target, slot, name)
}

/**
 * Preflight one projected package action against trusted inventory and verified
 * target mappings. Read-only; fails closed when an exact identity is missing.
 */
export function verifyPackageAction(action, { inventory, target, expectedVersion }) {
  const slot = slotOf(action)
  const name = action.name ?? slot
  if (typeof slot !== 'string' || slot.length === 0 || typeof name !== 'string' || name.length === 0) {
    return { ok: false, code: 'invalid-request', message: 'a package action must name its slot and package' }
  }
  const installed = findPlugin(inventory, slot, name)
  const targetInstalled = findTargetInstalled(target, slot, name)
  const isBuiltIn = installed?.source?.kind === 'built-in'
    || targetInstalled?.origin === 'built-in'

  if (action.action === 'blocked') {
    return { ok: false, code: 'projection-blocked', message: `${action.reason ?? 'the projection blocked'} ${slot}` }
  }
  if (action.action === 'keep-local') {
    const mapping = findMapping(target, slot)
    if (mapping === undefined) {
      return { ok: false, code: 'local-mapping-missing', message: `${slot} has no verified local mapping on this device` }
    }
    if (mapping.name !== name || mapping.version !== action.version || mapping.contentFingerprint !== action.contentFingerprint) {
      return {
        ok: false, code: 'local-mapping-mismatch',
        message: `${slot} local mapping ${String(mapping.version)} does not match the portable ${String(action.version)} content`,
      }
    }
    const trustedInstalled = installed
    if (trustedInstalled === undefined) {
      return { ok: false, code: 'plan-mismatch', message: `${slot} has no trusted installed record for its local mapping` }
    }
    if (trustedInstalled.contentFingerprint === undefined || trustedInstalled.contentFingerprint !== mapping.contentFingerprint) {
      return { ok: false, code: 'local-mapping-mismatch', message: `${slot} installed content does not match the verified mapping` }
    }
    return { ok: true, action: 'keep-local', slot, name, family: 'local', version: mapping.version, fingerprint: mapping.contentFingerprint, mapping }
  }
  if (action.action === 'keep') {
    if (isBuiltIn) {
      if (installed?.version !== undefined && installed.version !== expectedVersion) {
        return { ok: false, code: 'built-in-mismatch', message: `${name} is built-in at ${installed.version}, not ${expectedVersion}` }
      }
      return { ok: true, action: 'keep', slot, name, family: 'built-in', version: installed?.version ?? expectedVersion }
    }
    const record = installed ?? targetInstalled
    if (record === undefined || record.version === null || record.version === undefined) {
      return { ok: false, code: 'plan-mismatch', message: `${slot} is not installed but the projection asked to keep it` }
    }
    if (record.version !== action.version) {
      return { ok: false, code: 'plan-mismatch', message: `${slot} is installed at ${record.version}, not the previewed ${action.version}` }
    }
    if (typeof action.contentFingerprint !== 'string' || record.contentFingerprint === undefined) {
      return { ok: false, code: 'missing-content-fingerprint', message: `${slot} has no exact content fingerprint on both sides` }
    }
    if (action.contentFingerprint !== record.contentFingerprint) {
      return { ok: false, code: 'plan-mismatch', message: `${slot} installed content moved since the preview` }
    }
    return {
      ok: true, action: 'keep', slot, name, family: sourceFamily(record.source) ?? 'registry',
      version: record.version, fingerprint: record.contentFingerprint,
    }
  }
  if (action.action === 'remove') {
    if (isBuiltIn) return { ok: false, code: 'built-in-mismatch', message: `${name} is built-in and cannot be removed` }
    if (target?.protectedPackages?.some?.((entry) => (entry.slot ?? entry) === slot)) {
      return { ok: false, code: 'protected-occupant', message: `${slot} is protected on this target` }
    }
    const record = installed ?? targetInstalled
    if (record === undefined || record.version === null || record.version === undefined) {
      return { ok: true, action: 'remove', slot, name, family: null, version: null, fingerprint: null, absent: true }
    }
    if (action.version !== undefined && record.version !== action.version) {
      return { ok: false, code: 'plan-mismatch', message: `${slot} is at ${record.version}, not the previewed ${action.version}` }
    }
    const fingerprint = action.contentFingerprint ?? record.contentFingerprint
    if (typeof fingerprint !== 'string' || record.contentFingerprint === undefined || fingerprint !== record.contentFingerprint) {
      return { ok: false, code: 'missing-content-fingerprint', message: `${slot} removal needs its exact installed fingerprint` }
    }
    return {
      ok: true, action: 'remove', slot, name, family: sourceFamily(record.source), version: record.version, fingerprint,
      previous: { slot, name: record.name, version: record.version, source: record.source, contentFingerprint: record.contentFingerprint },
    }
  }
  if (action.action !== 'install') {
    return { ok: false, code: 'invalid-request', message: `unsupported package action: ${String(action.action)}` }
  }
  if (target?.protectedPackages?.some?.((entry) => (entry.slot ?? entry) === slot)) {
    return { ok: false, code: 'protected-occupant', message: `${slot} is protected on this target and cannot be replaced` }
  }
  if (isBuiltIn) {
    return { ok: false, code: 'built-in-mismatch', message: `${name} is supplied by the installation and cannot be installed into the profile` }
  }
  const normalized = normalizeSource(action.source, { ...action, slot, name })
  if (normalized.ok === false) return normalized
  if (typeof action.contentFingerprint !== 'string' || !action.contentFingerprint.startsWith('sha256:')) {
    return { ok: false, code: 'missing-content-fingerprint', message: `${slot} install has no verified content fingerprint` }
  }
  if (action.version !== undefined && normalized.version !== action.version) {
    return { ok: false, code: 'version-mismatch', message: `${slot}@${String(action.version)} does not match ${String(normalized.version)}` }
  }
  const previous = previousRecord(action, slot, name, inventory, target)
  if (action.replacesVersion !== undefined && previous?.version !== action.replacesVersion) {
    return { ok: false, code: 'plan-mismatch', message: `${slot} was previewed replacing ${action.replacesVersion}, target is ${String(previous?.version)}` }
  }
  if (action.replacesFingerprint !== undefined && previous?.contentFingerprint !== action.replacesFingerprint) {
    return { ok: false, code: 'plan-mismatch', message: `${slot} target content moved since the preview` }
  }
  return {
    ...normalized, ok: true, action: 'install', fingerprint: action.contentFingerprint,
    previous: previous === undefined ? undefined : {
      slot: previous.slot ?? slot, name: previous.name,
      version: previous.version, source: previous.source, contentFingerprint: previous.contentFingerprint,
    },
  }
}

/** Validate the staged package against its slot, canonical name, exact version, bundle and fingerprint. */
export async function verifyStagedPackage(actionPlan, stagedDirectory, fingerprintPackage) {
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(stagedDirectory, 'package.json'), 'utf8'))
  } catch (error) {
    return { ok: false, code: 'not-bundle', message: `${actionPlan.slot} staged no readable package manifest: ${String(error.message ?? error)}` }
  }
  if (manifest?.name !== actionPlan.name) {
    return { ok: false, code: 'install-failed', message: `staged package is ${String(manifest?.name)}, not ${actionPlan.name}` }
  }
  if (manifest.version !== actionPlan.version) {
    return { ok: false, code: 'verify-failed', message: `${actionPlan.slot} staged ${String(manifest.version)}, not ${actionPlan.version}` }
  }
  if (manifest.dsh?.bundle === undefined) {
    return { ok: false, code: 'not-bundle', message: `${actionPlan.slot} declares no bundle and cannot be activated` }
  }
  if (actionPlan.family === 'git' && typeof manifest.gitHead === 'string'
    && manifest.gitHead.toLowerCase() !== actionPlan.source.commit.toLowerCase()) {
    return { ok: false, code: 'verify-failed', message: `${actionPlan.slot} was installed from ${manifest.gitHead}, not ${actionPlan.source.commit}` }
  }
  const fingerprint = await fingerprintPackage(stagedDirectory)
  if (fingerprint !== actionPlan.fingerprint) {
    return { ok: false, code: 'staged-content-mismatch', message: `${actionPlan.slot} staged content ${fingerprint} does not match the portable ${actionPlan.fingerprint}` }
  }
  return { ok: true, version: manifest.version, fingerprint }
}
