import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';
import { pluginItem, fileItem } from './helpers/items.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createSyncCoordinator } from '../../src/sync/index.mjs';
import { createFileStateStore } from '../../src/sync/state.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';

const version = '0.2.2-rc.5';
const plugin = pluginItem('@fixture/replay-plugin', '1.0.0');

function engine(world, desktop, stateStore = world.states[B], makeEngine = createSyncEngine) {
  return makeEngine({
    plan: SYNC_MODULES.PLAN_PORT,
    snapshots: SYNC_MODULES.SNAPSHOT_PORT,
    documents: SYNC_MODULES.DOCUMENTS_PORT,
    store: world.stores[B],
    peers: world.peerRegistries[B],
    stateStore,
    desktop,
    deviceId: B,
    vaultId: world.vaultId,
    dshVersion: version,
    passphraseProvider: async () => world.passphrase,
    now: world.clock,
  });
}

function davWrites(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK']);
}

async function publishFile(world, text) {
  const previous = await world.readRemoteItems() ?? await world.desktops[B].capture();
  const { item, blob } = fileItem('instruction', 'agents-home', 'AGENTS.md', text);
  item.fingerprint = snapshot.itemFingerprint(item.kind, item.value);
  const blobs = new Map(previous.snapshot?.blobs ?? previous.blobs ?? []);
  blobs.set(item.value.contentDigest, blob);
  const result = await world.publishDirect({
    deviceId: A,
    items: [...previous.items.filter((entry) => entry.key !== item.key), item],
    blobs,
  });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  return result.head;
}

/**
 * The first pull fails with a lost/legacy writer reply, leaving a durable
 * local-unknown record. `desktop` is built against the returned world, so the
 * caller supplies a factory that receives it.
 */
async function pendingFirstPull(t, makeDesktop) {
  const world = await setupWorld(t, { versionA: version, versionB: version });
  const published = await world.publishDirect({ items: [plugin] });
  assert.equal(published.status, 'applied', JSON.stringify(published));
  const approvedHead = await world.stores[B].readHead();
  const semanticBefore = world.desktops[B].listItems();
  const desktop = makeDesktop(world);
  const coordinator = engine(world, desktop);
  const preview = await coordinator.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.confirmation.required, true, JSON.stringify(preview.confirmation));
  const firstApply = await coordinator.apply({
    revision: preview.observation.planRevision,
    confirmFirstPull: true,
  });
  assert.equal(firstApply.status, 'unknown', JSON.stringify(firstApply));
  assert.equal(firstApply.code, 'local-apply-unknown', JSON.stringify(firstApply));
  const pending = await world.states[B].read();
  assert.equal(pending.operation.phase, 'local-unknown', JSON.stringify(pending.operation));
  assert.equal(pending.operation.reason, 'unexpected', JSON.stringify(pending.operation));
  return { world, desktop, coordinator, approvedHead, semanticBefore, pending };
}

test('a legacy first-pull replay with a changed raw control image keeps the WAL', async (t) => {
  let rawDigest = 'sha256:approved-before-image';
  let applyCount = 0;
  const fixture = await pendingFirstPull(t, (world) => ({
    ...world.desktops[B],
    async localDigest() {
      return rawDigest;
    },
    async status() {
      return { transaction: null, invalidJournal: false, lastCommitted: null };
    },
    async apply(request) {
      applyCount += 1;
      if (applyCount === 1) throw new Error('legacy Desktop apply failure');
      if (request.expectedLocalDigest !== rawDigest) {
        return { status: 'rejected', code: 'plan-mismatch', targetUntouched: true };
      }
      return world.desktops[B].apply(request);
    },
  }));
  const { world } = fixture;

  rawDigest = 'sha256:changed-after-hot-plugin-replacement';
  const requestsBeforeRecover = davWrites(world);
  const recovered = await fixture.coordinator.recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.notEqual(recovered.code, 'unexpected', JSON.stringify(recovered));
  assert.equal(applyCount, 2, 'recovery should make one guarded replay attempt');

  const after = await world.states[B].read();
  assert.equal(after.operation.id, fixture.pending.operation.id);
  assert.equal(after.operation.desktopAttemptId, fixture.pending.operation.desktopAttemptId);
  assert.equal(after.baseRevisionId, null, 'a rejected local pull must not advance the base');
  assert.deepEqual(world.desktops[B].listItems(), fixture.semanticBefore, 'the stale raw before-image must not mutate local semantic state');
  const currentHead = await world.stores[B].readHead();
  assert.deepEqual(currentHead.head, fixture.approvedHead.head, 'recovery must not change the server head');
  assert.equal(davWrites(world), requestsBeforeRecover, 'recovery must not republish');

  const next = engine(world, fixture.desktop);
  const fresh = await next.preview({});
  assert.equal(fresh.status, 'ready', JSON.stringify(fresh));
  const fenced = await next.apply({ revision: fresh.observation.planRevision, confirmFirstPull: true });
  assert.equal(fenced.status, 'blocked', JSON.stringify(fenced));
  assert.equal(fenced.code, 'operation-pending', JSON.stringify(fenced));
});

test('an unreadable Desktop journal keeps the first-pull WAL and never replays', async (t) => {
  let applyCount = 0;
  const fixture = await pendingFirstPull(t, (world) => ({
    ...world.desktops[B],
    async localDigest() {
      return 'sha256:changed-after-hot-plugin-replacement';
    },
    // The pinned Desktop reports a corrupt journal without a transaction
    // object; the refusal only proves that no replay wrote.
    async status() {
      return { transaction: null, invalidJournal: true };
    },
    async apply(request) {
      applyCount += 1;
      if (applyCount === 1) throw new Error('legacy Desktop apply failure');
      return { status: 'rejected', code: 'transaction-pending' };
    },
  }));
  const { world } = fixture;
  const before = await world.stateOf(B);
  const writes = davWrites(world);

  const recovered = await fixture.coordinator.recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-journal-needs-attention', JSON.stringify(recovered));
  assert.equal(applyCount, 1, 'a corrupt journal must stop the recovery before the writer');
  assert.equal(davWrites(world), writes, 'the blocked recovery must not write to the server');

  const after = await world.stateOf(B);
  assert.deepEqual(after.operation, before.operation, 'an unverified first write must keep its durable record');
  assert.equal(after.operation.phase, 'local-unknown');
  assert.equal(after.baseRevisionId, null);
  assert.equal(after.undo, null);
  assert.deepEqual(world.desktops[B].listItems(), fixture.semanticBefore);
  assert.deepEqual((await world.stores[B].readHead()).head, fixture.approvedHead.head);
});

test('a pending journal reported by the writer keeps the WAL instead of clearing it', async (t) => {  let applyCount = 0;
  const fixture = await pendingFirstPull(t, (world) => ({
    ...world.desktops[B],
    async localDigest() {
      return 'sha256:changed-after-hot-plugin-replacement';
    },
    // The read-only check is clean, but the writer refuses because another
    // journal appeared between the check and the write.
    async status() {
      return { transaction: null, invalidJournal: false, lastCommitted: null };
    },
    async apply(request) {
      applyCount += 1;
      if (applyCount === 1) throw new Error('legacy Desktop apply failure');
      return {
        status: 'rejected',
        code: 'transaction-pending',
        refusals: [{ area: 'transaction', reason: 'transaction-pending' }],
      };
    },
  }));
  const { world } = fixture;
  const before = await world.stateOf(B);
  const writes = davWrites(world);

  const recovered = await fixture.coordinator.recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(applyCount, 2, 'the guarded replay attempt is allowed to reach the writer');
  assert.equal(davWrites(world), writes, 'the pending recovery must not write to the server');

  const after = await world.stateOf(B);
  assert.deepEqual(after.operation.localActions, before.operation.localActions, 'the pending record must keep its approved actions');
  assert.equal(after.operation.phase, 'local-unknown');
  assert.equal(after.operation.reason, 'unexpected');
  assert.equal(after.baseRevisionId, null);
  assert.equal(after.undo, null);
  assert.deepEqual(world.desktops[B].listItems(), fixture.semanticBefore);
  assert.deepEqual((await world.stores[B].readHead()).head, fixture.approvedHead.head);

  // A later recovery still finds the same record and stays fenced.
  const again = await fixture.coordinator.recover();
  assert.equal(again.status, 'unknown', JSON.stringify(again));
  assert.equal((await world.stateOf(B)).operation.phase, 'local-unknown');
});

