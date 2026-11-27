import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  createUndoRecord,
  undoPlan,
  PlanInputError,
} from '../../src/plan/index.mjs';
import { sameVersions, setting } from './helpers.mjs';

function pullPlan() {
  const base = [setting('setting:a', 1)];
  const local = [setting('setting:a', 1)];
  const remote = [setting('setting:a', 2)];
  return buildPlan({ base, local, remote, versions: sameVersions });
}

test('createUndoRecord rejects a JSON plan whose body no longer matches its revision', () => {
  const plan = JSON.parse(JSON.stringify(pullPlan()));
  plan.items[0].previousLocal = null;

  assert.throws(
    () => createUndoRecord({ plan }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-plan',
  );

  const sidesTampered = JSON.parse(JSON.stringify(pullPlan()));
  sidesTampered.sides.local[0].from.value = 9;
  assert.throws(
    () => createUndoRecord({ plan: sidesTampered }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-plan',
  );
});

test('persisted undo slots accept literal null only and reject own undefined', () => {
  const plan = pullPlan();
  const record = JSON.parse(JSON.stringify(createUndoRecord({ plan })));
  record.affected[0].before = undefined;

  assert.throws(
    () => undoPlan({ record, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );

  const afterUndefined = JSON.parse(JSON.stringify(createUndoRecord({ plan })));
  afterUndefined.affected[0].after = undefined;
  assert.throws(
    () => undoPlan({ record: afterUndefined, current: [] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('sparse array values normalize to persisted JSON null instead of empty arrays', () => {
  const base = [setting('setting:a', [])];
  const local = [setting('setting:a', Array(1))];
  const remote = [setting('setting:a', [1])];
  const plan = buildPlan({ base, local, remote, versions: sameVersions });

  assert.equal(plan.status, 'conflict');

  const persistedLocal = JSON.parse(JSON.stringify(local));
  const persistedPlan = buildPlan({ base, local: persistedLocal, remote, versions: sameVersions });
  assert.equal(persistedPlan.status, 'conflict');
  assert.equal(plan.revision, persistedPlan.revision);
});

test('sparse array drift blocks undo instead of deleting the applied key', () => {
  const remote = [setting('setting:a', [])];
  const plan = buildPlan({
    mode: 'follow-server',
    local: [],
    remote,
    versions: sameVersions,
  });
  const record = createUndoRecord({ plan });
  const current = [setting('setting:a', Array(1))];

  const undo = undoPlan({ record, current });

  assert.equal(undo.status, 'blocked');
  assert.deepEqual(undo.keys, ['setting:a']);
  assert.deepEqual(undo.actions, []);
});

test('undo refuses a category-filtered current list that cannot prove affected absence', () => {
  const item = setting('setting:a', 1, { category: 'config' });
  const plan = buildPlan({
    mode: 'follow-server',
    base: [item],
    local: [item],
    remote: [],
    versions: sameVersions,
    categories: ['config'],
  });
  assert.equal(plan.status, 'ready');
  const record = createUndoRecord({ plan });

  assert.throws(
    () => undoPlan({ record, current: [] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-current-coverage',
  );
});

test('out-of-scope mixed kinds do not perturb a ready plan revision', () => {
  const configBase = setting('setting:a', 1, { category: 'config' });
  const configRemote = setting('setting:a', 2, { category: 'config' });

  const baseline = buildPlan({
    base: [configBase],
    local: [configBase],
    remote: [configRemote],
    versions: sameVersions,
    categories: ['config'],
  });

  const plan = buildPlan({
    base: [configBase],
    local: [
      configBase,
      { key: 'item:x', kind: 'setting', value: 1, category: 'instructions' },
    ],
    remote: [
      configRemote,
      { key: 'item:x', kind: 'file', fingerprint: 'sha256:x', ref: 'blob:x', category: 'skills' },
    ],
    versions: sameVersions,
    categories: ['config'],
  });

  assert.equal(plan.status, 'ready');
  assert.deepEqual(plan.excluded, []);
  assert.equal(plan.revision, baseline.revision);
});

test('undo current coverage requires every affected key to be present or explicitly absent', () => {
  const item = setting('setting:a', 1, { category: 'config' });
  const plan = buildPlan({
    mode: 'follow-server',
    base: [item],
    local: [item],
    remote: [],
    versions: sameVersions,
    categories: ['config'],
  });
  const record = createUndoRecord({ plan });

  const covered = undoPlan({
    record,
    current: { items: [], absentKeys: ['setting:a'] },
  });
  assert.equal(covered.status, 'ready');
  assert.deepEqual(covered.actions, [{ key: 'setting:a', kind: 'setting', action: 'restore', item }]);

  const legacy = undoPlan({ record, current: [], absentKeys: ['setting:a'] });
  assert.equal(legacy.status, 'ready');

  assert.throws(
    () =>
      undoPlan({
        record,
        current: { items: [setting('setting:a', 1, { category: 'config' })], absentKeys: ['setting:a'] },
      }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-current-coverage',
  );

  assert.throws(
    () =>
      undoPlan({
        record,
        current: { items: [], absentKeys: ['setting:a', 'setting:other'] },
      }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-current-coverage',
  );
});

test('undo with a full current lookup blocks a key reintroduced under another category', () => {
  const item = setting('setting:a', 1, { category: 'config' });
  const plan = buildPlan({
    mode: 'follow-server',
    base: [item],
    local: [item],
    remote: [],
    versions: sameVersions,
    categories: ['config'],
  });
  const record = createUndoRecord({ plan });

  const undo = undoPlan({
    record,
    current: {
      items: [setting('setting:a', 2, { category: 'instructions' })],
      absentKeys: [],
    },
  });

  assert.equal(undo.status, 'blocked');
  assert.equal(undo.reason, 'newer-local-edits');
  assert.deepEqual(undo.keys, ['setting:a']);
  assert.deepEqual(undo.actions, []);
});
