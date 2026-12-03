import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDesktopPort, createDesktopPort } from '../../src/sync/desktop-port.mjs';

import { createHash as __hash } from 'node:crypto';
const __v1 = Buffer.from('v1\n');
const __v1Digest = `sha256:${__hash('sha256').update(__v1).digest('hex')}`;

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
        value: { root: 'agents-home', path: 'AGENTS.md', contentDigest: __v1Digest, mode: 0o644 },
        fingerprint: 'sha256:file',
        ref: `blob:${__v1Digest}`,
      },
    ],
    omissions: [],
    editTimes: { 'file:instruction/agents-home/AGENTS.md': 1720040101010 },
    blobs: new Map([[__v1Digest, __v1]]),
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
        applied: [{ rowId: 'row-1', plugin: 'alpha', field: 'color', value: 'green', changed: true }],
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
  assert.deepEqual(captured.editTimes, { 'file:instruction/agents-home/AGENTS.md': 1720040101010 });
  assert.ok(Buffer.from(port.readBlob(`blob:${__v1Digest}`)).equals(Buffer.from('v1\n')));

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
  assert.equal(request.order, null, 'unchanged order is out of scope');
  assert.equal(request.packages.actions[0].action, 'install');
  assert.equal(request.rows.changes[0].patch, 'update');
  assert.equal(request.rows.applied[0].field, 'color');
  assert.equal(request.files.writes[0].path, 'AGENTS.md');
  assert.deepEqual(request.approvals, { builds: [] });
});

test('a pure enabled-row reorder is refused before M5', async () => {
  const port = buildDesktopPort({
    profileDir: '/tmp/profile',
    dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => ({ ...fakeSnapshot(), items: [...fakeSnapshot().items.filter((entry) => entry.key !== 'order:rows'), { key: 'order:rows', kind: 'order', category: 'plugin', value: ['row-2', 'row-1'], fingerprint: 'sha256:new-rows' }] }),
    projectSnapshot: ({ snapshot }) => ({ files: { writes: [], omissions: [] }, plugins: { actions: [], blocked: false }, orders: { rows: { present: true, effective: ['row-1', 'row-2'], managedIds: ['row-1', 'row-2'] } }, configs: { rows: [], changes: [], applied: [], blocked: false }, blocked: false, snapshot }),
    transaction: { async apply() { throw new Error('M5 must not be called'); } },
  });
  const current = await port.capture();
  const item = structuredClone(current.items.find((entry) => entry.key === 'order:rows'));
  item.value = ['row-1', 'row-2'];
  item.fingerprint = 'sha256:rows';
  const request = { actions: [{ key: 'order:rows', kind: 'order', action: 'restore', item }] };
  const preflight = await port.preflight(request);
  assert.deepEqual({ status: preflight.status, code: preflight.code, reason: preflight.effect?.reason }, { status: 'rejected', code: 'unsupported-effect', reason: 'row-order-unsupported' });
  const out = await port.apply(request);
  assert.deepEqual({ status: out.status, code: out.code, reason: out.effect?.reason }, { status: 'rejected', code: 'unsupported-effect', reason: 'row-order-unsupported' });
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
    plugins: [{ slot: 'alpha', name: 'alpha', version: '2.0.0', enabled: true, source: { kind: 'registry', name: 'alpha', version: '2.0.0' }, contentFingerprint: 'sha256:fp' }],
    rows: [{ id: 'row-1', entryId: 'e-1', slot: 'alpha', name: 'alpha', disabled: false }],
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
  assert.equal(calls[1].request.target.installed[0].slot, 'alpha');
  assert.deepEqual(calls[1].request.approvals, { builds: ['alpha'] });
});

const snapshotModule = await import('../../src/snapshot/index.mjs').catch(() => null);
const m5Files = await import('../../src/desktop/files.mjs').catch(() => null);

