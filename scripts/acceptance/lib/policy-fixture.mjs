import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { findRuntimeRow, effectiveRowValue } from './asar.mjs'

/** Import the shipped M4 snapshot module from a path (worktree now, merged package later). */
export async function loadSnapshotModule(modulePath) {
  if (!existsSync(modulePath)) throw new Error(`snapshot module not found: ${modulePath}`)
  return import(pathToFileURL(modulePath).href)
}

/**
 * Assert one real managed leaf is portable in the shipped policy and that the
 * capture collector actually returns it with the value (this is the same
 * collector captureSnapshot uses; no fixture adapter).
 */
export function assertPortableLeaf({ snapshot, policy, pluginName, field, expectedType, value }) {
  const descriptor = snapshot.classifyField(policy, pluginName, field)
  if (descriptor.portability !== snapshot.FIELD_PORTABILITY.PORTABLE) {
    throw new Error(`${pluginName}.${field} is ${String(descriptor.portability)}, not portable in the shipped policy`)
  }
  if (descriptor.type !== expectedType) throw new Error(`${pluginName}.${field} is ${String(descriptor.type)}, not ${expectedType}`)
  const validation = snapshot.validatePortableValue(descriptor, value)
  if (validation?.ok !== true) throw new Error(`${pluginName}.${field} rejected ${String(value)}: ${String(validation?.reason)}`)
  const collected = snapshot.collectPortableConfig({ pluginName, config: { [field]: value }, policy })
  const entry = collected.fields.find(candidate => candidate.path === field)
  if (entry === undefined || entry.value !== value) throw new Error(`capture collector did not include ${pluginName}.${field}=${String(value)}`)
  return { portable: true, fieldPath: field, descriptor, entry }
}

/** A file:/local tarball is not a portable exact source. */
export function assertNonPortableFileSource(snapshot, tarballPath) {
  const parsed = snapshot.parsePackageSource({ name: 'fixture', spec: `file:${tarballPath}`, actualVersion: '1.0.0' })
  const kind = parsed.source?.kind
  if (kind === 'registry') throw new Error(`file source was classified as registry: ${tarballPath}`)
  return kind === 'local' || kind === undefined
}

/** A registry spec with an exact version is a portable source mapping. */
export function assertPortableRegistrySource(snapshot, name, version) {
  const parsed = snapshot.parsePackageSource({ name, spec: `npm:${name}@${version}`, actualName: name, actualVersion: version })
  if (parsed.source?.kind !== 'registry') throw new Error(`registry source was not recognised: ${name}@${version}`)
  if (parsed.source.version !== version) throw new Error(`registry source lost its exact version: ${String(parsed.source.version)}`)
  return true
}

/** Locate the real runtime bundle row that mounts a managed module. */
export function findManagedRow({ appPath, moduleName }) {
  const asarPath = `${appPath}/Contents/Resources/app.asar`
  const row = findRuntimeRow(asarPath, moduleName)
  if (row === undefined) throw new Error(`runtime bundle patch has no row for ${moduleName}`)
  return row
}

/** Effective leaf value after composing the runtime row config with profile updates. */
export function effectiveLeafValue({ runtimeConfig, profilePatchText, patchId, field }) {
  return effectiveRowValue({ runtimeConfig, profilePatchText, patchId, field })
}
