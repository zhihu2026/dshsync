// Compare the trusted Desktop inventory with the exact plan this transaction
// promised. A mismatch is evidence, never silently accepted.
import { managedBundleSubsequence } from './manifest.mjs'

export function buildExpectedProof({ actionPlans, order, rowChanges, expectedRelease, managedNames }) {
  const plugins = []
  for (const plan of actionPlans) {
    if (plan.family === 'built-in') continue
    if (plan.action === 'keep' || plan.action === 'keep-local') {
      plugins.push({ name: plan.name, version: plan.version, family: plan.family, fingerprint: plan.fingerprint })
    } else if (plan.action === 'install') {
      plugins.push({ name: plan.name, version: plan.version, family: plan.family, fingerprint: plan.fingerprint })
    }
  }
  return {
    dshVersion: expectedRelease.version,
    plugins,
    managedNames: [...managedNames].sort(),
    managedBundleOrder: order.bundles === null ? null : [...order.bundles],
    rowOrder: order.rows,
    rowsDisabled: rowChanges
      .filter((entry) => typeof entry.disabled === 'boolean')
      .map((entry) => ({ id: entry.id, disabled: entry.disabled })),
  }
}

/** A rollback target: what the previous usable profile loaded. */
export function proofFromInventory(inventory, managedNames) {
  const names = new Set(managedNames)
  return {
    dshVersion: inventory.dshVersion ?? null,
    plugins: (inventory.plugins ?? [])
      .filter((plugin) => names.has(plugin.name) && plugin.enabled !== false)
      .map((plugin) => ({ name: plugin.name, version: plugin.version ?? null, family: plugin.source?.kind ?? null, fingerprint: plugin.contentFingerprint })),
    managedNames: [...names].sort(),
    managedBundleOrder: managedBundleSubsequence(inventory.bundleOrder, names),
    rowOrder: [],
    rowsDisabled: [],
  }
}

export function verifyInventoryProof(proof, inventory) {
  const mismatches = []
  if (proof.dshVersion !== null && inventory?.dshVersion !== undefined && inventory.dshVersion !== proof.dshVersion) {
    mismatches.push({ code: 'version-mismatch', expected: proof.dshVersion, actual: inventory.dshVersion, scope: 'dsh' })
  }
  for (const expected of proof.plugins) {
    const actual = (inventory.plugins ?? []).find((plugin) => plugin.name === expected.name)
    if (actual === undefined) {
      mismatches.push({ code: 'missing-plugin', plugin: expected.name, expected: expected.version, actual: null })
      continue
    }
    if (actual.version !== expected.version) {
      mismatches.push({ code: 'version-mismatch', plugin: expected.name, expected: expected.version, actual: actual.version })
    }
    const actualFamily = actual.source?.kind
    if (expected.family !== null && actualFamily !== undefined && actualFamily !== expected.family
      && !(expected.family === 'registry' && actualFamily === 'tarball')) {
      mismatches.push({ code: 'source-mismatch', plugin: expected.name, expected: expected.family, actual: actualFamily })
    }
    if (expected.fingerprint !== undefined && actual.contentFingerprint !== undefined
      && expected.fingerprint !== actual.contentFingerprint) {
      mismatches.push({ code: 'fingerprint-mismatch', plugin: expected.name, expected: expected.fingerprint, actual: actual.contentFingerprint })
    }
  }
  if (proof.managedBundleOrder !== null) {
    const actual = managedBundleSubsequence(inventory.bundleOrder, new Set([...proof.managedNames, ...proof.managedBundleOrder]))
    if (JSON.stringify(actual) !== JSON.stringify(proof.managedBundleOrder)) {
      mismatches.push({ code: 'order-mismatch', scope: 'bundles', expected: proof.managedBundleOrder, actual })
    }
  }
  if (Array.isArray(proof.rowOrder) && proof.rowOrder.length > 0) {
    const actual = Array.isArray(inventory.rowOrder) ? inventory.rowOrder : []
    let cursor = 0
    for (const id of actual) {
      if (cursor < proof.rowOrder.length && proof.rowOrder[cursor] === id) cursor += 1
    }
    const missing = proof.rowOrder.filter((id) => !actual.includes(id))
    if (cursor !== proof.rowOrder.length || missing.length > 0) {
      mismatches.push({ code: 'row-order-mismatch', scope: 'rows', expected: proof.rowOrder, actual })
    }
  }
  for (const row of proof.rowsDisabled ?? []) {
    const actual = (inventory.rows ?? []).find((entry) => entry.id === row.id)
    if (actual !== undefined && typeof actual.disabled === 'boolean' && actual.disabled !== row.disabled) {
      mismatches.push({ code: 'row-enablement-mismatch', scope: 'rows', rowId: row.id, expected: row.disabled, actual: actual.disabled })
    }
  }
  return {
    ok: mismatches.length === 0,
    mismatches,
    actual: {
      dshVersion: inventory?.dshVersion,
      plugins: (inventory?.plugins ?? []).map((plugin) => ({ name: plugin.name, version: plugin.version, family: plugin.source?.kind, enabled: plugin.enabled })),
      bundleOrder: inventory?.bundleOrder ?? [],
      rowOrder: inventory?.rowOrder ?? [],
    },
  }
}
