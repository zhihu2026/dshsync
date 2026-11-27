import { createHash } from 'node:crypto';

export class PlanInputError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PlanInputError';
    this.code = code;
    this.details = details;
  }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function canonicalJson(value) {
  if (value === null) return 'null';
  const type = typeof value;

  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new PlanInputError('invalid-json', 'Only finite JSON numbers are supported');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const entries = [];
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      entries.push(entry === undefined ? 'null' : canonicalJson(entry));
    }
    return `[${entries.join(',')}]`;
  }
  if (type === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new PlanInputError('invalid-json', 'Only plain JSON objects are supported');
    }
    const keys = Object.keys(value).sort();
    const fields = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${fields.join(',')}}`;
  }

  throw new PlanInputError('invalid-json', `Unsupported JSON value type: ${type}`);
}

export function digestOf(value) {
  return `sha256:${sha256(canonicalJson(value))}`;
}

export function itemContent(item) {
  if (item.fingerprint !== undefined && item.fingerprint !== null) {
    return canonicalJson({ kind: item.kind, fingerprint: item.fingerprint });
  }
  return canonicalJson({ kind: item.kind, value: item.value });
}

export function cloneItem(item) {
  return item === null || item === undefined ? null : structuredClone(item);
}

export function sameItem(left, right) {
  if (!left || !right) return !left && !right;
  return itemContent(left) === itemContent(right);
}

export function itemCategory(item) {
  return Object.hasOwn(item, 'category') ? item.category : item.kind;
}

export function validateItem(item, label = 'item', code = 'invalid-item') {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new PlanInputError(code, `${label} contains a non-object item`);
  }
  if (typeof item.key !== 'string' || item.key.length === 0) {
    throw new PlanInputError(code, `${label} contains an item without a logical key`);
  }
  if (typeof item.kind !== 'string' || item.kind.length === 0) {
    throw new PlanInputError(code, `${label} item ${item.key} has no kind`);
  }

  const hasFingerprint = Object.hasOwn(item, 'fingerprint');
  if (hasFingerprint && (typeof item.fingerprint !== 'string' || item.fingerprint.length === 0)) {
    throw new PlanInputError(code, `${label} item ${item.key} has an invalid fingerprint`);
  }
  const hasValue = Object.hasOwn(item, 'value') && item.value !== undefined;
  if (!hasFingerprint && !hasValue) {
    throw new PlanInputError(code, `${label} item ${item.key} needs a value or fingerprint`);
  }
  if (Object.hasOwn(item, 'category') && (typeof item.category !== 'string' || item.category.length === 0)) {
    throw new PlanInputError(code, `${label} item ${item.key} has an invalid category`);
  }

  itemContent(item);
  return item;
}

export function indexItems(items, label) {
  if (!Array.isArray(items)) {
    throw new PlanInputError('invalid-items', `${label} must be an array of items`);
  }

  const byKey = new Map();
  for (const item of items) {
    validateItem(item, label);
    if (byKey.has(item.key)) {
      throw new PlanInputError('duplicate-key', `${label} contains duplicate logical key ${item.key}`);
    }
    byKey.set(item.key, item);
  }
  return byKey;
}
