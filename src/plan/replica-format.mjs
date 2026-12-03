import {
  assertSafeRelativePath,
  canonicalJson,
  itemFingerprint,
  logicalPathKey,
  sha256Digest,
} from '../snapshot/canonical.mjs';
import { isDshSyncPackage } from '../snapshot/facts.mjs';
import { assertItemCategory } from '../snapshot/items.mjs';
import { validateSnapshotFiles } from '../snapshot/layout.mjs';
import { validateOrderItems } from '../snapshot/orders.mjs';
import {
  decodeConfigFieldPath,
  encodeConfigFieldPath,
  isPackageName,
  isSensitiveFieldName,
  validatePackageSource,
} from '../snapshot/policy.mjs';
import { parsePluginKey } from '../sync/omissions.mjs';
import { PlanInputError } from './canonical.mjs';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const ROOTS = new Set(['dsh-home', 'agents-home']);
const ORDER_TYPES = new Set(['order:bundles', 'order:rows']);

export function invalid(message) {
  throw new PlanInputError('invalid-replica', message);
}

export function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnly(value, required, optional = []) {
  return isObject(value) && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

export function validDevice(value) {
  return typeof value === 'string' && DEVICE.test(value) && !RESERVED.has(value);
}

function safeMember(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value);
}

export function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function itemKey(item) {
  return item.kind === 'file' ? logicalPathKey(item.key) : item.key;
}

export function rowKey(id, plugin) {
  return `plugin-row:${encodeURIComponent(id)}#${plugin}`;
}

export function bundleKey(slot) {
  return `bundle-member:${slot}`;
}

export function describeKey(key) {
  if (typeof key !== 'string') invalid('generation key must be a string');
  if (ORDER_TYPES.has(key)) return { type: 'order', category: 'plugin' };
  if (key.startsWith('plugin:') || key.startsWith('bundle-member:')) {
    const slot = key.slice(key.indexOf(':') + 1);
    if (!isPackageName(slot) || isDshSyncPackage(slot)) invalid(`invalid package slot ${key}`);
    return { type: key.startsWith('plugin:') ? 'package' : 'bundle', slot, category: 'plugin' };
  }
  const plugin = parsePluginKey(key);
  if (plugin && isPackageName(plugin.plugin) && !isDshSyncPackage(plugin.plugin) && safeMember(plugin.id)) {
    const parentKey = rowKey(plugin.id, plugin.plugin);
    if (plugin.kind === 'row' && key === parentKey) return { ...plugin, type: 'row', category: 'plugin' };
    const field = decodeConfigFieldPath(plugin.field);
    if (field && !field.some(isSensitiveFieldName)
      && key === `plugin-config:${encodeURIComponent(plugin.id)}#${plugin.plugin}#${encodeConfigFieldPath(field)}`) {
      return { ...plugin, type: 'config', category: 'plugin', parentKey };
    }
  }
  const file = /^(?:file:)(instruction|skill)\/([^/]+)\/(.+)$/u.exec(key);
  if (file && ROOTS.has(file[2]) && key === logicalPathKey(key)) {
    const [, category, root, path] = file;
    assertSafeRelativePath(path);
    if (category === 'instruction' && path === 'agents.md') return { type: 'file', category };
    if (category === 'skill') {
      const [directory, child] = path.split('/');
      if (child === undefined && path.endsWith('.md')) return { type: 'file', category };
      const parentKey = `file:skill/${root}/${directory}/skill.md`;
      if (key === parentKey) return { type: 'marker', category };
      if (child !== undefined) return { type: 'resource', category, parentKey };
    }
  }
  invalid(`unsupported generation key ${key}`);
}

function validateOrderValue(item) {
  if (!Array.isArray(item.value) || item.value.length > 10_000) invalid(`invalid order for ${item.key}`);
  const seen = new Set();
  for (const member of item.value) {
    if (!safeMember(member) || seen.has(member) || (item.key === 'order:bundles' && !isPackageName(member))) {
      invalid(`invalid member in ${item.key}`);
    }
    seen.add(member);
  }
}

function validateConfigValue(item) {
  const { value } = item;
  if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  if (Array.isArray(value) && (value.every((member) => typeof member === 'string') || value.every(Number.isInteger))) return;
  invalid(`invalid portable configuration value for ${item.key}`);
}

