import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, digestFile, makeFixture, makeLiveHost, requestWith } from '../desktop/helpers.mjs';
import { fileItem } from './helpers/items.mjs';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const upgraded = '0.2.2-rc.6';

function coordinator(world, desktop, dshVersion = version, passphrase = world.passphrase) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store: world.stores[B], peers: world.peerRegistries[B], stateStore: world.states[B], desktop,
    deviceId: B, vaultId: world.vaultId, dshVersion, passphraseProvider: async () => passphrase, now: world.clock,
  });
}

/**
 * A profile with a local file that is published and a server file that is
 * pulled, so one plan mixes a real publish with a real local write.
 */
async function fixture(t) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const localFile = join(roots['dsh-home'], 'AGENTS.md');
  const pullFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(localFile, 'local base\n');
  await writeFile(pullFile, 'shared base\n');
  const transaction = await createTransaction(files, { host: makeLiveHost(files) });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  const world = await setupWorld(t, { desktopB: port });
  const calls = { apply: 0, recover: 0 };
  let statusAvailable = false;
  let capturedVersion = version;
  const lossy = {
    ...port,
    async capture(options) { return { ...await port.capture(options), dshVersion: capturedVersion }; },
    async apply(request) {
      calls.apply += 1;
      assert.equal((await port.apply(request)).status, 'committed');
      return { status: 'unknown' };
    },
    async status() {
      if (!statusAvailable) throw new Error('temporary status outage');
      return port.status();
    },
    async recover(options) {
      if (!statusAvailable) return port.recover(options);
      calls.recover += 1;
      throw new Error('unexpected guarded recovery');
    },
  };
  return {
    files, port, world, lossy, calls, localFile, pullFile,
    activateStatus() { statusAvailable = true; },
    setCapturedVersion(next) { capturedVersion = next; },
  };
}

async function publish(world, initial, text) {
  const { item, blob } = fileItem('instruction', 'agents-home', 'AGENTS.md', text);
  item.fingerprint = snapshot.itemFingerprint(item.kind, item.value);
  const blobs = new Map(initial.snapshot?.blobs ?? initial.blobs);
  blobs.set(item.value.contentDigest, blob);
  const result = await world.publishDirect({ items: [...initial.items.filter((old) => old.key !== item.key), item], blobs });
  assert.equal(result.status, 'applied');
  return result.head;
}

function davWrites(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE', 'LOCK', 'UNLOCK']);
}

/**
 * A mixed plan that published a revision and wrote the pulled file: the
 * Desktop commit is real, its reply and the status are lost, and the durable
 * record keeps the publish target with the full committed observation.
 */
async function mixedPending(f) {
  const { world, port, lossy, localFile, pullFile } = f;
  await publish(world, await port.capture(), 'shared base\n');
  await world.engines[B].configure({ mode: 'bidirectional' });
  const adopted = await world.engines[B].preview();
  assert.ok(['ready', 'noop'].includes(adopted.status), JSON.stringify(adopted));
  const first = await world.engines[B].apply({ revision: adopted.observation.planRevision, confirmFirstPull: true });
  assert.ok(['applied', 'noop'].includes(first.status), JSON.stringify(first));
  assert.ok((await world.stateOf(B)).baseRevisionId);
  await writeFile(localFile, 'local edit to publish\n');
  const headBefore = await publish(world, await world.readRemoteItems(), 'server edit to pull\n');
  const engine = coordinator(world, lossy);
  const preview = await engine.preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'pending', JSON.stringify(applied));
  assert.equal(applied.code, 'desktop-status-unreadable', JSON.stringify(applied));
  assert.equal(f.calls.apply, 1, JSON.stringify(applied));
  assert.equal(await readFile(pullFile, 'utf8'), 'server edit to pull\n');
  const before = await world.stateOf(B);
  assert.ok(before.operation);
  const observed = await world.stores[B].readHead();
  const proof = (await port.status()).lastCommitted.proof;
  assert.equal(proof.verificationState, 'verified');
  assert.equal(proof.planRevision, `${before.operation.planRevision}#${before.operation.desktopAttemptId}`);
  assert.equal(proof.rawAfterDigest, await port.localDigest());
  assert.equal(before.operation.target.revisionId, observed.head.revision);
  assert.equal(before.operation.committed.revision, observed.head.revision);
  assert.equal(before.operation.committed.generation, observed.head.generation);
  assert.ok(before.operation.committed.validator);
  assert.ok(before.operation.committed.rawDigest);
  f.activateStatus();
  return { before, observed, headBefore };
}

async function align(f) {
  f.setCapturedVersion(upgraded);
  await f.world.registerVersion(A, upgraded, 2);
  await f.world.registerVersion(B, upgraded, 2);
}

test('a mixed publish settles read-only after both peers agree', async (t) => {
  const f = await fixture(t);
  const { world, lossy, calls, pullFile, localFile } = f;
  const { before, observed } = await mixedPending(f);
  await align(f);
  const writesBefore = davWrites(world);
  const outcome = await coordinator(world, lossy, upgraded).recover();
  const after = await world.stateOf(B);
  assert.equal(davWrites(world), writesBefore, 'the read-only settlement must not republish');
  assert.deepEqual(calls, { apply: 1, recover: 0 }, 'the read-only settlement must not replay the writer');
  assert.equal(outcome.code, 'desktop-commit-proof-verified', JSON.stringify(outcome));
  assert.equal(after.baseRevisionId, observed.head.revision);
  assert.equal(after.operation, null);
  assert.ok(after.undo);
  assert.equal(await readFile(pullFile, 'utf8'), 'server edit to pull\n');
  assert.equal(await readFile(localFile, 'utf8'), 'local edit to publish\n');
  assert.notDeepEqual(after, before);
});

