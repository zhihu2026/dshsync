import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';
import { pluginItem, fileItem } from './helpers/items.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';

const version = '0.2.2-rc.5';
const plugin = pluginItem('@fixture/replay-plugin', '1.0.0');

function engine(world, desktop) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT,
    snapshots: SYNC_MODULES.SNAPSHOT_PORT,
    documents: SYNC_MODULES.DOCUMENTS_PORT,
    store: world.stores[B],
    peers: world.peerRegistries[B],
    stateStore: world.states[B],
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

test('a first-pull replay with a changed raw control image rejects locally without corrupting the WAL', async (t) => {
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
  assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
  assert.equal(recovered.code, 'plan-mismatch', JSON.stringify(recovered));
  assert.notEqual(recovered.code, 'unexpected', JSON.stringify(recovered));
  assert.equal(applyCount, 2, 'recovery should make one guarded replay attempt');

  const after = await world.states[B].read();
  assert.equal(after.operation, null, JSON.stringify(after));
  assert.equal(after.baseRevisionId, null, 'a rejected local pull must not advance the base');
  assert.deepEqual(world.desktops[B].listItems(), fixture.semanticBefore, 'the stale raw before-image must not mutate local semantic state');
  const currentHead = await world.stores[B].readHead();
  assert.deepEqual(currentHead.head, fixture.approvedHead.head, 'recovery must not change the server head');
  assert.equal(davWrites(world), requestsBeforeRecover, 'recovery must not republish');

  const fresh = await engine(world, fixture.desktop).preview({});
  assert.equal(fresh.status, 'ready', JSON.stringify(fresh));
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
  const approvedHead = await publishFile(world, 'approved pull\\n');
  const lossy = {
    ...port,
    async apply(request) {
      return { status: 'unknown', code: 'write-outcome-unknown' };
    },
  };
  const coordinator = engine(world, lossy);
  const preview = await coordinator.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const first = await coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const before = await world.stateOf(B);
  assert.equal(before.operation.phase, 'local-unknown');
  assert.equal(await readFile(profileFile, 'utf8'), 'original\\n');

  const lockPath = join(files.profileDir, '.dshsync', 'package.json.lock');
  await writeFile(lockPath, `${process.pid}\\n`, { mode: 0o600 });
  const writes = davWrites(world);
  const recovered = await engine(world, port).recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'desktop-transaction-unverified', JSON.stringify(recovered));
  assert.equal(davWrites(world), writes, 'the held profile lock must not write the server');
  assert.equal(await readFile(profileFile, 'utf8'), 'original\\n');
  const after = await world.stateOf(B);
  assert.equal(after.operation.phase, before.operation.phase);
  assert.equal(after.operation.reason, before.operation.reason);
  assert.deepEqual(after.operation.localActions, before.operation.localActions);
  assert.equal(after.baseRevisionId, null);
  assert.equal(after.undo, null);
  assert.deepEqual((await world.stores[B].readHead()).head, approvedHead);
  await rm(lockPath, { force: true });
});

// The pinned writer's replay refusals, audited one by one. Only a refusal
// that positively proves the approved before-image is gone may reset the
// record; everything else keeps the WAL and the original uncertainty.
const PRESERVING_REFUSALS = [
  'transaction-pending',
  'lock-timeout',
  'projection-incomplete',
  'projection-blocked',
  'unsupported-effect',
  'version-mismatch',
  'profile-missing',
  'build-approval-not-pending',
];

test('only a proven before-image drift refusal resets the WAL', async (t) => {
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

  for (const code of ['plan-mismatch', 'local-changed-after-approval']) {
    let applyCount = 0;
    const fixture = await pendingFirstPull(t, (world) => ({
      ...world.desktops[B],
      async localDigest() {
        return 'sha256:changed-after-hot-plugin-replacement';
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
    const recovered = await fixture.coordinator.recover();
    assert.equal(recovered.status, 'blocked', `${code}: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.code, code, `${code}: the drift code must survive`);
    assert.equal((await fixture.world.stateOf(B)).operation, null, `${code}: proven drift releases the record`);
    assert.equal((await fixture.world.stateOf(B)).baseRevisionId, null, `${code}: proven drift advances no base`);
  }
});
