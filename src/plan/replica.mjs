import { canonicalJson, itemFingerprint, logicalPathKey, sha256Digest } from '../snapshot/canonical.mjs';
import { validateSnapshotFiles } from '../snapshot/layout.mjs';
import { validateOrderItems } from '../snapshot/orders.mjs';
import { decodeConfigFieldPath } from '../snapshot/policy.mjs';
import {
  OMISSION_SUBJECT,
  isPluginIdentity,
  normalizeOmission,
  normalizeOmissions,
  omissionCovers,
  parsePluginKey,
} from '../sync/omissions.mjs';
import { normalizeCategories } from '../sync/settings.mjs';
import {
  bundleKey,
  compare,
  describeKey,
  dot,
  emitReplica,
  frontier,
  generationDeleted,
  generationId,
  indexObservation,
  invalid,
  isObject,
  readReplica,
  rowKey,
  scopeKey,
  sequenceOf,
  validDevice,
  validTime,
} from './replica-format.mjs';
import { capturedRowSlot, legacyRowValue, withRowSlot } from './replica-rows.mjs';
import { orderMembers, projectedItems, projectReplica } from './replica-view.mjs';

export function emptyReplica() {
  return { formatVersion: 2, clock: {}, generations: [], blobs: {} };
}

export function validateReplica(replica) {
  readReplica(replica);
  return replica;
}

function compact(state) {
  for (const record of state.byId.values()) {
    record.writes = generationDeleted(record, state.byId) ? [] : frontier(record.writes);
  }
  return state;
}

function mergeClock(left, right) {
  const clock = { ...left };
  for (const [deviceId, sequence] of Object.entries(right)) {
    if (sequence > sequenceOf(clock, deviceId)) clock[deviceId] = sequence;
  }
  return clock;
}

function unionEvents(left, right, byDot) {
  const byId = new Map(left.byId);
  for (const record of right.byId.values()) {
    const existing = byId.get(record.id);
    if (!existing) byId.set(record.id, { ...record, writes: [], deletes: [] });
    const updated = byId.get(record.id);
    for (const group of ['writes', 'deletes']) {
      const events = [...updated[group]];
      for (const event of record[group]) {
        const previous = byDot.get(dot(event));
        if (previous) {
          if (previous.id !== record.id || previous.group !== group || canonicalJson(previous.event) !== canonicalJson(event)) {
            invalid('replica event identity names different edits');
          }
        } else {
          events.push(event);
          byDot.set(dot(event), { id: record.id, group, event });
        }
      }
      updated[group] = events;
    }
  }
  return byId;
}

function mergeOrderObservations(left, right) {
  const merged = { ...left };
  for (const [device, observations] of Object.entries(right)) {
    const orders = { ...merged[device] };
    for (const [key, observation] of Object.entries(observations)) {
      const earlier = orders[key];
      if (!earlier || earlier.sequence < observation.sequence) orders[key] = observation;
      else if (earlier.sequence === observation.sequence && canonicalJson(earlier.value) !== canonicalJson(observation.value)) {
        invalid('replica order observation identity names different orders');
      }
    }
    merged[device] = orders;
  }
  return merged;
}

export function mergeReplicas(left, right) {
  const a = readReplica(left);
  const b = readReplica(right);
  const events = new Map();
  for (const record of a.byId.values()) {
    for (const group of ['writes', 'deletes']) {
      for (const event of record[group]) events.set(dot(event), { id: record.id, group, event });
    }
  }
  const state = {
    byId: unionEvents(a, b, events),
    clock: mergeClock(a.clock, b.clock),
    blobs: new Map([...a.blobs, ...b.blobs]),
    orderObservations: mergeOrderObservations(a.orderObservations, b.orderObservations),
  };
  return validateReplica(emitReplica(compact(state)));
}

export function materializeReplica(replica) {
  const state = readReplica(replica);
  const items = projectedItems(projectReplica(state));
  const blobs = new Map();
  for (const { value } of validateSnapshotFiles(items)) {
    const { contentDigest } = value;
    if (!blobs.has(contentDigest)) blobs.set(contentDigest, Buffer.from(state.blobs.get(contentDigest), 'base64'));
  }
  validateOrderItems(items);
  return { items: structuredClone(items), blobs };
}

