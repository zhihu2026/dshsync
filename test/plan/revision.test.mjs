import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, stateDigest } from '../../src/plan/index.mjs';
import { sameVersions, setting, fileItem } from './helpers.mjs';

test('plan revision tokens are deterministic, order independent and content sensitive', () => {
  const input = {
    base: [setting('setting:a', 1), setting('setting:b', 1)],
    local: [setting('setting:a', 2), setting('setting:b', 1)],
    remote: [setting('setting:a', 1), setting('setting:b', 2)],
    versions: sameVersions,
  };

  const first = buildPlan(input);
  const permuted = buildPlan({
    ...input,
    base: [...input.base].reverse(),
    local: [...input.local].reverse(),
    remote: [...input.remote].reverse(),
  });

  assert.match(first.revision, /^sha256:[0-9a-f]{64}$/);
  assert.equal(first.revision, permuted.revision);

  const changed = buildPlan({
    ...input,
    local: [setting('setting:a', 3), setting('setting:b', 1)],
  });
  assert.notEqual(first.revision, changed.revision);

  const follow = buildPlan({ ...input, mode: 'follow-server' });
  assert.notEqual(first.revision, follow.revision);
});

test('plan revision changes for applicable side changes even when the action list is unchanged', () => {
  const base = [setting('setting:a', 1)];
  const unchanged = buildPlan({
    base,
    local: [setting('setting:a', 1)],
    remote: [setting('setting:a', 1)],
    versions: sameVersions,
  });
  const converged = buildPlan({
    base,
    local: [setting('setting:a', 2)],
    remote: [setting('setting:a', 2)],
    versions: sameVersions,
  });

  assert.equal(unchanged.status, 'noop');
  assert.equal(converged.status, 'noop');
  assert.deepEqual(unchanged.items.map((entry) => entry.action), ['keep']);
  assert.deepEqual(converged.items.map((entry) => entry.action), ['keep']);
  assert.notEqual(unchanged.revision, converged.revision);
  assert.notEqual(unchanged.digests.local, converged.digests.local);
  assert.notEqual(unchanged.digests.remote, converged.digests.remote);
});

test('side digests equal public state digests and bind the exact observed state', () => {
  const base = [setting('setting:a', 1)];
  const local = [setting('setting:a', 2)];
  const remote = [setting('setting:a', 3)];
  const plan = buildPlan({ base, local, remote, versions: sameVersions });

  assert.equal(plan.digests.base, stateDigest(base));
  assert.equal(plan.digests.local, stateDigest(local));
  assert.equal(plan.digests.remote, stateDigest(remote));

  const localChanged = buildPlan({
    base,
    local: [setting('setting:a', 4)],
    remote,
    versions: sameVersions,
  });
  assert.notEqual(plan.digests.local, localChanged.digests.local);
  assert.equal(plan.digests.remote, localChanged.digests.remote);

  const remoteChanged = buildPlan({
    base,
    local,
    remote: [setting('setting:a', 5)],
    versions: sameVersions,
  });
  assert.equal(plan.digests.local, remoteChanged.digests.local);
  assert.notEqual(plan.digests.remote, remoteChanged.digests.remote);
});

test('conflict choices are part of the plan revision', () => {
  const input = {
    base: [setting('setting:a', 1)],
    local: [setting('setting:a', 2)],
    remote: [setting('setting:a', 3)],
    versions: sameVersions,
  };

  const unresolved = buildPlan(input);
  const chosenRemote = buildPlan({
    ...input,
    choices: [{ key: 'setting:a', choice: 'remote' }],
  });
  const chosenAgain = buildPlan({
    ...input,
    choices: [{ key: 'setting:a', choice: 'remote' }],
  });

  assert.notEqual(unresolved.revision, chosenRemote.revision);
  assert.equal(chosenRemote.revision, chosenAgain.revision);
});

test('plan revision ignores changes outside the enabled categories', () => {
  const configItem = setting('setting:a', 1, { category: 'config' });
  const remoteConfig = setting('setting:a', 2, { category: 'config' });
  const instructionsOne = fileItem('file:notes', 'sha256:one', 'blob:one', { category: 'instructions' });
  const instructionsTwo = fileItem('file:notes', 'sha256:two', 'blob:two', { category: 'instructions' });

  const planOne = buildPlan({
    base: [configItem, instructionsOne],
    local: [configItem, instructionsOne],
    remote: [remoteConfig, instructionsOne],
    versions: sameVersions,
    categories: ['config'],
  });
  const planTwo = buildPlan({
    base: [configItem, instructionsTwo],
    local: [configItem, instructionsTwo],
    remote: [remoteConfig, instructionsTwo],
    versions: sameVersions,
    categories: ['config'],
  });

  assert.equal(planOne.status, 'ready');
  assert.equal(planOne.revision, planTwo.revision);

  const unscopedOne = buildPlan({
    base: [configItem, instructionsOne],
    local: [configItem, instructionsOne],
    remote: [remoteConfig, instructionsOne],
    versions: sameVersions,
  });
  const unscopedTwo = buildPlan({
    base: [configItem, instructionsTwo],
    local: [configItem, instructionsTwo],
    remote: [remoteConfig, instructionsTwo],
    versions: sameVersions,
  });
  assert.notEqual(unscopedOne.revision, unscopedTwo.revision);
});

test('stateDigest ignores item order and respects category scope', () => {
  const forward = [setting('setting:a', 1), setting('setting:b', 2)];
  const reversed = [setting('setting:b', 2), setting('setting:a', 1)];
  assert.equal(stateDigest(forward), stateDigest(reversed));
  assert.notEqual(stateDigest(forward), stateDigest([setting('setting:a', 3), setting('setting:b', 2)]));

  const scoped = [
    setting('setting:a', 1, { category: 'config' }),
    fileItem('file:notes', 'sha256:notes', 'blob:notes', { category: 'instructions' }),
  ];
  const onlyConfig = [setting('setting:a', 1, { category: 'config' })];
  assert.equal(
    stateDigest(scoped, { categories: ['config'] }),
    stateDigest(onlyConfig, { categories: ['config'] }),
  );
  assert.notEqual(stateDigest(scoped), stateDigest(onlyConfig));
});
