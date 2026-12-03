// Profile manifest edits: exact dependency specs and the bundle-layer order.
// Unmanaged/package-shipped bundle entries keep their slots; only names this
// transaction owns are rewritten, so packaged bundles with no dependency entry
// survive untouched.
import { cloneJson, isPlainObject } from './util.mjs'

export function parseManifest(text) {
  let manifest
  try { manifest = JSON.parse(text) } catch (error) {
    return { ok: false, code: 'profile-missing', message: `profile package.json is not readable JSON: ${String(error.message ?? error)}` }
  }
  if (!isPlainObject(manifest)) return { ok: false, code: 'profile-missing', message: 'profile package.json is not an object' }
  if (!isPlainObject(manifest.dependencies)) manifest.dependencies = {}
  return { ok: true, manifest }
}

export function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function recordedSpec(plan) {
  if (typeof plan.recorded === 'string' && plan.recorded.length > 0) return plan.recorded
  throw new Error(`cannot record ${plan.family} install in the profile manifest`)
}

function managedBundleOrder(before, managed, requested) {
  const targetManaged = requested === null
    ? [...before.filter((name) => managed.has(name)), ...[...managed].filter((name) => !before.includes(name))]
    : requested.filter((name) => managed.has(name))
  const seen = new Set()
  const ordered = []
  for (const name of targetManaged) {
    if (seen.has(name)) continue
    seen.add(name)
    ordered.push(name)
  }
  let cursor = 0
  const next = []
  for (const name of before) {
    if (!managed.has(name)) { next.push(name); continue }
    if (cursor < ordered.length) { next.push(ordered[cursor]); cursor += 1 }
  }
  while (cursor < ordered.length) { next.push(ordered[cursor]); cursor += 1 }
  return next
}

/**
 * Apply exact dependency records and the managed bundle order.
 * @param text Current package.json text.
 * @param installPlans Verified install actions.
 * @param managedNames Package names this transaction owns.
 * @param requestedOrder Bundle names from the projected order item, or null.
 */
export function applyManifestText(text, { installPlans, removePlans = [], managedNames, requestedOrder }) {
  const parsed = parseManifest(text)
  if (parsed.ok === false) return parsed
  const before = cloneJson(parsed.manifest)
  const manifest = cloneJson(parsed.manifest)
  const dependencyEffects = []
  for (const plan of installPlans) {
    const slot = plan.slot ?? plan.name
    const previous = before.dependencies[slot]
    manifest.dependencies[slot] = recordedSpec(plan)
    if (previous !== manifest.dependencies[slot]) {
      dependencyEffects.push({ slot, name: plan.name, before: previous, after: manifest.dependencies[slot] })
    }
  }
  for (const plan of removePlans) {
    const slot = plan.slot ?? plan.name
    const previous = before.dependencies[slot]
    delete manifest.dependencies[slot]
    if (previous !== undefined) dependencyEffects.push({ slot, name: plan.name, before: previous, after: undefined })
  }
  const beforeBundles = Array.isArray(before.dsh?.profile?.bundles) ? before.dsh.profile.bundles : []
  const removeNames = new Set(removePlans.map((plan) => plan.slot ?? plan.name))
  const effectiveOrder = requestedOrder === null ? null : requestedOrder.filter((name) => !removeNames.has(name))
  const orderManaged = new Set([...managedNames].filter((name) => !removeNames.has(name)))
  const bundles = managedBundleOrder(beforeBundles, orderManaged, effectiveOrder)
    .filter((name) => !removeNames.has(name))
  manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles } }
  const addedBundles = bundles.filter((name) => !beforeBundles.includes(name))
  const removedBundles = beforeBundles.filter((name) => !bundles.includes(name))
  return {
    ok: true,
    text: dependencyEffects.length || JSON.stringify(bundles) !== JSON.stringify(beforeBundles)
      ? serializeManifest(manifest) : text,
    manifest,
    before: parsed.manifest,
    effects: {
      dependencies: dependencyEffects,
      bundles: { before: beforeBundles, after: bundles, added: addedBundles, removed: removedBundles },
      managedBundles: [...managedNames],
    },
  }
}

/** Surgical undo: restore affected dependency specs and the managed bundle order. */
export function undoManifestText(currentText, record) {
  const parsed = parseManifest(currentText)
  if (parsed.ok === false) return parsed
  const manifest = cloneJson(parsed.manifest)
  for (const effect of record.dependencies) {
    const slot = effect.slot ?? effect.name
    const current = manifest.dependencies[slot]
    if (effect.before === undefined) delete manifest.dependencies[slot]
    else manifest.dependencies[slot] = effect.before
    if (current === undefined && effect.before === undefined) continue
  }
  const beforeBundles = Array.isArray(record.bundles.before) ? record.bundles.before : []
  const afterBundles = Array.isArray(record.bundles.after) ? record.bundles.after : []
  const managed = new Set(record.managedBundles)
  let bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  // Only remove bundle membership this transaction added; keep every unrelated name.
  for (const name of afterBundles) {
    if (managed.has(name) && !beforeBundles.includes(name)) bundles = bundles.filter((entry) => entry !== name)
  }
  // Reinsert managed names that existed before, preserving the recorded managed sequence.
  const targetManaged = beforeBundles.filter((name) => managed.has(name))
  const currentManaged = bundles.filter((name) => managed.has(name))
  if (JSON.stringify(currentManaged) !== JSON.stringify(targetManaged)) {
    let cursor = 0
    const next = []
    for (const name of bundles) {
      if (!managed.has(name)) { next.push(name); continue }
      if (cursor < targetManaged.length) { next.push(targetManaged[cursor]); cursor += 1 }
    }
    while (cursor < targetManaged.length) { next.push(targetManaged[cursor]); cursor += 1 }
    bundles = next
  }
  manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles } }
  return { ok: true, text: serializeManifest(manifest), manifest }
}

/** Managed bundle subsequence of an inventory, for verification. */
export function managedBundleSubsequence(bundleOrder, managedNames) {
  return (Array.isArray(bundleOrder) ? bundleOrder : []).filter((name) => managedNames.has(name))
}