test('a first-pull replay preserves the WAL on a writer lock timeout', async (t) => {
  let rawDigest = 'sha256:approved-before-image';
  let applyCount = 0;
  const fixture = await pendingFirstPull(t, (world) => ({
    ...world.desktops[B],
    async localDigest() {
      return rawDigest;
    },
    async status() {
      return { transaction: null, invalidJournal: false, lastCommitted: null };
    },
    async apply(request) {
      applyCount += 1;
      if (applyCount === 1) throw new Error('legacy Desktop apply failure');
      return { status: 'rejected', code: 'lock-timeout', targetUntouched: true };
    },
  }));
  const { world } = fixture;
  rawDigest = 'sha256:changed-after-hot-plugin-replacement';
  const before = await world.stateOf(B);
  const writes = davWrites(world);
  const recovered = await fixture.coordinator.recover();

  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(applyCount, 2);
  assert.equal(davWrites(world), writes, 'lock contention must not write the server');
  const after = await world.stateOf(B);
  assert.equal(after.operation.phase, before.operation.phase, 'lock timeout must preserve the original phase');
  assert.equal(after.operation.reason, before.operation.reason, 'lock timeout must preserve original uncertainty');
  assert.deepEqual(after.operation.localActions, before.operation.localActions);
  assert.equal(after.baseRevisionId, before.baseRevisionId);
  assert.equal(after.undo, before.undo);
  assert.deepEqual((await world.stores[B].readHead()).head, fixture.approvedHead.head);
  assert.deepEqual(world.desktops[B].listItems(), fixture.semanticBefore);
});

test('the pinned Desktop writer lock timeout preserves a file-backed first-pull WAL', async (t) => {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = {
    'dsh-home': await realpath(files.dshHome),
    'agents-home': await realpath(files.agentsHome),
  };
  const profileFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(profileFile, 'original\\n');
  const transaction = await createTransaction(files, {
    host: makeLiveHost(files),
    lockWaitMs: 0,
    isProcessAlive: () => true,
  });
  const port = buildDesktopPort({
    profileDir: files.profileDir,
    dshVersion: version,
    transaction,
    projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir,
      dshVersion: version,
      dshHome: roots['dsh-home'],
      agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] },
      pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, files);
  const approvedHead = await publishFile(world, 'approved pull\\n');
  const lossy = {
    ...port,
    async apply(request) {
      return { status: 'unknown', code: 'write-outcome-unknown' };
    },
  };
  const coordinator = engine(world, lossy, stateFile);
  const preview = await coordinator.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const first = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const before = await stateFile.read();
  assert.equal(before.operation.phase, 'local-unknown');
  assert.equal(await readFile(profileFile, 'utf8'), 'original\\n');

  const lockPath = join(files.profileDir, '.dshsync', 'package.json.lock');
  await writeFile(lockPath, `${process.pid}\\n`, { mode: 0o600 });
  const writes = davWrites(world);
  const recovered = await engine(world, port, stateFile).recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(davWrites(world), writes, 'the held profile lock must not write the server');
  assert.equal(await readFile(profileFile, 'utf8'), 'original\\n');
  const after = await stateFile.read();
  assert.equal(after.operation.phase, before.operation.phase);
  assert.equal(after.operation.reason, before.operation.reason);
  assert.deepEqual(after.operation.localActions, before.operation.localActions);
  assert.equal(after.baseRevisionId, null);
  assert.equal(after.undo, null);
  assert.deepEqual((await world.stores[B].readHead()).head, approvedHead);
  await rm(lockPath, { force: true });
});

// A refusal by the replay alone cannot settle an earlier, unbound attempt.
const PRESERVING_REFUSALS = [
  'plan-mismatch',
  'local-changed-after-approval',
  'transaction-pending',
  'lock-timeout',
  'projection-incomplete',
  'projection-blocked',
  'unsupported-effect',
  'version-mismatch',
  'profile-missing',
  'build-approval-not-pending',
];

