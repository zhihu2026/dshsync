// Compare the trusted Desktop inventory with the exact plan this transaction
// promised. Evidence is fail-closed: a missing active fiber, version, source,
// content fingerprint or row is a mismatch, never a silent pass.
import { managedBundleSubsequence } from './manifest.mjs'

function slotOf(record) {
  return typeof record?.slot === 'string' && record.slot.length > 0
    ? record.slot
    : typeof record?.name === 'string' ? record.name : undefined
}

function decodeFieldPath(path) {
  if (typeof path !== 'string' || path.length === 0) return undefined
  const segments = []
  for (const raw of path.split('.')) {
    let output = ''
    for (let index = 0; index < raw.length; index++) {
      const char = raw[index]
      if (char !== '%') { output += char; continue }
      const hex = raw.slice(index + 1, index + 3).toUpperCase()
      if (hex === '2E') { output += '.'; index += 2 } else if (hex === '25') { output += '%'; index += 2 } else return undefined
    }
    if (output.length === 0) return undefined
    segments.push(output)
  }
  return segments
}

function isPlainObjectSegment(value, segment) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, segment)
}

function findPlugin(inventory, slot) {
  return (inventory?.plugins ?? []).find((plugin) => slotOf(plugin) === slot)
}

function sourceMatches(expected, actual) {
  if (expected === undefined || expected === null) return true
  if (actual === undefined || actual === null) return false
  if (expected.kind !== actual.kind) return false
  if (expected.kind === 'registry') {
    return expected.name === actual.name && expected.version === actual.version
      && (expected.alias ?? null) === (actual.alias ?? null)
  }
  if (expected.kind === 'git') {
    return expected.url === actual.url && expected.commit === actual.commit
      && (expected.alias ?? null) === (actual.alias ?? null)
      && (expected.subdirectory ?? null) === (actual.subdirectory ?? null)
  }
  if (expected.kind === 'tarball') return expected.url === actual.url
  return true
}

function rowOf(inventory, id) {
  return (inventory?.rows ?? []).find((row) => row.id === id)
}

export function buildExpectedProof({ actionPlans, order, rowChanges, rowUnsets = [], expectedRelease, managedNames, expectedBundleOrder, inventory, profileRows, activationMode = 'advance' }) {
  const plugins = actionPlans
    .filter((plan) => plan.action === 'install' || plan.action === 'keep' || plan.action === 'keep-local')
    .filter((plan) => plan.family !== 'built-in')
    .map((plan) => {
      const baseline = (inventory?.plugins ?? []).find((plugin) => slotOf(plugin) === (plan.slot ?? plan.name))
      return {
        slot: plan.slot, name: plan.name, version: plan.version,
        family: plan.family, fingerprint: plan.fingerprint,
        source: plan.source, enabled: true, active: true,
        ...(baseline?.activationRows === undefined ? {} : { activationBaseline: baseline.activationRows }),
        ...(activationMode === 'advance' && plan.action === 'install'
          && plan.replacesVersion !== undefined && plan.replacesVersion === plan.version
          ? { generationRequired: true } : {}),
      }
    })
  return {
    dshVersion: expectedRelease.version,
    plugins,
    pluginsAbsent: actionPlans
      .filter((plan) => plan.action === 'remove')
      .map((plan) => ({ slot: plan.slot, name: plan.name })),
    managedNames: [...managedNames].sort(),
    managedBundleOrder: order.bundles === null ? null
      : [...order.bundles].filter((name) => (order.managedSlots ?? [...managedNames]).includes(name)),
    bundleOrder: expectedBundleOrder ?? null,
    rowOrder: [...(profileRows?.rowOrder ?? order.rows)],
    ...(Array.isArray(profileRows?.rowOrder) ? { exactRowOrder: true } : {}),
    ...(profileRows?.deleted?.size > 0 ? { rowsAbsent: [...profileRows.deleted].map((id) => ({ id })) } : {}),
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
    .filter((plugin) => plugin?.source?.kind !== 'built-in' && slotOf(plugin) !== undefined)
    .map((plugin) => ({
      slot: slotOf(plugin), name: plugin.name, version: plugin.version ?? null,
      family: plugin.source?.kind ?? null, fingerprint: plugin.contentFingerprint,
      source: plugin.source, enabled: plugin.enabled === true, active: plugin.active === true,
      loadedOriginVerified: plugin.loadedOriginVerified === true, loadedVersion: plugin.loadedVersion,
      ...(plugin.activationRows === undefined ? {} : { activationRows: plugin.activationRows }),
      ...(plugin.error === undefined ? {} : { error: plugin.error }),
    }))
  return {
    dshVersion: inventory.dshVersion ?? null,
    plugins,
    managedNames: [...names].sort(),
    bundleOrder: Array.isArray(inventory.bundleOrder) ? [...inventory.bundleOrder] : null,
    managedBundleOrder: managedBundleSubsequence(inventory.bundleOrder, names),
    rowOrder: [...(inventory.rowOrder ?? [])],
    rowsDisabled: (inventory.rows ?? []).map((row) => ({ id: row.id, disabled: row.disabled === true })),
    ...(Array.isArray(inventory.rows) && inventory.rows.every((row) => typeof row.config === 'object' && row.config !== null)
      ? { rowConfigs: inventory.rows.map((row) => ({ id: row.id, config: row.config })) }
      : {}),
  }
}

function containsValue(expected, actual) {
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) {
    return JSON.stringify(expected) === JSON.stringify(actual)
  }
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false
  return Object.entries(expected).every(([key, value]) => containsValue(value, actual[key]))
}

