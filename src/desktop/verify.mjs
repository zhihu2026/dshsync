// Compare the trusted Desktop inventory with the exact plan this transaction
// promised. Evidence is fail-closed: a missing active fiber, version, source,
// content fingerprint or row is a mismatch, never a silent pass.
import { managedBundleSubsequence } from './manifest.mjs'

function slotOf(record) {
  return typeof record?.slot === 'string' && record.slot.length > 0
    ? record.slot
    : typeof record?.name === 'string' ? record.name : undefined
}

function isPlainObjectSegment(value, segment) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, segment)
}

function findPlugin(inventory, slot, name) {
  const plugins = inventory?.plugins ?? []
  return plugins.find((plugin) => slotOf(plugin) === slot)
    ?? plugins.find((plugin) => plugin?.name === name)
}

function rowOf(inventory, id) {
  return (inventory?.rows ?? []).find((row) => row.id === id)
}

export function buildExpectedProof({ actionPlans, order, rowChanges, rowUnsets = [], expectedRelease, managedNames }) {
  const plugins = actionPlans
    .filter((plan) => plan.action === 'install' || plan.action === 'keep' || plan.action === 'keep-local')
    .filter((plan) => plan.family !== 'built-in')
    .map((plan) => ({
      slot: plan.slot, name: plan.name, version: plan.version,
      family: plan.family, fingerprint: plan.fingerprint,
      enabled: true, active: true,
    }))
  return {
    dshVersion: expectedRelease.version,
    plugins,
    pluginsAbsent: actionPlans
      .filter((plan) => plan.action === 'remove')
      .map((plan) => ({ slot: plan.slot, name: plan.name })),
    managedNames: [...managedNames].sort(),
    managedBundleOrder: order.bundles === null ? null
      : [...order.bundles].filter((name) => (order.managedSlots ?? [...managedNames]).includes(name)),
    rowOrder: [...order.rows],
    rowsDisabled: rowChanges
      .filter((entry) => typeof entry.disabled === 'boolean')
      .map((entry) => ({ id: entry.id, disabled: entry.disabled })),
    rowConfigs: rowChanges
      .filter((entry) => entry.config !== undefined && Object.keys(entry.config).length > 0)
      .map((entry) => ({ id: entry.id, config: entry.config })),
    rowUnsets: (rowUnsets ?? []).map((entry) => ({ id: entry.id, field: entry.field })),
  }
}

/** The previous usable state, including its row order and enablement. */
export function proofFromInventory(inventory, managedNames) {
  const names = new Set(managedNames)
  const plugins = (inventory.plugins ?? [])
    .filter((plugin) => names.has(slotOf(plugin)) && slotOf(plugin) !== undefined)
    .map((plugin) => ({
      slot: slotOf(plugin), name: plugin.name, version: plugin.version ?? null,
      family: plugin.source?.kind ?? null, fingerprint: plugin.contentFingerprint,
      enabled: plugin.enabled === true, active: plugin.active === true,
      ...(plugin.error === undefined ? {} : { error: plugin.error }),
    }))
  return {
    dshVersion: inventory.dshVersion ?? null,
    plugins,
    managedNames: [...names].sort(),
    managedBundleOrder: managedBundleSubsequence(inventory.bundleOrder, names),
    rowOrder: [...(inventory.rowOrder ?? [])],
    rowsDisabled: (inventory.rows ?? []).map((row) => ({ id: row.id, disabled: row.disabled === true })),
    ...(Array.isArray(inventory.rows) && inventory.rows.every((row) => typeof row.config === 'object' && row.config !== null)
      ? { rowsConfig: inventory.rows.map((row) => ({ id: row.id, config: row.config })) }
      : {}),
  }
}

