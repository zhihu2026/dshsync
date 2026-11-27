import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  compareDshVersions,
  parseDshVersion,
  PlanInputError,
} from '../../src/plan/index.mjs';
import { sameVersions, setting } from './helpers.mjs';

test('compares semver precedence, including prereleases, numerically', () => {
  const cases = [
    ['0.2.2-rc.5', '0.2.2-rc.5', 0],
    ['0.2.2-rc.5', '0.2.2-rc.10', -1],
    ['0.2.2-rc.10', '0.2.2-rc.5', 1],
    ['0.2.2-rc.5', '0.2.2', -1],
    ['0.2.2', '0.2.2-rc.5', 1],
    ['0.2.2-alpha', '0.2.2-beta', -1],
    ['0.2.2-alpha', '0.2.2-alpha.1', -1],
    ['0.2.2-alpha.1', '0.2.2-alpha.beta', -1],
    ['1.2.3-0', '1.2.3-1', -1],
    ['1.0.0+build.1', '1.0.0+build.2', 0],
    ['v0.2.2-rc.5', '0.2.2-rc.5', 0],
    ['0.3.0', '0.2.9', 1],
  ];

  for (const [left, right, expected] of cases) {
    assert.equal(compareDshVersions(left, right), expected, `${left} vs ${right}`);
  }
});

test('rejects malformed DSH versions with a structured error', () => {
  for (const raw of ['0.2', 'banana', '1.0.0-', '01.0.0', '1.0.0-01', '1.0.0+']) {
    assert.throws(
      () => parseDshVersion(raw),
      (error) => error instanceof PlanInputError && error.code === 'invalid-version',
      raw,
    );
  }
});

test('numeric prerelease ordering decides the lower device, not lexical order', () => {
  const plan = buildPlan({
    local: [],
    remote: [],
    versions: { local: '0.2.2-rc.9', remote: '0.2.2-rc.10' },
  });

  assert.equal(plan.status, 'blocked');
  assert.equal(plan.version.comparison, -1);
  assert.equal(plan.version.equal, false);
  assert.equal(plan.version.lowerDevice, 'local');
  assert.equal(plan.guidance.code, 'local-outdated');
  assert.equal(plan.guidance.device, 'local');
  assert.match(plan.guidance.message, /0\.2\.2-rc\.9/);
  assert.match(plan.guidance.message, /0\.2\.2-rc\.10/);
  assert.deepEqual(plan.items, []);
});

test('full version identity gates build metadata ties without inventing a lower device', () => {
  const plan = buildPlan({
    local: [],
    remote: [],
    versions: { local: '0.2.2-rc.5+buildA', remote: '0.2.2-rc.5+buildB' },
  });

  assert.equal(plan.status, 'blocked');
  assert.equal(plan.version.comparison, 0);
  assert.equal(plan.version.equal, false);
  assert.equal(plan.version.lowerDevice, null);
  assert.equal(plan.guidance.code, 'same-version-alignment');
  assert.equal(plan.guidance.device, null);
  assert.match(plan.guidance.message, /buildA/);
  assert.match(plan.guidance.message, /buildB/);
  assert.deepEqual(plan.items, []);
});

test('exactly identical versions including build metadata allow the plan', () => {
  const plan = buildPlan({
    local: [setting('setting:a', 1)],
    remote: [setting('setting:a', 1)],
    versions: { local: '0.2.2-rc.5+build.7', remote: '0.2.2-rc.5+build.7' },
  });

  assert.equal(plan.status, 'noop');
  assert.equal(plan.version.equal, true);
  assert.equal(plan.version.comparison, 0);
  assert.equal(plan.version.lowerDevice, null);
  assert.equal(plan.guidance, null);
});

test('identifies a lower local device and gives upgrade guidance', () => {
  const plan = buildPlan({
    local: [],
    remote: [],
    versions: { local: '0.2.2-rc.4', remote: '0.2.2-rc.5' },
  });

  assert.equal(plan.status, 'blocked');
  assert.equal(plan.version.comparison, -1);
  assert.equal(plan.version.lowerDevice, 'local');
  assert.equal(plan.guidance.code, 'local-outdated');
  assert.equal(plan.guidance.device, 'local');
  assert.match(plan.guidance.message, /0\.2\.2-rc\.4/);
  assert.match(plan.guidance.message, /0\.2\.2-rc\.5/);
});

test('identifies a lower remote device and gives upgrade guidance', () => {
  const plan = buildPlan({
    local: [],
    remote: [],
    versions: { local: '0.2.2-rc.5', remote: '0.2.2-rc.4' },
  });

  assert.equal(plan.status, 'blocked');
  assert.equal(plan.version.comparison, 1);
  assert.equal(plan.version.lowerDevice, 'remote');
  assert.equal(plan.guidance.code, 'remote-outdated');
  assert.equal(plan.guidance.device, 'remote');
  assert.match(plan.guidance.message, /0\.2\.2-rc\.4/);
  assert.match(plan.guidance.message, /0\.2\.2-rc\.5/);
});

test('blocks unknown and unparsable versions with recovery guidance', () => {
  const missing = buildPlan({ local: [], remote: [] });
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.guidance.code, 'version-unknown');
  assert.equal(missing.version.local, null);
  assert.deepEqual(missing.items, []);

  const invalidRemote = buildPlan({
    local: [],
    remote: [],
    versions: { local: '0.2.2-rc.5', remote: 'banana' },
  });
  assert.equal(invalidRemote.status, 'blocked');
  assert.equal(invalidRemote.guidance.code, 'invalid-version');
  assert.equal(invalidRemote.guidance.device, 'remote');
  assert.match(invalidRemote.guidance.message, /banana/);

  const invalidLocal = buildPlan({
    local: [],
    remote: [],
    versions: { local: 'banana', remote: '0.2.2-rc.5' },
  });
  assert.equal(invalidLocal.status, 'blocked');
  assert.equal(invalidLocal.guidance.code, 'invalid-version');
  assert.equal(invalidLocal.guidance.device, 'local');
});

test('version equality gate runs before item validation can allow application', () => {
  const plan = buildPlan({
    local: [{ bad: true }],
    remote: [],
    versions: { local: '0.2.2-rc.4', remote: '0.2.2-rc.5' },
  });

  assert.equal(plan.status, 'blocked');
  assert.deepEqual(plan.items, []);
  assert.equal(plan.guidance.code, 'local-outdated');
});

test('follow-server mode is blocked on version mismatch and never produces local changes', () => {
  const plan = buildPlan({
    mode: 'follow-server',
    local: [setting('setting:a', 1)],
    remote: [setting('setting:a', 2)],
    versions: { local: '0.2.2-rc.5', remote: '0.2.2-rc.6' },
  });

  assert.equal(plan.status, 'blocked');
  assert.deepEqual(plan.items, []);
  assert.deepEqual(plan.sides.local, []);
  assert.equal(plan.guidance.code, 'local-outdated');
});

test('M6 initialization contract: absent snapshot plus missing peer version stays version-unknown', () => {
  const plan = buildPlan({ local: [], remote: null });

  assert.equal(plan.status, 'blocked');
  assert.equal(plan.guidance.code, 'version-unknown');
  assert.deepEqual(plan.items, []);
});

test('M6 initialization contract: empty local state with equal provided versions is a noop', () => {
  const plan = buildPlan({ local: [], remote: [], versions: sameVersions });

  assert.equal(plan.status, 'noop');
  assert.deepEqual(plan.items, []);
  assert.equal(plan.firstJoin, true);
});
