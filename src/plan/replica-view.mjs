import { itemFingerprint, logicalPathKey } from '../snapshot/canonical.mjs';
import { compare, compareEvents, frontier } from './replica-format.mjs';

function winningEvent(events) {
  const timed = events.every(({ editTime }) => editTime !== null);
  return events.reduce((best, current) => {
    const timeOrder = timed ? compare(current.editTime, best.editTime) : 0;
    return (timeOrder || compareEvents(current, best)) > 0 ? current : best;
  });
}

function select(groups, identify, parentActive, entries, active) {
  const byKey = new Map();
  for (const record of groups) {
    if (record.writes.length === 0 || !parentActive(record.parent)) continue;
    const key = identify(record);
    if (!byKey.has(key)) byKey.set(key, new Map());
    const candidates = byKey.get(key);
    for (const event of record.writes) candidates.set(event, record);
  }
  for (const candidates of byKey.values()) {
    const maximal = frontier([...candidates.keys()]);
    const explicit = maximal.filter((event) => event.item !== null);
    const event = winningEvent(explicit.length > 0 ? explicit : maximal);
    const record = candidates.get(event);
    const entry = { record, event, item: event.item };
    entries.set(record.key, entry);
    active.add(record.id);
  }
}

function withValue(item, value) {
  return { ...item, value, fingerprint: itemFingerprint(item.kind, value) };
}

function projectFilePaths(entries) {
  const files = [...entries].filter(([, { item }]) => item?.kind === 'file');
  files.sort(([left], [right]) => compare(left, right));
  const directoryNames = new Map();
  for (const [, { record, item }] of files) {
    if (record.description.type !== 'marker') continue;
    const directory = item.value.path.split('/')[0];
    directoryNames.set(`file:skill/${item.value.root}/${logicalPathKey(directory)}`, directory);
  }
  for (const [key, entry] of files) {
    const { item } = entry;
    const { root, path } = item.value;
    const segments = path.split('/');
    let prefix = `file:${item.category}/${root}`;
    const spelling = [];
    let blocked = false;
    for (const name of segments.slice(0, -1)) {
      prefix = `${prefix}/${logicalPathKey(name)}`;
      if (entries.has(prefix)) {
        blocked = true;
        break;
      }
      if (!directoryNames.has(prefix)) directoryNames.set(prefix, name);
      spelling.push(directoryNames.get(prefix));
    }
    if (blocked) {
      entries.delete(key);
      continue;
    }
    const effectivePath = [...spelling, segments.at(-1)].join('/');
    if (effectivePath !== path) {
      entry.item = { ...withValue(item, { ...item.value, path: effectivePath }), key: `file:${item.category}/${root}/${effectivePath}` };
    }
  }
}

function projectFieldPaths(entries) {
  for (const [key, { record }] of entries) {
    const { type, field } = record.description;
    if (type !== 'config') continue;
    const segments = field.split('.');
    const base = key.slice(0, -field.length);
    const covered = segments.slice(1).some((_, index) => entries.has(`${base}${segments.slice(0, index + 1).join('.')}`));
    if (covered) entries.delete(key);
  }
}

export function orderMembers(entries, key) {
  const members = new Map();
  for (const { record, item } of entries.values()) {
    const { type, id, slot } = record.description;
    if (key === 'order:bundles' && type === 'bundle') members.set(slot, record.id);
    if (key === 'order:rows' && type === 'row' && item?.value.disabled === false) members.set(id, record.id);
  }
  return members;
}

function projectOrders(entries) {
  for (const key of ['order:bundles', 'order:rows']) {
    const entry = entries.get(key);
    if (!entry) continue;
    const members = orderMembers(entries, key);
    const kept = entry.item.value.filter((name, index) => members.get(name) === entry.event.members[index]);
    const seen = new Set(kept);
    const order = [...kept, ...[...members.keys()].filter((name) => !seen.has(name)).sort(compare)];
    entry.item = withValue(entry.item, order);
  }
}

export function projectReplica(state) {
  const groups = new Map();
  for (const record of state.byId.values()) {
    const { type } = record.description;
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(record);
  }
  const entries = new Map();
  const active = new Set();
  const isActive = (parent) => parent === null || active.has(parent);
  for (const type of ['package', 'file', 'marker', 'row', 'bundle', 'resource', 'config', 'order']) {
    const identify = type === 'row' ? (record) => record.description.id : (record) => record.key;
    select(groups.get(type) ?? [], identify, isActive, entries, active);
  }
  projectFilePaths(entries);
  projectFieldPaths(entries);
  projectOrders(entries);
  return entries;
}

export function projectedItems(entries) {
  return [...entries.values()].map(({ item }) => item).filter((item) => item !== null)
    .sort((left, right) => compare(left.key, right.key));
}