test('real M4 projection bytes and M5 file writes travel through buildDesktopPort', { skip: snapshotModule ? false : 'requires M4 src/snapshot' }, async (t) => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { realpath } = await import('node:fs/promises');
  const dshHome = await realpath(await mkdtemp(join(tmpdir(), 'm6-dsh-')));
  const agentsHome = await realpath(await mkdtemp(join(tmpdir(), 'm6-agents-')));
  const roots = { 'dsh-home': dshHome, 'agents-home': agentsHome };
  const body = Buffer.from('v2\n');
  const fileValue = { root: 'agents-home', path: 'AGENTS.md', contentDigest: snapshotModule.sha256Digest(body), mode: 0o644 };
  const fileKey = `file:instruction/agents-home/AGENTS.md`;
  const fileItem = {
    key: fileKey, kind: 'file', category: 'instruction', value: fileValue,
    fingerprint: snapshotModule.itemFingerprint('file', fileValue), ref: `blob:${fileValue.contentDigest}`,
  };
  const oldBody = Buffer.from('v1\n');
  const oldValue = { root: 'agents-home', path: 'old.md', contentDigest: snapshotModule.sha256Digest(oldBody), mode: 0o644 };
  const oldKey = 'file:skill/agents-home/old.md';
  const oldItem = {
    key: oldKey, kind: 'file', category: 'skill', value: oldValue,
    fingerprint: snapshotModule.itemFingerprint('file', oldValue), ref: `blob:${oldValue.contentDigest}`,
  };
  const source = { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'test', profile: 'desktop' };
  const v1Body = Buffer.from('v1-AGENTS\n');
  const v1Value = { root: 'agents-home', path: 'AGENTS.md', contentDigest: snapshotModule.sha256Digest(v1Body), mode: 0o644 };
  const v1Item = { key: fileKey, kind: 'file', category: 'instruction', value: v1Value, fingerprint: snapshotModule.itemFingerprint('file', v1Value), ref: `blob:${v1Value.contentDigest}` };
  const settingValue = true;
  const settingKey = 'plugin-config:row-1#@deepseek-ai/dsh-skill-filesystem#watch';
  const setting = {
    key: settingKey, kind: 'setting', category: 'plugin', value: settingValue,
    fingerprint: snapshotModule.itemFingerprint('setting', settingValue),
  };
  const rowValue = { name: '@deepseek-ai/dsh-skill-filesystem', disabled: false };
  const row = {
    key: 'plugin-row:row-1#@deepseek-ai/dsh-skill-filesystem', kind: 'setting', category: 'plugin', value: rowValue,
    fingerprint: snapshotModule.itemFingerprint('setting', rowValue),
  };
  const currentSnapshot = { schema: snapshotModule.SNAPSHOT_SCHEMA, source, items: [v1Item, oldItem, row], omissions: [], blobs: new Map([[v1Value.contentDigest, v1Body], [oldValue.contentDigest, oldBody]]) };
  const resultSnapshot = { ...currentSnapshot, items: [fileItem, setting], blobs: new Map([[fileValue.contentDigest, body]]) };
  const calls = [];
  const port = buildDesktopPort({
    profileDir: '/tmp/profile',
    dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => currentSnapshot,
    projectSnapshot: snapshotModule.projectSnapshot,
    transaction: { apply: async (request) => { calls.push(request); return { status: 'committed' }; } },
    target: { roots, installed: [], localMappings: [], rows: [{ id: 'row-1', name: '@deepseek-ai/dsh-skill-filesystem', config: { watch: false } }] },
  });
  const result = await port.apply({
    planRevision: 'sha256:plan',
    expectedLocalDigest: 'sha256:local',
    approvedSnapshotDigest: null,
    actions: [
      { key: fileKey, action: 'restore', item: fileItem },
      { key: settingKey, action: 'restore', item: setting },
      { key: oldKey, action: 'delete', item: null },
    ],
    blobs: resultSnapshot.blobs,
    affected: [{ key: settingKey, kind: 'setting' }],
  });
  assert.equal(result.status, 'committed');
  const request = calls[0];
  assert.equal(request.rows.rows[0].disabled, undefined);
  assert.equal(request.rows.changes[0].disabled, undefined);
  assert.equal(request.files.blobs instanceof Map, true, 'blobs Map must reach M5');
  assert.equal(request.files.writes.some((write) => write.contentDigest === fileValue.contentDigest), true);
  assert.equal(request.files.writes[0].mode, 0o644);
  assert.equal(request.files.deletes.some((entry) => entry.path === 'old.md'), true);
  assert.equal(request.rows.applied.some((entry) => entry.field === 'watch' && entry.value === true), true);
  assert.deepEqual(request.target.roots, roots);
});

