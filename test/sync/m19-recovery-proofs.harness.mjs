import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import * as m4 from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';
import { fileItem } from './helpers/items.mjs';

const version = '0.2.2-rc.5';
const CORRECT = 'correct horse battery staple 9f3a';

async function fixtureFor(t) {
  const f = await makeFixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const host = makeLiveHost(f);
  const roots = { 'dsh-home': await realpath(f.dshHome), 'agents-home': await realpath(f.agentsHome) };
  const file = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(file, 'original\n');
  let id = 0;
  const tx = await createTransaction(f, { host, newId: () => `tx-r19-${++id}` });
  const port = buildDesktopPort({
    profileDir: f.profileDir, dshVersion: version,
    transaction: tx, projectSnapshot: m4.projectSnapshot,
    captureSnapshot: () => m4.captureSnapshot({
      profileDir: f.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  return { port, tx, file };
}

function makeEngine(w, desktop, store = w.stores[B], passphrase = w.passphrase) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store, peers: w.peerRegistries[B], stateStore: w.states[B], desktop,
    deviceId: B, vaultId: w.vaultId, dshVersion: version,
    passphraseProvider: async () => passphrase, now: w.clock,
  });
}

async function publishFile(w, contents) {
  const remote = await w.readRemoteItems();
  const current = remote ?? await w.desktops[B].capture();
  const { item, blob } = fileItem('instruction', 'agents-home', 'AGENTS.md', contents);
  item.fingerprint = m4.itemFingerprint(item.kind, item.value);
  const blobs = new Map(current.snapshot?.blobs ?? current.blobs ?? []);
  blobs.set(item.value.contentDigest, blob);
  const result = await w.publishDirect({ items: [...current.items.filter((entry) => entry.key !== item.key), item], blobs });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  return result.head;
}

/**
 * A remote-only publish whose reply was lost after the coordinator observed the
 * commit. The durable operation therefore carries the full committed
 * observation and stays pending for recovery.
 */
async function lostVerifiedPublish(w, file) {
  let afterPublish = false;
  let postPublishReads = 0;
  const store = {
    ...w.stores[B],
    async publish(options) {
      try { return await w.stores[B].publish(options); } finally { afterPublish = true; }
    },
    async readHead(options) {
      if (afterPublish && ++postPublishReads > 1) throw new Error('temporary pointer read unavailable');
      return w.stores[B].readHead(options);
    },
  };
  const engine = makeEngine(w, w.desktops[B], store);
  const preview = await engine.preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await engine.apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(applied.status, 'unknown', JSON.stringify(applied));
  const state = await w.states[B].read();
  const op = state.operation;
  assert.equal(op?.phase, 'remote-committed', JSON.stringify(op?.phase));
  assert.equal(typeof op.committed?.revision, 'string');
  assert.equal(typeof op.target?.revisionId, 'string');
  return { op };
}

/**
 * Compat state: an older durable record may carry only the committed revision.
 * The state loader accepts it, so recovery must decide from the pointer rather
 * than trusting the bare revision string.
 */
async function dropCommittedFields(w) {
  const state = await w.states[B].read();
  state.operation.committed = { revision: state.operation.committed.revision };
  await w.states[B].write(state);
  const reloaded = await w.states[B].read();
  assert.deepEqual(reloaded.operation.committed, { revision: reloaded.operation.target.revisionId },
    'a compat record must stay loadable');
  return reloaded.operation;
}

async function currentHead(w) {
  return (await w.stores[B].readHead()).head;
}

test('a compat committed record still lands from the current head and advances the original base', async (t) => {
  const { port, file } = await fixtureFor(t);
  const w = await setupWorld(t, { desktopB: port });
  await w.engines[B].configure({ mode: 'bidirectional' });
  const { op: published } = await lostVerifiedPublish(w, file);
  const candidate = published.target.revisionId;
  const head = await currentHead(w);
  assert.equal(head.revision, candidate, 'the publish must have landed');
  const op = await dropCommittedFields(w);
  assert.equal(op.committed.revision, candidate);

  // The user keeps editing locally before recovery.
  await writeFile(file, 'later local edit\n');
  const recovered = await makeEngine(w, port).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'remote-only-recovered');
  assert.equal((await w.states[B].read()).baseRevisionId, candidate, 'the published revision is the base');
  assert.equal(await readFile(file, 'utf8'), 'later local edit\n', 'the later local edit is preserved');
});

test('a compat committed record still lands when a descendant already advanced the head', async (t) => {
  const { port, file } = await fixtureFor(t);
  const w = await setupWorld(t, { desktopB: port });
  await w.engines[B].configure({ mode: 'bidirectional' });
  const { op: published } = await lostVerifiedPublish(w, file);
  const candidate = published.target.revisionId;
  const newer = await publishFile(w, 'other device next version\n');
  assert.equal(newer.parent, candidate, 'the other device must build on our revision');
  await dropCommittedFields(w);

  const recovered = await makeEngine(w, port).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal((await w.states[B].read()).baseRevisionId, candidate, 'the original published revision is the base');
  const next = await makeEngine(w, port).preview();
  assert.equal(next.status, 'ready', JSON.stringify(next));
});

