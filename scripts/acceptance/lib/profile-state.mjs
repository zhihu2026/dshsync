import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Read the profile patch as ordered rows without loading the Cordis parser.
 * A row is disabled when its `disabled` value is `true` or any `!!js` expression.
 */
export function parsePatchRows(text) {
  const rows = []
  let current = null
  let inInsert = false
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/\t/u, '  ')
    if (/^\s*-\s*insert\s*:\s*$/u.test(line)) {
      if (current !== null) rows.push(current)
      inInsert = true
      current = null
      continue
    }
    if (!inInsert) continue
    if (/^\s*-\s*id\s*:\s*(\S+)\s*$/u.test(line)) {
      if (current !== null) rows.push(current)
      const [, id] = /^\s*-\s*id\s*:\s*(\S+)\s*$/u.exec(line)
      current = { id, name: null, disabled: false }
      continue
    }
    if (current === null) continue
    const name = /^\s*name\s*:\s*(\S+)\s*$/u.exec(line)
    if (name !== null) {
      current.name = name[1]
      continue
    }
    const disabled = /^\s*disabled\s*:\s*(.*?)\s*$/u.exec(line)
    if (disabled !== null) {
      const value = disabled[1]
      current.disabled = value === 'false' || value === '' ? false : true
      continue
    }
    if (/^\s*-\s*[A-Za-z_]/u.test(line) && !line.trim().startsWith('- insert')) inInsert = false
  }
  if (current !== null) rows.push(current)
  return rows
}

function installedVersion(profileDir, name) {
  const manifestPath = join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
  if (!existsSync(manifestPath)) return null
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8')).version ?? null
  } catch {
    return null
  }
}

/**
 * Measure the profile exactly: manifest dependencies, bundle list, patch row order,
 * installed package versions and content digests. Nothing here trusts product status.
 */
export function readRuntimeState({ profileDir, packageNames = [] }) {
  const manifestPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const manifestText = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : ''
  const patchText = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  let manifest = {}
  try {
    manifest = JSON.parse(manifestText)
  } catch {
    manifest = {}
  }
  const dependencies = manifest.dependencies ?? {}
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const omissions = []
  const bundleRows = []
  for (const bundle of bundles) {
    const packageDir = join(profileDir, 'node_modules', ...bundle.split('/'))
    const bundleManifestPath = join(packageDir, 'package.json')
    if (!existsSync(bundleManifestPath)) {
      omissions.push({ bundle, reason: 'package-not-installed' })
      continue
    }
    let bundleManifest
    try {
      bundleManifest = JSON.parse(readFileSync(bundleManifestPath, 'utf8'))
    } catch {
      omissions.push({ bundle, reason: 'manifest-unreadable' })
      continue
    }
    const patchRelative = bundleManifest.dsh?.bundle?.patch
    if (typeof patchRelative !== 'string') continue
    const bundlePatchPath = join(packageDir, patchRelative)
    if (!existsSync(bundlePatchPath)) {
      omissions.push({ bundle, reason: 'patch-missing' })
      continue
    }
    for (const row of parsePatchRows(readFileSync(bundlePatchPath, 'utf8'))) {
      bundleRows.push({ ...row, bundle, bundleVersion: bundleManifest.version ?? null })
    }
  }
  const rows = [...bundleRows, ...parsePatchRows(patchText).map(row => ({ ...row, bundle: 'profile' }))]
  const names = [...new Set([...packageNames, ...Object.keys(dependencies).map(key => key)])]
  const installed = Object.fromEntries(names.map(name => [name, installedVersion(profileDir, name)]))
  const manifestDigest = sha256(JSON.stringify({ dependencies, bundles }))
  const patchDigest = sha256(patchText)
  const digest = sha256(JSON.stringify({ dependencies, bundles, rows, installed, manifestDigest, patchDigest, omissions }))
  return {
    manifestDigest,
    patchDigest,
    digest,
    dependencies,
    bundles,
    rows,
    omissions,
    installed,
    files: { manifest: manifestText.length, patch: patchText.length },
  }
}

/** Compare two measured profile states by digest, order and exact versions. */
export function compareRuntimeState(before, after) {
  const differences = []
  if (before.digest !== after.digest) differences.push('digest')
  if (JSON.stringify(before.bundles) !== JSON.stringify(after.bundles)) differences.push('bundles')
  if (JSON.stringify(before.rows.map(row => row.id)) !== JSON.stringify(after.rows.map(row => row.id))) differences.push('row-order')
  for (const key of new Set([...Object.keys(before.dependencies), ...Object.keys(after.dependencies)])) {
    if (before.dependencies[key] !== after.dependencies[key]) differences.push(`dependency:${key}`)
    if (before.installed[key] !== after.installed[key]) differences.push(`installed:${key}`)
  }
  return { equal: differences.length === 0, differences }
}
