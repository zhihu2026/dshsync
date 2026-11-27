import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, preview, PlanInputError } from '../../src/plan/index.mjs';
import {
  sameVersions,
  setting,
  fileItem,
  orderItem,
  byKey,
  applyPlanLocally,
  deepFreeze,
  sorted,
} from './helpers.mjs';

test('defaults to bidirectional mode and publishes local state when no server snapshot exists', () => {
  const plan = buildPlan({
    local: [setting('setting:a', 1), setting('setting:b', 2)],
    versions: sameVersions,
  });

  assert.equal(plan.mode, 'bidirectional');
  assert.equal(plan.firstJoin, true);
  assert.equal(plan.firstJoinAuthority, 'server');
  assert.equal(plan.status, 'ready');
  assert.deepEqual(plan.items.map((entry) => entry.key), ['setting:a', 'setting:b']);
  assert.deepEqual(plan.items.map((entry) => entry.action), ['push', 'push']);
  assert.equal(plan.digests.base, null);
  assert.equal(plan.digests.remote, null);
});

test('preview is read-only, ordered and binds both observed sides', () => {
  const base = [setting('setting:a', 1)];
  const local = [setting('setting:a', 2), setting('setting:z', 'local')];
  const remote = [setting('setting:a', 1), setting('setting:y', 'remote')];
  const before = JSON.parse(JSON.stringify({ base, local, remote }));
  deepFreeze(base);
  deepFreeze(local);
  deepFreeze(remote);

  const first = preview({ base, local, remote, versions: sameVersions });
  const second = preview({ base, local, remote, versions: sameVersions });

  assert.deepEqual({ base, local, remote }, before);
  assert.equal(first.revision, second.revision);
  assert.deepEqual(first.items.map((entry) => entry.key), ['setting:a', 'setting:y', 'setting:z']);
  assert.equal(first.status, 'ready');
  assert.equal(typeof first.digests.base, 'string');
  assert.equal(typeof first.digests.local, 'string');
  assert.equal(typeof first.digests.remote, 'string');
});

test('preview separates local and remote changes for the UI', () => {
  const base = [setting('setting:a', 1), setting('setting:b', 1)];
  const local = [setting('setting:a', 2), setting('setting:b', 1)];
  const remote = [setting('setting:a', 1), setting('setting:b', 2)];
  const plan = buildPlan({ base, local, remote, versions: sameVersions });

  assert.equal(plan.status, 'ready');
  assert.deepEqual(plan.sides.local.map((change) => change.key), ['setting:b']);
  assert.equal(plan.sides.local[0].action, 'pull');
  assert.equal(plan.sides.local[0].from.value, 1);
  assert.equal(plan.sides.local[0].to.value, 2);
  assert.deepEqual(plan.sides.remote.map((change) => change.key), ['setting:a']);
  assert.equal(plan.sides.remote[0].action, 'push');
  assert.equal(plan.sides.remote[0].from.value, 1);
  assert.equal(plan.sides.remote[0].to.value, 2);
});

test('follow-server mode only pulls and converges local to the server, retaining replaced local content', () => {
  const base = [setting('setting:a', 1), setting('setting:b', 1)];
  const local = [
    setting('setting:a', 1),
    setting('setting:b', 2),
    setting('setting:localOnly', 'local'),
  ];
  const remote = [setting('setting:a', 3), setting('setting:c', 4)];

  const plan = buildPlan({ mode: 'follow-server', base, local, remote, versions: sameVersions });

  assert.equal(plan.status, 'ready');
  const actions = new Set(plan.items.map((entry) => entry.action));
  assert.equal(actions.has('push'), false);
  assert.equal(actions.has('delete-remote'), false);
  assert.equal(actions.has('delete-both'), false);
  assert.deepEqual(applyPlanLocally(plan, local), sorted(remote));

  const a = byKey(plan, 'setting:a');
  assert.equal(a.action, 'pull');
  assert.equal(a.previousLocal.value, 1);
  const b = byKey(plan, 'setting:b');
  assert.equal(b.action, 'delete-local');
  assert.equal(b.previousLocal.value, 2);
  assert.equal(plan.sides.remote.length, 0);
  assert.equal(plan.conflicts.length, 0);
});