test('a compat committed record with no pointer evidence stays pending', async (t) => {
  const { port, file } = await fixtureFor(t);
  const w = await setupWorld(t, { desktopB: port });
  await w.engines[B].configure({ mode: 'bidirectional' });
  const { op: published } = await lostVerifiedPublish(w, file);
  const candidate = published.target.revisionId;
  await dropCommittedFields(w);

  const unavailable = {
    ...w.stores[B],
    async readHead() { throw new Error('temporary pointer read unavailable'); },
  };
  const before = (await w.states[B].read()).baseRevisionId;
  const recovered = await makeEngine(w, port, unavailable).recover();
  // The pointer cannot be read at all, so the commit stays undecided: the
  // operation is kept for a later recovery rather than cleared.
  assert.ok(['unknown', 'blocked'].includes(recovered.status), JSON.stringify(recovered));
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.notEqual(recovered.status, 'stale-preview', JSON.stringify(recovered));
  assert.equal((await w.states[B].read()).operation !== null, true, 'the operation must stay pending');
  assert.equal((await w.states[B].read()).baseRevisionId, before, 'the base must not advance');
  assert.equal(candidate.length > 0, true);
});

test('a committed observation with an unreadable revision keeps the operation pending', async (t) => {
  const { port, file } = await fixtureFor(t);
  const w = await setupWorld(t, { desktopB: port });
  await w.engines[B].configure({ mode: 'bidirectional' });
  const { op: published } = await lostVerifiedPublish(w, file);
  const candidate = published.target.revisionId;
  const unreadable = {
    ...w.stores[B],
    async readRevision() { throw new Error('temporary revision read unavailable'); },
  };
  const before = (await w.states[B].read()).baseRevisionId;
  const recovered = await makeEngine(w, port, unreadable).recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'remote-base-unreadable', JSON.stringify(recovered));
  assert.equal((await w.states[B].read()).operation !== null, true, 'the operation must stay pending');
  assert.equal((await w.states[B].read()).baseRevisionId, before, 'the base must not advance');
  assert.equal(candidate.length > 0, true);
  assert.equal(await readFile(file, 'utf8'), 'original\n');
});

test('a wrong passphrase during a committed observation keeps the operation pending', async (t) => {
  const { port, file } = await fixtureFor(t);
  const w = await setupWorld(t, { desktopB: port });
  await w.engines[B].configure({ mode: 'bidirectional' });
  await lostVerifiedPublish(w, file);
  const before = (await w.states[B].read()).baseRevisionId;
  const recovered = await makeEngine(w, port, w.stores[B], 'wrong passphrase').recover();
  assert.equal(recovered.status, 'unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'passphrase', JSON.stringify(recovered));
  assert.equal((await w.states[B].read()).operation !== null, true, 'the operation must stay pending');
  assert.equal((await w.states[B].read()).baseRevisionId, before, 'the base must not advance');
});

test('a local-only undo replay never touches the server and keeps the older base', async (t) => {
  const { port, tx, file } = await fixtureFor(t);
  const w = await setupWorld(t, { desktopB: port });
  await publishFile(w, 'server\n');
  const puller = makeEngine(w, port);
  const pullPreview = await puller.preview();
  assert.equal(pullPreview.status, 'ready', JSON.stringify(pullPreview));
  assert.equal((await puller.apply({ revision: pullPreview.observation.planRevision, confirmFirstPull: true })).status, 'applied');
  const baseBefore = (await w.states[B].read()).baseRevisionId;
  assert.equal(typeof baseBefore, 'string');

  let stopCapture = false;
  const wrapped = {
    ...port,
    async apply(request) { const result = await port.apply(request); stopCapture = true; return result; },
    async capture(options) {
      if (stopCapture) { stopCapture = false; throw new Error('temporary local capture failure'); }
      return port.capture(options);
    },
  };
  const undone = await makeEngine(w, wrapped).undo({ revision: (await w.states[B].read()).undo.revision });
  assert.equal(undone.status, 'unknown', JSON.stringify(undone));
  const operation = (await w.states[B].read()).operation;
  assert.equal(operation.kind, 'undo');
  assert.equal(operation.desktopTransactionId, (await tx.status()).lastCommitted.transactionId);

  let readHeadCalls = 0;
  let readPeerCalls = 0;
  const counted = {
    ...w.stores[B],
    async readHead(options) { readHeadCalls += 1; throw new Error('no WebDAV connection'); },
    async readRevision() { throw new Error('no WebDAV connection'); },
  };
  const countedPeers = {
    ...w.peerRegistries[B],
    async list(...args) { readPeerCalls += 1; throw new Error('no WebDAV connection'); },
  };
  const offline = createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store: counted, peers: countedPeers, stateStore: w.states[B], desktop: wrapped,
    deviceId: B, vaultId: w.vaultId, dshVersion: version,
    passphraseProvider: async () => w.passphrase, now: w.clock,
  });
  const recovered = await offline.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(readHeadCalls, 0, 'a local-only undo replay must not read the remote head');
  assert.equal(readPeerCalls, 0, 'a local-only undo replay must not list remote peers');
  const state = await w.states[B].read();
  assert.equal(state.operation, null);
  assert.equal(state.undo, null, 'the undo record is consumed');
  assert.equal(state.baseRevisionId, baseBefore, 'the common base stays untouched');
  assert.equal(await readFile(file, 'utf8'), 'original\n');
});