export function verifyInventoryProof(proof, inventory) {
  const mismatches = []
  if (proof.dshVersion !== null && (typeof inventory?.dshVersion !== 'string' || inventory.dshVersion !== proof.dshVersion)) {
    mismatches.push({ code: 'version-mismatch', expected: proof.dshVersion, actual: inventory?.dshVersion ?? null, scope: 'dsh' })
  }
  for (const expected of proof.pluginsAbsent ?? []) {
    const actual = findPlugin(inventory, expected.slot, expected.name)
    if (actual !== undefined && actual.version !== null && actual.version !== undefined) {
      mismatches.push({ code: 'package-not-removed', slot: expected.slot, plugin: expected.name, actual: actual.version })
    }
  }
  for (const expected of proof.plugins) {
    const actual = findPlugin(inventory, expected.slot, expected.name)
    if (actual === undefined) {
      mismatches.push({ code: 'missing-plugin', slot: expected.slot, plugin: expected.name, expected: expected.version, actual: null })
      continue
    }
    if (actual.version !== expected.version) {
      mismatches.push({ code: 'version-mismatch', slot: expected.slot, plugin: expected.name, expected: expected.version, actual: actual.version })
    }
    if (actual.error !== undefined) {
      mismatches.push({ code: 'bundle-error', slot: expected.slot, plugin: expected.name, actual: actual.error })
    }
    if (expected.active === true && actual.active !== true) {
      mismatches.push({ code: 'not-active', slot: expected.slot, plugin: expected.name, expected: true, actual: actual.active ?? null })
    }
    if (expected.enabled === true && actual.enabled !== true) {
      mismatches.push({ code: 'not-enabled', slot: expected.slot, plugin: expected.name, expected: true, actual: actual.enabled ?? null })
    }
    const actualFamily = actual.source?.kind
    if (expected.family !== null) {
      if (actualFamily === undefined) {
        mismatches.push({ code: 'source-unavailable', slot: expected.slot, plugin: expected.name, expected: expected.family, actual: null })
      } else if (actualFamily !== expected.family && !(expected.family === 'registry' && actualFamily === 'tarball')) {
        mismatches.push({ code: 'source-mismatch', slot: expected.slot, plugin: expected.name, expected: expected.family, actual: actualFamily })
      }
    }
    if (expected.fingerprint !== undefined) {
      if (actual.contentFingerprint === undefined) {
        mismatches.push({ code: 'fingerprint-unavailable', slot: expected.slot, plugin: expected.name, expected: expected.fingerprint, actual: null })
      } else if (expected.fingerprint !== actual.contentFingerprint) {
        mismatches.push({ code: 'fingerprint-mismatch', slot: expected.slot, plugin: expected.name, expected: expected.fingerprint, actual: actual.contentFingerprint })
      }
    }
  }
  if (proof.managedBundleOrder !== null) {
    const set = new Set([...(proof.managedNames ?? []), ...proof.managedBundleOrder])
    const actual = managedBundleSubsequence(inventory?.bundleOrder, set)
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
    const actual = rowOf(inventory, row.id)
    if (actual === undefined) {
      mismatches.push({ code: 'row-missing', scope: 'rows', rowId: row.id, expected: row.disabled, actual: null })
      continue
    }
    if (typeof actual.disabled === 'boolean' && actual.disabled !== row.disabled) {
      mismatches.push({ code: 'row-enablement-mismatch', scope: 'rows', rowId: row.id, expected: row.disabled, actual: actual.disabled })
    }
  }
  for (const expected of proof.rowUnsets ?? []) {
    const actual = rowOf(inventory, expected.id)
    if (actual === undefined || actual.config === undefined) {
      mismatches.push({ code: 'config-unverifiable', scope: 'rows', rowId: expected.id })
      continue
    }
    let cursor = actual.config
    let present = true
    for (const segment of String(expected.field).split('.')) {
      if (!isPlainObjectSegment(cursor, segment)) { present = false; break }
      cursor = cursor[segment]
    }
    if (present) mismatches.push({ code: 'config-not-removed', scope: 'rows', rowId: expected.id, field: expected.field })
  }
  for (const expected of proof.rowsConfig ?? []) {
    const actual = rowOf(inventory, expected.id)
    if (actual === undefined || actual.config === undefined) {
      mismatches.push({ code: 'config-unverifiable', scope: 'rows', rowId: expected.id })
      continue
    }
    for (const [key, value] of Object.entries(expected.config)) {
      if (JSON.stringify(actual.config[key]) !== JSON.stringify(value)) {
        mismatches.push({ code: 'config-mismatch', scope: 'rows', rowId: expected.id, field: key, expected: value, actual: actual.config[key] })
      }
    }
  }
  return {
    ok: mismatches.length === 0,
    mismatches,
    actual: {
      dshVersion: inventory?.dshVersion,
      plugins: (inventory?.plugins ?? []).map((plugin) => ({
        slot: slotOf(plugin), name: plugin.name, version: plugin.version,
        family: plugin.source?.kind, enabled: plugin.enabled, active: plugin.active,
        fingerprint: plugin.contentFingerprint,
      })),
      bundleOrder: inventory?.bundleOrder ?? [],
      rowOrder: inventory?.rowOrder ?? [],
      rows: inventory?.rows ?? [],
    },
  }
}