function createObservation(state, { deviceId, editTimes, blobs, pending }) {
  let sequence = Object.values(state.clock).reduce((maximum, value) => Math.max(maximum, value), 0);
  state.clock = { ...state.clock };
  const next = projectReplica(state);
  const live = new Set([...next.values()].map(({ record }) => record.id));
  const frozen = new Set();

  function stamp(key) {
    if (sequence >= Number.MAX_SAFE_INTEGER) invalid('replica sequence exhausted');
    sequence += 1;
    const event = { deviceId, sequence, context: { ...state.clock }, editTime: editTimes[key] ?? null };
    state.clock[deviceId] = sequence;
    return event;
  }

  function forget(key) {
    const previous = next.get(key);
    if (previous) live.delete(previous.record.id);
    next.delete(key);
  }

  function remove(key) {
    const previous = next.get(key);
    if (!previous) return;
    const { record } = previous;
    const tombstone = stamp(previous.item?.key ?? key);
    const deleted = { ...record, writes: [], deletes: [...record.deletes, tombstone] };
    state.byId.set(record.id, deleted);
    state.latest.set(scopeKey(record.key, record.parent), deleted);
    forget(key);
  }

  function save(key, parent, item, members) {
    const previous = next.get(key);
    if (previous?.record.parent === parent && members === undefined) {
      const fingerprint = item?.fingerprint;
      if (previous.item?.fingerprint === fingerprint
        || (pending && previous.event.deviceId === deviceId && previous.event.item?.fingerprint === fingerprint)) return;
    }
    if (previous && previous.record.parent !== parent) {
      if (previous.record.parent !== null && !live.has(previous.record.parent)) forget(key);
      else remove(key);
    }
    const scope = scopeKey(key, parent);
    const current = state.latest.get(scope);
    const generation = current ? current.generation + Number(current.deletes.length !== 0) : 1;
    if (!Number.isSafeInteger(generation)) invalid('replica generation exhausted');
    const description = current?.description ?? describeKey(key);
    const record = { key, parent, generation, description, writes: [], deletes: [] };
    record.id = generationId(record);
    const event = stamp(item?.key ?? key);
    const priorFile = previous?.item;
    if (item?.kind === 'file' && priorFile?.kind === 'file'
      && item.value.contentDigest === priorFile.value.contentDigest && item.value.mode !== priorFile.value.mode) {
      event.editTime = null;
    }
    let timeFloor = null;
    if (generation === current?.generation) {
      for (const write of current.writes) {
        if (write.timeFloor !== null && (timeFloor === null || write.timeFloor > timeFloor)) timeFloor = write.timeFloor;
      }
    }
    if (event.editTime !== null && timeFloor !== null && event.editTime < timeFloor) event.editTime = null;
    if (event.editTime !== null) timeFloor = event.editTime;
    record.writes = [{ ...event, timeFloor, item, ...(members === undefined ? {} : { members }) }];
    if (item?.kind === 'file') {
      const { contentDigest } = item.value;
      const bytes = blobs.get(contentDigest);
      if (bytes !== undefined) {
        if (!(bytes instanceof Uint8Array) || sha256Digest(bytes) !== contentDigest) invalid(`invalid observed file bytes for ${item.key}`);
        state.blobs.set(contentDigest, Buffer.from(bytes).toString('base64'));
      }
      if (!state.blobs.has(contentDigest)) invalid(`missing observed file bytes for ${item.key}`);
    }
    state.byId.set(record.id, record);
    state.latest.set(scope, record);
    live.add(record.id);
    next.set(key, { record, event: record.writes[0], item });
  }

  return { next, live, frozen, save, forget, remove };
}

function explicitExclusions(records) {
  const rows = new Set();
  const slots = new Set();
  const fields = new Map();
  for (const record of records) {
    if (normalizeOmission(record).subject !== OMISSION_SUBJECT.NONE) continue;
    const { reason, path, slot } = record;
    const rowId = record.rowId ?? path;
    if (['row-excluded', 'device-local-row'].includes(reason) && typeof rowId === 'string' && rowId !== '$') rows.add(rowId);
    if (reason === 'built-in-not-portable' && isPluginIdentity(slot ?? record.scope)) slots.add(slot ?? record.scope);
    const name = isPluginIdentity(record.name) ? record.name : record.scope;
    const field = record.field ?? path;
    if (['device-local-field', 'secret-field', 'protected-field'].includes(reason)
      && isPluginIdentity(name) && typeof field === 'string') {
      if (!fields.has(name)) fields.set(name, new Set());
      fields.get(name).add(field);
    }
  }
  return { rows, slots, fields };
}

