import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  createUndoRecord,
  stateDigest,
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

function pullAndDeletePlan() {
  const base = [setting('setting:a', 1), setting('setting:b', 1)];
  const local = [setting('setting:a', 1), setting('setting:b', 1)];
  const remote = [setting('setting:a', 2)];
  return buildPlan({ base, local, remote, versions: sameVersions });
}

test('partial ready plans missing a pull before image are rejected for undo', () => {
  const plan = JSON.parse(JSON.stringify(pullPlan()));
  assert.equal(plan.status, 'ready');
  delete plan.items[0].previousLocal;

  assert.throws(
    () => createUndoRecord({ plan }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-plan',
  );
});

test('partial ready plans missing a pull target item are rejected for undo', () => {
  const plan = JSON.parse(JSON.stringify(pullPlan()));
  delete plan.items[0].item;

  assert.throws(
    () => createUndoRecord({ plan }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-plan',
  );
});

test('partial ready plans missing a delete entry item field are rejected for undo', () => {
  const plan = JSON.parse(JSON.stringify(pullAndDeletePlan()));
  const deleteEntry = plan.items.find((entry) => entry.key === 'setting:b');
  assert.equal(deleteEntry.action, 'delete-local');
  delete deleteEntry.item;

  assert.throws(
    () => createUndoRecord({ plan }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-plan',
  );
});

test('persisted undo records validate embedded items with normal planner rules', () => {
  const plan = pullPlan();
  const record = JSON.parse(JSON.stringify(createUndoRecord({ plan })));
  record.affected[0].before.category = [];

  assert.throws(
    () => undoPlan({ record, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );

  const second = JSON.parse(JSON.stringify(createUndoRecord({ plan })));
  second.affected[0].after.category = 42;
  assert.throws(
    () => undoPlan({ record: second, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('undo blocks the whole record when a normalized category drifts after application', () => {
  const remote = [setting('setting:a', 1, { category: 'config' })];
  const plan = buildPlan({
    mode: 'follow-server',
    local: [],
    remote,
    versions: sameVersions,
    categories: ['config'],
  });
  assert.equal(plan.status, 'ready');

  const record = createUndoRecord({ plan });
  const drifted = [setting('setting:a', 1, { category: 'instructions' })];
  const undo = undoPlan({ record, current: drifted });

  assert.equal(undo.status, 'blocked');
  assert.equal(undo.reason, 'newer-local-edits');
  assert.deepEqual(undo.keys, ['setting:a']);
  assert.deepEqual(undo.actions, []);
});

test('equivalent explicit and default normalized categories still allow undo', () => {
  const cases = [
    {
      remote: setting('setting:a', 1),
      current: setting('setting:a', 1, { category: 'setting' }),
    },
    {
      remote: setting('setting:a', 1, { category: 'setting' }),
      current: setting('setting:a', 1),
    },
  ];

  for (const { remote, current } of cases) {
    const plan = buildPlan({
      mode: 'follow-server',
      local: [],
      remote: [remote],
      versions: sameVersions,
      categories: ['setting'],
    });
    assert.equal(plan.status, 'ready');
    const record = createUndoRecord({ plan });
    const undo = undoPlan({ record, current: [current] });

    assert.equal(undo.status, 'ready');
    assert.deepEqual(undo.actions, [{ key: 'setting:a', kind: 'setting', action: 'delete', item: null }]);
  }
});

test('mixed kind items for one logical key are excluded, not merged or deleted', () => {
  const key = 'item:a';
  const base = [{ key, kind: 'setting', value: 1, category: 'shared' }];
  const local = [{ key, kind: 'setting', value: 2, category: 'shared' }];
  const remote = [{ key, kind: 'file', fingerprint: 'sha256:remote', ref: 'blob:remote', category: 'shared' }];

  const plans = [
    buildPlan({ base, local, remote, versions: sameVersions, categories: ['shared'] }),
    buildPlan({ mode: 'follow-server', base, local, remote, versions: sameVersions, categories: ['shared'] }),
    buildPlan({ base: null, local, remote, versions: sameVersions, categories: ['shared'] }),
  ];

  for (const plan of plans) {
    assert.equal(plan.status, 'noop');
    assert.deepEqual(plan.items, []);
    assert.deepEqual(plan.excluded, [
      { key, reason: 'ambiguous-kind', kinds: ['file', 'setting'] },
    ]);
    assert.equal(
      plan.items.some((entry) =>
        ['pull', 'push', 'delete-local', 'delete-remote', 'delete-both', 'conflict'].includes(entry.action),
      ),
      false,
    );
  }
});

test('kind-stable plan-to-undo actions stay consistent', () => {
  const remote = [setting('setting:a', 1)];
  const plan = buildPlan({
    mode: 'follow-server',
    local: [],
    remote,
    versions: sameVersions,
  });
  const record = createUndoRecord({ plan });
  const undo = undoPlan({ record, current: [setting('setting:a', 1)] });

  assert.equal(record.affected[0].kind, 'setting');
  assert.equal(record.affected[0].after.kind, 'setting');
  assert.equal(undo.status, 'ready');
  assert.deepEqual(undo.actions, [{ key: 'setting:a', kind: 'setting', action: 'delete', item: null }]);
});

test('joint exclusions live in the full plan revision, not in a per-side digest', () => {
  const base = [setting('setting:a', 1, { category: 'config' })];
  const local = [
    setting('setting:a', 1, { category: 'config' }),
    setting('setting:x', 1, { category: 'instructions' }),
  ];
  const remote = [
    setting('setting:a', 2, { category: 'config' }),
    setting('setting:x', 2, { category: 'config' }),
  ];
  const input = { base, local, remote, versions: sameVersions, categories: ['config'] };

  const plan = buildPlan(input);
  assert.equal(plan.status, 'ready');
  assert.deepEqual(plan.excluded, [
    { key: 'setting:x', reason: 'ambiguous-category', categories: ['config', 'instructions'] },
  ]);
  assert.notEqual(plan.digests.remote, stateDigest(remote, { categories: ['config'] }));

  const rebuilt = buildPlan(input);
  assert.equal(plan.revision, rebuilt.revision);

  const remoteChanged = buildPlan({
    ...input,
    remote: [
      setting('setting:a', 3, { category: 'config' }),
      setting('setting:x', 2, { category: 'config' }),
    ],
  });
  assert.notEqual(plan.revision, remoteChanged.revision);
});