test('follow-server mode without a server snapshot never publishes local state', () => {
  const plan = buildPlan({
    mode: 'follow-server',
    local: [setting('setting:a', 1)],
    versions: sameVersions,
  });

  assert.equal(plan.status, 'noop');
  assert.deepEqual(plan.items, []);
  assert.equal(plan.sides.local.length, 0);
  assert.equal(plan.sides.remote.length, 0);
});

test('first sync with an existing server snapshot adopts the server and keeps replaced local items as copies', () => {
  const local = [setting('setting:shared', 'local'), setting('setting:localOnly', 'local')];
  const remote = [setting('setting:shared', 'server'), setting('setting:remoteOnly', 'server')];

  const plan = buildPlan({ local, remote, versions: sameVersions });

  assert.equal(plan.firstJoin, true);
  assert.equal(plan.firstJoinAuthority, 'server');
  assert.equal(plan.status, 'ready');
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.items.some((entry) => entry.action === 'push'), false);

  const shared = byKey(plan, 'setting:shared');
  assert.equal(shared.action, 'pull');
  assert.equal(shared.item.value, 'server');
  assert.equal(shared.overwritesLocal, true);
  assert.equal(shared.previousLocal.value, 'local');

  const localOnly = byKey(plan, 'setting:localOnly');
  assert.equal(localOnly.action, 'delete-local');
  assert.equal(localOnly.item, null);
  assert.equal(localOnly.previousLocal.value, 'local');
  assert.equal(byKey(plan, 'setting:remoteOnly').action, 'pull');
});

test('first sync against an existing but empty server snapshot removes local-only items instead of publishing them', () => {
  const plan = buildPlan({
    local: [setting('setting:a', 'local')],
    remote: [],
    versions: sameVersions,
  });

  assert.equal(plan.firstJoin, true);
  assert.equal(plan.status, 'ready');
  assert.equal(byKey(plan, 'setting:a').action, 'delete-local');
  assert.equal(byKey(plan, 'setting:a').previousLocal.value, 'local');
  assert.equal(plan.items.some((entry) => entry.action === 'push'), false);
});

test('explicit local first-join authority publishes local state and removes remote-only items', () => {
  const local = [setting('setting:shared', 'local'), setting('setting:localOnly', 'local')];
  const remote = [setting('setting:shared', 'server'), setting('setting:remoteOnly', 'server')];

  const plan = buildPlan({
    local,
    remote,
    versions: sameVersions,
    firstJoinAuthority: 'local',
  });

  assert.equal(plan.firstJoinAuthority, 'local');
  assert.equal(plan.status, 'ready');
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.items.some((entry) => entry.action === 'pull'), false);

  const shared = byKey(plan, 'setting:shared');
  assert.equal(shared.action, 'push');
  assert.equal(shared.item.value, 'local');
  assert.equal(shared.previousRemote.value, 'server');
  assert.equal(byKey(plan, 'setting:localOnly').action, 'push');

  const remoteOnly = byKey(plan, 'setting:remoteOnly');
  assert.equal(remoteOnly.action, 'delete-remote');
  assert.equal(remoteOnly.previousRemote.value, 'server');
});

test('a missing server snapshot after a prior sync blocks instead of deleting local state', () => {
  const plan = buildPlan({
    base: [setting('setting:a', 1)],
    local: [setting('setting:a', 1)],
    remote: null,
    versions: sameVersions,
  });

  assert.equal(plan.status, 'blocked');
  assert.equal(plan.guidance.code, 'remote-snapshot-missing');
  assert.deepEqual(plan.items, []);
});

test('disjoint per-item changes merge in both directions without conflict', () => {
  const base = [setting('setting:a', 1), setting('setting:b', 1)];
  const local = [setting('setting:a', 2), setting('setting:b', 1)];
  const remote = [setting('setting:a', 1), setting('setting:b', 2)];
  const plan = buildPlan({ base, local, remote, versions: sameVersions });

  assert.equal(plan.status, 'ready');
  assert.equal(plan.conflicts.length, 0);
  assert.equal(byKey(plan, 'setting:a').action, 'push');
  assert.equal(byKey(plan, 'setting:a').item.value, 2);
  assert.equal(byKey(plan, 'setting:b').action, 'pull');
  assert.equal(byKey(plan, 'setting:b').item.value, 2);
});

