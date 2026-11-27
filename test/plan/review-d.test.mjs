import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  createUndoRecord,
  undoPlan,
  PlanInputError,
} from '../../src/plan/index.mjs';
import { sameVersions, setting } from './helpers.mjs';

function pullRecord() {
  const base = [setting('setting:a', 1)];
  const local = [setting('setting:a', 1)];
  const remote = [setting('setting:a', 2)];
  const plan = buildPlan({ base, local, remote, versions: sameVersions });
  return JSON.parse(JSON.stringify(createUndoRecord({ plan })));
}

test('shape-valid persisted record with an altered before image is rejected', () => {
  const record = pullRecord();
  record.affected[0].before = null;

  assert.throws(
    () => undoPlan({ record, current: { items: [setting('setting:a', 2)] } }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('shape-valid persisted record with an altered after image is rejected', () => {
  const record = pullRecord();
  record.affected[0].after.value = 3;

  assert.throws(
    () => undoPlan({ record, current: { items: [setting('setting:a', 3)] } }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('persisted record without an integrity digest is rejected', () => {
  const record = pullRecord();
  delete record.recordDigest;

  assert.throws(
    () => undoPlan({ record, current: { items: [setting('setting:a', 2)] } }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('persisted record with a stale integrity digest is rejected', () => {
  const record = pullRecord();
  record.recordDigest = `sha256:${'0'.repeat(64)}`;

  assert.throws(
    () => undoPlan({ record, current: { items: [setting('setting:a', 2)] } }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('persisted record with an altered planRevision but old digest is rejected', () => {
  const record = pullRecord();
  record.planRevision = `sha256:${'0'.repeat(64)}`;

  assert.throws(
    () => undoPlan({ record, current: { items: [setting('setting:a', 2)] } }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('legitimate insertion record with before null still undoes', () => {
  const remote = [setting('setting:a', 2)];
  const plan = buildPlan({
    mode: 'follow-server',
    local: [],
    remote,
    versions: sameVersions,
  });
  const record = createUndoRecord({ plan });
  assert.equal(record.affected[0].before, null);

  const undo = undoPlan({
    record,
    current: { items: [setting('setting:a', 2)] },
  });

  assert.equal(undo.status, 'ready');
  assert.deepEqual(undo.actions, [
    { key: 'setting:a', kind: 'setting', action: 'delete', item: null },
  ]);
});

test('legitimate deletion record with after null still undoes', () => {
  const item = setting('setting:a', 1);
  const plan = buildPlan({
    mode: 'follow-server',
    base: [item],
    local: [item],
    remote: [],
    versions: sameVersions,
  });
  const record = createUndoRecord({ plan });
  assert.equal(record.affected[0].after, null);

  const undo = undoPlan({
    record,
    current: { items: [], absentKeys: ['setting:a'] },
  });

  assert.equal(undo.status, 'ready');
  assert.deepEqual(undo.actions, [
    { key: 'setting:a', kind: 'setting', action: 'restore', item },
  ]);
});