test('M5 planPortableWrites accepts the bridged write descriptor with blobs', { skip: m5Files ? false : 'requires M5 src/desktop/files.mjs' }, async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const dshHome = await mkdtemp(join(tmpdir(), 'm6-m5-dsh-'));
  const agentsHome = await mkdtemp(join(tmpdir(), 'm6-m5-agents-'));
  const bytes = Buffer.from('verified\n');
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const plan = await m5Files.planPortableWrites({
    roots: { 'dsh-home': dshHome, 'agents-home': agentsHome },
    transactionId: 'tx-r1',
    blobs: new Map([[digest, bytes]]),
    writes: [{ key: 'file:instruction/agents-home/AGENTS.md', root: 'agents-home', path: 'AGENTS.md', mode: 0o644, contentDigest: digest }],
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.effects.length, 1);
  assert.equal(plan.effects[0].bytes.equals(bytes), true);
});

test('M5 anchored delete plan accepts the bridged scoped delete descriptor', { skip: (m5Files && typeof m5Files.planPortableDeletes === 'function') ? false : 'requires M5 planPortableDeletes' }, async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const agentsHome = await mkdtemp(join(tmpdir(), 'm6-del-agents-'));
  const dshHome = await mkdtemp(join(tmpdir(), 'm6-del-dsh-'));
  const bytes = Buffer.from('delete me\n');
  await writeFile(join(agentsHome, 'AGENTS.md'), bytes);
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const plan = await m5Files.planPortableDeletes({
    roots: { 'dsh-home': dshHome, 'agents-home': agentsHome },
    deletes: [{ key: 'file:instruction/agents-home/AGENTS.md', category: 'instruction', root: 'agents-home', path: 'AGENTS.md', expectedContentDigest: digest }],
    affected: [{ key: 'file:instruction/agents-home/AGENTS.md', beforeFingerprint: 'sha256:approved' }],
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.effects.length, 1);
  assert.equal(plan.effects[0].operation, 'delete');
  assert.equal(plan.effects[0].rel, 'AGENTS.md');
});

test('buildDesktopPort rejects a local snapshot that moved after approval', async () => {
  let applied = false;
  const port = buildDesktopPort({
    profileDir: '/tmp/profile',
    dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => fakeSnapshot(),
    projectSnapshot: () => ({ files: { writes: [] }, plugins: { actions: [], blocked: false }, configs: { rows: [], changes: [], applied: [], blocked: false }, blocked: false }),
    transaction: { apply: async () => { applied = true; return { status: 'committed' }; } },
  });
  const result = await port.apply({ planRevision: 'sha256:plan', approvedSnapshotDigest: 'sha256:not-the-current-state', actions: [], blobs: new Map() });
  assert.equal(result.status, 'rejected');
  assert.equal(result.code, 'local-changed-after-approval');
  assert.equal(applied, false);
});

