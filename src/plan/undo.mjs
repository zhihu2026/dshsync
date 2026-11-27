import {
  PlanInputError,
  cloneItem,
  digestOf,
  indexItems,
  itemContent,
  sameItem,
} from './canonical.mjs';

const LOCAL_MUTATING = new Set(['pull', 'delete-local', 'delete-both']);

function keyOrder(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validateStoredItem(item, label) {
  if (item === null || item === undefined) return null;
  if (typeof item !== 'object' || Array.isArray(item)) {
    throw new PlanInputError('invalid-record', `${label} must be an item or null`);
  }
  if (typeof item.kind !== 'string' || item.kind.length === 0) {
    throw new PlanInputError('invalid-record', `${label} has no kind`);
  }
  const hasFingerprint = Object.hasOwn(item, 'fingerprint');
  if (hasFingerprint && (typeof item.fingerprint !== 'string' || item.fingerprint.length === 0)) {
    throw new PlanInputError('invalid-record', `${label} has an invalid fingerprint`);
  }
  if (!hasFingerprint && !(Object.hasOwn(item, 'value') && item.value !== undefined)) {
    throw new PlanInputError('invalid-record', `${label} needs a value or fingerprint`);
  }
  itemContent(item);
  return item;
}

function sameSlot(current, expected) {
  if (!current && !expected) return true;
  if (!current || !expected) return false;
  return sameItem(current, expected);
}

function finalizeUndo(body) {
  return { ...body, revision: digestOf(body) };
}

export function createUndoRecord({ plan } = {}) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new PlanInputError('invalid-plan', 'createUndoRecord expects a plan object');
  }
  if (plan.status !== 'ready') {
    throw new PlanInputError('plan-not-applicable', `Cannot create an undo record for a ${plan.status} plan`);
  }
  if (typeof plan.revision !== 'string' || plan.revision.length === 0) {
    throw new PlanInputError('invalid-plan', 'plan has no revision token');
  }
  if (!Array.isArray(plan.items)) {
    throw new PlanInputError('invalid-plan', 'plan has no item list');
  }

  const affected = plan.items
    .filter((entry) => LOCAL_MUTATING.has(entry.action))
    .map((entry) => {
      if (typeof entry.key !== 'string' || entry.key.length === 0) {
        throw new PlanInputError('invalid-plan', 'plan item has no logical key');
      }
      const before = entry.previousLocal === null || entry.previousLocal === undefined
        ? null
        : validateStoredItem(cloneItem(entry.previousLocal), `before of ${entry.key}`);
      const after = entry.action === 'pull' && entry.item !== null && entry.item !== undefined
        ? validateStoredItem(cloneItem(entry.item), `after of ${entry.key}`)
        : null;
      return { key: entry.key, kind: entry.kind, before, after };
    })
    .sort((left, right) => keyOrder(left.key, right.key));

  return { version: 1, planRevision: plan.revision, affected };
}

export function undoPlan({ record, current } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new PlanInputError('invalid-record', 'undoPlan expects an undo record');
  }
  if (record.version !== 1) {
    throw new PlanInputError('invalid-record', `undo record version ${String(record.version)} is not supported`);
  }
  if (typeof record.planRevision !== 'string' || record.planRevision.length === 0) {
    throw new PlanInputError('invalid-record', 'undo record has no plan revision');
  }
  if (!Array.isArray(record.affected)) {
    throw new PlanInputError('invalid-record', 'undo record has no affected list');
  }

  const currentMap = indexItems(current, 'current');
  const seen = new Set();
  const changed = [];

  for (const entry of record.affected) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PlanInputError('invalid-record', 'undo record has a malformed affected entry');
    }
    if (typeof entry.key !== 'string' || entry.key.length === 0) {
      throw new PlanInputError('invalid-record', 'undo record affected entry has no key');
    }
    if (seen.has(entry.key)) {
      throw new PlanInputError('invalid-record', `undo record repeats affected key ${entry.key}`);
    }
    seen.add(entry.key);
    validateStoredItem(entry.before, `before of ${entry.key}`);
    validateStoredItem(entry.after, `after of ${entry.key}`);

    const currentItem = currentMap.get(entry.key) ?? null;
    if (!sameSlot(currentItem, entry.after ?? null)) changed.push(entry.key);
  }

  changed.sort(keyOrder);

  if (changed.length > 0) {
    return finalizeUndo({
      status: 'blocked',
      reason: 'newer-local-edits',
      keys: changed,
      actions: [],
      planRevision: record.planRevision,
    });
  }

  const actions = record.affected
    .map((entry) => ({
      key: entry.key,
      kind: entry.kind,
      action: entry.before ? 'restore' : 'delete',
      item: entry.before ? cloneItem(entry.before) : null,
    }))
    .sort((left, right) => keyOrder(left.key, right.key));

  return finalizeUndo({
    status: actions.length > 0 ? 'ready' : 'noop',
    actions,
    planRevision: record.planRevision,
  });
}