test('legacy replay refusals preserve the WAL without writer retirement', async (t) => {
  for (const code of PRESERVING_REFUSALS) {
    let rawDigest = 'sha256:approved-before-image';
    let applyCount = 0;
    const fixture = await pendingFirstPull(t, (world) => ({
      ...world.desktops[B],
      async localDigest() {
        return rawDigest;
      },
      async status() {
        return { transaction: null, invalidJournal: false, lastCommitted: null };
      },
      async apply() {
        applyCount += 1;
        if (applyCount === 1) throw new Error('legacy Desktop apply failure');
        return { status: 'rejected', code, targetUntouched: true };
      },
    }));
    rawDigest = 'sha256:changed-after-hot-plugin-replacement';
    const before = await fixture.world.stateOf(B);
    const writes = davWrites(fixture.world);
    const recovered = await fixture.coordinator.recover();
    assert.equal(recovered.status, 'unknown', `${code}: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.code, 'desktop-transaction-unverified', `${code}: ${JSON.stringify(recovered)}`);
    assert.equal(davWrites(fixture.world), writes, `${code}: the refusal must not write the server`);
    const after = await fixture.world.stateOf(B);
    assert.equal(after.operation?.phase, before.operation.phase, `${code}: the original phase must survive`);
    assert.equal(after.operation?.reason, before.operation.reason, `${code}: the original uncertainty must survive`);
    assert.equal(after.baseRevisionId, null, `${code}: the base must not advance`);
    assert.equal(after.undo, null, `${code}: no undo may be exposed`);
    assert.deepEqual(fixture.world.desktops[B].listItems(), fixture.semanticBefore, `${code}: local items must stay intact`);
  }

});

/**
 * A file-backed Desktop fixture built on the pinned transaction, shared by the
 * races below. The caller decides when the real writer runs.
 */
async function realDesktopFixture(t, transactionOptions = {}) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = {
    'dsh-home': await realpath(files.dshHome),
    'agents-home': await realpath(files.agentsHome),
  };
  const profileFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(profileFile, 'original\n');
  const transaction = await createTransaction(files, {
    host: makeLiveHost(files),
    lockWaitMs: 0,
    isProcessAlive: () => true,
    ...transactionOptions,
  });
  const captureSnapshot = () => snapshot.captureSnapshot({
    profileDir: files.profileDir,
    dshVersion: version,
    dshHome: roots['dsh-home'],
    agentsHome: roots['agents-home'],
    inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] },
    pluginConfigs: [],
  });
  const buildPort = (tx = transaction, capture = captureSnapshot) => buildDesktopPort({
    profileDir: files.profileDir,
    dshVersion: version,
    transaction: tx,
    projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: capture,
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  return { files, roots, profileFile, transaction, buildPort };
}

async function fileState(world, files) {
  const store = await createFileStateStore({ directory: join(files.root, 'coordinator') });
  await store.write(await world.states[B].read());
  return store;
}

const headBytes = (world) => world.server.read(`/dshsync/v1/${world.vaultId}/snapshots/head.json`);
const controlBytes = async (files) => Promise.all(
  ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml']
    .map((name) => readFile(join(files.profileDir, name)).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    })),
);

async function lostFirstPull(world, port, stateStore, makeEngine = createSyncEngine) {
  let originalRequest = null;
  const lossy = {
    ...port,
    async apply(request) {
      if (originalRequest === null) {
        originalRequest = request;
        return { status: 'unknown', code: 'write-outcome-unknown' };
      }
      return port.apply(request);
    },
  };
  const coordinator = engine(world, lossy, stateStore, makeEngine);
  const preview = await coordinator.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const first = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const state = await stateStore.read();
  assert.equal(state.operation.phase, 'local-unknown', JSON.stringify(state.operation));
  assert.ok(originalRequest !== null, 'the first pull must have offered a request to the writer');
  assert.equal(JSON.parse(await readFile(stateStore.file, 'utf8')).operation.id, state.operation.id);
  return { coordinator, lossy, originalRequest, state };
}

test('a facade initializing during an active pull cannot erase its WAL', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  let signal;
  const prepared = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let paused = false;
  const delayedStore = {
    read: () => stateFile.read(),
    withExclusive: (work) => stateFile.withExclusive(work),
    async write(value) {
      const result = await stateFile.write(value);
      if (!paused && value.operation?.phase === 'prepared') {
        paused = true;
        signal();
        await gate;
      }
      return result;
    },
  };
  const first = engine(world, port, delayedStore);
  const preview = await first.preview({});
  const applying = first.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  try {
    await prepared;
    const before = await stateFile.read();
    await assert.rejects(createSyncCoordinator({
      stateDir: join(fixture.files.root, 'coordinator'),
      profileDir: fixture.files.profileDir,
      desktop: { version },
      secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: world.server.url }) },
      settings: { async get() { return {}; } },
      ports: { state: await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') }) },
    }), { code: 'STATE_BUSY' });
    assert.equal((await stateFile.read()).operation.id, before.operation.id);
  } finally {
    release();
    await applying;
  }
  assert.equal((await stateFile.read()).baseRevisionId, head.revision);
});

test('a pull cannot start while a facade is initializing the same state file', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  let signal;
  const loaded = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const initializing = createSyncCoordinator({
    stateDir: join(fixture.files.root, 'coordinator'), profileDir: fixture.files.profileDir, desktop: { version },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: world.server.url }) },
    settings: { async get() { signal(); await gate; return {}; } },
    ports: { state: stateFile },
  });
  try {
    await loaded;
    const result = await engine(world, port, await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') })).preview({});
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.code, 'coordinator-busy', JSON.stringify(result));
    assert.equal((await stateFile.read()).operation, null);
  } finally {
    release();
    (await initializing).dispose();
  }
});

test('connect holds state ownership through its direct write', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  let signal;
  const entered = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const base = world.stores[B];
  const store = { ...base, async ensureNamespace() { signal(); await gate; return base.ensureNamespace(); } };
  const facade = await createSyncCoordinator({
    stateDir: join(fixture.files.root, 'coordinator'), profileDir: fixture.files.profileDir, desktop: { version },
    secrets: { passphrase: async () => world.passphrase, webdav: async () => ({ baseUrl: world.server.url, vaultId: world.vaultId }) },
    settings: { get: async () => ({}) },
    ports: { state: stateFile, plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT,
      documents: SYNC_MODULES.DOCUMENTS_PORT, store, peers: world.peerRegistries[B], desktop: port },
  });
  const connecting = facade.connect({ pairWith: [A, B] });
  let connected;
  try {
    await entered;
    const before = await stateFile.read();
    const writes = davWrites(world);
    const result = await engine(world, port, await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') })).preview({});
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.code, 'coordinator-busy', JSON.stringify(result));
    assert.deepEqual(await stateFile.read(), before);
    assert.equal(davWrites(world), writes);
  } finally {
    release();
    connected = await connecting;
    facade.dispose();
  }
  assert.notEqual(connected.status, 'blocked', JSON.stringify(connected));
});

test('a remounted recovery cannot clear an original coordinator still preparing a pull', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  let signal;
  const prepared = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let paused = false;
  const delayedStore = {
    read: () => stateFile.read(),
    withExclusive: (work) => stateFile.withExclusive(work),
    async write(value) {
      const result = await stateFile.write(value);
      if (!paused && value.operation?.phase === 'prepared') {
        paused = true;
        signal();
        await gate;
      }
      return result;
    },
  };
  const first = engine(world, port, delayedStore);
  const preview = await first.preview({});
  const applying = first.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  let recovered;
  let pending;
  try {
    await prepared;
    const remounted = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
    recovered = await engine(world, port, remounted).recover();
    pending = await remounted.read();
  } finally {
    release();
    await applying;
  }
  assert.notEqual(recovered.code, 'write-not-applied', JSON.stringify(recovered));
  assert.ok(pending.operation, 'the live coordinator still owns the prepared WAL');
  assert.equal((await stateFile.read()).baseRevisionId, head.revision);
});

test('an initial prelock refusal cannot clear the WAL while the same attempt is writing', async (t) => {
  let signal;
  const entered = new Promise((resolve) => { signal = resolve });
  let release;
  const gate = new Promise((resolve) => { release = resolve });
  const fixture = await realDesktopFixture(t, { testHooks: { afterLiveFiles: async () => { signal(); await gate; } } });
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  let writer;
  const desktop = {
    ...port,
    async apply(request) {
      writer = port.apply(request);
      await entered;
      assert.equal((await port.status()).transaction.state, 'applying');
      return { status: 'rejected', code: 'local-changed-after-approval' };
    },
  };
  const coordinator = engine(world, desktop, stateFile);
  const preview = await coordinator.preview({});
  let outcome;
  let pending;
  try {
    outcome = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
    pending = await stateFile.read();
  } finally {
    release();
    if (writer) await writer;
  }
  assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
  assert.equal(outcome.code, 'desktop-transaction-unverified', JSON.stringify(outcome));
  assert.ok(pending.operation);
  assert.equal(pending.baseRevisionId, null);
  const settled = await engine(world, port, stateFile).recover();
  assert.equal(settled.status, 'applied', JSON.stringify(settled));
  assert.equal((await stateFile.read()).baseRevisionId, head.revision);
});

test('a drift refusal keeps the WAL while the original still holds its applying journal', async (t) => {
  let originalPaused;
  const paused = new Promise((resolve) => { originalPaused = resolve; });
  let releaseOriginal;
  const release = new Promise((resolve) => { releaseOriginal = resolve; });
  const fixture = await realDesktopFixture(t, {
    testHooks: {
      afterLiveFiles: async () => {
        originalPaused();
        await release;
      },
    },
  });
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const approvedHead = await publishFile(world, 'approved pull\n');
  const { originalRequest, state } = await lostFirstPull(world, port, stateFile);
  assert.equal((await port.status()).transaction, null);

  let original = null;
  let triggered = false;
  let beforeControls;
  let refusal;
  const stateStore = {
    async read() { return stateFile.read(); },
    async write(next) {
      const saved = await stateFile.write(next);
      if (!triggered && next.operation?.phase === 'local-pending') {
        triggered = true;
        original = port.apply(originalRequest);
        await paused;
        const journal = (await port.status()).transaction;
        assert.equal(journal.state, 'applying');
        assert.equal(journal.planRevision, `${state.operation.planRevision}#${state.operation.desktopAttemptId}`);
        assert.equal(await readFile(fixture.profileFile, 'utf8'), 'approved pull\n');
        beforeControls = await controlBytes(fixture.files);
      }
      return saved;
    },
  };
  const recoveryDesktop = {
    ...port,
    async apply(request) {
      refusal = await port.apply(request);
      return refusal;
    },
  };
  const beforeHead = headBytes(world);
  const writes = davWrites(world);
  let recovered;
  let kept;
  let afterControls;
  let committed;
  try {
    recovered = await engine(world, recoveryDesktop, stateStore).recover();
    kept = await stateFile.read();
    afterControls = await controlBytes(fixture.files);
  } finally {
    releaseOriginal();
    if (original) committed = await original;
  }
  assert.equal(refusal?.code, 'local-changed-after-approval', JSON.stringify(refusal));
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(davWrites(world), writes, 'the refused replay must not write the server');
  assert.deepEqual(headBytes(world), beforeHead);
  assert.deepEqual(afterControls, beforeControls);
  assert.ok(kept.operation, 'a refused drift replay must keep the durable record');
  assert.equal(kept.operation.id, state.operation.id);
  assert.equal(kept.operation.desktopAttemptId, state.operation.desktopAttemptId);
  assert.equal(kept.operation.phase, state.operation.phase);
  assert.equal(kept.operation.reason, state.operation.reason);
  assert.equal(kept.baseRevisionId, null);
  assert.equal(kept.undo, null);

  assert.equal(committed.status, 'committed', JSON.stringify(committed));
  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const settled = await engine(world, port, reopened).recover();
  assert.equal(settled.status, 'applied', JSON.stringify(settled));
  const after = await reopened.read();
  assert.equal(after.operation, null, JSON.stringify(after.operation));
  assert.equal(after.baseRevisionId, approvedHead.revision);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'approved pull\n');
});

