import {
  PlanInputError,
  cloneItem,
  digestOf,
  indexItems,
  itemCategory,
  sameItem,
  validateItem,
} from './canonical.mjs';

const LOCAL_MUTATING = new Set(['pull', 'delete-local', 'delete-both']);

function keyOrder(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validateStoredItem(item, label, code = 'invalid-record') {
  if (item === null || item === undefined) return null;
  validateItem(item, label, code);
  return item;
}

function normalizeAffectedEntry(entry, code) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new PlanInputError(code, 'affected entry must be an object');
  }
  if (typeof entry.key !== 'string' || entry.key.length === 0) {
    throw new PlanInputError(code, 'affected entry has no logical key');
  }
  if (typeof entry.kind !== 'string' || entry.kind.length === 0) {
    throw new PlanInputError(code, `affected entry ${entry.key} has no kind`);
  }
  if (!Object.hasOwn(entry, 'before') || !Object.hasOwn(entry, 'after')) {
    throw new PlanInputError(code, `affected entry ${entry.key} must include explicit before and after fields`);
  }

  const before = validateStoredItem(entry.before, `before of ${entry.key}`, code);
  const after = validateStoredItem(entry.after, `after of ${entry.key}`, code);

  if (before && before.key !== entry.key) {
    throw new PlanInputError(code, `before item key ${before.key} does not match affected key ${entry.key}`);
  }
  if (after && after.key !== entry.key) {
    throw new PlanInputError(code, `after item key ${after.key} does not match affected key ${entry.key}`);
  }
  if (!before && !after) {
    throw new PlanInputError(code, `affected entry ${entry.key} does not represent a local change`);
  }
  if (before && before.kind !== entry.kind) {
    throw new PlanInputError(code, `before item kind ${before.kind} does not match affected kind ${entry.kind}`);
  }
  if (after && after.kind !== entry.kind) {
    throw new PlanInputError(code, `after item kind ${after.kind} does not match affected kind ${entry.kind}`);
  }
  if (before && after && itemCategory(before) !== itemCategory(after)) {
    throw new PlanInputError(code, `affected entry ${entry.key} changes category between before and after`);
  }
  if (before && after && sameItem(before, after)) {
    throw new PlanInputError(code, `affected entry ${entry.key} does not change content`);
  }

  return {
    key: entry.key,
    kind: entry.kind,
    before: before ? cloneItem(before) : null,
    after: after ? cloneItem(after) : null,
  };
}

function sameSlot(current, expected) {
  if (!current && !expected) return true;
  if (!current || !expected) return false;
  return sameItem(current, expected) && itemCategory(current) === itemCategory(expected);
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
      if (typeof entry.kind !== 'string' || entry.kind.length === 0) {
        throw new PlanInputError('invalid-plan', `plan item ${entry.key} has no kind`);
      }
      if (!Object.hasOwn(entry, 'previousLocal') || entry.previousLocal === undefined) {
        throw new PlanInputError('invalid-plan', `plan item ${entry.key} has no explicit previousLocal`);
      }
      if (!Object.hasOwn(entry, 'item') || entry.item === undefined) {
        throw new PlanInputError('invalid-plan', `plan item ${entry.key} has no explicit item field`);
      }
      const isPull = entry.action === 'pull';
      if (isPull && entry.item === null) {
        throw new PlanInputError('invalid-plan', `pull item ${entry.key} has no target item`);
      }
      if (!isPull && entry.item !== null) {
        throw new PlanInputError('invalid-plan', `delete item ${entry.key} must have a null item`);
      }
      const before = entry.previousLocal === null ? null : cloneItem(entry.previousLocal);
      const after = isPull ? cloneItem(entry.item) : null;
      return normalizeAffectedEntry(
        { key: entry.key, kind: entry.kind, before, after },
        'invalid-plan',
      );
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
  const normalized = [];

  for (const entry of record.affected) {
    const affectedEntry = normalizeAffectedEntry(entry, 'invalid-record');
    if (seen.has(affectedEntry.key)) {
      throw new PlanInputError('invalid-record', `undo record repeats affected key ${affectedEntry.key}`);
    }
    seen.add(affectedEntry.key);
    normalized.push(affectedEntry);
  }

  const changed = [];
  for (const entry of normalized) {
    const currentItem = currentMap.get(entry.key) ?? null;
    if (!sameSlot(currentItem, entry.after)) changed.push(entry.key);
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

  const actions = normalized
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