test('removed settings and plugin slots become rows.unset and explicit package removals', async () => {
  const settingValue = 'blue';
  const setting = { key: 'plugin-config:row-1#alpha#color', kind: 'setting', category: 'plugin', value: settingValue, fingerprint: 'sha256:setting' };
  const plugin = { key: 'plugin:alpha', kind: 'plugin', category: 'plugin', value: { name: 'alpha', version: '2.0.0', source: { kind: 'registry', name: 'alpha', version: '2.0.0' }, contentFingerprint: 'sha256:fp' }, fingerprint: 'sha256:plugin' };
  const source = { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'test', profile: 'desktop' };
  const current = { schema: 'dshsync/snapshot@1', source, items: [setting, plugin], omissions: [], blobs: new Map() };
  const result = { ...current, items: [] };
  const calls = [];
  const port = buildDesktopPort({
    profileDir: '/tmp/profile', dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => current,
    projectSnapshot: () => ({ files: { writes: [], omissions: [] }, plugins: { actions: [], blocked: false }, configs: { rows: [{ id: 'row-1', name: 'alpha', config: {} }], changes: [], applied: [], blocked: false }, blocked: false }),
    transaction: { apply: async (request) => { calls.push(request); return { status: 'committed' }; } },
    target: { roots: { 'dsh-home': '/tmp/d', 'agents-home': '/tmp/a' }, installed: [{ slot: 'alpha', name: 'alpha', version: '2.0.0', source: { kind: 'registry' }, contentFingerprint: 'sha256:fp' }], localMappings: [], rows: [], protectedPackages: ['protected'] },
  });
  const applied = await port.apply({ planRevision: 'sha256:plan', actions: [{ key: setting.key, action: 'delete', item: null }, { key: plugin.key, action: 'delete', item: null }], blobs: new Map() });
  assert.equal(applied.status, 'committed');
  assert.deepEqual(calls[0].rows.unset, [{ rowId: 'row-1', field: 'color' }]);
  assert.equal(calls[0].packages.actions.some((action) => action.action === 'remove' && action.slot === 'alpha'), true);
});

test('an approved bundle uninstall accounts for its contributed rows and order', async () => {
  const snapshot = fakeSnapshot();
  snapshot.items[0].value = {
    name: 'alpha', version: '2.0.0', contentFingerprint: 'sha256:fp',
    source: { kind: 'registry', name: 'alpha', version: '2.0.0' },
  };
  const row = { key: 'plugin-row:row-1#beta', kind: 'setting', category: 'plugin', value: { name: 'beta', disabled: false }, fingerprint: 'sha256:row' };
  const field = { key: 'plugin-config:row-1#beta#color', kind: 'setting', category: 'plugin', value: 'blue', fingerprint: 'sha256:field' };
  snapshot.items = [...snapshot.items.filter((item) => item.kind !== 'file'), row, field];
  snapshot.blobs.clear();
  const actions = snapshot.items.map((item) => item.kind === 'order'
    ? { key: item.key, kind: 'order', action: 'restore', item: { ...item, value: [], fingerprint: snapshotModule.itemFingerprint('order', []) } }
    : { key: item.key, kind: item.kind, action: 'delete', item: null });
  const request = { actions, affected: actions };
  const calls = [];
  const port = buildDesktopPort({
    profileDir: '/tmp/profile', dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => snapshot,
    projectSnapshot: snapshotModule.projectSnapshot,
    transaction: { apply: async (request) => { calls.push(request); return { status: 'committed' }; } },
    target: {
      installed: [{ ...snapshot.items[0].value, slot: 'alpha', enabled: true }],
      rows: [{ id: 'row-1', name: 'beta', slot: 'alpha', managed: true, disabled: false, config: { color: 'blue' } }],
      bundleOrder: ['dshsync', 'alpha'], rowOrder: ['row-1'],
    },
  });
  const noPackage = request.actions.filter((action) => action.kind !== 'plugin');
  assert.equal((await port.preflight({ actions: noPackage, affected: noPackage })).effect?.reason, 'row-removal-unsupported');
  const retainedField = request.actions.filter((action) => action.key !== field.key);
  assert.equal((await port.preflight({ actions: retainedField, affected: retainedField })).effect?.reason, 'row-removal-unsupported');
  const preflight = await port.preflight(request);
  assert.equal(preflight.status, 'ready', JSON.stringify(preflight));
  assert.equal((await port.apply(request)).status, 'committed');
  assert.deepEqual(calls[0].packages.actions, [{ slot: 'alpha', name: 'alpha', action: 'remove', version: '2.0.0', contentFingerprint: 'sha256:fp' }]);
  assert.deepEqual(calls[0].rows.unset, []);
  assert.equal(calls[0].order, null);
});

