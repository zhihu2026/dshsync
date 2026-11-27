import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  compareDshVersions,
  createUndoRecord,
  parseDshVersion,
  undoPlan,
  versionIdentity,
  PlanInputError,
} from '../../src/plan/index.mjs';
import { sameVersions, setting } from './helpers.mjs';

test('large core version identifiers compare losslessly and block application', () => {
  assert.equal(compareDshVersions('9007199254740992.0.0', '9007199254740993.0.0'), -1);
  assert.equal(
    versionIdentity(parseDshVersion('9007199254740993.0.0')),
    '9007199254740993.0.0',
  );

  const plan = buildPlan({
    base: [setting('setting:a', 1)],
    local: [setting('setting:a', 2)],
    remote: [setting('setting:a', 1)],
    versions: { local: '9007199254740992.0.0', remote: '9007199254740993.0.0' },
  });

  assert.equal(plan.status, 'blocked');
  assert.equal(plan.version.comparison, -1);
  assert.equal(plan.version.equal, false);
  assert.equal(plan.version.lowerDevice, 'local');
  assert.equal(plan.guidance.code, 'local-outdated');
  assert.deepEqual(plan.items, []);
});

test('large numeric prerelease identifiers compare losslessly and identify the lower device', () => {
  assert.equal(
    compareDshVersions('0.2.2-rc.9007199254740992', '0.2.2-rc.9007199254740993'),
    -1,
  );

  const plan = buildPlan({
    local: [],
    remote: [],
    versions: {
      local: '0.2.2-rc.9007199254740992',
      remote: '0.2.2-rc.9007199254740993',
    },
  });

  assert.equal(plan.status, 'blocked');
  assert.equal(plan.version.comparison, -1);
  assert.equal(plan.version.lowerDevice, 'local');
  assert.equal(plan.guidance.code, 'local-outdated');
  assert.equal(plan.guidance.device, 'local');
  assert.deepEqual(plan.items, []);
});

test('ambiguous category classification across sides never becomes a deletion', () => {
  const item = { key: 'setting:a', kind: 'setting', value: 1 };

  const plan = buildPlan({
    base: [{ ...item, category: 'config' }],
    local: [{ ...item, category: 'instructions' }],
    remote: [{ ...item, category: 'config' }],
    versions: sameVersions,
    categories: ['config'],
  });

  assert.equal(plan.status, 'noop');
  assert.deepEqual(plan.items, []);
  assert.deepEqual(plan.excluded, [
    { key: 'setting:a', reason: 'ambiguous-category', categories: ['config', 'instructions'] },
  ]);
  assert.equal(plan.items.some((entry) => entry.action === 'delete-remote'), false);

  const allEnabled = buildPlan({
    base: [{ ...item, category: 'config' }],
    local: [{ ...item, category: 'instructions' }],
    remote: [{ ...item, category: 'config' }],
    versions: sameVersions,
    categories: ['config', 'instructions'],
  });
  assert.equal(allEnabled.status, 'noop');
  assert.deepEqual(allEnabled.items, []);
  assert.deepEqual(allEnabled.excluded.map((entry) => entry.key), ['setting:a']);
});

test('ambiguous classification is excluded under follow and first-join authority', () => {
  const item = { key: 'setting:a', kind: 'setting', value: 1 };
  const base = [{ ...item, category: 'config' }];
  const local = [{ ...item, category: 'instructions' }];
  const remote = [{ ...item, category: 'config' }];

  const plans = [
    buildPlan({ mode: 'follow-server', base, local, remote, versions: sameVersions, categories: ['config'] }),
    buildPlan({ base: null, local, remote, versions: sameVersions, categories: ['config'] }),
    buildPlan({
      base: null,
      local,
      remote,
      versions: sameVersions,
      categories: ['config'],
      firstJoinAuthority: 'local',
    }),
  ];

  for (const plan of plans) {
    assert.equal(plan.status, 'noop');
    assert.deepEqual(plan.items, []);
    assert.deepEqual(plan.excluded.map((entry) => entry.key), ['setting:a']);
  }
});

test('stable agreeing categories keep the logical key in scope', () => {
  const item = { key: 'setting:a', kind: 'setting', value: 1, category: 'config' };
  const plan = buildPlan({
    base: [item],
    local: [item],
    remote: [item],
    versions: sameVersions,
    categories: ['config'],
  });

  assert.equal(plan.status, 'noop');
  assert.deepEqual(plan.excluded, []);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].key, 'setting:a');
});

function pullRecordFixture() {
  const base = [setting('setting:a', 1)];
  const local = [setting('setting:a', 1)];
  const remote = [setting('setting:a', 2)];
  const plan = buildPlan({ base, local, remote, versions: sameVersions });
  return { plan, record: JSON.parse(JSON.stringify(createUndoRecord({ plan }))) };
}

test('persisted undo record without an explicit before field is rejected', () => {
  const { record } = pullRecordFixture();
  delete record.affected[0].before;

  assert.throws(
    () => undoPlan({ record, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('persisted undo record without an explicit after field is rejected', () => {
  const { record } = pullRecordFixture();
  delete record.affected[0].after;

  assert.throws(
    () => undoPlan({ record, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('persisted undo record nested item keys must match the affected key', () => {
  const { record } = pullRecordFixture();
  record.affected[0].before.key = 'setting:other';

  assert.throws(
    () => undoPlan({ record, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );

  const { record: afterMismatch } = pullRecordFixture();
  afterMismatch.affected[0].after.key = 'setting:other';
  assert.throws(
    () => undoPlan({ record: afterMismatch, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});

test('persisted undo record requires kind and a represented local change', () => {
  const { plan, record } = pullRecordFixture();
  delete record.affected[0].kind;
  assert.throws(
    () => undoPlan({ record, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );

  const { record: kindMismatch } = pullRecordFixture();
  kindMismatch.affected[0].after.kind = 'file';
  assert.throws(
    () => undoPlan({ record: kindMismatch, current: [setting('setting:a', 2)] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );

  const noChange = {
    version: 1,
    planRevision: plan.revision,
    affected: [{ key: 'setting:a', kind: 'setting', before: null, after: null }],
  };
  assert.throws(
    () => undoPlan({ record: noChange, current: [] }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-record',
  );
});