test('same-item edits conflict and leave the whole plan non-applicable', () => {
  const base = [setting('setting:a', 1), setting('setting:b', 1)];
  const local = [setting('setting:a', 2), setting('setting:b', 2)];
  const remote = [setting('setting:a', 3), setting('setting:b', 1)];

  const plan = buildPlan({ base, local, remote, versions: sameVersions });

  assert.equal(plan.status, 'conflict');
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].key, 'setting:a');
  assert.equal(plan.conflicts[0].reason, 'same-item');
  assert.deepEqual(plan.conflicts[0].base.value, 1);
  assert.deepEqual(plan.conflicts[0].local.value, 2);
  assert.deepEqual(plan.conflicts[0].remote.value, 3);
  assert.deepEqual(plan.conflicts[0].choices, ['local', 'remote', 'delete']);
  assert.equal(byKey(plan, 'setting:a').action, 'conflict');
  assert.deepEqual(
    plan.items.filter((entry) => entry.action === 'push' || entry.action === 'pull').map((entry) => entry.key),
    ['setting:b'],
  );
});

test('deletion versus edit conflicts are explicit in both directions', () => {
  const base = [fileItem('file:AGENTS.md', 'sha256:base', 'blob:base')];

  const first = buildPlan({
    base,
    local: [],
    remote: [fileItem('file:AGENTS.md', 'sha256:remote', 'blob:remote')],
    versions: sameVersions,
  });
  assert.equal(first.status, 'conflict');
  assert.equal(first.conflicts[0].reason, 'delete-vs-edit');
  assert.equal(first.conflicts[0].local, null);
  assert.equal(first.conflicts[0].remote.fingerprint, 'sha256:remote');

  const second = buildPlan({
    base,
    local: [fileItem('file:AGENTS.md', 'sha256:local', 'blob:local')],
    remote: [],
    versions: sameVersions,
  });
  assert.equal(second.status, 'conflict');
  assert.equal(second.conflicts[0].reason, 'edit-vs-delete');
  assert.equal(second.conflicts[0].remote, null);
  assert.equal(second.conflicts[0].local.fingerprint, 'sha256:local');
});

test('identical concurrent edits converge without conflict', () => {
  const base = [
    setting('setting:a', 1),
    fileItem('file:x', 'sha256:one', 'blob:base'),
  ];
  const local = [
    setting('setting:a', 2),
    fileItem('file:x', 'sha256:two', 'blob:local'),
  ];
  const remote = [
    setting('setting:a', 2),
    fileItem('file:x', 'sha256:two', 'blob:remote'),
  ];

  const plan = buildPlan({ base, local, remote, versions: sameVersions });

  assert.equal(plan.status, 'noop');
  assert.equal(plan.conflicts.length, 0);
  assert.equal(byKey(plan, 'setting:a').action, 'keep');
  assert.equal(byKey(plan, 'file:x').action, 'keep');
});

test('ordered enablement is one ordered item and detects changed order', () => {
  const base = [orderItem('order:enabled-plugins', ['a', 'b'])];

  const oneSided = buildPlan({
    base,
    local: [orderItem('order:enabled-plugins', ['b', 'a'])],
    remote: [orderItem('order:enabled-plugins', ['a', 'b'])],
    versions: sameVersions,
  });
  assert.equal(oneSided.status, 'ready');
  assert.equal(byKey(oneSided, 'order:enabled-plugins').action, 'push');

  const bothChanged = buildPlan({
    base,
    local: [orderItem('order:enabled-plugins', ['b', 'a'])],
    remote: [orderItem('order:enabled-plugins', ['a', 'c', 'b'])],
    versions: sameVersions,
  });
  assert.equal(bothChanged.status, 'conflict');
  assert.equal(bothChanged.conflicts[0].reason, 'order-changed');

  const identical = buildPlan({
    base,
    local: [orderItem('order:enabled-plugins', ['b', 'a'])],
    remote: [orderItem('order:enabled-plugins', ['b', 'a'])],
    versions: sameVersions,
  });
  assert.equal(identical.status, 'noop');
  assert.equal(identical.conflicts.length, 0);
});