test('restoring a bundle and its enabled row is not a pure row reorder', async () => {
  const snapshot = fakeSnapshot();
  const order = (key, value) => ({ key, kind: 'order', category: 'plugin', value, fingerprint: snapshotModule.itemFingerprint('order', value) });
  const before = [order('order:bundles', []), order('order:rows', [])];
  const descriptor = { name: 'alpha', version: '2.0.0', source: { kind: 'registry', name: 'alpha', version: '2.0.0' }, contentFingerprint: `sha256:${'a'.repeat(64)}` };
  const rowValue = { name: 'beta', disabled: false };
  const after = [
    order('order:bundles', ['alpha']), order('order:rows', ['row-1']),
    { key: 'plugin:alpha', kind: 'plugin', category: 'plugin', value: descriptor, fingerprint: snapshotModule.itemFingerprint('plugin', descriptor) },
    { key: 'plugin-row:row-1#beta', kind: 'setting', category: 'plugin', value: rowValue, fingerprint: snapshotModule.itemFingerprint('setting', rowValue) },
  ];
  let effect;
  const port = buildDesktopPort({
    profileDir: '/tmp/profile', dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => ({ ...snapshot, items: before, blobs: new Map() }),
    projectSnapshot: snapshotModule.projectSnapshot,
    transaction: { apply: async (request) => { effect = request; return { status: 'committed' }; } },
    target: { installed: [], rows: [], bundleOrder: [], rowOrder: [] },
  });
  const actions = after.map((item) => ({ key: item.key, kind: item.kind, action: 'restore', item }));
  const result = await port.apply({ actions, affected: actions });
  assert.equal(result.status, 'committed', JSON.stringify(result));
  assert.deepEqual(effect.order.rows, ['row-1']);
  assert.equal(effect.rows.rows[0].disabled, false);
});

const desktopModule = await import('../../src/desktop/index.mjs').catch(() => null);