test('a writer-retired clean raw drift permits a fresh preview and fences the delayed original', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  const { originalRequest } = await lostFirstPull(world, port, stateFile);
  const controlPath = join(fixture.files.profileDir, 'package.json');
  const beforeControl = await readFile(controlPath);
  const packagePath = join(fixture.files.profileDir, 'node_modules', 'dsh-old-bundle');
  const localPackage = join(fixture.files.root, 'local-plugin');
  await rename(packagePath, localPackage);
  await symlink(localPackage, packagePath);
  const manifest = JSON.parse(beforeControl.toString('utf8'));
  manifest.dependencies['dsh-old-bundle'] = `link:${localPackage}`;
  const changedManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(controlPath, changedManifest);
  const changedControl = await controlBytes(fixture.files);
  const beforeHead = headBytes(world);
  const writes = davWrites(world);

  const recovered = await engine(world, port, stateFile).recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'plan-mismatch', JSON.stringify(recovered));
  assert.equal((await stateFile.read()).operation, null);
  assert.deepEqual(await controlBytes(fixture.files), changedControl);
  assert.deepEqual(headBytes(world), beforeHead);
  assert.equal(davWrites(world), writes);

  await writeFile(controlPath, beforeControl);
  const late = await port.apply(originalRequest);
  assert.equal(late.status, 'rejected', JSON.stringify(late));
  assert.equal(late.code, 'sync-attempt-retired', JSON.stringify(late));
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  assert.equal(await readlink(packagePath), localPackage);
  await writeFile(controlPath, changedManifest);

  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const next = engine(world, port, reopened);
  const preview = await next.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await next.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal((await reopened.read()).baseRevisionId, head.revision);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'approved pull\n');
  assert.equal(await readlink(packagePath), localPackage);
  assert.deepEqual(await controlBytes(fixture.files), changedControl);
  assert.deepEqual(headBytes(world), beforeHead);
  assert.equal(davWrites(world), writes);
});

test('a legacy drift refusal keeps the WAL while the original request is delayed before Desktop', async (t) => {
  const fixture = await realDesktopFixture(t);
  let refusal;
  const transaction = {
    ...fixture.transaction,
    async apply(request) {
      refusal = await fixture.transaction.apply(request);
      return refusal;
    },
  };
  const originalPort = fixture.buildPort();
  const replayPort = {
    ...fixture.buildPort(transaction),
    beginSyncAttempt: undefined,
    retireSyncAttempt: undefined,
    acknowledgeSyncAttempt: undefined,
  };
  const world = await setupWorld(t, { desktopB: replayPort, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  const { originalRequest, state } = await lostFirstPull(world, replayPort, stateFile);
  const controlPath = join(fixture.files.profileDir, 'package.json');
  const originalControl = await readFile(controlPath);
  await writeFile(controlPath, Buffer.concat([originalControl, Buffer.from('\n')]));
  const writes = davWrites(world);
  const beforeHead = headBytes(world);

  const recovered = await engine(world, replayPort, stateFile).recover();
  const kept = await stateFile.read();
  await writeFile(controlPath, originalControl);
  const original = await originalPort.apply(originalRequest);
  assert.equal(original.status, 'committed', JSON.stringify(original));
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'approved pull\n');
  assert.equal(refusal?.code, 'plan-mismatch', JSON.stringify(refusal));
  assert.equal(refusal?.targetUntouched, true, JSON.stringify(refusal));
  assert.deepEqual(headBytes(world), beforeHead);
  assert.equal(davWrites(world), writes);
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(kept.operation?.id, state.operation.id);
  assert.equal(kept.operation?.desktopAttemptId, state.operation.desktopAttemptId);
  assert.equal(kept.operation?.phase, state.operation.phase);
  assert.equal(kept.operation?.reason, state.operation.reason);
  assert.equal(kept.baseRevisionId, null);
  assert.equal(kept.undo, null);
  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  assert.equal((await reopened.read()).operation.id, state.operation.id);
  const settled = await engine(world, originalPort, reopened).recover();
  assert.equal(settled.status, 'applied', JSON.stringify(settled));
  assert.equal((await reopened.read()).operation, null);
});

test('an actual pre-upgrade engine WAL remains fenced until its delayed writer commits', async (t) => {
  if (!process.env.DSHSYNC_M16_LEGACY_ENGINE) return t.skip('legacy engine is supplied by the pinned harness');
  const { createSyncEngine: oldEngine } = await import(process.env.DSHSYNC_M16_LEGACY_ENGINE);
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  const { originalRequest, state } = await lostFirstPull(world, port, stateFile, oldEngine);
  assert.equal(state.operation.desktopSyncAttempt, undefined);
  assert.equal(originalRequest.syncAttempt, undefined);
  const controlPath = join(fixture.files.profileDir, 'package.json');
  const before = await readFile(controlPath);
  await writeFile(controlPath, Buffer.concat([before, Buffer.from('\n')]));
  const rawHead = headBytes(world);
  const writes = davWrites(world);
  const recovered = await engine(world, port, stateFile).recover();
  const kept = await stateFile.read();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(kept.operation?.id, state.operation.id);
  assert.equal(kept.operation?.desktopAttemptId, state.operation.desktopAttemptId);
  assert.deepEqual(headBytes(world), rawHead);
  assert.equal(davWrites(world), writes);

  await writeFile(controlPath, before);
  const original = await port.apply(originalRequest);
  assert.equal(original.status, 'committed', JSON.stringify(original));
  const settled = await engine(world, port, stateFile).recover();
  assert.equal(settled.status, 'applied', JSON.stringify(settled));
  assert.equal((await stateFile.read()).baseRevisionId, head.revision);
});

test('a superseded remote head retires the delayed original before clearing its WAL', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  const { originalRequest } = await lostFirstPull(world, port, stateFile);
  const newerHead = await publishFile(world, 'later remote\n');
  const beforeHead = headBytes(world);
  const writes = davWrites(world);

  const recovered = await engine(world, port, stateFile).recover();
  const late = await port.apply(originalRequest);
  assert.equal(recovered.status, 'stale-preview', JSON.stringify(recovered));
  assert.equal(recovered.code, 'remote-superseded', JSON.stringify(recovered));
  assert.equal(late.status, 'rejected', JSON.stringify(late));
  assert.equal(late.code, 'sync-attempt-retired', JSON.stringify(late));
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  assert.equal((await stateFile.read()).operation, null);
  assert.deepEqual((await world.stores[B].readHead()).head, newerHead);
  assert.deepEqual(headBytes(world), beforeHead);
  assert.equal(davWrites(world), writes);
});

