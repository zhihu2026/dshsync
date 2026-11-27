import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDesktopPort, createDesktopPort } from '../../src/sync/desktop-port.mjs';

function fakeSnapshot() {
  return {
    schema: 'dshsync/snapshot@1',
    source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'test', profile: 'desktop' },
    items: [
      { key: 'plugin:alpha', kind: 'plugin', category: 'plugin', value: { name: 'alpha', version: '2.0.0' }, fingerprint: 'sha256:plugin' },
      { key: 'order:bundles', kind: 'order', category: 'plugin', value: ['alpha'], fingerprint: 'sha256:bundles' },
      { key: 'order:rows', kind: 'order', category: 'plugin', value: ['row-1'], fingerprint: 'sha256:rows' },
      {
        key: 'file:instruction/agents-home/AGENTS.md',
        kind: 'file',
        category: 'instruction',
        value: { root: 'agents-home', path: 'AGENTS.md', contentDigest: 'sha256:abc', mode: 0o644 },
        fingerprint: 'sha256:file',
        ref: 'blob:sha256:abc',
      },
    ],
    omissions: [],
    blobs: new Map([['sha256:abc', Buffer.from('v1\n')]]),
  };
}

test('buildDesktopPort maps M4 projection into the M5 apply request', async () => {
  const calls = [];
  const port = buildDesktopPort({
    profileDir: '/tmp/profile',
    dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => fakeSnapshot(),
    projectSnapshot: ({ snapshot }) => ({
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: Buffer.from('v2\n'), mode: 0o644 }], omissions: [] },
      plugins: { actions: [{ name: 'alpha', action: 'install', version: '2.0.0' }], blocked: false },
      configs: {
        rows: [{ id: 'row-1', name: 'alpha', config: { color: 'green' } }],
        changes: [{ id: 'row-1', changed: true, patch: 'update' }],
        blocked: false,
      },
      blocked: false,
      snapshot,
    }),
    transaction: {
      async apply(request) {
        calls.push(request);
        return { status: 'committed', transactionId: 'tx-1' };
      },
    },
  });

  const captured = await port.capture();
  assert.equal(captured.items.length, 4);
  assert.equal(captured.dshVersion, '0.2.2-rc.5');
  assert.ok(Buffer.from(port.readBlob('blob:sha256:abc')).equals(Buffer.from('v1\n')));

  const newFile = structruedCloneSafe(captured.items.find((item) => item.kind === 'file'));
  newFile.value.contentDigest = 'sha256:new';
  const body = Buffer.from('v2\n');
  const result = await port.apply({
    planRevision: 'sha256:plan',
    expectedLocalDigest: 'sha256:local',
    dshVersion: '0.2.2-rc.5',
    actions: [{ key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', action: 'restore', item: newFile }],
    retain: [],
    blobs: new Map([['sha256:new', body]]),
  });
  assert.equal(result.status, 'committed');
  assert.equal(calls.length, 1);
  const request = calls[0];
  assert.equal(request.planRevision, 'sha256:plan');
  assert.equal(request.expectedLocalDigest, 'sha256:local');
  assert.deepEqual(request.order, { bundles: ['alpha'], rows: ['row-1'] });
  assert.equal(request.packages.actions[0].action, 'install');
  assert.equal(request.rows.changes[0].patch, 'update');
  assert.equal(request.files.writes[0].path, 'AGENTS.md');
  assert.deepEqual(request.approvals, { builds: [] });
});

test('buildDesktopPort rejects a blocked projection before calling M5', async () => {
  const port = buildDesktopPort({
    profileDir: '/tmp/profile',
    dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => fakeSnapshot(),
    projectSnapshot: () => ({
      files: { writes: [] },
      plugins: { actions: [{ name: 'alpha', action: 'blocked', reason: 'unsupported-source' }], blocked: true },
      configs: { rows: [], changes: [], blocked: false },
      blocked: true,
    }),
    transaction: { apply: async () => {
      throw new Error('must not apply');
    } },
  });
  const result = await port.apply({ planRevision: 'sha256:plan', actions: [], blobs: new Map() });
  assert.equal(result.status, 'rejected');
  assert.equal(result.code, 'projection-blocked');
  assert.deepEqual(result.refusals, [{ area: 'plugin', name: 'alpha', reason: 'unsupported-source' }]);
});

function structruedCloneSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

test('createDesktopPort glues M5 hostAdapter facts with M4 capture/projection', async () => {
  const inventory = {
    dshVersion: '0.2.2-rc.5',
    plugins: [{ name: 'alpha', version: '2.0.0', enabled: true, contentFingerprint: 'sha256:fp' }],
    rows: [{ id: 'row-1', entryId: 'e-1', name: 'alpha', disabled: false }],
    bundleOrder: ['alpha'],
    rowOrder: ['row-1'],
    rowOmissions: [{ entryId: 'e-x', name: 'broken', reason: 'row-id-unresolved' }],
  };
  const options = {
    profileDir: '/tmp/profile',
    roots: { 'dsh-home': '/tmp/dsh', 'agents-home': '/tmp/agents' },
    release: { expected: { version: '0.2.2-rc.5' } },
    stageRoot: '/tmp/stage',
    runner: { run: async () => ({ exitCode: 0 }) },
    readInventory: async () => inventory,
    host: { inventory: async () => inventory },
    fingerprintPackage: async () => 'sha256:fp',
  };
  const hostAdapter = {
    dshVersion: '0.2.2-rc.5',
    readInventory: async () => inventory,
    pluginConfigs: async () => [{ id: 'row-1', name: 'alpha', config: { color: 'blue' } }],
    transactionOptions: () => options,
  };
  const calls = [];
  const port = createDesktopPort({
    hostAdapter,
    captureSnapshot: async () => ({
      ...fakeSnapshot(),
      source: { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'test', profile: 'desktop' },
    }),
    projectSnapshot: () => ({
      files: { writes: [] },
      plugins: { actions: [{ name: 'alpha', action: 'keep', version: '2.0.0' }], blocked: false },
      configs: { rows: [], changes: [], blocked: false },
      blocked: false,
    }),
    createDesktopTransaction: (optionsReceived) => {
      calls.push({ options: optionsReceived });
      return {
        async apply(request) {
          calls.push({ request });
          return { status: 'committed', transactionId: 'tx-glue' };
        },
        async localDigest() {
          return 'sha256:m5-profile-digest';
        },
        async recover() {
          return { status: 'committed' };
        },
      };
    },
    roots: { 'dsh-home': '/tmp/dsh', 'agents-home': '/tmp/agents' },
    stageRoot: '/tmp/stage',
    runner: { run: async () => ({ exitCode: 0 }) },
    approvals: { builds: ['alpha'] },
  });

  assert.equal(typeof port.localDigest, 'function');
  assert.equal(await port.localDigest(), 'sha256:m5-profile-digest');
  const captured = await port.capture();
  assert.equal(captured.dshVersion, '0.2.2-rc.5');
  assert.equal(captured.omissions.some((entry) => entry.reason === 'row-id-unresolved'), true);
  assert.equal(calls[0].options.profileDir, '/tmp/profile');
  const result = await port.apply({ planRevision: 'sha256:plan', actions: [], blobs: new Map() });
  assert.equal(result.status, 'committed');
  assert.equal(calls[1].request.target.roots['agents-home'], '/tmp/agents');
  assert.deepEqual(calls[1].request.approvals, { builds: ['alpha'] });
});