test('a mixed publish whose committed pointer changed representation never settles', async (t) => {
  const f = await fixture(t);
  const { world, lossy, calls, pullFile } = f;
  const { before, observed, headBefore } = await mixedPending(f);
  // A valid pointer that carries the same revision but a different
  // generation, validator and raw bytes.
  const changed = { ...observed.head, generation: headBefore.generation, deviceId: A };
  world.server.seedFile(`/dshsync/v1/${world.vaultId}/snapshots/head.json`, Buffer.from(JSON.stringify(changed)));
  const confirmed = await world.stores[B].readHead();
  assert.equal(confirmed.invalid, null);
  assert.equal(confirmed.head.revision, observed.head.revision);
  assert.notEqual(confirmed.head.generation, observed.head.generation);
  assert.notEqual(confirmed.etag, observed.etag);
  assert.notDeepEqual(confirmed.raw, observed.raw);
  // Before the peers agree, the control already refuses.
  const control = await coordinator(world, lossy).recover();
  assert.equal(control.code, 'recovery-head-representation-changed', JSON.stringify(control));
  assert.deepEqual(await world.stateOf(B), before);

  await align(f);
  const writesBefore = davWrites(world);
  const outcome = await coordinator(world, lossy, upgraded).recover();
  const after = await world.stateOf(B);
  assert.equal(davWrites(world), writesBefore, 'a refused settlement must not republish');
  assert.deepEqual(calls, { apply: 1, recover: 0 });
  assert.equal(outcome.status, 'blocked', JSON.stringify({ outcome, base: after.baseRevisionId, undo: Boolean(after.undo), pending: Boolean(after.operation) }));
  assert.deepEqual(after, before, 'a changed pointer representation keeps the record, the base and the undo');
  assert.equal(await readFile(pullFile, 'utf8'), 'server edit to pull\n');
});

test('after peer alignment a wrong snapshot passphrase cannot finalize the mixed operation', async (t) => {
  const f = await fixture(t);
  const { world, lossy, calls } = f;
  const { before } = await mixedPending(f);
  await align(f);
  const writesBefore = davWrites(world);
  const outcome = await coordinator(world, lossy, upgraded, 'unrelated fixture passphrase').recover();
  assert.equal(outcome.status, 'blocked', JSON.stringify(outcome));
  assert.deepEqual(await world.stateOf(B), before);
  assert.equal(davWrites(world), writesBefore);
  assert.deepEqual(calls, { apply: 1, recover: 0 });
});

test('a stable head never consumes an ordinary proof observed together with a new active journal', async (t) => {
  const f = await fixture(t);
  const { world, files, lossy, calls, port, pullFile } = f;
  await publish(world, await port.capture(), 'server edit to pull\n');
  let firstRequest = null;
  const pendingEngine = coordinator(world, {
    ...lossy,
    async apply(request) { calls.apply += 1; firstRequest = request; return { status: 'unknown' }; },
  });
  const preview = await pendingEngine.preview();
  assert.equal(preview.status, 'ready');
  const pending = await pendingEngine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.ok(['unknown', 'pending'].includes(pending.status), JSON.stringify(pending));
  assert.ok(firstRequest);
  const before = await world.stateOf(B);
  assert.equal(firstRequest.planRevision, `${before.operation.planRevision}#${before.operation.desktopAttemptId}`);
  assert.equal(await readFile(pullFile, 'utf8'), 'shared base\n');
  f.activateStatus();

  const independent = await createTransaction(files, { newId: () => 'independent-pending' });
  let statusReads = 0;
  let firstTransaction = null;
  const desktop = {
    ...lossy,
    async status() {
      statusReads += 1;
      const observed = await port.status();
      if (statusReads === 1) {
        // The first observation is clean: no transaction and no proof.
        assert.equal(observed.transaction, null);
        assert.equal(observed.lastCommitted ?? null, null);
        firstTransaction = await port.apply(firstRequest);
        assert.equal(firstTransaction.status, 'committed', JSON.stringify(firstTransaction));
        const external = 'independent untracked file\n';
        const staged = await independent.apply(requestWith({
          planRevision: 'independent-standalone-request',
          files: { writes: [{ root: 'agents-home', path: 'local-only.md', data: external, contentDigest: digestFile(external), mode: 0o644 }] },
        }));
        assert.equal(staged.status, 'restart-pending', JSON.stringify(staged));
      } else {
        // The next observation carries the active journal and the proof of
        // the original transaction.
        assert.equal(observed.transaction.id, 'independent-pending');
        assert.equal(observed.lastCommitted.proof.id, firstTransaction.transactionId);
        assert.equal(observed.lastCommitted.proof.verificationState, 'verified');
        assert.equal(observed.lastCommitted.proof.rawAfterDigest, await port.localDigest());
      }
      return observed;
    },
  };
  const writesBefore = davWrites(world);
  const outcome = await coordinator(world, desktop).recover();
  const after = await world.stateOf(B);
  assert.equal(davWrites(world), writesBefore, 'a blocked settlement must not republish');
  assert.deepEqual(calls, { apply: 1, recover: 0 }, 'a blocked settlement must not touch the writer');
  assert.notEqual(outcome.status, 'applied', JSON.stringify({ outcome, statusReads, base: after.baseRevisionId, undo: Boolean(after.undo), pending: Boolean(after.operation) }));
  assert.deepEqual(after, before, 'the pending record, the base and the undo must be untouched');
  assert.equal((await port.status()).transaction.id, 'independent-pending', 'the unrelated transaction stays pending');
});