function excludedItem(excluded, item) {
  if (item.kind === 'plugin') return excluded.slots.has(item.value.slot ?? item.value.name);
  const parsed = parsePluginKey(item.key);
  if (!parsed) return false;
  if (excluded.rows.has(parsed.id)) return true;
  if (parsed.kind !== 'config') return false;
  const fields = excluded.fields.get(parsed.plugin);
  return fields?.has(decodeConfigFieldPath(parsed.field).join('.')) === true;
}

function createOmissionCoverage(records, items, local) {
  const omissions = normalizeOmissions(records);
  const excluded = explicitExclusions(records);
  const filesLimited = omissions.some(({ reason }) => reason === 'total-too-large' || reason === 'too-many-files');
  const global = omissions.some(({ subject }) => subject === OMISSION_SUBJECT.GLOBAL);
  return (item) => {
    if (item === null || global) return global;
    if (!local.has(item.key) && ((filesLimited && item.kind === 'file') || excludedItem(excluded, item))) return true;
    for (const omission of omissions) {
      if (omissionCovers(omission, item, items, local)) return true;
      if (omission.subject === OMISSION_SUBJECT.FILE && omission.filePath !== null && item.kind === 'file') {
        const filePath = logicalPathKey(omission.filePath);
        const path = logicalPathKey(item.value.path);
        if (omissionCovers({ ...omission, filePath }, { ...item, value: { ...item.value, path } }, items, local)) return true;
      }
    }
    return false;
  };
}

function updateItem(context, key, given, parent, sample = given?.item ?? context.next.get(key)?.item ?? null) {
  const previous = context.next.get(key);
  if (parent === undefined) {
    context.forget(key);
    return;
  }
  if ((!given && context.frozen.has(parent)) || context.covered(sample)) {
    if (previous) context.frozen.add(previous.record.id);
    return;
  }
  if (!given) context.remove(key);
  else if (given.item !== null || !previous || previous.record.parent !== parent) context.save(key, parent, given.item);
}

function keysOfTypes(context, types, additional = []) {
  const keys = new Set(additional);
  for (const [key, { record }] of context.next) {
    if (context.categories.has(record.description.category) && types.includes(record.description.type)) keys.add(key);
  }
  for (const [key, { description }] of context.observed) if (types.includes(description.type)) keys.add(key);
  return [...keys].sort(compare);
}

function captureRows(context) {
  const { observed, next, live } = context;
  const impliedRows = new Map();
  for (const { item, description } of observed.values()) {
    if (description.type === 'config') impliedRows.set(description.parentKey, item);
  }
  const uncertainRows = new Set();
  for (const [key, { item, record }] of next) {
    if (record.description.type === 'config' && !observed.has(key) && context.covered(item)) {
      uncertainRows.add(record.description.parentKey);
    }
  }
  for (const key of keysOfTypes(context, ['row'], impliedRows.keys())) {
    const previous = next.get(key);
    const observedItem = observed.get(key)?.item;
    const explicit = capturedRowSlot(observedItem);
    const owner = previous?.record.parent ?? null;
    const unresolved = previous?.item && owner === null && previous.item.value.slot === undefined;
    // An observed owner cannot retroactively change the identity of a legacy generation.
    let item = observedItem;
    if (unresolved) item = legacyRowValue(item);
    else if (item && explicit === item.value.name && previous?.item?.value.slot === explicit) {
      item = withRowSlot(item, explicit);
    }
    const field = impliedRows.get(key);
    const present = item || field ? { item: item ?? null } : undefined;
    let parent;
    if (unresolved) {
      parent = null;
    } else if (explicit !== undefined) {
      const binding = next.get(`plugin:${explicit}`)?.record.id;
      if (binding !== undefined) parent = binding;
      else if (owner === null) parent = null;
    } else if (owner === null || live.has(owner)) {
      parent = owner;
    }
    if (parent !== undefined && previous?.item === null && !present && uncertainRows.has(key)) {
      context.frozen.add(previous.record.id);
      continue;
    }
    updateItem(context, key, present, parent, observedItem ?? previous?.item ?? field ?? { key, kind: 'setting' });
  }
}