function validateFileValue(item, description) {
  const { value } = item;
  if (!hasOnly(value, ['root', 'path', 'mode', 'contentDigest']) || typeof value.path !== 'string'
    || (description.type === 'marker' && !value.path.endsWith('/SKILL.md'))) invalid(`invalid file ${item.key}`);
  let files = [item];
  if (description.type === 'resource') {
    const path = `${value.path.split('/')[0]}/SKILL.md`;
    const marker = { ...value, path };
    files = [{ ...item, key: `file:skill/${value.root}/${path}`, value: marker, fingerprint: itemFingerprint('file', marker) }, item];
  }
  validateSnapshotFiles(files);
}

function validateItem(item, description, key) {
  if (!hasOnly(item, ['key', 'kind', 'category', 'value', 'fingerprint'], ['ref'])
    || itemKey(item) !== key || assertItemCategory(item) !== description.category
    || item.fingerprint !== itemFingerprint(item.kind, item.value)) invalid(`invalid item for ${key}`);
  if (item.kind === 'file') {
    validateFileValue(item, description);
    return;
  }
  if (Object.hasOwn(item, 'ref')) invalid(`unexpected blob reference for ${key}`);
  if (description.type === 'row') {
    if (!hasOnly(item.value, ['name', 'disabled'], ['slot']) || item.value.name !== description.plugin
      || typeof item.value.disabled !== 'boolean'
      || (Object.hasOwn(item.value, 'slot') && (!isPackageName(item.value.slot) || isDshSyncPackage(item.value.slot)))) {
      invalid(`invalid plugin row ${key}`);
    }
  } else if (description.type === 'package') {
    const { value } = item;
    if (!hasOnly(value, ['name', 'version', 'source', 'contentFingerprint'], ['slot']) || !isPackageName(value.name)
      || isDshSyncPackage(value.name) || (value.slot ?? value.name) !== description.slot
      || !validatePackageSource({ ...value, alias: description.slot }).ok) invalid(`invalid package ${key}`);
  } else if (description.type === 'order') {
    validateOrderValue(item);
  } else if (description.type === 'config') {
    validateConfigValue(item);
  }
}

export function indexObservation(items, categories) {
  if (!Array.isArray(items)) invalid('items must be an array');
  const result = new Map();
  const rows = new Set();
  for (const item of items) {
    if (!isObject(item)) invalid('each item must be an object');
    if (!categories.has(assertItemCategory(item))) continue;
    const key = itemKey(item);
    const description = describeKey(key);
    validateItem(item, description, key);
    if (result.has(key)) invalid(`duplicate logical key ${key}`);
    if (description.type === 'row') {
      if (rows.has(description.id)) invalid(`duplicate row identity ${description.id}`);
      rows.add(description.id);
    }
    result.set(key, { item, description });
  }
  const scoped = [...result.values()].map(({ item }) => item);
  validateSnapshotFiles(scoped);
  validateOrderItems(scoped);
  return result;
}

export function scopeKey(key, parent) {
  return JSON.stringify([key, parent]);
}

export function generationId({ key, parent, generation }) {
  return sha256Digest(JSON.stringify([key, parent, generation]));
}

export function dot(event) {
  return JSON.stringify([event.deviceId, event.sequence]);
}

export function sequenceOf(clock, deviceId) {
  return Object.hasOwn(clock, deviceId) ? clock[deviceId] : 0;
}

export function sees(event, earlier) {
  return sequenceOf(event.context, earlier.deviceId) >= earlier.sequence;
}

export function compareEvents(left, right) {
  return compare(left.sequence, right.sequence) || compare(left.deviceId, right.deviceId);
}

export function frontier(events) {
  const observed = new Map();
  for (const event of events) {
    for (const [deviceId, sequence] of Object.entries(event.context)) {
      if (sequence > (observed.get(deviceId) ?? 0)) observed.set(deviceId, sequence);
    }
  }
  return events.filter((event) => event.sequence > (observed.get(event.deviceId) ?? 0));
}

export function generationDeleted(generation, byId) {
  for (let current = generation; current; current = byId.get(current.parent)) {
    if (current.deletes.length > 0) return true;
  }
  return false;
}

function validateClock(clock, upper = Infinity) {
  if (!isObject(clock)) invalid('invalid replica clock');
  for (const [device, sequence] of Object.entries(clock)) {
    if (!validDevice(device) || !Number.isSafeInteger(sequence) || sequence < 1 || sequence >= upper) {
      invalid('invalid replica clock entry');
    }
  }
}

