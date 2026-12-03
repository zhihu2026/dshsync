import { isDeepStrictEqual } from 'node:util'
import { isAlias, isMap, isScalar, isSeq, parseDocument, visit } from './vendor/yaml/dist/index.js'
import { classifyField, collectPortableConfig, createPortablePolicy, decodeConfigFieldPath, FIELD_PORTABILITY, isPackageName, validatePortableValue } from '../snapshot/policy.mjs'
import { rowHasCondition, targetFacts } from '../snapshot/facts.mjs'
import { isPlainObject } from './util.mjs'

const entryKeys = new Set(['id', 'name', 'disabled', 'config'])

function parsePatch(text) {
  const document = parseDocument(text ?? '[]\n', {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value) => value }],
  })
  if (document.errors.length > 0 || !isSeq(document.contents)) throw new Error('the Profile patch is not a readable YAML sequence')
  return document
}

function profileEntries(document) {
  const result = []
  for (const patch of document.contents.items) {
    if (!isMap(patch) || patch.has('id')) continue
    const sequence = patch.get('insert', true)
    if (isSeq(sequence)) {
      for (const [index, node] of sequence.items.entries()) {
        if (isMap(node) && typeof node.get('id') === 'string') result.push({ id: node.get('id'), node, sequence, index })
      }
    }
  }
  return result
}

export function profileRowDeclarations(text) {
  const declarations = new Map()
  for (const { id, node } of profileEntries(parsePatch(text))) {
    declarations.set(id, declarations.has(id) ? null : node.get('name'))
  }
  return declarations
}

export function profileOverlayIds(text, overlays = []) {
  const result = new Set()
  visit(parsePatch(text), {
    Map(_key, node) {
      const id = node.get('id')
      if (typeof id === 'string') result.add(id)
    },
  })
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (isPlainObject(value)) {
      if (typeof value.id === 'string') result.add(value.id)
      Object.values(value).forEach(walk)
    }
  }
  walk(overlays)
  return result
}

function overrideEntries(document, row) {
  return document.contents.items.filter((node) => isMap(node) && node.get('id') === row.id && !node.has('insert')
    && (!node.has('name') || node.get('name') === row.moduleName))
}

function safeNodeKeys(node, allowed) {
  let safe = node.items.every(({ key }) => isScalar(key) && allowed.has(key.value))
  visit(node, (_key, child) => {
    if (isAlias(child) || child?.anchor || child?.tag) safe = false
  })
  return safe
}

function plainConfig(node, document) {
  if (node === undefined) return {}
  if (!isMap(node)) throw new Error('the row config is not a mapping')
  return node.toJSON(null, { doc: document, anchors: new Map(), maxAliasCount: 0 })
}

function editLeaf(document, destination, segments, change) {
  let parent = destination.get('config', true)
  if (parent === undefined && change.remove) return
  if (parent === undefined) {
    destination.set('config', document.createNode({}))
    parent = destination.get('config', true)
  }
  for (const segment of segments.slice(0, -1)) {
    if (!isMap(parent) || parent.anchor || parent.tag) throw new Error('the config path has a protected or non-map ancestor')
    if (!parent.has(segment) && change.remove) return
    if (!parent.has(segment)) parent.set(segment, document.createNode({}))
    parent = parent.get(segment, true)
  }
  if (!isMap(parent) || parent.anchor || parent.tag) throw new Error('the config path has a protected or non-map parent')
  const name = segments.at(-1)
  const current = parent.get(name, true)
  if (current?.anchor || current?.tag || (current !== undefined && !isScalar(current) && !isSeq(current))) {
    throw new Error('the config leaf is not a portable scalar or list')
  }
  if (change.remove) parent.delete(name)
  else parent.set(name, document.createNode(change.value))
}

function configLeaves(config, prefix = []) {
  return Object.entries(config).flatMap(([key, value]) => isPlainObject(value)
    ? configLeaves(value, [...prefix, key])
    : [{ segments: [...prefix, key], value }])
}

function orderByBundle(ids, bundles, rows) {
  const positions = new Map(bundles.map((slot, index) => [slot, index]))
  const rank = (id) => positions.get(rows.get(id)?.slot)
  if (ids.some((id) => rank(id) === undefined)) return undefined
  return [...ids].sort((left, right) => rank(left) - rank(right))
}

function refusal(code, message) {
  return { ok: false, code, message }
}

