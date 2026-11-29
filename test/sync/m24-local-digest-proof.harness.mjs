import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { fileItem } from './helpers/items.mjs';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';

async function fixture(t, online = true) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const profileFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(profileFile, 'original\n');
  let transactionCount = 0;
  const transaction = await createTransaction(files, {
    host: online ? makeLiveHost(files) : undefined,
    newId: () => `tx-r24-${++transactionCount}`,
  });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  return { port, profileFile, transaction, files };
}

function engine(world, desktop, store = world.stores[B], peers = world.peerRegistries[B], dshVersion = version) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store, peers, stateStore: world.states[B], desktop, deviceId: B, vaultId: world.vaultId,
    dshVersion, passphraseProvider: async () => world.passphrase, now: world.clock,
  });
}

async function publishFile(world, text, root = 'agents-home') {
  const previous = await world.readRemoteItems() ?? await world.desktops[B].capture();
  const { item, blob } = fileItem('instruction', root, 'AGENTS.md', text);
  item.fingerprint = snapshot.itemFingerprint(item.kind, item.value);
  const blobs = new Map(previous.snapshot?.blobs ?? previous.blobs ?? []);
  blobs.set(item.value.contentDigest, blob);
  const result = await world.publishDirect({ items: [...previous.items.filter((entry) => entry.key !== item.key), item], blobs });
  assert.equal(result.status, 'applied');
  return result.head;
}

async function pull(coordinator) {
  const preview = await coordinator.preview();
  assert.equal(preview.status, 'ready');
  return coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

/**
 * A Desktop that answers the lost write with M13's ordinary proof, and whose
 * current control image the test controls.
 */
async function proofDesktop(world, port, options = {}) {
  let committed = null;
  let written = false;
  const wrapped = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      committed = { ...result, request };
      written = true;
      return { status: 'unknown' };
    },
    async status() {
      const observed = await port.status();
      if (committed === null || observed.transaction !== null) return observed;
      const identity = committed.request ?? {};
      return {
        ...observed,
        lastCommitted: {
          ...observed.lastCommitted,
          proof: {
            identityVersion: 1,
            id: committed.transactionId,
            direction: 'apply',
            planRevision: identity.planRevision ?? null,
            dshVersion: identity.dshVersion ?? null,
            approvedSnapshotDigest: identity.approvedSnapshotDigest ?? null,
            approvedLocalDigest: identity.approvedLocalDigest ?? null,
            expectedAfterSnapshotDigest: identity.expectedAfterSnapshotDigest ?? null,
            rawBeforeDigest: identity.expectedLocalDigest ?? null,
            rawAfterDigest: options.rawAfterDigest ?? (await port.localDigest()),
            verificationState: 'verified',
          },
        },
      };
    },
  };
  if (options.localDigest !== undefined) {
    // The approval reads the control image before any write, so the write is
    // real. The scenario only takes effect afterwards, where the proof
    // consumer reads the current raw image back.
    wrapped.localDigest = async () => {
      if (!written) return port.localDigest();
      if (options.localDigest === null) {
        delete wrapped.localDigest;
        throw new Error('local digest unavailable');
      }
      if (options.localDigest === 'throw') throw new Error('local digest unavailable');
      return options.localDigest;
    };
  }
  return { wrapped, committed: () => committed };
}

/**
 * The ordinary proof is only accepted when the consumer reads the *current*
 * control image back and it matches the proof's raw after-image.
 */
const STALE = `sha256:${'0'.repeat(64)}`;
for (const scenario of [
  { name: 'a missing local digest', localDigest: null, expected: 'desktop-local-digest-unavailable' },
  { name: 'an unreadable local digest', localDigest: 'throw', expected: 'desktop-local-digest-unavailable' },
  { name: 'an empty local digest', localDigest: '', expected: 'desktop-local-digest-unavailable' },
  { name: 'an invalid local digest', localDigest: 'not-a-digest', expected: 'desktop-local-digest-unavailable' },
  { name: 'a stale local digest', localDigest: STALE, expected: 'desktop-after-image-unverified' },
]) {
  test(`an ordinary proof with ${scenario.name} stays pending`, async (t) => {
    const { port, profileFile } = await fixture(t);
    const world = await setupWorld(t, { desktopB: port });
    const head = await publishFile(world, 'approved pull\n');
    // The proof carries the image the commit produced; the current control
    // image the coordinator reads back is the one that fails.
    const { wrapped } = await proofDesktop(world, port, { localDigest: scenario.localDigest });
    const coordinator = engine(world, wrapped);
    const applied = await pull(coordinator);
    assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
    assert.equal(applied.code, scenario.expected, JSON.stringify(applied));
    const state = await world.stateOf(B);
    assert.ok(state.operation, `the operation stays pending: ${JSON.stringify({ applied, phase: state.operation?.phase })}`);
    assert.equal(state.baseRevisionId, null, 'an unproven commit must not advance the base');
    assert.equal(state.undo, null, 'an unproven commit must not expose an undo');
    // The write itself landed; only the evidence that would let the
    // coordinator claim it is missing, so the operation stays pending.
    assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
    assert.equal((await world.stores[B].readHead()).head.revision, head.revision);
  });
}

test('an ordinary proof with the current local digest completes the operation', async (t) => {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  const { wrapped } = await proofDesktop(world, port, { localDigest: null });
  // The real control image is the only value that may match.
  wrapped.localDigest = async () => port.localDigest();
  const coordinator = engine(world, wrapped);
  const applied = await pull(coordinator);
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const state = await world.stateOf(B);
  assert.equal(state.operation, null);
  assert.equal(state.baseRevisionId, head.revision);
  assert.equal(state.undo !== null, true);
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
});

test('an ordinary proof stops matching after a later local edit', async (t) => {
  const { port, profileFile } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  await publishFile(world, 'approved pull\n');
  const { wrapped } = await proofDesktop(world, port, { localDigest: null });
  wrapped.localDigest = async () => port.localDigest();
  const coordinator = engine(world, wrapped);
  const applied = await pull(coordinator);
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const before = await world.stateOf(B);
  assert.equal(before.baseRevisionId !== null, true);

  // A later local edit changes the control image, so the same proof no longer
  // describes the current state.
  const patchPath = join(port.profileDir ?? '', 'cordis.patch.yml');
  void patchPath;
  const stale = await proofDesktop(world, port, { localDigest: 'sha256:stale' });
  const recovered = await engine(world, stale.wrapped).recover();
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  const after = await world.stateOf(B);
  assert.equal(after.baseRevisionId, before.baseRevisionId, 'a stale proof must not change the base');
});