test('real M4 capture/projection through M6 bridge commits in the real M5 offline transaction', { skip: (snapshotModule && desktopModule) ? false : 'requires M4 + M5' }, async () => {
  const { mkdtemp, mkdir, writeFile, readFile, chmod, realpath } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'm6-rtl-')));
  const profileDir = join(root, 'profile'); const dshHome = join(root, 'dsh'); const agentsHome = join(root, 'agents'); const stageRoot = join(root, 'stage'); const appDir = join(root, 'app');
  await mkdir(profileDir, { recursive: true }); await mkdir(dshHome, { recursive: true }); await mkdir(agentsHome, { recursive: true }); await mkdir(stageRoot, { recursive: true }); await mkdir(appDir, { recursive: true });
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'fixture-profile', version: '1.0.0', dependencies: {} }));
  await writeFile(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n');
  const cliPath = join(appDir, 'dsh'); const pnpmPath = join(appDir, 'pnpm');
  await writeFile(cliPath, '#!/bin/sh\necho "0.2.2-rc.5"\n'); await writeFile(pnpmPath, '#!/bin/sh\necho "11.28.5"\n');
  await chmod(cliPath, 0o755); await chmod(pnpmPath, 0o755);
  const descriptorPath = join(appDir, 'descriptor.json');
  await writeFile(descriptorPath, JSON.stringify({ release: { version: '0.2.2-rc.5', hostProtocolVersion: desktopModule.PINNED_RELEASE.hostProtocolVersion, pnpmVersion: desktopModule.PINNED_RELEASE.pnpm, nodeVersion: '24.21.0' } }));
  await writeFile(join(agentsHome, 'AGENTS.md'), 'v1\n');
  await mkdir(join(agentsHome, 'skills'), { recursive: true });
  await writeFile(join(agentsHome, 'skills', 'SKILL.md'), 'skill\n');
  await writeFile(join(agentsHome, 'skills', 'old.md'), 'old\n');
  const inventory = async () => ({ dshVersion: '0.2.2-rc.5', plugins: [] });
  const runner = { async run({ command, args }) { if (args?.includes('--version')) return { exitCode: 0, stdout: command === cliPath ? '0.2.2-rc.5' : '11.28.5', stderr: '' }; return { exitCode: 0, stdout: '', stderr: '' }; } };
  const tx = desktopModule.createDesktopTransaction({
    profileDir, roots: { 'dsh-home': dshHome, 'agents-home': agentsHome },
    release: { appDir, cliPath, pnpmPath, descriptorPath, expected: desktopModule.PINNED_RELEASE },
    stageRoot, runner, readInventory: inventory, fingerprintPackage: async () => 'sha256:unused',
    now: () => new Date('2026-11-28T02:00:00.000Z'), newId: () => 'tx-rtl-1', isProcessAlive: () => false,
    timeoutMs: 2000,
  });
  const bodyV2 = Buffer.from('v2\n');
  const bodyNew = Buffer.from('new\n');
  const v1Value = { root: 'agents-home', path: 'AGENTS.md', contentDigest: snapshotModule.sha256Digest(Buffer.from('v1\n')), mode: 0o644 };
  const v1 = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value: v1Value, fingerprint: snapshotModule.itemFingerprint('file', v1Value), ref: `blob:${v1Value.contentDigest}` };
  const v2Value = { root: 'agents-home', path: 'AGENTS.md', contentDigest: snapshotModule.sha256Digest(bodyV2), mode: 0o644 };
  const v2 = { key: v1.key, kind: 'file', category: 'instruction', value: v2Value, fingerprint: snapshotModule.itemFingerprint('file', v2Value), ref: `blob:${v2Value.contentDigest}` };
  const oldValue = { root: 'agents-home', path: 'old.md', contentDigest: snapshotModule.sha256Digest(Buffer.from('old\n')), mode: 0o644 };
  const old = { key: 'file:skill/agents-home/old.md', kind: 'file', category: 'skill', value: oldValue, fingerprint: snapshotModule.itemFingerprint('file', oldValue), ref: `blob:${oldValue.contentDigest}` };
  const newValue = { root: 'agents-home', path: 'new.md', contentDigest: snapshotModule.sha256Digest(bodyNew), mode: 0o644 };
  const fresh = { key: 'file:skill/agents-home/new.md', kind: 'file', category: 'skill', value: newValue, fingerprint: snapshotModule.itemFingerprint('file', newValue), ref: `blob:${newValue.contentDigest}` };
  const port = buildDesktopPort({
    profileDir, dshVersion: '0.2.2-rc.5',
    captureSnapshot: (options) => snapshotModule.captureSnapshot({ ...options, dshHome, agentsHome, profile: 'desktop' }),
    projectSnapshot: snapshotModule.projectSnapshot,
    transaction: tx,
    target: { roots: { 'dsh-home': dshHome, 'agents-home': agentsHome }, installed: [], localMappings: [], rows: [], bundleOrder: [], rowOrder: [] },
  });
  const captured = await port.capture();
  assert.equal(captured.items.filter((item) => item.kind === 'file').length >= 3, true);
  const localDigest = await port.localDigest();
  const applied = await port.apply({
    planRevision: 'sha256:rtl-plan',
    expectedLocalDigest: localDigest,
    actions: [
      { key: v1.key, kind: 'file', action: 'restore', item: v2 },
      { key: old.key, kind: 'file', action: 'delete', item: null },
      { key: fresh.key, kind: 'file', action: 'restore', item: fresh },
    ],
    affected: [
      { key: v1.key, kind: 'file', action: 'pull', before: { digest: v1Value.contentDigest, mode: 0o644 }, after: { digest: v2Value.contentDigest, mode: 0o644 } },
      { key: old.key, kind: 'file', action: 'delete', before: { digest: oldValue.contentDigest, mode: 0o644 }, after: { absent: true } },
      { key: fresh.key, kind: 'file', action: 'pull', before: { absent: true }, after: { digest: newValue.contentDigest, mode: 0o644 } },
    ],
    blobs: new Map([[v2Value.contentDigest, bodyV2], [newValue.contentDigest, bodyNew]]),
  });
  assert.equal(['committed', 'restart-pending'].includes(applied.status), true, JSON.stringify(applied));
  assert.equal(await readFile(join(agentsHome, 'AGENTS.md'), 'utf8'), 'v2\n');
  assert.equal(await readFile(join(agentsHome, 'skills', 'new.md'), 'utf8'), 'new\n');
  await assert.rejects(readFile(join(agentsHome, 'skills', 'old.md')));
});

