// Thin production adapter from real Cordis Host facts/services to the M5 port.
// Version and protocol are supplied by M7 from the validated Desktop bootstrap;
// this adapter validates them but never invents or spoofs a release identity.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { isPackageName } from '../snapshot/policy.mjs'
import { PINNED_RELEASE } from './constants.mjs'
import { stagedPackageFingerprint } from './fingerprint.mjs'
import { profileOverlayIds, profileRowDeclarations } from './profile-rows.mjs'
import { isPlainObject, optionalLstat, writeFileAtomic } from './util.mjs'

const execFileAsync = promisify(execFile)
const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export class HostAdapterError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'HostAdapterError'
    this.code = code
  }
}

function packageName(moduleName) {
  if (typeof moduleName !== 'string' || moduleName.length === 0) return undefined
  if (moduleName.startsWith('@')) {
    const parts = moduleName.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined
  }
    const first = moduleName.split('/')[0]
  return first.length > 0 ? first : undefined
}

function exactVersion(value) {
  return typeof value === 'string' && EXACT_VERSION.test(value) ? value : undefined
}

/** Parse a trusted profile dependency spec into an M4 source descriptor, without guessing. */
export function sourceFromDependencySpec(rawSpec, name, { requiresContentVerification = false } = {}) {
  if (typeof rawSpec !== 'string' || textEmpty(rawSpec)) return null
  if (rawSpec !== rawSpec.trim() || /[\u0000-\u0020\u007f]/.test(rawSpec)) return null
  // rc.5 tags bundle sources with the installed dependency slot.
  let spec = rawSpec
  const tagged = /^(@[A-Za-z0-9._~-]+\/[A-Za-z0-9._~-]+|[A-Za-z0-9._~-]+)@((?:git\+)?https:\/\/.*)$/.exec(rawSpec)
  if (tagged !== null) {
    if (typeof name !== 'string' || tagged[1] !== name) return null
    spec = tagged[2]
  }
  if (/^git\+/.test(spec) || /^https:\/\/[^/?#]+\/[^/?#]+\.git(?:#.*)?$/.test(spec)) {
    const hash = spec.indexOf('#')
    const parameters = hash === -1 ? [] : spec.slice(hash + 1).split('&')
    const commits = parameters.filter((part) => !part.startsWith('path:'))
    const paths = parameters.filter((part) => part.startsWith('path:'))
    if (paths.length > 1 || commits.length !== 1 || !/^[0-9a-f]{40}$/i.test(commits[0])) return null
    const subdirectory = paths[0]?.slice('path:'.length).replace(/^\/+|\/+$/g, '')
    if (subdirectory !== undefined && (subdirectory === '' || !/^(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/.test(subdirectory)
      || subdirectory.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'))) return null
    const url = spec.slice(spec.startsWith('git+') ? 4 : 0, hash === -1 ? undefined : hash)
    if (!/^https:\/\//i.test(url) || /[\u0000-\u0020\u007f?#]/.test(url) || /^https:\/\/[^/]*@/i.test(url)) return null
    let parsed
    try { parsed = new URL(url) } catch { return null }
    if (parsed.hostname.length === 0) return null
    const path = parsed.pathname.replace(/^\/+/, '')
    if (path.length === 0 || /\/$/.test(parsed.pathname)) return null
    const segments = path.split('/')
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
    return {
      kind: 'git', url, commit: commits[0].toLowerCase(),
      ...(tagged === null ? {} : { alias: tagged[1] }),
      ...(subdirectory === undefined ? {} : { subdirectory }),
    }
  }
  if (spec.startsWith('https://')) {
    if ((tagged !== null && !isPackageName(name)) || !/^https:\/\/[^/?#@\\]+\/[^?#\\]+$/.test(spec)) return null
    let parsed
    try { parsed = new URL(spec) } catch { return null }
    if (!/\.(?:tgz|tar\.gz)$/i.test(parsed.pathname)) return null
    return { kind: 'tarball', url: spec, requiresContentVerification: true, ...(tagged === null ? {} : { alias: name }) }
  }
  if (/^(?:link|file):.*\.(?:tgz|tar\.gz)(?:#.*)?$/i.test(spec)) {
    return { kind: 'tarball', url: spec, requiresContentVerification: true }
  }
  if (/^(?:link|file):/.test(spec)) return { kind: 'local' }
  const npmAlias = /^(?:@[^@/]+\/[^@]+|[^@]+)@npm:(@[^@/]+\/[^@]+|[^@]+)@([0-9A-Za-z.-]+)$/.exec(spec)
  if (npmAlias !== null && exactVersion(npmAlias[2]) !== undefined) {
    return { kind: 'registry', name: npmAlias[1], version: npmAlias[2], alias: name }
  }
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.lastIndexOf('@')
  if (at > 0) {
    const version = spec.slice(at + 1)
    const packageNameFromSpec = spec.slice(0, at)
    if (exactVersion(version) !== undefined && (packageNameFromSpec === name || packageNameFromSpec.length > 0)) {
      return { kind: 'registry', name: packageNameFromSpec, version, ...(packageNameFromSpec === name ? {} : { alias: packageNameFromSpec }) }
    }
  }
  return null
}

function textEmpty(value) {
  return value.trim().length === 0
}

async function readManifest(profileDir) {
  try {
    const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
    return isPlainObject(manifest) ? manifest : undefined
  } catch {
    return undefined
  }
}

async function installedVersion(profileDir, name) {
  try {
    const manifest = JSON.parse(await readFile(join(profileDir, 'node_modules', name, 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

/**
 * Assemble the trusted inventory and live Host port from actual rc.4/rc.5
 * services. Required injected facts: exact `dshVersion` (validated by the host
 * bootstrap), `hostProtocolVersion` (descriptor), `hmr`, `roots`, and the
 * Desktop `profileContext`; required services: `pluginManager`, `configEditor`,
 * and either `pluginInventory` or `inventoryEntries`.
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function loaderOrder(entries) {
  const root = entries.find((entry) => entry.id === 'include')?.subtree?.root
  if (!Array.isArray(root?.data)) return null
  const order = []
  const visit = (group) => {
    for (const options of group.data) {
      const entry = group.tree.store[options.id]
      if (entry?.parent !== group) continue
      order.push(entry.id)
      if (entry.subgroup?.tree === group.tree) visit(entry.subgroup)
    }
  }
  visit(root)
  return order
}

function profilePatchPort(profile, hmr) {
  const path = join(profile.dir, 'cordis.patch.yml')
  if (profile.patchPath !== path || !isAbsolute(profile.installAnchor ?? '') || !isAbsolute(profile.home ?? '')
    || typeof hmr?.runExclusive !== 'function' || typeof hmr.reconcileProfile !== 'function') return undefined
  let atomicWrite
  try {
    atomicWrite = createRequire(profile.installAnchor).resolve('@deepseek-ai/dsh-atomic-write')
  } catch { return undefined }
  async function readPatch(filename) {
    const info = await optionalLstat(filename)
    if (info === undefined) return { text: null, mode: null }
    if (!info.isFile()) throw new Error('the Profile patch is not a regular file')
    return { text: await readFile(filename, 'utf8'), mode: info.mode & 0o777 }
  }
  async function read() {
    const image = await readPatch(path)
    const home = await readPatch(join(profile.home, 'cordis.patch.yml'))
    const overlays = profile.overlays ?? []
    const overlayDigest = createHash('sha256').update(JSON.stringify([home.text, overlays])).digest('hex')
    return { text: image.text, image: { ...image, overlayDigest }, higherIds: profileOverlayIds(home.text, overlays) }
  }
  async function replace(expected, next, requiredIds = []) {
    const { withFileLock } = await import(pathToFileURL(atomicWrite).href)
    return hmr.runExclusive(() => withFileLock(join(profile.dir, 'package.json'), async () => {
      const { image } = await read()
      if (image.text !== expected.text || image.mode !== expected.mode || image.overlayDigest !== expected.overlayDigest) {
        throw new HostAdapterError('profile-patch-changed', 'the saved Profile or a higher-priority overlay changed after approval')
      }
      if (next.text === null) await rm(path, { force: true })
      else await writeFileAtomic(path, next.text, { mode: next.mode })
      const result = await hmr.reconcileProfile(requiredIds)
      const saved = (await read()).image
      if (saved.text !== next.text || saved.mode !== next.mode || saved.overlayDigest !== next.overlayDigest) {
        throw new HostAdapterError('profile-patch-changed', 'the running Host did not preserve the approved Profile image')
      }
      return { restartReason: result?.restartReason ?? result?.pending?.[0]?.reason }
    }))
  }
  return { read, replace }
}

export function createDesktopHostAdapter(options = {}) {
  const { services, profileContext, roots, dshVersion, hostProtocolVersion, hmr, bootId } = options
  const fingerprintPackage = options.fingerprintPackage ?? stagedPackageFingerprint
  if (!isPlainObject(services)) throw new HostAdapterError('invalid-facts', 'services must be an object')
  if (!isPlainObject(profileContext) || typeof profileContext.dir !== 'string') {
    throw new HostAdapterError('invalid-facts', 'the Host profileContext with its profile directory is required')
  }
  if (exactVersion(dshVersion) === undefined) {
    throw new HostAdapterError('invalid-facts', 'dshVersion must be the exact validated runtime version')
  }
  if (hostProtocolVersion !== PINNED_RELEASE.hostProtocolVersion) {
    throw new HostAdapterError('invalid-facts', `hostProtocolVersion must be the validated ${String(PINNED_RELEASE.hostProtocolVersion)}`)
  }
  if (typeof hmr !== 'boolean' && typeof hmr !== 'function') {
    throw new HostAdapterError('invalid-facts', 'hmr must be a validated boolean fact or a live service lookup')
  }
  if (typeof bootId !== 'string' || bootId.length === 0) {
    throw new HostAdapterError('invalid-facts', 'the validated Host bootId is required for restart proof')
  }
  if (!isPlainObject(roots) || typeof roots['dsh-home'] !== 'string' || typeof roots['agents-home'] !== 'string') {
    throw new HostAdapterError('invalid-facts', 'roots must supply the Desktop dsh-home and agents-home paths')
  }
  if (!isPlainObject(services.pluginManager) || typeof services.pluginManager.installBundle !== 'function') {
    throw new HostAdapterError('missing-service', 'the running Host must expose pluginManager.installBundle')
  }
  if (!isPlainObject(services.configEditor) || typeof services.configEditor.edit !== 'function') {
    throw new HostAdapterError('missing-service', 'the running Host must expose configEditor.edit')
  }
  if (services.pluginInventory === undefined && !Array.isArray(options.inventoryEntries)) {
    throw new HostAdapterError('missing-service', 'pluginInventory or inventoryEntries is required for trusted Loader order')
  }
  if (!isPlainObject(services.pluginPackages) || typeof services.pluginPackages.packageOf !== 'function') {
    throw new HostAdapterError('missing-service', 'pluginPackages.packageOf is required to prove the actual loaded origin')
  }
  const exclusions = options.excludePackages ?? [/dshsync/i]
  const excluded = (name) => exclusions.some((pattern) => (pattern instanceof RegExp ? pattern.test(name) : pattern === name))
  const readHmr = typeof hmr === 'function'
    ? hmr
    : () => hmr ? services.configEditor.ownerContext?.get?.('hmr') : undefined
  const hmrAvailable = () => typeof hmr === 'boolean' ? hmr : typeof readHmr()?.runExclusive === 'function'

  async function readEntries() {
    if (Array.isArray(options.inventoryEntries)) return options.inventoryEntries
    const snapshot = await services.pluginInventory.list()
    const entries = Array.isArray(snapshot) ? snapshot : snapshot?.entries
    if (!Array.isArray(entries)) throw new HostAdapterError('inventory-invalid', 'pluginInventory returned no entries array')
    return entries
  }

  const moduleObservations = new Map()
  const moduleSerials = new WeakMap()
  let moduleSerial = 0

  function activationToken(namespace, location) {
    if (namespace === null || typeof namespace !== 'object') return undefined
    if (!moduleSerials.has(namespace)) moduleSerials.set(namespace, ++moduleSerial)
    return `${String(moduleSerials.get(namespace))}:${String(location)}`
  }

  function namespaceUrl(loader, namespace) {
    if (namespace === undefined || namespace === null || typeof namespace !== 'object') return undefined
    const cache = loader?.internal?.loadCache
    if (cache === undefined || cache === null || typeof cache.keys !== 'function') return undefined
    for (const url of cache.keys()) {
      const job = cache.get(url)
      try {
        const candidate = typeof job?.module?.getNamespace === 'function' ? job.module.getNamespace() : job?.namespace
        if (candidate === namespace) return typeof url === 'string' ? url : undefined
      } catch { /* an unfinished job has no namespace */ }
    }
    return undefined
  }

  async function urlInsidePackage(url, packageDir) {
    if (typeof url !== 'string' || typeof packageDir !== 'string') return false
    let pathname
    try { pathname = await realpath(fileURLToPath(url)) } catch { return false }
    const directory = packageDir.endsWith('/') ? packageDir.slice(0, -1) : packageDir
    return pathname === directory || pathname.startsWith(`${directory}/`)
  }

  async function provesProfileSlot(slot, plugin, entry, loaderEntry) {
    if (!plugin?.source || plugin.source.kind === 'local' || !plugin.contentFingerprint) return false
    const baseUrl = loaderEntry?.parent?.tree?.ctx?.baseUrl
    if (typeof baseUrl !== 'string') return false
    const resolved = services.pluginPackages.packageOf(entry.moduleName, baseUrl)
    if (resolved?.name !== plugin.name || resolved.version !== plugin.version || typeof resolved.dir !== 'string') return false
    try {
      const installed = await realpath(join(profileContext.dir, 'node_modules', slot))
      if (await realpath(resolved.dir) !== installed) return false
      if (entry.enabled === true && entry.fiberPhase === 'active') {
        return await urlInsidePackage(namespaceUrl(services.loader, loaderEntry.moduleNamespace), installed)
      }
      return true
    } catch { return false }
  }

  async function canonicalName(slot) {
    try {
      const manifest = JSON.parse(await readFile(join(profileContext.dir, 'node_modules', slot, 'package.json'), 'utf8'))
      return typeof manifest.name === 'string' && manifest.name.length > 0 ? manifest.name : slot
    } catch { return slot }
  }

  async function readInventory() {
    const manifest = await readManifest(profileContext.dir)
    const dependencies = isPlainObject(manifest?.dependencies) ? manifest.dependencies : {}
    const bundleOrder = (Array.isArray(manifest?.dsh?.profile?.bundles) ? [...manifest.dsh.profile.bundles] : [])
      .filter((name) => typeof name === 'string' && !excluded(name))
    // A dependency installed under an alias is still addressed by its profile key;
    // its Loader module name may be the aliased package. Map only what the specs prove.
    const dependencyByModule = new Map()
    for (const [dependency, spec] of Object.entries(dependencies)) {
      dependencyByModule.set(dependency, dependency)
      if (typeof spec === 'string') {
        const alias = /^npm:([^@]+)@[^@]+$/.exec(spec) ?? /^npm:(@[^@/]+\/[^@]+)@[^@]+$/.exec(spec)
        if (alias !== null) dependencyByModule.set(alias[1], dependency)
      }
    }
    const resolveDependency = (moduleName) => {
      const pkg = packageName(moduleName)
      if (pkg === undefined) return undefined
      const resolved = dependencyByModule.get(pkg)
      return resolved !== undefined && Object.hasOwn(dependencies, resolved) ? resolved : undefined
    }
    const entries = await readEntries()
    const listPlugins = await services.pluginManager.listPlugins()
    const bundles = await services.pluginManager.listBundles()
    const rowByEntry = new Map()
    for (const row of listPlugins ?? []) {
      if (typeof row?.entryId === 'string' && typeof row?.patchId === 'string') rowByEntry.set(row.entryId, row)
    }
    const bundleByName = new Map()
    for (const bundle of bundles ?? []) if (typeof bundle?.name === 'string') bundleByName.set(bundle.name, bundle)
    const builtInNames = new Set()
    for (const bundle of bundles ?? []) {
      if (bundle?.availability === 'installation') builtInNames.add(bundle.name)
    }
    // Correlate bundle contributions through BundleInfo.rows[].entryId and the
    // actual Loader fiber; a bundle whose layer failed never reads as loaded.
    const entryById = new Map()
    for (const entry of entries) if (typeof entry?.entryId === 'string') entryById.set(entry.entryId, entry)
    const bundleByEntry = new Map()
    const ambiguousBundleEntries = new Set()
    for (const [slot, record] of bundleByName) {
      for (const row of record.rows ?? []) {
        if (typeof row?.entryId !== 'string') continue
        if (bundleByEntry.has(row.entryId)) ambiguousBundleEntries.add(row.entryId)
        bundleByEntry.set(row.entryId, { slot, row })
      }
    }
    const loaderEntries = typeof services.loader?.entries === 'function' ? [...services.loader.entries()] : []
    const loaderById = new Map(loaderEntries.map((entry) => [entry.id, entry]))
    const profilePatchPath = join(profileContext.dir, 'cordis.patch.yml')
    const patchInfo = profileContext.patchPath === profilePatchPath ? await optionalLstat(profilePatchPath) : undefined
    const declarations = patchInfo?.isFile() === true ? profileRowDeclarations(await readFile(profilePatchPath, 'utf8')) : new Map()
    const plugins = []
    for (const [slot, record] of bundleByName) {
      if (excluded(slot)) continue
      if (record.installed !== true && record.availability !== 'installation') continue
      const builtIn = builtInNames.has(slot)
      const name = builtIn ? slot : await canonicalName(slot)
      const version = record.version ?? await installedVersion(profileContext.dir, slot)
      let contentFingerprint
      if (!builtIn) {
        try { contentFingerprint = await fingerprintPackage(await realpath(join(profileContext.dir, 'node_modules', slot))) } catch { contentFingerprint = undefined }
      }
      const declaredRows = new Map((record.rows ?? []).map((row) => [row.entryId, row]))
      const entriesForBundle = (record.rows ?? []).map((row) => entryById.get(row.entryId))
      const completeRows = (record.rows ?? []).length > 0 && entriesForBundle.every((entry) => entry !== undefined)
      const requiredEntries = entriesForBundle.filter((entry) => entry !== undefined && entry.enabled === true)
      const active = completeRows && requiredEntries.length > 0 && requiredEntries.every((entry) => entry.fiberPhase === 'active')
      const enabled = record.enabled === true && active
      let loaded
      let loadedGeneration
      const activationRows = []
      let loadedEvidenceComplete = completeRows && requiredEntries.length > 0 && !builtIn
      let loadedEvidence = builtIn ? 'built-in' : 'complete'
      if (!builtIn) {
        let installedDir
        try { installedDir = await realpath(join(profileContext.dir, 'node_modules', slot)) } catch { installedDir = undefined }
        if (installedDir === undefined) loadedEvidenceComplete = false
        for (const entry of requiredEntries) {
          const loaderEntry = loaderById.get(entry.entryId)
          const baseUrl = loaderEntry?.parent?.tree?.ctx?.baseUrl
          const namespace = loaderEntry?.moduleNamespace
          const namespaceLocation = namespaceUrl(services.loader, namespace)
          if (loaderEntry === undefined) { loadedEvidence = 'no-loader-entry'; loadedEvidenceComplete = false; continue }
          if (typeof baseUrl !== 'string' || baseUrl.length === 0) { loadedEvidence = 'no-base-url'; loadedEvidenceComplete = false; continue }
          if (namespace === undefined || namespace === null) { loadedEvidence = 'no-module-namespace'; loadedEvidenceComplete = false; continue }
          if (namespaceLocation === undefined) { loadedEvidence = 'namespace-not-in-load-cache'; loadedEvidenceComplete = false; continue }
          const candidate = services.pluginPackages.packageOf(loaderEntry.options?.name ?? entry.moduleName, baseUrl)
          if (candidate === undefined || typeof candidate.name !== 'string' || typeof candidate.version !== 'string'
            || typeof candidate.dir !== 'string') {
            loadedEvidence = 'package-unresolved'; loadedEvidenceComplete = false
            continue
          }
          let candidateDir
          try { candidateDir = await realpath(candidate.dir) } catch { candidateDir = undefined }
          if (candidateDir === undefined || installedDir === undefined) { loadedEvidence = 'package-dir-mismatch'; loadedEvidenceComplete = false; continue }
          if (!(await urlInsidePackage(namespaceLocation, candidateDir))) { loadedEvidence = 'namespace-url-outside-package'; loadedEvidenceComplete = false; continue }
          const declaredModule = declaredRows.get(entry.entryId)?.moduleName
          const delegated = candidateDir !== installedDir
          if (delegated && (ambiguousBundleEntries.has(entry.entryId)
            || candidate.name === name || candidate.name !== packageName(declaredModule)
            || declaredModule !== entry.moduleName || declaredModule !== loaderEntry.options?.name)) {
            loadedEvidence = 'package-dir-mismatch'; loadedEvidenceComplete = false; continue
          }
          if (!delegated && candidate.name !== name) { loadedEvidence = 'package-name-mismatch'; loadedEvidenceComplete = false; continue }
          const bundleVersion = delegated ? await installedVersion(profileContext.dir, slot) : candidate.version
          if (bundleVersion === undefined || (record.version !== undefined && bundleVersion !== record.version)) {
            loadedEvidence = 'package-version-mismatch'; loadedEvidenceComplete = false; continue
          }
          const observationKey = `${slot}\u0000${entry.entryId}`
          const previous = moduleObservations.get(observationKey)
          const generationAdvanced = previous === undefined || previous.namespace !== namespace
          if (previous !== undefined && (previous.namespaceVersion !== candidate.version || previous.bundleVersion !== bundleVersion) && !generationAdvanced) {
            // Resolver publication moved the package while the imported module
            // namespace stayed the same: the running module is the older one.
            loadedEvidenceComplete = false
            loadedEvidence = 'stale-module-namespace'
            continue
          }
          const token = activationToken(namespace, namespaceLocation)
          if (token === undefined) { loadedEvidence = 'namespace-token-unavailable'; loadedEvidenceComplete = false; continue }
          activationRows.push({ entryId: entry.entryId, token, version: bundleVersion })
          moduleObservations.set(observationKey, { namespace, namespaceVersion: candidate.version, bundleVersion })
          loaded = loaded ?? { name, version: bundleVersion }
          if (previous !== undefined && generationAdvanced) loadedGeneration = 'advanced'
        }
      }
      const loadedOriginVerified = loadedEvidenceComplete && loaded !== undefined && loadedGeneration !== 'stale'
      const loadedVersion = loadedOriginVerified ? loaded?.version : undefined
      const firstEntryId = (record.rows ?? []).find((row) => typeof row?.entryId === 'string')?.entryId
      const rowInfo = firstEntryId === undefined ? undefined : rowByEntry.get(firstEntryId)
      const firstDeclaredModule = declaredRows.get(firstEntryId)?.moduleName
      const rowName = firstDeclaredModule === entryById.get(firstEntryId)?.moduleName
        && resolveDependency(firstDeclaredModule) !== slot
        && !ambiguousBundleEntries.has(firstEntryId) ? packageName(firstDeclaredModule) : undefined
      plugins.push({
        slot, name, version: loadedVersion ?? version ?? null,
        loadedVersion,
        loadedPackageName: loadedOriginVerified ? loaded?.name : undefined,
        loadedOriginVerified,
        loadedEvidence,
        ...(activationRows.length === 0 ? {} : { activationRows }),
        ...(loadedGeneration === undefined ? {} : { loadedGeneration }),
        source: builtIn ? { kind: 'built-in' } : sourceFromDependencySpec(record.source, slot),
        enabled, active, fiberPhase: active ? 'active' : entriesForBundle.find((entry) => entry?.fiberPhase)?.fiberPhase ?? null,
        ...(record.error === undefined ? {} : { error: record.error?.code ?? 'bundle-error' }),
        entryId: entriesForBundle[0]?.entryId,
        patchId: rowInfo?.patchId,
        ...(rowName === undefined || rowName === name ? {} : { rowName }),
        contentFingerprint,
      })
    }
    for (const [slot, spec] of Object.entries(dependencies)) {
      if (excluded(slot) || plugins.some((plugin) => plugin.slot === slot) || builtInNames.has(slot)) continue
      let installed
      try { installed = JSON.parse(await readFile(join(profileContext.dir, 'node_modules', slot, 'package.json'), 'utf8')) } catch { installed = undefined }
      let contentFingerprint
      if (installed !== undefined) {
        try { contentFingerprint = await fingerprintPackage(await realpath(join(profileContext.dir, 'node_modules', slot))) } catch { contentFingerprint = undefined }
      }
      plugins.push({
        slot, name: installed?.name ?? slot, version: installed?.version ?? null,
        source: installed === undefined ? null : sourceFromDependencySpec(spec, slot),
        enabled: false, active: false, fiberPhase: null,
        entryId: undefined, patchId: undefined, contentFingerprint,
      })
    }
    const rawDisabledByPatchId = new Map()
    const rawDisabledByEntryId = new Map()
    for (const entry of loaderEntries) {
      if (typeof entry?.id !== 'string' || entry.options?.disabled === undefined) continue
      if (typeof entry.options.disabled !== 'boolean') rawDisabledByEntryId.set(entry.id, entry.options.disabled)
    }
    for (const entry of (typeof services.configEditor.entries === 'function' ? services.configEditor.entries() : [])) {
      const id = entry?.options?.id
      if (typeof id === 'string' && entry.options?.disabled !== undefined && typeof entry.options.disabled !== 'boolean') {
        rawDisabledByPatchId.set(id, entry.options.disabled)
      }
    }
    const effectiveConfigs = new Map()
    for (const entry of (typeof services.configEditor.entries === 'function' ? services.configEditor.entries() : [])) {
      const id = entry?.options?.id
      if (typeof id !== 'string') continue
      effectiveConfigs.set(id, isPlainObject(entry.options.config) ? clone(entry.options.config) : {})
    }
    const rows = []
    const rowOmissions = []
    const installationEntryIds = []
    for (const entry of entries) {
      if (typeof entry?.entryId !== 'string') continue
      const row = rowByEntry.get(entry.entryId)
      const contribution = bundleByEntry.get(entry.entryId)
      const moduleName = entry.moduleName
      if (contribution && builtInNames.has(contribution.slot) && !ambiguousBundleEntries.has(entry.entryId)
        && typeof moduleName === 'string' && contribution.row.moduleName === moduleName) {
        installationEntryIds.push(entry.entryId)
        continue
      }
      const profileOwned = contribution === undefined && row?.patchId !== undefined
        && row.readOnlyReason === undefined && declarations.get(row.patchId) === moduleName
        && loaderById.get(entry.entryId)?.options?.name === moduleName
      const slot = contribution?.slot ?? (profileOwned ? resolveDependency(moduleName) : undefined)
      if (slot === undefined || excluded(slot) || builtInNames.has(slot)) continue
      const plugin = plugins.find((record) => record.slot === slot)
      if (profileOwned && !(await provesProfileSlot(slot, plugin, entry, loaderById.get(entry.entryId)))) {
        rowOmissions.push({ entryId: entry.entryId, slot, name: plugin?.name ?? slot, reason: 'row-slot-ambiguous' })
        continue
      }
      const declaredModule = contribution?.row.moduleName
      const rowModule = declaredModule === moduleName && resolveDependency(declaredModule) !== slot
        ? packageName(declaredModule) : undefined
      const name = rowModule ?? plugin?.name ?? await canonicalName(slot)
      if (row?.patchId === undefined || ambiguousBundleEntries.has(entry.entryId)) {
        rowOmissions.push({ entryId: entry.entryId, slot, name, reason: row?.patchId === undefined ? 'row-id-unresolved' : 'row-slot-ambiguous' })
        continue
      }
      const bundleEnabled = profileOwned || bundleByName.get(slot)?.enabled === true
      const disabled = !(entry.enabled === true && bundleEnabled && entry.fiberPhase === 'active')
      const rawDisabled = rawDisabledByPatchId.get(row.patchId) ?? rawDisabledByEntryId.get(entry.entryId)
      rows.push({
        id: row.patchId, entryId: entry.entryId, slot, name, managed: true,
        origin: profileOwned ? 'profile' : 'bundle', moduleName,
        ...(row.readOnlyReason === undefined ? {} : { protected: true }),
        disabled,
        ...(effectiveConfigs.has(row.patchId) ? { config: clone(effectiveConfigs.get(row.patchId)) } : {}),
        ...(rawDisabled === undefined ? {} : { disabledRaw: rawDisabled }),
      })
    }
    const composedEntries = loaderOrder(loaderEntries)
    const byEntry = new Map(rows.map((row) => [row.entryId, row]))
    const arranged = (composedEntries ?? entries.map((entry) => entry?.entryId))
      .map((entryId) => byEntry.get(entryId)).filter((row) => row !== undefined)
    return {
      dshVersion,
      plugins,
      bundleOrder,
      rowOrder: arranged.filter((row) => row.disabled === false).map((row) => row.id),
      rowSequence: arranged.map((row) => row.id),
      ...(composedEntries === null ? {} : { profileRowIds: composedEntries.map((id) => loaderById.get(id)?.options?.id).filter((id) => typeof id === 'string') }),
      rows,
      rowOmissions,
      installationEntryIds,
    }
  }

  async function pluginConfigs(inventory) {
    const entries = services.configEditor.entries()
    const { rows, installationEntryIds } = inventory ?? await readInventory()
    const ownership = new Map((rows ?? []).map(row => [row.id, row]))
    const installationEntries = new Set(installationEntryIds)
    const manifest = await readManifest(profileContext.dir)
    const dependencies = isPlainObject(manifest?.dependencies) ? Object.keys(manifest.dependencies) : []
    const configs = []
    for (const entry of entries) {
      if (installationEntries.has(entry?.id)) continue
      const id = entry?.options?.id
      const moduleName = packageName(entry?.options?.name)
      if (typeof id !== 'string' || moduleName === undefined) continue
      const owner = ownership.get(id)
      const slot = owner?.slot ?? dependencies.find((dependency) => dependency === moduleName)
        ?? dependencies.find((dependency) => new RegExp(`^npm:${escapeRegExp(moduleName)}@`).test(manifest.dependencies[dependency]))
        ?? moduleName
      if (excluded(slot)) continue
      const name = owner?.name === moduleName ? moduleName : await canonicalName(slot)
      const config = isPlainObject(entry.options.config) ? clone(entry.options.config) : {}
      configs.push({
        id, slot, name, config,
        ...(entry.options.disabled === undefined ? {} : { disabled: entry.options.disabled }),
        ...(typeof entry.options.disabled === 'boolean' ? {} : { disabledRaw: entry.options.disabled }),
      })
    }
    return configs
  }

  const host = {
    inventory: readInventory,
    get hmr() { return hmrAvailable() },
    ...(bootId === undefined ? {} : { bootId }),
    pluginManager: services.pluginManager,
    configEditor: services.configEditor,
    get profilePatch() { return profilePatchPort(profileContext, readHmr()) },
  }

  const hostCwd = typeof options.hostCwd === 'string' && isAbsolute(options.hostCwd) ? options.hostCwd
    : isAbsolute(process.cwd()) ? process.cwd() : undefined
  const hostHome = typeof options.hostHome === 'string' && isAbsolute(options.hostHome) ? options.hostHome
    : typeof process.env.HOME === 'string' && isAbsolute(process.env.HOME) ? process.env.HOME : undefined
  const facts = {
    dshVersion, hostProtocolVersion,
    get hmr() { return hmrAvailable() },
    ...(bootId === undefined ? {} : { bootId }),
    ...(hostCwd === undefined ? {} : { hostCwd }),
    ...(hostHome === undefined ? {} : { hostHome }),
    profileDir: profileContext.dir,
    roots: { 'dsh-home': roots['dsh-home'], 'agents-home': roots['agents-home'] },
  }

  function transactionOptions({ stageRoot, runner, timeoutMs, release } = {}) {
    if (typeof stageRoot !== 'string' || stageRoot.length === 0) {
      throw new HostAdapterError('missing-facts', 'a writable stageRoot is required for exact package staging')
    }
    const packageManager = profileContext.packageManager
    const pnpmPath = packageManager?.command
    if (typeof pnpmPath !== 'string' || pnpmPath.length === 0) {
      throw new HostAdapterError('missing-facts', 'profileContext.packageManager does not name the bundled pnpm command')
    }
    return {
      profileDir: profileContext.dir,
      roots: { 'dsh-home': roots['dsh-home'], 'agents-home': roots['agents-home'] },
      release: {
        expected: release ?? PINNED_RELEASE,
        pnpmPath,
        cliPath: '',
        descriptorPath: '',
      },
      stageRoot, timeoutMs,
      ...(bootId === undefined ? {} : { bootId }),
      runner: runner ?? createProfileRunner(packageManager),
      readInventory, host,
      fingerprintPackage,
    }
  }

  return {
    dshVersion,
    hostProtocolVersion,
    get hmr() { return hmrAvailable() },
    facts,
    readInventory,
    pluginConfigs,
    host,
    fingerprintPackage,
    transactionOptions,
  }
}

/** Assemble from a live Cordis context; facts must come from validated bootstrap values. */
export function hostAdapterFromContext({ ctx, dshVersion, hostProtocolVersion, roots, agentsHome, hmr, bootId, ...rest }) {
  if (!isPlainObject(ctx)) throw new HostAdapterError('invalid-facts', 'ctx is required')
  const get = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : ctx[key])
  return createDesktopHostAdapter({
    ...rest,
    services: {
      pluginManager: get('pluginManager'), configEditor: get('configEditor'), pluginInventory: get('pluginInventory'),
      loader: get('loader'), pluginPackages: get('pluginPackages'),
    },
    profileContext: get('profileContext'),
    roots: roots ?? { 'dsh-home': get('profileContext')?.home, 'agents-home': agentsHome },
    dshVersion, hostProtocolVersion, hmr, bootId,
  })
}

/** A no-shell runner over the Host's bundled package manager facts. */
export function createProfileRunner(packageManager, { maxBuffer = 16 * 1024 * 1024 } = {}) {
  if (!isPlainObject(packageManager) || typeof packageManager.command !== 'string') {
    throw new HostAdapterError('missing-facts', 'a bundled package-manager command is required')
  }
  return {
    async run({ command, args = [], cwd, env = {}, timeoutMs }) {
      if (command !== packageManager.command) {
        throw new HostAdapterError('package-manager-mismatch', `the staged run must use ${packageManager.command}, not ${String(command)}`)
      }
      const environment = { ...process.env }
      for (const key of Object.keys(environment)) {
        if (key.startsWith('DSH_') || key.startsWith('ELECTRON_')) delete environment[key]
      }
      Object.assign(environment, packageManager.env ?? {}, env)
      try {
        const result = await execFileAsync(command, [...(packageManager.args ?? []), ...args], {
          cwd, env: environment, timeout: timeoutMs, maxBuffer,
        })
        return { exitCode: 0, stdout: result.stdout, stderr: result.stderr }
      } catch (error) {
        if (typeof error.code === 'number' || typeof error.code === 'string') {
          return { exitCode: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? String(error.message ?? error) }
        }
        throw error
      }
    },
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}