test('timestamps and other metadata never decide precedence', () => {
  const base = [{ key: 'setting:a', kind: 'setting', value: 1 }];
  const local = [
    { key: 'setting:a', kind: 'setting', value: 2, updatedAt: '2026-01-01T00:00:00Z' },
  ];
  const remote = [
    { key: 'setting:a', kind: 'setting', value: 3, updatedAt: '2025-01-01T00:00:00Z' },
  ];

  const plan = buildPlan({ base, local, remote, versions: sameVersions });
  assert.equal(plan.status, 'conflict');
  assert.equal(plan.conflicts[0].reason, 'same-item');

  const sameLocal = [
    { key: 'setting:a', kind: 'setting', value: 2, updatedAt: '2030-01-01T00:00:00Z', device: 'laptop' },
  ];
  const sameRemote = [
    { key: 'setting:a', kind: 'setting', value: 2, updatedAt: '2000-01-01T00:00:00Z', device: 'desktop' },
  ];

  const converged = buildPlan({ base, local: sameLocal, remote: sameRemote, versions: sameVersions });
  assert.equal(converged.status, 'noop');
  assert.equal(converged.conflicts.length, 0);
});

test('explicit conflict choices resolve conflicts deterministically', () => {
  const base = [setting('setting:a', 1)];
  const local = [setting('setting:a', 2)];
  const remote = [setting('setting:a', 3)];

  const unresolved = buildPlan({ base, local, remote, versions: sameVersions });
  const chosenRemote = buildPlan({
    base,
    local,
    remote,
    versions: sameVersions,
    choices: [{ key: 'setting:a', choice: 'remote' }],
  });

  assert.equal(chosenRemote.status, 'ready');
  assert.equal(chosenRemote.conflicts.length, 0);
  assert.deepEqual(chosenRemote.resolved, [{ key: 'setting:a', choice: 'remote' }]);
  const remoteEntry = byKey(chosenRemote, 'setting:a');
  assert.equal(remoteEntry.action, 'pull');
  assert.equal(remoteEntry.item.value, 3);
  assert.equal(remoteEntry.resolution, 'remote');
  assert.notEqual(chosenRemote.revision, unresolved.revision);

  const chosenLocal = buildPlan({
    base,
    local,
    remote,
    versions: sameVersions,
    choices: [{ key: 'setting:a', choice: 'local' }],
  });
  assert.equal(byKey(chosenLocal, 'setting:a').action, 'push');
  assert.equal(byKey(chosenLocal, 'setting:a').item.value, 2);

  const chosenDelete = buildPlan({
    base,
    local,
    remote,
    versions: sameVersions,
    choices: [{ key: 'setting:a', choice: 'delete' }],
  });
  assert.equal(byKey(chosenDelete, 'setting:a').action, 'delete-both');
  assert.equal(byKey(chosenDelete, 'setting:a').item, null);
});