function validateStamp(event, clock, writing, order) {
  const fields = ['deviceId', 'sequence', 'context', 'editTime'];
  if (writing) fields.push('item', 'timeFloor');
  if (order) fields.push('members');
  if (!hasOnly(event, fields) || !validDevice(event.deviceId) || !Number.isSafeInteger(event.sequence)
    || event.sequence < 1 || sequenceOf(clock, event.deviceId) < event.sequence
    || (event.editTime !== null && !validTime(event.editTime))) invalid('invalid replica event');
  validateClock(event.context, event.sequence);
  for (const [deviceId, sequence] of Object.entries(event.context)) {
    if (sequenceOf(clock, deviceId) < sequence) invalid('event context exceeds replica clock');
  }
  if (writing && ((event.timeFloor !== null && !validTime(event.timeFloor))
    || (event.editTime !== null && event.timeFloor !== event.editTime))) invalid('invalid event edit time');
}

function validateParent(record, byId) {
  const { type, parentKey, slot } = record.description;
  const parent = byId.get(record.parent);
  if (type === 'row' || type === 'bundle') {
    if (record.parent === null) return;
    if (parent?.description.type !== 'package' || (type === 'bundle' && parent.description.slot !== slot)) {
      invalid(`invalid installation parent for ${record.key}`);
    }
    for (const event of record.writes) {
      if (type === 'row' && event.item && (event.item.value.slot ?? event.item.value.name) !== parent.description.slot) {
        invalid(`instance slot does not match its parent for ${record.key}`);
      }
    }
  } else if (parentKey === undefined ? record.parent !== null : parent?.key !== parentKey) {
    invalid(`invalid generation parent for ${record.key}`);
  }
}

function validateOrderReferences(record, event, byId) {
  const members = event.members;
  if (!Array.isArray(members) || members.length !== event.item.value.length) invalid(`invalid order references for ${record.key}`);
  for (const [at, id] of members.entries()) {
    const member = byId.get(id)?.description;
    const name = event.item.value[at];
    if (record.key === 'order:rows' ? member?.type !== 'row' || member.id !== name
      : member?.type !== 'bundle' || member.slot !== name) invalid(`invalid order member reference for ${record.key}`);
  }
}

function observedEvent(history, sequence) {
  let lower = 0;
  let upper = history.length;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (history[middle].sequence <= sequence) lower = middle + 1;
    else upper = middle;
  }
  return history[lower - 1];
}

function validateDeviceHistory(events) {
  const byDevice = new Map();
  for (const event of events.values()) {
    if (!byDevice.has(event.deviceId)) byDevice.set(event.deviceId, []);
    byDevice.get(event.deviceId).push(event);
  }
  for (const history of byDevice.values()) {
    history.sort(compareEvents);
    for (let index = 1; index < history.length; index += 1) {
      if (!sees(history[index], history[index - 1])) invalid('replica device history has divergent events');
    }
  }
  for (const { context } of events.values()) {
    for (const [device, sequence] of Object.entries(context)) {
      const earlier = observedEvent(byDevice.get(device) ?? [], sequence);
      for (const [seenDevice, seenSequence] of Object.entries(earlier?.context ?? {})) {
        if (sequenceOf(context, seenDevice) < seenSequence) invalid('replica event context is not causally closed');
      }
    }
  }
}

function validateOrderObservations(observations, clock) {
  if (!isObject(observations)) invalid('invalid order observations');
  for (const [device, orders] of Object.entries(observations)) {
    if (!validDevice(device) || !isObject(orders) || Object.keys(orders).length === 0) invalid('invalid order observation owner');
    for (const [key, observation] of Object.entries(orders)) {
      if (!ORDER_TYPES.has(key) || !hasOnly(observation, ['sequence', 'value']) || !Number.isSafeInteger(observation.sequence)
        || observation.sequence < 1 || observation.sequence > sequenceOf(clock, device)) invalid('invalid order observation');
      validateOrderValue({ key, value: observation.value });
    }
  }
}