test('a first pull resumes after the Desktop authorization lock becomes available', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  const beforeHead = headBytes(world);
  const beforeControl = await controlBytes(fixture.files);
  const writes = davWrites(world);
  const attempts = [];
  const lockDir = join(fixture.files.profileDir, '.dshsync');
  await mkdir(lockDir, { recursive: true });
  const lockPath = join(lockDir, 'package.json.lock');
  let hold = true;
  const observed = {
    ...port,
    async beginSyncAttempt(request) {
      if (hold) await writeFile(lockPath, `${process.pid}\n`);
      return port.beginSyncAttempt(request);
    },
    async apply(request) { attempts.push(request.planRevision); return port.apply(request); },
  };
  const coordinator = engine(world, observed, stateFile);
  const preview = await coordinator.preview({});
  const first = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const pending = await stateFile.read();
  assert.ok(pending.operation, JSON.stringify({ first, pending }));
  assert.equal(pending.operation.desktopDispatch, 'not-started');
  assert.equal(pending.operation.desktopSyncAttempt, undefined);
  assert.equal(attempts.length, 0);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  hold = false;
  await rm(lockPath);
  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const recovered = await engine(world, observed, reopened).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.deepEqual(attempts, [`${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`]);
  assert.equal((await reopened.read()).baseRevisionId, head.revision);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'approved pull\n');
  assert.deepEqual(await controlBytes(fixture.files), beforeControl);
  assert.deepEqual(headBytes(world), beforeHead);
  assert.equal(davWrites(world), writes);
});

test('a lost authorization reply is recovered with the same writer token and wire identity', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  let lose = true;
  let writesToDesktop = 0;
  const observed = {
    ...port,
    async beginSyncAttempt(request) {
      const result = await port.beginSyncAttempt(request);
      if (lose) { lose = false; assert.equal(result.status, 'authorized'); return { status: 'unknown', code: 'reply-lost' }; }
      return result;
    },
    async apply(request) { writesToDesktop += 1; return port.apply(request); },
  };
  const coordinator = engine(world, observed, stateFile);
  const preview = await coordinator.preview({});
  const first = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const pending = await stateFile.read();
  const attemptFile = join(fixture.files.profileDir, '.dshsync', 'sync-attempt.json');
  const authorized = JSON.parse(await readFile(attemptFile, 'utf8'));
  assert.equal(authorized.state, 'authorized');
  assert.equal(writesToDesktop, 0);
  const rawHead = headBytes(world);
  const writes = davWrites(world);

  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const recovered = await engine(world, observed, reopened).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const after = JSON.parse(await readFile(attemptFile, 'utf8'));
  assert.equal(after.planRevision, `${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`);
  assert.equal(after.token, authorized.token);
  assert.equal(writesToDesktop, 1);
  assert.equal((await reopened.read()).baseRevisionId, head.revision);
  assert.deepEqual(headBytes(world), rawHead);
  assert.equal(davWrites(world), writes);
});

for (const interruption of ['lost-begin-reply', 'token-wal-write']) {
  test(`a superseded ${interruption} handoff retires its original authorization without applying`, async (t) => {
    const fixture = await realDesktopFixture(t);
    const port = fixture.buildPort();
    const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
    const stateFile = await fileState(world, fixture.files);
    await publishFile(world, 'first pull\n');
    const first = engine(world, port, stateFile);
    const firstPreview = await first.preview({});
    assert.equal((await first.apply({ revision: firstPreview.observation.planRevision, confirmFirstPull: true })).status, 'applied');
    const established = await stateFile.read();
    assert.ok(established.baseRevisionId);
    assert.ok(established.undo);
    await publishFile(world, 'old approval\n');

    let lose = interruption === 'lost-begin-reply';
    let interrupted = false;
    const begins = [];
    const retirements = [];
    const applications = [];
    const observed = {
      ...port,
      async beginSyncAttempt(request) {
        const result = await port.beginSyncAttempt(request);
        begins.push({ planRevision: request.planRevision, status: result.status, code: result.code ?? null });
        if (lose) { lose = false; assert.equal(result.status, 'authorized'); return { status: 'unknown', code: 'reply-lost' }; }
        return result;
      },
      async retireSyncAttempt(attempt) {
        const durable = await stateFile.read();
        assert.deepEqual(durable.operation.desktopSyncAttempt, attempt, 'the token must be durable before retirement');
        assert.equal(durable.operation.desktopDispatch, 'started');
        retirements.push(attempt);
        return port.retireSyncAttempt(attempt);
      },
      async apply(request) { applications.push(request.planRevision); return port.apply(request); },
    };
    const faulty = {
      read: () => stateFile.read(),
      withExclusive: (work) => stateFile.withExclusive(work),
      async write(next) {
        if (interruption === 'token-wal-write' && (interrupted || next.operation?.desktopSyncAttempt)) {
          interrupted = true;
          throw Object.assign(new Error('fixture interrupted state write'), { code: 'EIO' });
        }
        return stateFile.write(next);
      },
    };
    const coordinator = engine(world, observed, interruption === 'token-wal-write' ? faulty : stateFile);
    const preview = await coordinator.preview({});
    assert.equal(preview.status, 'ready', JSON.stringify(preview));
    const outcome = await coordinator.apply({ revision: preview.observation.planRevision });
    assert.notEqual(outcome.status, 'applied', JSON.stringify(outcome));
    const pending = await stateFile.read();
    assert.equal(pending.operation.desktopDispatch, 'not-started');
    assert.equal(pending.operation.desktopSyncAttempt, undefined);
    assert.equal(applications.length, 0);
    if (interruption === 'token-wal-write') assert.equal(interrupted, true);
    const wire = `${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`;
    const attemptFile = join(fixture.files.profileDir, '.dshsync', 'sync-attempt.json');
    const authorized = JSON.parse(await readFile(attemptFile, 'utf8'));
    assert.equal(authorized.state, 'authorized');
    assert.equal(authorized.planRevision, wire);

    const newest = await publishFile(world, 'new server state\n');
    const rawHead = headBytes(world);
    const controls = await controlBytes(fixture.files);
    const writes = davWrites(world);
    const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
    await writeFile(fixture.profileFile, 'local edit after interruption\n');
    const localChange = await engine(world, observed, reopened).recover();
    assert.equal(localChange.status, 'blocked', JSON.stringify(localChange));
    assert.equal(localChange.code, 'recovery-head-changed');
    assert.equal(begins.length, 1, 'a changed local image must stop before the authorization handoff');
    assert.equal((await reopened.read()).operation.id, pending.operation.id);
    assert.equal(JSON.parse(await readFile(attemptFile, 'utf8')).state, 'authorized');
    assert.equal(applications.length, 0);
    assert.deepEqual(headBytes(world), rawHead);
    assert.equal(davWrites(world), writes);
    await writeFile(fixture.profileFile, 'first pull\n');
    const lockPath = join(fixture.files.profileDir, '.dshsync', 'package.json.lock');
    await writeFile(lockPath, `${process.pid}\n`);
    const blocked = await engine(world, observed, reopened).recover();
    assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
    assert.equal(begins.at(-1).code, 'lock-timeout', JSON.stringify(begins));
    const retained = await reopened.read();
    assert.equal(retained.operation.id, pending.operation.id);
    assert.equal(retained.operation.desktopAttemptId, pending.operation.desktopAttemptId);
    assert.equal(retained.operation.desktopDispatch, 'not-started');
    assert.deepEqual(retained.undo, established.undo);
    assert.equal(retained.baseRevisionId, established.baseRevisionId);
    assert.equal(applications.length, 0);
    assert.equal(retirements.length, 0);
    await rm(lockPath);

    if (interruption === 'token-wal-write') {
      let failedAgain = false;
      const faultyAgain = {
        ...reopened,
        async write(next) {
          if (next.operation?.desktopSyncAttempt) {
            failedAgain = true;
            throw Object.assign(new Error('fixture retry state write failure'), { code: 'EIO' });
          }
          return reopened.write(next);
        },
      };
      const failed = await engine(world, observed, faultyAgain).recover();
      assert.notEqual(failed.status, 'stale-preview', JSON.stringify(failed));
      assert.equal(failedAgain, true);
      assert.equal((await reopened.read()).operation.desktopDispatch, 'not-started');
      assert.equal(JSON.parse(await readFile(attemptFile, 'utf8')).state, 'authorized');
      assert.equal(retirements.length, 0, 'failed token persistence must not retire the attempt');
      assert.equal(applications.length, 0);
      let failedAfterWrite = false;
      const uncertainWrite = {
        ...reopened,
        async write(next) {
          const result = await reopened.write(next);
          if (next.operation?.desktopSyncAttempt && !failedAfterWrite) {
            failedAfterWrite = true;
            throw Object.assign(new Error('fixture reply lost after state write'), { code: 'EIO' });
          }
          return result;
        },
      };
      const uncertain = await engine(world, observed, uncertainWrite).recover();
      assert.notEqual(uncertain.status, 'stale-preview', JSON.stringify(uncertain));
      assert.equal(failedAfterWrite, true);
      const persisted = await reopened.read();
      assert.equal(persisted.operation.desktopDispatch, 'started');
      assert.equal(persisted.operation.desktopSyncAttempt.token, authorized.token);
      assert.equal(retirements.length, 0, 'an uncertain state write must not retire the attempt');
      assert.equal(applications.length, 0);
    }
    const recovered = await engine(world, observed, reopened).recover();
    assert.equal(recovered.status, 'stale-preview', JSON.stringify(recovered));
    assert.equal(recovered.code, 'remote-superseded', JSON.stringify(recovered));
    assert.ok(begins.every((entry) => entry.planRevision === wire), JSON.stringify(begins));
    assert.equal(applications.length, 0);
    const retired = JSON.parse(await readFile(attemptFile, 'utf8'));
    assert.equal(retired.state, 'retired');
    assert.equal(retired.planRevision, wire);
    assert.equal(retired.token, authorized.token);
    assert.equal(retirements.length, 1);
    const after = await reopened.read();
    assert.equal(after.operation, null);
    assert.equal(after.baseRevisionId, established.baseRevisionId);
    assert.deepEqual(after.undo, established.undo);
    assert.equal(await readFile(fixture.profileFile, 'utf8'), 'first pull\n');
    assert.deepEqual(await controlBytes(fixture.files), controls);
    assert.deepEqual(headBytes(world), rawHead);
    assert.equal(davWrites(world), writes);

    const fresh = engine(world, observed, reopened);
    const stale = await fresh.apply({ revision: pending.operation.planRevision });
    assert.equal(stale.status, 'stale-preview', JSON.stringify(stale));
    const next = await fresh.preview({});
    assert.equal(next.status, 'ready', JSON.stringify(next));
    const applied = await fresh.apply({ revision: next.observation.planRevision });
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal((await reopened.read()).baseRevisionId, newest.revision);
    assert.equal(await readFile(fixture.profileFile, 'utf8'), 'new server state\n');
    assert.deepEqual(headBytes(world), rawHead);
    assert.equal(davWrites(world), writes);
  });
}