test('invalid conflict choices are rejected instead of silently ignored', () => {
  const base = [setting('setting:a', 1)];
  const local = [setting('setting:a', 2)];
  const remote = [setting('setting:a', 3)];

  assert.throws(
    () =>
      buildPlan({
        base,
        local,
        remote,
        versions: sameVersions,
        choices: [{ key: 'setting:a', choice: 'server' }],
      }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-choice',
  );

  assert.throws(
    () =>
      buildPlan({
        base,
        local,
        remote,
        versions: sameVersions,
        choices: [{ key: 'setting:missing', choice: 'local' }],
      }),
    (error) => error instanceof PlanInputError && error.code === 'choice-without-conflict',
  );
});

test('file items compare content fingerprints and keep references for upper-layer hydration', () => {
  const base = [fileItem('file:AGENTS.md', 'sha256:one', 'blob:base')];
  const local = [fileItem('file:AGENTS.md', 'sha256:two', 'blob:local')];
  const remote = [fileItem('file:AGENTS.md', 'sha256:one', 'blob:remote')];

  const plan = buildPlan({ base, local, remote, versions: sameVersions });

  assert.equal(plan.status, 'ready');
  const entry = byKey(plan, 'file:AGENTS.md');
  assert.equal(entry.action, 'push');
  assert.equal(entry.item.fingerprint, 'sha256:two');
  assert.equal(entry.item.ref, 'blob:local');
});

test('items outside enabled categories are untouched and never become deletions', () => {
  const base = [setting('setting:a', 1, { category: 'config' })];
  const local = [
    setting('setting:a', 1, { category: 'config' }),
    fileItem('file:notes', 'sha256:notes', 'blob:notes', { category: 'instructions' }),
  ];
  const remote = [setting('setting:a', 1, { category: 'config' })];

  const scoped = buildPlan({ base, local, remote, versions: sameVersions, categories: ['config'] });
  assert.equal(scoped.status, 'noop');
  assert.deepEqual(scoped.items.map((entry) => entry.key), ['setting:a']);
  assert.equal(scoped.items.some((entry) => entry.key === 'file:notes'), false);
  assert.equal(scoped.conflicts.length, 0);

  const wider = buildPlan({
    base,
    local,
    remote,
    versions: sameVersions,
    categories: ['config', 'instructions'],
  });
  assert.equal(wider.status, 'ready');
  assert.equal(byKey(wider, 'file:notes').action, 'push');

  const differentIgnoredLocal = [
    setting('setting:a', 1, { category: 'config' }),
    fileItem('file:other', 'sha256:other', 'blob:other', { category: 'instructions' }),
  ];
  const sameApplicable = buildPlan({
    base,
    local: differentIgnoredLocal,
    remote,
    versions: sameVersions,
    categories: ['config'],
  });
  assert.equal(sameApplicable.digests.local, scoped.digests.local);
  assert.equal(sameApplicable.digests.remote, scoped.digests.remote);
});

test('concurrent additions of the same logical key conflict as add-add', () => {
  const plan = buildPlan({
    base: [],
    local: [setting('setting:a', 1)],
    remote: [setting('setting:a', 2)],
    versions: sameVersions,
  });

  assert.equal(plan.status, 'conflict');
  assert.equal(plan.conflicts[0].reason, 'add-add');
  assert.equal(plan.conflicts[0].base, null);
  assert.equal(byKey(plan, 'setting:a').action, 'conflict');
});

test('conflict choices resolve deletion-versus-edit in either direction', () => {
  const base = [fileItem('file:AGENTS.md', 'sha256:base', 'blob:base')];

  const localDeleted = buildPlan({
    base,
    local: [],
    remote: [fileItem('file:AGENTS.md', 'sha256:remote', 'blob:remote')],
    versions: sameVersions,
  });
  const takeRemote = buildPlan({
    base,
    local: [],
    remote: [fileItem('file:AGENTS.md', 'sha256:remote', 'blob:remote')],
    versions: sameVersions,
    choices: [{ key: 'file:AGENTS.md', choice: 'remote' }],
  });
  assert.equal(localDeleted.conflicts[0].reason, 'delete-vs-edit');
  assert.equal(takeRemote.status, 'ready');
  assert.equal(byKey(takeRemote, 'file:AGENTS.md').action, 'pull');

  const takeLocal = buildPlan({
    base,
    local: [],
    remote: [fileItem('file:AGENTS.md', 'sha256:remote', 'blob:remote')],
    versions: sameVersions,
    choices: [{ key: 'file:AGENTS.md', choice: 'local' }],
  });
  assert.equal(byKey(takeLocal, 'file:AGENTS.md').action, 'delete-remote');

  const remoteDeleted = buildPlan({
    base,
    local: [fileItem('file:AGENTS.md', 'sha256:local', 'blob:local')],
    remote: [],
    versions: sameVersions,
  });
  const takeRemoteDeletion = buildPlan({
    base,
    local: [fileItem('file:AGENTS.md', 'sha256:local', 'blob:local')],
    remote: [],
    versions: sameVersions,
    choices: [{ key: 'file:AGENTS.md', choice: 'remote' }],
  });
  assert.equal(remoteDeleted.conflicts[0].reason, 'edit-vs-delete');
  assert.equal(takeRemoteDeletion.status, 'ready');
  assert.equal(byKey(takeRemoteDeletion, 'file:AGENTS.md').action, 'delete-local');
});

test('rejects unknown first-join authority and malformed category scope', () => {
  assert.throws(
    () =>
      buildPlan({
        local: [],
        remote: [],
        versions: sameVersions,
        firstJoinAuthority: 'newest',
      }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-authority',
  );

  assert.throws(
    () =>
      buildPlan({
        local: [],
        remote: [],
        versions: sameVersions,
        categories: 'config',
      }),
    (error) => error instanceof PlanInputError && error.code === 'invalid-categories',
  );

  assert.throws(
    () =>
      buildPlan({
        local: [],
        remote: [],
        versions: sameVersions,
        categories: ['config', 'config'],
      }),
    (error) => error instanceof PlanInputError && error.code === 'duplicate-category',
  );
});

test('rejects duplicate logical keys instead of silently dropping items', () => {
  assert.throws(
    () =>
      buildPlan({
        local: [setting('setting:a', 1), setting('setting:a', 2)],
        remote: [],
        versions: sameVersions,
      }),
    (error) => error instanceof PlanInputError && error.code === 'duplicate-key',
  );
});