export function verifyInventoryProof(proof, inventory, options = {}) {
  const mismatches = []
  if (proof.dshVersion !== null && (typeof inventory?.dshVersion !== 'string' || inventory.dshVersion !== proof.dshVersion)) {
    mismatches.push({ code: 'version-mismatch', expected: proof.dshVersion, actual: inventory?.dshVersion ?? null, scope: 'dsh' })
  }
  for (const expected of proof.pluginsAbsent ?? []) {
    const actual = findPlugin(inventory, expected.slot)
    if (actual !== undefined) {
      mismatches.push({ code: 'package-not-removed', slot: expected.slot, plugin: expected.name, actual: actual.version ?? null })
    }
  }
  for (const expected of proof.plugins) {
    const actual = findPlugin(inventory, expected.slot)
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
    } else if (expected.active === false && actual.active === true) {
      mismatches.push({ code: 'unexpected-active', slot: expected.slot, plugin: expected.name, expected: false, actual: true })
    }
    if (expected.enabled === true && actual.enabled !== true) {
      mismatches.push({ code: 'not-enabled', slot: expected.slot, plugin: expected.name, expected: true, actual: actual.enabled ?? null })
    } else if (expected.enabled === false && actual.enabled === true) {
      mismatches.push({ code: 'unexpected-enabled', slot: expected.slot, plugin: expected.name, expected: false, actual: true })
    }
    if (options.requireLoadedOrigin === false) {
      // A disk-only transaction proves selected bytes and versions; it never
      // claims the running Host's Loader binding.
    } else if (expected.active !== true) {
      // A prior dependency the target intentionally left unselected has no
      // loaded fiber to prove; its exact identity and inactivity are checked.
    } else if (actual.loadedOriginVerified !== true) {
      mismatches.push({ code: 'loaded-origin-unverified', slot: expected.slot, plugin: expected.name })
    } else if (expected.version !== undefined && actual.loadedVersion === undefined) {
      mismatches.push({ code: 'loaded-version-unavailable', slot: expected.slot, plugin: expected.name, expected: expected.version })
    } else if (expected.version !== undefined && actual.loadedVersion !== undefined && actual.loadedVersion !== expected.version) {
      mismatches.push({ code: 'loaded-version-mismatch', slot: expected.slot, plugin: expected.name, expected: expected.version, actual: actual.loadedVersion })
    }
    if (expected.generationRequired === true && options.requireLoadedOrigin !== false && options.activationMode !== 'loaded') {
      const baseline = expected.activationBaseline ?? []
      const current = actual.activationRows ?? []
      const complete = baseline.length > 0
        && baseline.every((row) => current.some((actualRow) => actualRow.entryId === row.entryId))
      const advanced = complete && baseline.every((row) => {
        const actualRow = current.find((candidate) => candidate.entryId === row.entryId)
        return actualRow !== undefined && actualRow.token !== row.token
      })
      if (!advanced) mismatches.push({ code: 'loaded-generation-unverified', slot: expected.slot, plugin: expected.name })
    }
    const actualFamily = actual.source?.kind
    if (expected.family !== null) {
      if (actualFamily === undefined) {
        mismatches.push({ code: 'source-unavailable', slot: expected.slot, plugin: expected.name, expected: expected.family, actual: null })
      } else if (actualFamily !== expected.family && !(expected.family === 'registry' && actualFamily === 'tarball')) {
        mismatches.push({ code: 'source-mismatch', slot: expected.slot, plugin: expected.name, expected: expected.family, actual: actualFamily })
      } else if (typeof expected.source === 'object' && !sourceMatches(expected.source, actual.source)) {
        mismatches.push({ code: 'source-mismatch', slot: expected.slot, plugin: expected.name, expected: expected.source, actual: actual.source })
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
  if (Array.isArray(proof.bundleOrder)) {
    const actual = Array.isArray(inventory?.bundleOrder) ? inventory.bundleOrder : []
    if (JSON.stringify(actual) !== JSON.stringify(proof.bundleOrder)) {
      mismatches.push({ code: 'order-mismatch', scope: 'full-bundles', expected: proof.bundleOrder, actual })
    }
  }
  if (proof.managedBundleOrder !== null) {
    const set = new Set([...(proof.managedNames ?? []), ...proof.managedBundleOrder])
    const actual = managedBundleSubsequence(inventory?.bundleOrder, set)
    if (JSON.stringify(actual) !== JSON.stringify(proof.managedBundleOrder)) {
      mismatches.push({ code: 'order-mismatch', scope: 'bundles', expected: proof.managedBundleOrder, actual })
    }
  }
  if (proof.exactRowOrder === true) {
    const actual = inventory.rowOrder
    if (!Array.isArray(actual) || JSON.stringify(actual) !== JSON.stringify(proof.rowOrder)) {
      mismatches.push({ code: 'row-order-mismatch', scope: 'rows', expected: proof.rowOrder, actual: actual ?? null })
    }
  } else if (Array.isArray(proof.rowOrder) && proof.rowOrder.length > 0) {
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
    if (typeof actual.disabled !== 'boolean') {
      mismatches.push({ code: 'row-enablement-unavailable', scope: 'rows', rowId: row.id, expected: row.disabled, actual: null })
    } else if (actual.disabled !== row.disabled) {
      mismatches.push({ code: 'row-enablement-mismatch', scope: 'rows', rowId: row.id, expected: row.disabled, actual: actual.disabled })
    }
  }
  for (const expected of proof.rowsAbsent ?? []) {
    if (rowOf(inventory, expected.id) !== undefined || inventory.profileRowIds?.includes(expected.id)) {
      mismatches.push({ code: 'row-still-present', scope: 'rows', rowId: expected.id })
    }
  }
  for (const expected of proof.rowLeaves ?? []) {
    const actual = rowOf(inventory, expected.id)
    if (actual === undefined) {
      const expectedLeaf = expected.expected ?? { present: false }
      if (!expectedLeaf.present) continue
      mismatches.push({ code: 'config-unverifiable', scope: 'rows', rowId: expected.id })
      continue
    }
    if (actual.config === undefined) {
      mismatches.push({ code: 'config-unverifiable', scope: 'rows', rowId: expected.id })
      continue
    }
    let cursor = actual.config
    let present = true
    for (const segment of expected.segments) {
      if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor) || !Object.hasOwn(cursor, segment)) { present = false; break }
      cursor = cursor[segment]
    }
    const expectedLeaf = expected.expected ?? { present: false }
    if (!present && !expectedLeaf.present) continue
    if (present !== expectedLeaf.present || (expectedLeaf.present && JSON.stringify(cursor) !== JSON.stringify(expectedLeaf.value))) {
      mismatches.push({ code: 'config-mismatch', scope: 'rows', rowId: expected.id, field: expected.segments.join('.') })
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
    const segments = decodeFieldPath(expected.field)
    if (segments === undefined) { mismatches.push({ code: 'config-unverifiable', scope: 'rows', rowId: expected.id, field: expected.field }); continue }
    for (const segment of segments) {
      if (!isPlainObjectSegment(cursor, segment)) { present = false; break }
      cursor = cursor[segment]
    }
    if (present) mismatches.push({ code: 'config-not-removed', scope: 'rows', rowId: expected.id, field: expected.field })
  }
  for (const expected of proof.rowConfigs ?? []) {
    const actual = rowOf(inventory, expected.id)
    if (actual === undefined || actual.config === undefined) {
      mismatches.push({ code: 'config-unverifiable', scope: 'rows', rowId: expected.id })
      continue
    }
    for (const [key, value] of Object.entries(expected.config)) {
      if (!containsValue(value, actual.config[key])) {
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
        loadedOriginVerified: plugin.loadedOriginVerified, loadedVersion: plugin.loadedVersion,
        loadedGeneration: plugin.loadedGeneration,
        ...(plugin.loadedEvidence === undefined ? {} : { loadedEvidence: plugin.loadedEvidence }),
      })),
      bundleOrder: inventory?.bundleOrder ?? [],
      rowOrder: inventory?.rowOrder ?? [],
      rows: inventory?.rows ?? [],
    },
  }
}