export function readReplica(replica) {
  if (!hasOnly(replica, ['formatVersion', 'clock', 'generations', 'blobs'], ['orderObservations']) || replica.formatVersion !== 2
    || !Array.isArray(replica.generations) || !isObject(replica.blobs)) invalid('invalid replica format');
  validateClock(replica.clock);
  const orderObservations = Object.hasOwn(replica, 'orderObservations') ? replica.orderObservations : {};
  validateOrderObservations(orderObservations, replica.clock);
  const byId = new Map();
  const latest = new Map();
  const events = new Map();
  const referencedBlobs = new Set();
  for (const input of replica.generations) {
    if (!hasOnly(input, ['key', 'parent', 'generation', 'writes', 'deletes'])
      || (input.parent !== null && (typeof input.parent !== 'string' || !DIGEST.test(input.parent)))
      || !Number.isSafeInteger(input.generation) || input.generation < 1
      || !Array.isArray(input.writes) || !Array.isArray(input.deletes)) invalid('invalid object generation');
    const description = describeKey(input.key);
    const order = description.type === 'order';
    const id = generationId(input);
    if (byId.has(id) || (order && (input.generation !== 1 || input.deletes.length > 0))) {
      invalid(`duplicate or invalid generation for ${input.key}`);
    }
    const record = { ...input, id, description };
    byId.set(id, record);
    const scope = scopeKey(input.key, input.parent);
    if ((latest.get(scope)?.generation ?? 0) < input.generation) latest.set(scope, record);
    for (const [group, writing] of [[input.writes, true], [input.deletes, false]]) {
      for (const event of group) {
        validateStamp(event, replica.clock, writing, order && writing);
        const eventId = dot(event);
        if (events.has(eventId)) invalid('duplicate replica event');
        events.set(eventId, event);
        if (!writing) continue;
        if (event.item === null) {
          if (description.type !== 'row' && description.type !== 'bundle') invalid(`missing item for ${input.key}`);
        } else {
          validateItem(event.item, description, input.key);
          if (event.item.kind === 'file') referencedBlobs.add(event.item.value.contentDigest);
        }
      }
    }
    if (frontier(input.writes).length !== input.writes.length) invalid(`superseded candidates in ${input.key}`);
  }
  for (const record of byId.values()) {
    validateParent(record, byId);
    const killed = generationDeleted(record, byId);
    if ((record.writes.length > 0 && killed) || (record.writes.length === 0 && !killed)) {
      invalid(`invalid live generation for ${record.key}`);
    }
    if (record.generation > 1) {
      const previous = byId.get(generationId({ ...record, generation: record.generation - 1 }));
      if (!previous?.deletes.length || [...record.writes, ...record.deletes].some((event) => (
        !previous.deletes.some((deletion) => sees(event, deletion))
      ))) invalid(`generation for ${record.key} did not observe its previous deletion`);
    }
    if (record.description.type === 'order') {
      for (const event of record.writes) validateOrderReferences(record, event, byId);
    }
  }
  validateDeviceHistory(events);
  const blobs = new Map();
  for (const [digest, encoded] of Object.entries(replica.blobs)) {
    if (!referencedBlobs.has(digest) || typeof encoded !== 'string') invalid(`unexpected blob ${digest}`);
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded || sha256Digest(bytes) !== digest) invalid(`invalid blob ${digest}`);
    blobs.set(digest, encoded);
  }
  if (blobs.size !== referencedBlobs.size) invalid('replica is missing candidate bytes');
  return { byId, latest, blobs, clock: replica.clock, orderObservations };
}

export function emitReplica({ clock, byId, blobs, orderObservations }) {
  const used = new Set();
  const generations = [...byId.values()].sort((left, right) => compare(left.key, right.key)
    || compare(left.parent ?? '', right.parent ?? '') || compare(left.generation, right.generation))
    .map(({ key, parent, generation, writes, deletes }) => {
      const sortEvents = (group) => [...group].sort(compareEvents).map((event) => JSON.parse(canonicalJson(event)));
      for (const { item } of writes) if (item?.kind === 'file') used.add(item.value.contentDigest);
      return { key, parent, generation, writes: sortEvents(writes), deletes: sortEvents(deletes) };
    });
  return {
    formatVersion: 2,
    clock: Object.fromEntries(Object.entries(clock).sort(([left], [right]) => compare(left, right))),
    generations,
    blobs: Object.fromEntries([...used].sort(compare).map((digest) => [digest, blobs.get(digest)])),
    ...(Object.keys(orderObservations).length === 0 ? {} : { orderObservations: JSON.parse(canonicalJson(orderObservations)) }),
  };
}