test('a superseded handoff retries a lost acknowledgement without dispatching', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'first pull\n');
  const first = engine(world, port, stateFile);
  const firstPreview = await first.preview({});
  assert.equal((await first.apply({ revision: firstPreview.observation.planRevision, confirmFirstPull: true })).status, 'applied');
  const established = await stateFile.read();
  assert.ok(established.desktopAttemptRelease);
  assert.ok(established.undo);
  await publishFile(world, 'old approval\n');
  let lose = true;
  let begins = 0;
  let applies = 0;
  const observed = {
    ...port,
    async acknowledgeSyncAttempt(attempt) {
      const result = await port.acknowledgeSyncAttempt(attempt);
      if (lose) { lose = false; assert.equal(result.status, 'acknowledged'); return { status: 'unknown', code: 'reply-lost' }; }
      return result;
    },
    async beginSyncAttempt(request) { begins += 1; return port.beginSyncAttempt(request); },
    async apply(request) { applies += 1; return port.apply(request); },
  };
  const coordinator = engine(world, observed, stateFile);
  const preview = await coordinator.preview({});
  assert.equal((await coordinator.apply({ revision: preview.observation.planRevision })).status, 'unknown');
  const pending = await stateFile.read();
  assert.equal(pending.operation.desktopDispatch, 'not-started');
  assert.deepEqual(pending.desktopAttemptRelease, established.desktopAttemptRelease);
  assert.equal(begins, 0);
  const newest = await publishFile(world, 'new server state\n');
  const rawHead = headBytes(world);
  const controls = await controlBytes(fixture.files);
  const writes = davWrites(world);

  const recovered = await engine(world, observed, stateFile).recover();
  assert.equal(recovered.status, 'stale-preview', JSON.stringify(recovered));
  assert.equal(recovered.code, 'remote-superseded');
  assert.equal(begins, 1);
  assert.equal(applies, 0);
  const after = await stateFile.read();
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, established.baseRevisionId);
  assert.deepEqual(after.undo, established.undo);
  assert.equal(after.desktopAttemptRelease.planRevision, `${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'first pull\n');
  assert.deepEqual(await controlBytes(fixture.files), controls);
  assert.deepEqual(headBytes(world), rawHead);
  assert.equal(davWrites(world), writes);

  const fresh = engine(world, observed, stateFile);
  const next = await fresh.preview({});
  assert.equal(next.status, 'ready', JSON.stringify(next));
  assert.equal((await fresh.apply({ revision: next.observation.planRevision })).status, 'applied');
  assert.equal((await stateFile.read()).baseRevisionId, newest.revision);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'new server state\n');
  assert.equal(davWrites(world), writes);
});

test('a lost acknowledgement resumes the next pull without replacing its wire identity', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'first pull\n');
  const firstEngine = engine(world, port, stateFile);
  const firstPreview = await firstEngine.preview({});
  assert.equal((await firstEngine.apply({ revision: firstPreview.observation.planRevision, confirmFirstPull: true })).status, 'applied');
  const previous = await stateFile.read();
  assert.ok(previous.desktopAttemptRelease);
  const head = await publishFile(world, 'second pull\n');
  let lose = true;
  let appliedWire = null;
  const observed = {
    ...port,
    async acknowledgeSyncAttempt(attempt) {
      const result = await port.acknowledgeSyncAttempt(attempt);
      if (lose) { lose = false; assert.equal(result.status, 'acknowledged'); return { status: 'unknown', code: 'reply-lost' }; }
      return result;
    },
    async apply(request) { appliedWire = request.planRevision; return port.apply(request); },
  };
  const second = engine(world, observed, stateFile);
  const preview = await second.preview({});
  const first = await second.apply({ revision: preview.observation.planRevision });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const pending = await stateFile.read();
  assert.deepEqual(pending.desktopAttemptRelease, previous.desktopAttemptRelease);
  assert.equal(appliedWire, null);
  const rawHead = headBytes(world);
  const writes = davWrites(world);

  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const recovered = await engine(world, observed, reopened).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(appliedWire, `${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`);
  assert.equal((await reopened.read()).baseRevisionId, head.revision);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'second pull\n');
  assert.deepEqual(headBytes(world), rawHead);
  assert.equal(davWrites(world), writes);
});

test('an undo retains its record through an interrupted authorization handoff', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  const first = engine(world, port, stateFile);
  const preview = await first.preview({});
  assert.equal((await first.apply({ revision: preview.observation.planRevision, confirmFirstPull: true })).status, 'applied');
  const before = await stateFile.read();
  assert.ok(before.undo);
  let lose = true;
  let appliedWire = null;
  const observed = {
    ...port,
    async acknowledgeSyncAttempt(attempt) {
      const result = await port.acknowledgeSyncAttempt(attempt);
      if (lose) { lose = false; return { status: 'unknown', code: 'reply-lost' }; }
      return result;
    },
    async apply(request) { appliedWire = request.planRevision; return port.apply(request); },
  };
  const rawHead = headBytes(world);
  const writes = davWrites(world);
  const undo = await engine(world, observed, stateFile).undo({ revision: before.undo.revision });
  assert.equal(undo.status, 'unknown', JSON.stringify(undo));
  const pending = await stateFile.read();
  assert.deepEqual(pending.undo, before.undo);
  assert.equal(pending.baseRevisionId, head.revision);
  assert.equal(appliedWire, null);

  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const recovered = await engine(world, observed, reopened).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(appliedWire, `${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`);
  const after = await reopened.read();
  assert.equal(after.undo, null);
  assert.equal(after.baseRevisionId, head.revision);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  assert.deepEqual(headBytes(world), rawHead);
  assert.equal(davWrites(world), writes);
});

test('an interrupted token WAL write retries the same durable authorization', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  let interrupted = false;
  const faulty = {
    read: () => stateFile.read(),
    withExclusive: (work) => stateFile.withExclusive(work),
    async write(next) {
      if (interrupted || next.operation?.desktopSyncAttempt) {
        if (next.operation?.desktopSyncAttempt) assert.equal(next.operation.desktopDispatch, 'started');
        interrupted = true;
        throw Object.assign(new Error('fixture interrupted state write'), { code: 'EIO' });
      }
      return stateFile.write(next);
    },
  };
  let appliedWire = null;
  const observed = { ...port, async apply(request) { appliedWire = request.planRevision; return port.apply(request); } };
  const coordinator = engine(world, observed, faulty);
  const preview = await coordinator.preview({});
  await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(interrupted, true);
  const pending = await stateFile.read();
  assert.ok(pending.operation);
  assert.equal(pending.operation.desktopDispatch, 'not-started');
  assert.equal(pending.operation.desktopSyncAttempt, undefined);
  const attemptFile = join(fixture.files.profileDir, '.dshsync', 'sync-attempt.json');
  const authorized = JSON.parse(await readFile(attemptFile, 'utf8'));
  assert.equal(authorized.state, 'authorized');
  assert.equal(appliedWire, null);
  const writes = davWrites(world);
  const rawHead = headBytes(world);

  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const recovered = await engine(world, observed, reopened).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(appliedWire, `${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`);
  assert.equal(JSON.parse(await readFile(attemptFile, 'utf8')).token, authorized.token);
  assert.equal((await reopened.read()).baseRevisionId, head.revision);
  assert.deepEqual(headBytes(world), rawHead);
  assert.equal(davWrites(world), writes);
});

test('an incomplete pre-dispatch identity cannot create a different writer attempt', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  const lockDir = join(fixture.files.profileDir, '.dshsync');
  await mkdir(lockDir, { recursive: true });
  const lockPath = join(lockDir, 'package.json.lock');
  let hold = true;
  let applyCalls = 0;
  const observed = {
    ...port,
    async beginSyncAttempt(request) { if (hold) await writeFile(lockPath, `${process.pid}\n`); return port.beginSyncAttempt(request); },
    async apply(request) { applyCalls += 1; return port.apply(request); },
  };
  const coordinator = engine(world, observed, stateFile);
  const preview = await coordinator.preview({});
  assert.equal((await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true })).status, 'unknown');
  hold = false;
  await rm(lockPath);
  const pending = await stateFile.read();
  assert.equal(pending.operation.desktopDispatch, 'not-started');
  pending.operation.desktopAttemptId = undefined;
  await stateFile.write(pending);
  const writes = davWrites(world);

  const recovered = await engine(world, observed, stateFile).recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  const after = await stateFile.read();
  assert.equal(after.operation.id, pending.operation.id);
  assert.equal(after.operation.desktopAttemptId, undefined);
  assert.equal(applyCalls, 0);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  assert.equal(davWrites(world), writes);
});

test('a new pre-dispatch record cannot fall back to an unprotected writer', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  let calls = 0;
  const observed = { ...port, async apply(request) { calls += 1; return port.apply(request); } };
  let removed = false;
  const stateStore = {
    read: () => stateFile.read(),
    withExclusive: (work) => stateFile.withExclusive(work),
    async write(next) {
      const result = await stateFile.write(next);
      if (!removed && next.operation?.phase === 'local-pending' && next.operation?.desktopDispatch === 'not-started') {
        removed = true;
        observed.beginSyncAttempt = undefined;
      }
      return result;
    },
  };
  const coordinator = engine(world, observed, stateStore);
  const preview = await coordinator.preview({});
  const outcome = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(removed, true);
  assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
  assert.equal(calls, 0);
  const pending = await stateFile.read();
  assert.equal(pending.operation.desktopDispatch, 'not-started');
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
});

test('a verified Desktop rollback permits the approved first pull to resume', async (t) => {
  let fail = true;
  const fixture = await realDesktopFixture(t, {
    testHooks: { afterLiveFiles: async () => { if (fail) { fail = false; throw new Error('fixture failure'); } } },
  });
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const head = await publishFile(world, 'approved pull\n');
  const beforeHead = headBytes(world);
  const beforeControl = await controlBytes(fixture.files);
  const writes = davWrites(world);
  const outcomes = [];
  const observed = { ...port, async apply(request) { const result = await port.apply(request); outcomes.push({ request, result }); return result; } };
  const coordinator = engine(world, observed, stateFile);
  const preview = await coordinator.preview({});
  const first = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  assert.equal(outcomes[0].result.status, 'failed', JSON.stringify(outcomes[0].result));
  assert.equal(outcomes[0].result.rollback?.status, 'rolled-back', JSON.stringify(outcomes[0].result));
  assert.equal(outcomes[0].result.rollback?.previousUsable, true);
  assert.equal((await port.status()).transaction, null);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  assert.deepEqual(await controlBytes(fixture.files), beforeControl);
  const pending = await stateFile.read();
  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const recovered = await engine(world, observed, reopened).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(outcomes[1].request.planRevision, `${pending.operation.planRevision}#${pending.operation.desktopAttemptId}`);
  assert.equal(outcomes[1].result.status, 'committed', JSON.stringify(outcomes[1].result));
  assert.equal((await reopened.read()).baseRevisionId, head.revision);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'approved pull\n');
  assert.deepEqual(await controlBytes(fixture.files), beforeControl);
  assert.deepEqual(headBytes(world), beforeHead);
  assert.equal(davWrites(world), writes);
});

test('unverifiable rollback evidence preserves the original WAL and undo state', async (t) => {
  let fail = true;
  const fixture = await realDesktopFixture(t, {
    testHooks: { afterLiveFiles: async () => { if (fail) { fail = false; throw new Error('fixture failure'); } } },
  });
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  const coordinator = engine(world, port, stateFile);
  const preview = await coordinator.preview({});
  assert.equal((await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true })).status, 'unknown');
  const before = await stateFile.read();
  const rollbackFile = join(fixture.files.profileDir, '.dshsync', 'last-rollback.json');
  const rollback = JSON.parse(await readFile(rollbackFile, 'utf8'));
  rollback.verification.ok = false;
  await writeFile(rollbackFile, JSON.stringify(rollback));
  const rawHead = headBytes(world);
  const controls = await controlBytes(fixture.files);
  const writes = davWrites(world);

  const recovered = await engine(world, port, stateFile).recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  const after = await stateFile.read();
  assert.equal(after.operation.id, before.operation.id);
  assert.equal(after.operation.desktopAttemptId, before.operation.desktopAttemptId);
  assert.deepEqual(after.undo, before.undo);
  assert.equal(after.baseRevisionId, before.baseRevisionId);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  assert.deepEqual(await controlBytes(fixture.files), controls);
  assert.deepEqual(headBytes(world), rawHead);
  assert.equal(davWrites(world), writes);
});