test('M4 protected target rows are refused by the bridge before M5', { skip: snapshotModule ? false : 'requires M4' }, async () => {
  const settingValue = true;
  const setting = { key: 'plugin-config:row-1#@deepseek-ai/dsh-skill-filesystem#watch', kind: 'setting', category: 'plugin', value: settingValue, fingerprint: snapshotModule.itemFingerprint('setting', settingValue) };
  const source = { kind: 'dsh-desktop', dshVersion: '0.2.2-rc.5', os: 'test', profile: 'desktop' };
  const snapshot = { schema: snapshotModule.SNAPSHOT_SCHEMA, source, items: [setting], omissions: [], blobs: new Map() };
  let m5Called = false;
  const port = buildDesktopPort({
    profileDir: '/tmp/profile', dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => ({ ...snapshot, items: [], blobs: new Map() }),
    projectSnapshot: snapshotModule.projectSnapshot,
    transaction: { apply: async () => { m5Called = true; return { status: 'committed' }; } },
    target: { roots: { 'dsh-home': '/tmp/d', 'agents-home': '/tmp/a' }, installed: [], localMappings: [], rows: [{ id: 'row-1', name: '@deepseek-ai/dsh-skill-filesystem', config: { watch: false }, protected: true }] },
  });
  const result = await port.apply({ planRevision: 'sha256:plan', actions: [{ key: setting.key, action: 'restore', item: setting }], blobs: new Map() });
  assert.equal(result.status, 'rejected');
  assert.equal(result.code, 'projection-blocked');
  assert.equal(m5Called, false);
});

test('a file-root omission matches the item category, not item.value.category', async () => {
  let committed = false;
  const port = buildDesktopPort({
    profileDir: '/tmp/profile',
    dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => fakeSnapshot(),
    projectSnapshot: ({ snapshot }) => ({
      files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: Buffer.from('v2\n'), mode: 0o644 }], omissions: [{ category: 'instruction', scope: 'agents-home', reason: 'root-ancestor-symlink' }] },
      plugins: { actions: [], blocked: false },
      configs: { rows: [], changes: [], applied: [], blocked: false },
      blocked: false,
      snapshot,
    }),
    transaction: { async apply() { committed = true; return { status: 'committed' }; } },
  });
  const current = await port.capture();
  const item = structuredClone(current.items.find((entry) => entry.key.startsWith('file:instruction')));
  item.value.contentDigest = 'sha256:v2';
  item.fingerprint = 'sha256:changed';
  const out = await port.apply({ actions: [{ key: item.key, kind: 'file', action: 'restore', item }], blobs: new Map([['sha256:v2', Buffer.from('v2\n')]]) });
  assert.deepEqual({ status: out.status, code: out.code, committed, refusals: out.refusals }, { status: 'rejected', code: 'projection-incomplete', committed: false, refusals: [{ area: 'file', reason: 'root-ancestor-symlink', category: 'instruction', name: 'agents-home' }] });
});

