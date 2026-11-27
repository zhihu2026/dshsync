import test from 'node:test';
import assert from 'node:assert/strict';
import { createUndoRecord, undoPlan, buildPlan, PlanInputError } from '../../src/plan/index.mjs';
import {
  sameVersions,
  setting,
  byKey,
  applyPlanLocally,
  applyUndoActions,
  sorted,
} from './helpers.mjs';

function appliedPlan() {
  const base = [setting('setting:a', 1), setting('setting:b', 1)];
  const local = [setting('setting:a', 1), setting('setting:b', 1)];
  const remote = [setting('setting:a', 2)];
  return buildPlan({ base, local, remote, versions: sameVersions });
}

test('undo restores the local state captured by the preview', () => {
  const plan = appliedPlan();
  assert.equal(byKey(plan, 'setting:a').action, 'pull');
  assert.equal(byKey(plan, 'setting:b').action, 'delete-local');

  const record = createUndoRecord({ plan });
  assert.equal(record.planRevision, plan.revision);
  assert.deepEqual(record.affected.map((entry) => entry.key), ['setting:a', 'setting:b']);
  assert.equal(record.affected[0].before.value, 1);
  assert.equal(record.affected[0].after.value, 2);
  assert.equal(record.affected[1].before.value, 1);
  assert.equal(record.affected[1].after, null);

  const local = [setting('setting:a', 1), setting('setting:b', 1)];
  const current = applyPlanLocally(plan, local);
  const undo = undoPlan({ record, current: { items: current, absentKeys: ['setting:b'] } });

  assert.equal(undo.status, 'ready');
  assert.deepEqual(
    undo.actions.map((action) => [action.key, action.action]),
    [['setting:a', 'restore'], ['setting:b', 'restore']],
  );
  assert.deepEqual(applyUndoActions(undo, current), sorted(local));
});

test('undo restores local-only items removed by first-join server authority', () => {
  const local = [setting('setting:shared', 'local'), setting('setting:localOnly', 'local')];
  const remote = [setting('setting:shared', 'server')];
  const plan = buildPlan({ local, remote, versions: sameVersions });

  const record = createUndoRecord({ plan });
  const current = applyPlanLocally(plan, local);
  const undo = undoPlan({
    record,
    current: { items: current, absentKeys: ['setting:localOnly'] },
  });

  assert.equal(undo.status, 'ready');
  assert.deepEqual(applyUndoActions(undo, current), sorted(local));
});

test('undo refuses to partially revert when an applied key has a newer local edit', () => {
  const plan = appliedPlan();
  const record = createUndoRecord({ plan });
  const local = [setting('setting:a', 1), setting('setting:b', 1)];
  const current = applyPlanLocally(plan, local).map((item) =>
    item.key === 'setting:a' ? setting('setting:a', 3) : item,
  );

  const undo = undoPlan({
    record,
    current: { items: current, absentKeys: ['setting:b'] },
  });

  assert.equal(undo.status, 'blocked');
  assert.equal(undo.reason, 'newer-local-edits');
  assert.deepEqual(undo.keys, ['setting:a']);
  assert.deepEqual(undo.actions, []);
});

test('undo allows unrelated local edits and leaves them untouched', () => {
  const plan = appliedPlan();
  const record = createUndoRecord({ plan });
  const local = [setting('setting:a', 1), setting('setting:b', 1)];
  const current = [...applyPlanLocally(plan, local), setting('setting:c', 9)];

  const undo = undoPlan({
    record,
    current: { items: current, absentKeys: ['setting:b'] },
  });

  assert.equal(undo.status, 'ready');
  assert.deepEqual(applyUndoActions(undo, current), sorted([...local, setting('setting:c', 9)]));
});

test('undo refuses when an applied key was deleted after application', () => {
  const plan = appliedPlan();
  const record = createUndoRecord({ plan });
  const current = [];

  const undo = undoPlan({
    record,
    current: { items: current, absentKeys: ['setting:a', 'setting:b'] },
  });

  assert.equal(undo.status, 'blocked');
  assert.deepEqual(undo.keys, ['setting:a']);
  assert.deepEqual(undo.actions, []);
});

test('push-only plans carry no local undo and undo is a no-op', () => {
  const plan = buildPlan({
    base: [],
    local: [setting('setting:a', 1)],
    remote: [],
    versions: sameVersions,
  });
  assert.equal(byKey(plan, 'setting:a').action, 'push');

  const record = createUndoRecord({ plan });
  assert.deepEqual(record.affected, []);

  const undo = undoPlan({ record, current: [setting('setting:a', 1)] });
  assert.equal(undo.status, 'noop');
  assert.deepEqual(undo.actions, []);
});

test('undo records are JSON serializable and undo plans are deterministic', () => {
  const plan = appliedPlan();
  const record = JSON.parse(JSON.stringify(createUndoRecord({ plan })));
  const local = [setting('setting:a', 1), setting('setting:b', 1)];
  const current = applyPlanLocally(plan, local);

  const first = undoPlan({
    record,
    current: { items: current, absentKeys: ['setting:b'] },
  });
  const second = undoPlan({
    record,
    current: { items: current, absentKeys: ['setting:b'] },
  });

  assert.equal(first.revision, second.revision);
  assert.match(first.revision, /^sha256:[0-9a-f]{64}$/);
});

test('undo records cannot be created for non-applicable plans', () => {
  const conflictPlan = buildPlan({
    base: [setting('setting:a', 1)],
    local: [setting('setting:a', 2)],
    remote: [setting('setting:a', 3)],
    versions: sameVersions,
  });

  assert.throws(
    () => createUndoRecord({ plan: conflictPlan }),
    (error) => error instanceof PlanInputError && error.code === 'plan-not-applicable',
  );
});