test('a verified rollback does not replay after the server head changes', async (t) => {
  let fail = true;
  const fixture = await realDesktopFixture(t, {
    testHooks: { afterLiveFiles: async () => { if (fail) { fail = false; throw new Error('fixture failure'); } } },
  });
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'old approval\n');
  let calls = 0;
  const observed = { ...port, async apply(request) { calls += 1; return port.apply(request); } };
  const original = engine(world, observed, stateFile);
  const preview = await original.preview({});
  assert.equal((await original.apply({ revision: preview.observation.planRevision, confirmFirstPull: true })).status, 'unknown');
  const pending = await stateFile.read();
  assert.equal(pending.baseRevisionId, null);
  assert.equal(pending.undo, null);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  const nextHead = await publishFile(world, 'new server state\n');
  const rawHead = headBytes(world);
  const controls = await controlBytes(fixture.files);
  const writes = davWrites(world);

  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const recovered = await engine(world, observed, reopened).recover();
  assert.equal(recovered.status, 'stale-preview', JSON.stringify(recovered));
  assert.equal(recovered.code, 'remote-superseded');
  assert.equal(calls, 1, 'the old approval must not replay');
  const after = await reopened.read();
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, null);
  assert.equal(after.undo, null);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  assert.deepEqual(await controlBytes(fixture.files), controls);
  assert.deepEqual(headBytes(world), rawHead);
  assert.equal(davWrites(world), writes);

  const fresh = engine(world, observed, reopened);
  const next = await fresh.preview({});
  assert.equal(next.status, 'ready', JSON.stringify(next));
  const applied = await fresh.apply({ revision: next.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal((await reopened.read()).baseRevisionId, nextHead.revision);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'new server state\n');
  assert.equal(davWrites(world), writes);
});

