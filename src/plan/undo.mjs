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
  if (item === null) return null;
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

function assertPlanRevision(plan) {
  const { revision, ...body } = plan;
  let computed;
  try {
    computed = digestOf(body);
  } catch (error) {
    throw new PlanInputError('invalid-plan', `plan body is not canonical JSON: ${error.message}`);
  }
  if (computed !== revision) {
    throw new PlanInputError('invalid-plan', 'plan revision does not match plan body');
  }
}

function undoRecordBody(record) {
  return {
    version: record.version,
    planRevision: record.planRevision,
    affected: record.affected,
  };
}

function verifyRecordDigest(record) {
  if (typeof record.recordDigest !== 'string' || record.recordDigest.length === 0) {
    throw new PlanInputError('invalid-record', 'persisted undo record has no integrity digest');
  }

  let computed;
  try {
    computed = digestOf(undoRecordBody(record));
  } catch (error) {
    throw new PlanInputError('invalid-record', `undo record body is not canonical JSON: ${error.message}`);
  }
  if (computed !== record.recordDigest) {
    throw new PlanInputError(
      'invalid-record',
      'persisted undo record integrity digest does not match its version, planRevision or affected body',
    );
  }
}

function normalizeCurrentInput(current, absentKeysInput) {
  let items;
  let absentKeys;

  if (Array.isArray(current)) {
    items = current;
    absentKeys = absentKeysInput;
  } else if (current && typeof current === 'object') {
    if (absentKeysInput !== undefined) {
      throw new PlanInputError(
        'invalid-current-coverage',
        'pass absentKeys inside current { items, absentKeys } or as a separate top-level field, not both',
      );
    }
    items = current.items;
    absentKeys = current.absentKeys;
  } else {
    throw new PlanInputError(
      'invalid-current-coverage',
      'current must be an item array or an object { items, absentKeys }',
    );
  }

  if (!Array.isArray(items)) {
    throw new PlanInputError('invalid-current-coverage', 'current items must be an array');
  }
  if (absentKeys === undefined || absentKeys === null) absentKeys = [];
  if (!Array.isArray(absentKeys)) {
    throw new PlanInputError('invalid-current-coverage', 'absentKeys must be an array of logical keys');
  }

  const seen = new Set();
  for (const key of absentKeys) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new PlanInputError('invalid-current-coverage', 'absentKeys must contain non-empty logical keys');
    }
    if (seen.has(key)) {
      throw new PlanInputError('invalid-current-coverage', `absentKeys repeats ${key}`);
    }
    seen.add(key);
  }

  return { items, absentKeys };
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
  assertPlanRevision(plan);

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

  const record = { version: 1, planRevision: plan.revision, affected };
  return { ...record, recordDigest: digestOf(record) };
}

export function undoPlan({ record, current, absentKeys } = {}) {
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

  verifyRecordDigest(record);

  const currentInput = normalizeCurrentInput(current, absentKeys);
  const currentMap = indexItems(currentInput.items, 'current');
  const affectedKeys = new Set(normalized.map((entry) => entry.key));
  const declaredAbsent = new Set(currentInput.absentKeys);

  for (const key of declaredAbsent) {
    if (!affectedKeys.has(key)) {
      throw new PlanInputError(
        'invalid-current-coverage',
        `absent key ${key} is not an affected key in this undo record`,
      );
    }
  }

  for (const entry of normalized) {
    const present = currentMap.has(entry.key);
    const absent = declaredAbsent.has(entry.key);
    if (present && absent) {
      throw new PlanInputError(
        'invalid-current-coverage',
        `affected key ${entry.key} is both present in current and listed in absentKeys`,
      );
    }
    if (!present && !absent) {
      throw new PlanInputError(
        'invalid-current-coverage',
        `affected key ${entry.key} is missing from current; pass its full current item or list it in absentKeys after checking all categories`,
      );
    }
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