test('plugin provenance omissions do not block file effects; global omissions do with safe refusals', async () => {
  const make = (omissions) => {
    let committed = false;
    const port = buildDesktopPort({
      profileDir: '/tmp/profile',
      dshVersion: '0.2.2-rc.5',
      captureSnapshot: async () => fakeSnapshot(),
      projectSnapshot: ({ snapshot }) => ({
        files: { writes: [{ root: 'agents-home', path: 'AGENTS.md', data: Buffer.from('v2\n'), mode: 0o644 }], omissions },
        plugins: { actions: [], blocked: false },
        configs: { rows: [], changes: [], applied: [], blocked: false },
        blocked: false,
        snapshot,
      }),
      transaction: { async apply() { committed = true; return { status: 'committed' }; } },
    });
    return { port, committed: () => committed };
  };
  const plugin = make([{ category: 'plugin', scope: 'dshsync-acceptance', reason: 'provenance-unverified' }]);
  const current = await plugin.port.capture();
  const item = structuredClone(current.items.find((entry) => entry.key.startsWith('file:instruction')));
  item.value.contentDigest = 'sha256:v2';
  const ok = await plugin.port.apply({ actions: [{ key: item.key, kind: 'file', action: 'restore', item }], blobs: new Map([['sha256:v2', Buffer.from('v2\n')]]) });
  assert.deepEqual({ status: ok.status, committed: plugin.committed() }, { status: 'committed', committed: true });

  const global = make([{ category: 'global', scope: '$', reason: 'private-boundary-unavailable' }]);
  const blocked = await global.port.apply({ actions: [], blobs: new Map() });
  assert.equal(blocked.status, 'rejected');
  assert.equal(blocked.code, 'projection-incomplete');
  assert.deepEqual(blocked.refusals, [{ area: 'file', reason: 'private-boundary-unavailable', category: 'global' }]);
});

test('a package replacement of a managed non-last slot carries the effective order invariant', async () => {
  let request = null;
  const port = buildDesktopPort({
    profileDir: '/tmp/profile',
    dshVersion: '0.2.2-rc.5',
    captureSnapshot: async () => fakeSnapshot(),
    projectSnapshot: ({ snapshot }) => ({
      files: { writes: [], omissions: [] },
      plugins: { actions: [{ slot: 'alpha', name: 'alpha', action: 'install', version: '2.1.0' }], blocked: false },
      configs: { rows: [], changes: [], applied: [], blocked: false },
      blocked: false,
      snapshot,
    }),
    transaction: { async apply(body) { request = body; return { status: 'committed' }; } },
    target: {
      roots: { 'dsh-home': '/tmp/d', 'agents-home': '/tmp/a' },
      installed: [
        { slot: 'alpha', name: 'alpha', version: '2.0.0', source: { kind: 'registry' }, contentFingerprint: 'sha256:alpha' },
        { slot: 'beta', name: 'beta', version: '1.0.0', source: { kind: 'registry' }, contentFingerprint: 'sha256:beta' },
      ],
      bundleOrder: ['alpha', 'beta', '@deepseek-ai/dsh-base'],
      managedSlots: ['alpha', 'beta'],
    },
  });
  const result = await port.apply({ actions: [{ key: 'plugin:alpha', kind: 'plugin', action: 'restore', item: fakeSnapshot().items[0] }] });
  assert.equal(result.status, 'committed');
  assert.deepEqual(request.order, { bundles: ['alpha', 'beta', '@deepseek-ai/dsh-base'], managedSlots: ['alpha', 'beta'] });
});