test('a started new attempt without its token never dispatches a replay', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  const { state } = await lostFirstPull(world, port, stateFile);
  const interrupted = await stateFile.read();
  interrupted.operation.desktopSyncAttempt = undefined;
  await stateFile.write(interrupted);
  let replayed = false;
  const observer = { ...port, async apply(request) { replayed = true; return port.apply(request); } };
  const writes = davWrites(world);

  const recovered = await engine(world, observer, stateFile).recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(replayed, false);
  assert.equal((await stateFile.read()).operation.id, state.operation.id);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  assert.equal(davWrites(world), writes);
});

test('a superseded head retains a legacy WAL with no retirement proof', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = {
    ...fixture.buildPort(),
    beginSyncAttempt: undefined,
    retireSyncAttempt: undefined,
    acknowledgeSyncAttempt: undefined,
  };
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  const { state } = await lostFirstPull(world, port, stateFile);
  await publishFile(world, 'later remote\n');
  const beforeHead = headBytes(world);
  const writes = davWrites(world);

  const recovered = await engine(world, port, stateFile).recover();
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'recovery-head-changed', JSON.stringify(recovered));
  const kept = await stateFile.read();
  assert.equal(kept.operation?.id, state.operation.id);
  assert.equal(kept.operation?.desktopAttemptId, state.operation.desktopAttemptId);
  assert.equal(kept.baseRevisionId, null);
  assert.deepEqual(headBytes(world), beforeHead);
  assert.equal(davWrites(world), writes);
});

test('a later local edit does not erase the WAL after the original commit', async (t) => {
  const fixture = await realDesktopFixture(t);
  const port = fixture.buildPort();
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  await publishFile(world, 'approved pull\n');
  const { originalRequest, state } = await lostFirstPull(world, port, stateFile);
  const original = await port.apply(originalRequest);
  assert.equal(original.status, 'committed', JSON.stringify(original));
  await writeFile(fixture.profileFile, 'approved pull\nlater local edit\n');
  const beforeControls = await controlBytes(fixture.files);
  const beforeHead = headBytes(world);
  const writes = davWrites(world);

  const recovered = await engine(world, port, stateFile).recover();
  const kept = await stateFile.read();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(kept.operation?.id, state.operation.id);
  assert.equal(kept.operation?.desktopAttemptId, state.operation.desktopAttemptId);
  assert.equal(kept.baseRevisionId, null);
  assert.equal(kept.undo, null);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'approved pull\nlater local edit\n');
  assert.deepEqual(await controlBytes(fixture.files), beforeControls);
  assert.deepEqual(headBytes(world), beforeHead);
  assert.equal(davWrites(world), writes);
});

test('a locked raw-drift refusal keeps the WAL when the original commit landed', async (t) => {
  const fixture = await realDesktopFixture(t);
  let raced = false;
  let originalRequest;
  let refusal;
  let beforeControls;
  const originalPort = fixture.buildPort();
  const racyTransaction = {
    ...fixture.transaction,
    async apply(request) {
      if (!raced) {
        raced = true;
        const committed = await originalPort.apply(originalRequest);
        assert.equal(committed.status, 'committed', JSON.stringify(committed));
        const controlPath = join(fixture.files.profileDir, 'package.json');
        const control = await readFile(controlPath, 'utf8');
        await writeFile(controlPath, `${control.trimEnd()}\n\n`, 'utf8');
        beforeControls = await controlBytes(fixture.files);
      }
      refusal = await fixture.transaction.apply(request);
      return refusal;
    },
  };
  const port = fixture.buildPort(racyTransaction);
  const world = await setupWorld(t, { desktopB: port, versionA: version, versionB: version });
  const stateFile = await fileState(world, fixture.files);
  const approvedHead = await publishFile(world, 'approved pull\n');
  const pending = await lostFirstPull(world, port, stateFile);
  originalRequest = pending.originalRequest;
  const { state } = pending;
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'original\n');
  const beforeHead = headBytes(world);
  const writes = davWrites(world);

  const recovered = await engine(world, port, stateFile).recover();
  assert.equal(refusal?.code, 'sync-attempt-unverified', JSON.stringify(refusal));
  assert.equal(refusal?.targetUntouched, true, JSON.stringify(refusal));
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(davWrites(world), writes, 'the refused replay must not write the server');
  assert.deepEqual(headBytes(world), beforeHead);
  assert.deepEqual(await controlBytes(fixture.files), beforeControls);
  const reopened = await createFileStateStore({ directory: join(fixture.files.root, 'coordinator') });
  const kept = await reopened.read();
  assert.ok(kept.operation, 'a landed original effect must keep the durable record');
  assert.equal(kept.operation.id, state.operation.id);
  assert.equal(kept.operation.desktopAttemptId, state.operation.desktopAttemptId);
  assert.equal(kept.operation.phase, state.operation.phase);
  assert.equal(kept.operation.reason, state.operation.reason);
  assert.deepEqual(kept.operation.localActions, state.operation.localActions);
  assert.equal(kept.baseRevisionId, null);
  assert.equal(kept.undo, null);
  assert.equal(await readFile(fixture.profileFile, 'utf8'), 'approved pull\n');
  assert.deepEqual((await world.stores[B].readHead()).head, approvedHead);
});