function captureBundleMembers(context, localOrder, previousOrder) {
  if (!localOrder) return;
  const memberships = new Set(localOrder.value.map(bundleKey));
  for (const key of keysOfTypes(context, ['bundle'], memberships)) {
    const previous = context.next.get(key);
    const { slot } = previous?.record.description ?? describeKey(key);
    let parent = context.next.get(`plugin:${slot}`)?.record.id ?? null;
    if (previous?.record.parent && !context.live.has(previous.record.parent)) parent = undefined;
    const sample = memberships.has(key) ? localOrder : { ...previousOrder, key: localOrder.key, kind: 'order', value: [slot] };
    updateItem(context, key, memberships.has(key) ? { item: null } : undefined, parent, sample);
  }
}

function captureOrder(context, key, originalMembers) {
  const observed = context.observed.get(key)?.item;
  if (!observed) return;
  const previous = context.next.get(key)?.item;
  if (context.covered(previous ?? observed)) return;
  context.orderInputs.set(key, observed.value);
  const members = orderMembers(context.next, key);
  const local = observed.value.filter((id) => members.has(id));
  if (previous) {
    const priorOrder = context.pendingOrders?.[key]?.value ?? previous.value;
    const newIds = new Set(local);
    const oldIds = new Set(priorOrder);
    const common = (id) => oldIds.has(id) && newIds.has(id) && originalMembers.get(id) === members.get(id);
    const before = priorOrder.filter(common);
    const after = local.filter(common);
    if (before.every((id, index) => id === after[index])) return;
  }
  const item = local.length === observed.value.length ? observed : { ...observed, value: local, fingerprint: itemFingerprint('order', local) };
  context.save(key, null, item, local.map((id) => members.get(id)));
}

function validateObservationOptions(deviceId, editTimes, blobs, omissions) {
  if (!validDevice(deviceId)) invalid('invalid replica device identity');
  if (!isObject(editTimes) || Object.values(editTimes).some((value) => !validTime(value))) invalid('edit times must be milliseconds');
  if (!(blobs instanceof Map)) invalid('blobs must be a Map');
  if (!Array.isArray(omissions)) invalid('omissions must be an array');
}

export function captureReplica({
  base = emptyReplica(), previous = null, items, blobs = new Map(), deviceId, editTimes = {}, categories, omissions = [],
} = {}) {
  validateObservationOptions(deviceId, editTimes, blobs, omissions);
  const scope = new Set(normalizeCategories(categories));
  const observed = indexObservation(items, scope);
  const baseline = readReplica(base ?? emptyReplica());
  const state = previous === null ? baseline : readReplica(previous);
  for (const [device, sequence] of Object.entries(baseline.clock)) {
    if (sequenceOf(state.clock, device) < sequence) invalid('pending replica does not cover its baseline');
  }
  const beforeSequence = sequenceOf(state.clock, deviceId);
  const pending = beforeSequence > sequenceOf(baseline.clock, deviceId);
  const observation = createObservation(state, { deviceId, editTimes, blobs, pending });
  const { next } = observation;
  const previousItems = projectedItems(next);
  const activeRows = orderMembers(next, 'order:rows');
  const activeBundles = orderMembers(next, 'order:bundles');
  const local = new Map([...observed.values()].map(({ item }) => [item.key, item]));
  const covered = createOmissionCoverage(omissions, previousItems, local);
  const pendingOrders = pending ? state.orderObservations[deviceId] : undefined;
  const context = { ...observation, observed, categories: scope, covered, pendingOrders, orderInputs: new Map() };

  for (const key of keysOfTypes(context, ['package', 'file', 'marker'])) {
    updateItem(context, key, observed.get(key), null);
  }
  captureRows(context);
  captureBundleMembers(context, observed.get('order:bundles')?.item, next.get('order:bundles')?.item);
  for (const key of keysOfTypes(context, ['config', 'resource'])) {
    const description = observed.get(key)?.description ?? next.get(key).record.description;
    const parent = next.get(description.parentKey);
    updateItem(context, key, observed.get(key), parent?.record.id);
  }
  captureOrder(context, 'order:rows', activeRows);
  captureOrder(context, 'order:bundles', activeBundles);
  const sequence = sequenceOf(state.clock, deviceId);
  if (sequence > beforeSequence && context.orderInputs.size > 0) {
    const orders = Object.fromEntries([...context.orderInputs].map(([key, value]) => [key, { sequence, value }]));
    state.orderObservations = mergeOrderObservations(state.orderObservations, { [deviceId]: orders });
  }
  return emitReplica(compact(state));
}