export function planProfileRows({ state, inventory, request, changes, installPlans, removePlans }) {
  const currentRows = inventory.rows ?? []
  const byId = new Map(currentRows.map((row) => [row.id, row]))
  const removes = request.rows.deletes ?? []
  const desiredOrder = request.order.effectiveRows
  const facts = targetFacts({ ...request.target, installed: inventory.plugins, rows: currentRows })
  const protectedIds = new Set([...facts.protectedRowIds, ...(inventory.protectedRowIds ?? [])])
  const policy = request.portablePolicy ?? createPortablePolicy()
  const installing = new Set(installPlans.map((plan) => plan.slot ?? plan.name))
  const blockedRow = (row) => row === undefined || row.managed !== true || protectedIds.has(row.id)
    || rowHasCondition(row) || row.disabledRaw !== undefined || state.higherIds.has(row.id)
  const validateLocalContents = (node, document, plugin) => {
    if (!safeNodeKeys(node, entryKeys) || node.anchor || node.tag) return false
    if (node.has('disabled') && typeof node.get('disabled') !== 'boolean') return false
    const config = plainConfig(node.get('config', true), document)
    return collectPortableConfig({ pluginName: plugin, config, policy }).omissions.length === 0
  }
  try {
    const document = parsePatch(state.text)
    const original = profileEntries(document)
    const originals = Map.groupBy(original, (entry) => entry.id)
    const deleted = new Set()
    const handledChanges = new Set()
    const handledUnsets = new Set()
    const touched = new Set()
    const created = new Set()
    const enabled = new Map()
    const requiredIds = []
    let changed = false
    for (const removal of removes) {
      const row = byId.get(removal.id)
      const entries = originals.get(removal.id) ?? []
      if (blockedRow(row) || row.origin !== 'profile' || row.name !== removal.name || row.slot !== removal.slot
        || entries.length !== 1 || entries[0].node.get('name') !== row.moduleName) {
        return refusal('row-removal-unsupported', 'the row is not a unique, writable Profile declaration of the approved slot')
      }
      const overrides = overrideEntries(document, row)
      if (![entries[0].node, ...overrides].every((node) => validateLocalContents(node, document, row.name))) {
        return refusal('row-has-local-config', 'the Profile row contains local or unclassified data')
      }
      deleted.add(removal.id)
      touched.add(removal.id)
      entries[0].sequence.items = entries[0].sequence.items.filter((node) => node !== entries[0].node)
      document.contents.items = document.contents.items.filter((node) => !overrides.includes(node))
      changed = true
    }
    const effectsFor = (id) => {
      const row = byId.get(id)
      if (row?.origin === undefined) return null
      if (blockedRow(row) || deleted.has(id)) throw new Error('the approved row changed, is protected or has a higher-priority overlay')
      const entries = originals.get(id) ?? []
      if (row.origin === 'profile' && (entries.length !== 1 || entries[0].node.get('name') !== row.moduleName)) {
        throw new Error('the Profile declaration is ambiguous')
      }
      const overrides = overrideEntries(document, row)
      const override = (key) => overrides.findLast((node) => node.has(key))
      const destination = entries[0]?.node
      const append = (key, value) => {
        const node = document.createNode({ id, name: row.moduleName, [key]: value })
        document.contents.add(node)
        overrides.push(node)
        return node
      }
      return { row, config: () => override('config') ?? destination ?? append('config', row.config ?? {}),
        disable: () => override('disabled') ?? destination ?? append('disabled', row.disabled) }
    }
    for (const change of changes) {
      let effects = effectsFor(change.id)
      if (effects === null && change.patch === 'create' && typeof change.disabled === 'boolean' && !state.higherIds.has(change.id)) {
        const candidates = (inventory.plugins ?? []).filter((plugin) => plugin.name === change.name && plugin.source
          && plugin.source.kind !== 'built-in' && plugin.source.kind !== 'local' && plugin.contentFingerprint
          && !installing.has(plugin.slot ?? plugin.name) && isPackageName(plugin.slot ?? plugin.name))
        if (candidates.length === 1 && !originals.has(change.id) && !byId.has(change.id)) {
          const row = document.createNode({ id: change.id, name: candidates[0].slot ?? change.name, disabled: change.disabled ?? false })
          document.contents.add(document.createNode({ insert: [] }))
          document.contents.items.at(-1).get('insert', true).add(row)
          effects = { row: { id: change.id, name: change.name }, config: () => row, disable: () => row }
          created.add(change.id)
          enabled.set(change.id, change.disabled !== true)
          if (change.disabled !== true) requiredIds.push(change.id)
          changed = true
        }
      }
      if (effects === null) continue
      if (effects.row.name !== change.name) return refusal('row-protected', 'the row name changed after approval')
      for (const leaf of configLeaves(change.config)) {
        const descriptor = classifyField(policy, change.name, leaf.segments)
        if (!validatePortableValue(descriptor, leaf.value).ok) return refusal('privacy-violation', 'the approved row field is not portable')
        editLeaf(document, effects.config(), leaf.segments, leaf)
        changed = true
      }
      if (typeof change.disabled === 'boolean' && change.disabled !== effects.row.disabled) {
        effects.disable().set('disabled', change.disabled)
        enabled.set(change.id, !change.disabled)
        if (!change.disabled) requiredIds.push(change.id)
        changed = true
      }
      handledChanges.add(change.id)
      touched.add(change.id)
    }
    for (const unset of request.rows.unset ?? []) {
      const effects = effectsFor(unset.rowId)
      if (effects === null) continue
      const segments = decodeConfigFieldPath(unset.field)
      if (segments === undefined) return refusal('invalid-config', 'the field path is invalid')
      if (classifyField(policy, effects.row.name, segments).portability !== FIELD_PORTABILITY.PORTABLE) {
        return refusal('privacy-violation', 'the approved row field is not portable')
      }
      editLeaf(document, effects.config(), segments, { remove: true })
      handledUnsets.add(unset)
      touched.add(unset.rowId)
      changed = true
    }
    const expected = new Set(inventory.rowOrder ?? [])
    const removedSlots = new Set(removePlans.map((plan) => plan.slot ?? plan.name))
    for (const row of currentRows) {
      if (removedSlots.has(row.slot) && row.origin === 'bundle') deleted.add(row.id)
    }
    for (const id of deleted) expected.delete(id)
    for (const [id, isEnabled] of enabled) {
      if (isEnabled) expected.add(id)
      else expected.delete(id)
    }
    let inheritedOrder = (inventory.rowSequence ?? inventory.rowOrder ?? [])
      .filter((id) => byId.get(id)?.origin !== 'profile' && expected.has(id))
    if (request.order.bundles !== null && isDeepStrictEqual(orderByBundle(inheritedOrder, inventory.bundleOrder ?? [], byId), inheritedOrder)) {
      inheritedOrder = orderByBundle(inheritedOrder, request.order.bundles, byId) ?? inheritedOrder
    }
    const ownOrder = profileEntries(document).filter(({ id }) => expected.has(id) && !inheritedOrder.includes(id))
    const naturalOrder = [...inheritedOrder, ...ownOrder.map(({ id }) => id)]
    let rowOrder = null
    if (desiredOrder !== undefined) {
      const pending = new Set(changes.filter((change) => change.patch === 'create' && change.disabled === false
        && !handledChanges.has(change.id) && installPlans.some((plan) => plan.name === change.name)).map((change) => change.id))
      const existingDesired = desiredOrder.filter((id) => !pending.has(id))
      if (new Set(desiredOrder).size !== desiredOrder.length || !isDeepStrictEqual(new Set(existingDesired), expected)) {
        return refusal('row-order-unsupported', 'the Host cannot prove the requested enabled-row membership')
      }
      if (!isDeepStrictEqual(naturalOrder, existingDesired)) {
        if (!isDeepStrictEqual(existingDesired.slice(0, inheritedOrder.length), inheritedOrder)) {
          return refusal('row-order-unsupported', 'the Profile cannot move the inherited row layers')
        }
        const desiredOwnOrder = existingDesired.slice(inheritedOrder.length)
        const ownById = new Map(ownOrder.map((entry) => [entry.id, entry.node]))
        for (const [index, entry] of ownOrder.entries()) {
          if (entry.id === desiredOwnOrder[index]) continue
          const replacement = ownById.get(desiredOwnOrder[index])
          if (blockedRow(byId.get(entry.id)) || replacement === undefined || entry.node.anchor || replacement.anchor) {
            return refusal('row-order-unsupported', 'the Profile cannot move a protected or unowned row')
          }
          entry.sequence.items[entry.index] = replacement
          changed = true
        }
      }
      rowOrder = desiredOrder
    } else if (removes.length > 0) rowOrder = naturalOrder
    if (!changed) return { ok: true, handledChanges, handledUnsets, rowOrder, deleted }
    document.contents.flow = false
    const text = document.toString()
    parsePatch(text)
    return { ok: true, handledChanges, handledUnsets, rowOrder, deleted,
      effect: { before: state.image, after: { ...state.image, text, mode: state.image.mode ?? 0o600 },
        requiredIds, touched: [...touched], created: [...created] } }
  } catch {
    return refusal('profile-patch-unsupported', 'the approved Profile changes could not be represented safely')
  }
}
