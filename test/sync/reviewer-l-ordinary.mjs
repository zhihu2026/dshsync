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

async function fixtureFor(t, live = true) {
  const f = await makeFixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const host = live ? makeLiveHost(f) : undefined;
  const roots = { 'dsh-home': await realpath(f.dshHome), 'agents-home': await realpath(f.agentsHome) };
  const file = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(file, 'original\n');
  let id = 0;
  const tx = await createTransaction(f, { host, newId: () => `tx-review-l-${++id}` });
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

function makeEngine(w, desktop, store = w.stores[B]) {
  return createSyncEngine({
    plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
    store, peers: w.peerRegistries[B], stateStore: w.states[B], desktop,
    deviceId: B, vaultId: w.vaultId, dshVersion: version, passphraseProvider: async () => w.passphrase, now: w.clock,
  });
}

/** Whether the pinned Desktop can correlate an ordinary commit with a call. */
async function correlatableProof(tx) {
  const status = await tx.status();
  const proof = status.lastCommitted?.proof ?? null;
  return Boolean(proof && proof.verificationState === 'verified');
}

async function publishFile(w, contents, root = 'agents-home') {
  const remote = await w.readRemoteItems();
  const current = remote ?? await w.desktops[B].capture();
  const { item, blob } = fileItem('instruction', root, 'AGENTS.md', contents);
  item.fingerprint = m4.itemFingerprint(item.kind, item.value);
  const blobs = new Map(current.snapshot?.blobs ?? current.blobs ?? []);
  blobs.set(item.value.contentDigest, blob);
  const result = await w.publishDirect({ items: [...current.items.filter((entry) => entry.key !== item.key), item], blobs });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  return result.head;
}

async function pull(engine) {
  const preview = await engine.preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  return engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

async function restore(engine) {
  const preview = await engine.preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  return engine.restore({ expectedHeadGeneration: preview.observation.headGeneration, confirmationTag: preview.observation.confirmationTag });
}

for (const [entry, moved] of [['apply', false], ['apply', true], ['replay', false], ['replay', true], ['restore', false], ['undo', false], ['restoreUndo', false]]) {
  test(`actual M4/M5 ordinary ${entry} proves its own commit, moved=${moved}`, async (t) => {
    const { port, tx, file } = await fixtureFor(t);
    const w = await setupWorld(t, { desktopB: port });
    const unwrapped = makeEngine(w, port);
    await publishFile(w, 'server\n');
    if (entry === 'undo') assert.equal((await pull(unwrapped)).status, 'applied');
    if (entry === 'restoreUndo') assert.equal((await restore(unwrapped)).status, 'restored');
    const prior = (await tx.status()).lastCommitted?.transactionId ?? null;
    let captureFails = false;
    let writeCalls = 0;
    let actual;
    const wrapped = {
      ...port,
      async apply(request) {
        ++writeCalls;
        if (entry === 'replay' && writeCalls === 1) return { status: 'unknown' };
        actual = await port.apply(request);
        captureFails = true;
        return entry === 'replay' ? { status: 'unknown' } : actual;
      },
      async capture(options) {
        if (captureFails) {
          captureFails = false;
          throw new Error('temporary fixture capture unavailable after ordinary commit');
        }
        return port.capture(options);
      },
    };
    const engine = makeEngine(w, wrapped);
    const invoke = {
      apply: () => pull(engine), replay: () => pull(engine), restore: () => restore(engine),
      undo: async () => engine.undo({ revision: (await w.stateOf(B)).undo.revision }),
      restoreUndo: async () => engine.restoreUndo({ restoreRevision: (await w.stateOf(B)).restoreUndo.revision }),
    };
    let first = await invoke[entry]();
    assert.equal(first.status, 'unknown', JSON.stringify(first));
    if (entry === 'replay') {
      assert.equal(await readFile(file, 'utf8'), 'original\n');
      first = await engine.recover();
      assert.equal(first.status, 'unknown', JSON.stringify(first));
    }
    assert.equal(actual.status, 'committed', JSON.stringify(actual));
    assert.notEqual(actual.transactionId, prior);
    const status = await tx.status();
    assert.equal(status.transaction, null);
    assert.equal(status.lastCommitted.transactionId, actual.transactionId);
    assert.equal(status.lastCommitted.receipt, undefined);
    const after = entry === 'undo' || entry === 'restoreUndo' ? 'original\n' : 'server\n';
    assert.equal(await readFile(file, 'utf8'), after);
    if (entry === 'replay') {
      // The replayed write's reply was lost as well. When the pinned Desktop
      // cannot correlate it, nothing may be claimed. When it can, the
      // settlement below is what proves the commit, so no identity is bound
      // at this intermediate point.
      if (!(await correlatableProof(tx))) assert.equal((await w.stateOf(B)).operation.desktopTransactionId, undefined);
    } else {
      assert.equal((await w.stateOf(B)).operation.desktopTransactionId, actual.transactionId);
    }
    if (moved) await publishFile(w, 'unrelated changed instruction\n', 'dsh-home');
    const recovered = await makeEngine(w, wrapped).recover();
    if (entry === 'replay' && !(await correlatableProof(tx))) {
      // The replayed write committed, but its reply was lost as well and the
      // pinned Desktop cannot correlate an ordinary commit with this call, so
      // the operation stays pending until it can be proven.
      assert.ok(['unknown', 'blocked'].includes(recovered.status), JSON.stringify(recovered));
      assert.ok((await w.stateOf(B)).operation, 'an unproven commit keeps the operation pending');
    } else {
      assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
      assert.ok(['desktop-commit-verified', 'desktop-commit-proof-verified'].includes(recovered.code), JSON.stringify(recovered));
      assert.equal((await w.stateOf(B)).operation, null);
    }
    assert.equal(writeCalls, entry === 'replay' ? 2 : 1);
    assert.equal(await readFile(file, 'utf8'), after);
    if (entry === 'restore') assert.ok((await w.stateOf(B)).restoreUndo);
    if (entry === 'restoreUndo' || entry === 'undo') assert.equal((await w.stateOf(B))[entry], null);
  });
}

for (const variant of ['known', 'empty', 'unobservable', 'mismatch', 'missing']) {
  test(`ordinary write attribution with pre-call ${variant}`, async (t) => {
    const { port, tx } = await fixtureFor(t);
    const w = await setupWorld(t, { desktopB: port });
    if (variant === 'known' || variant === 'unobservable') {
      await publishFile(w, 'first server\n');
      assert.equal((await pull(makeEngine(w, port))).status, 'applied');
    }
    await publishFile(w, 'latest server\n');
    const known = (await tx.status()).lastCommitted;
    let wrote = false;
    let captureFails = false;
    const wrapped = {
      ...port,
      async status() {
        if (variant === 'unobservable' && !wrote) throw new Error('fixture status unavailable');
        if (wrote && ['mismatch', 'missing'].includes(variant)) {
          const transaction = { id: 'another-operation', state: 'restart-pending' };
          if (variant === 'mismatch') transaction.planRevision = 'another-plan';
          return { transaction, invalidJournal: false, lastCommitted: null };
        }
        return tx.status();
      },
      async apply(request) {
        wrote = true;
        if (variant === 'empty') {
          const result = await port.apply(request);
          assert.equal(result.status, 'committed');
          captureFails = true;
        }
        return { status: 'unknown' };
      },
      async capture(options) {
        if (captureFails) { captureFails = false; throw new Error('fixture capture unavailable'); }
        return port.capture(options);
      },
    };
    const result = await pull(makeEngine(w, wrapped));
    assert.equal(result.status, 'unknown', JSON.stringify(result));
    const op = (await w.stateOf(B)).operation;
    if (variant === 'empty') {
      assert.equal(known, null);
      // The write committed. Whether the operation may claim it depends on
      // whether the pinned Desktop can correlate an ordinary commit.
      if (await correlatableProof(tx)) {
        // The settlement below proves the commit; the operation itself does
        // not need to bind the transaction id.
        const settled = await makeEngine(w, wrapped).recover();
        assert.ok(['desktop-commit-verified', 'desktop-commit-proof-verified'].includes(settled.code), JSON.stringify(settled));
      } else {
        assert.equal(op.desktopTransactionId, undefined);
        assert.equal((await makeEngine(w, wrapped).recover()).code, 'desktop-commit-unproven');
      }
    } else {
      assert.equal(op.desktopTransactionId, undefined);
      assert.equal((await tx.status()).lastCommitted?.transactionId, known?.transactionId);
    }
  });
}

for (const scenario of ['stable', 'advanced', 'verified-stable', 'verified-advanced', 'local-unavailable', 'pointer-not-written', 'advanced-after-lost-commit']) {
  test(`remote-only ordinary sequential recovery: ${scenario}`, async (t) => {
    const { port, tx, file } = await fixtureFor(t);
    const w = await setupWorld(t, { desktopB: port });
    const unwrapped = makeEngine(w, port);
    if (scenario === 'advanced-after-lost-commit') {
      await publishFile(w, 'original\n');
      const preview = await unwrapped.preview();
      assert.ok(['ready', 'noop'].includes(preview.status), JSON.stringify(preview));
      const apply = await unwrapped.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
      assert.ok(['applied', 'noop'].includes(apply.status), JSON.stringify(apply));
      assert.ok((await w.stateOf(B)).baseRevisionId);
      await writeFile(file, 'new draft before publish\n');
    }
    await unwrapped.configure({ mode: 'bidirectional' });
    let afterPublish = false;
    let postPublishReads = 0;
    const verified = scenario.startsWith('verified-');
    let unavailable = false;
    let writeCalls = 0;
    let storeResult;
    const wrapped = {
      ...port,
      async capture(options) {
        if (unavailable) throw new Error('temporary local capture unavailable');
        return port.capture(options);
      },
      async apply(request) { ++writeCalls; return port.apply(request); },
    };
    const store = {
      ...w.stores[B],
      async publish(options) {
        if (scenario === 'pointer-not-written') {
          // Simulate a normal upload followed by a temporarily unavailable pointer write/read.
          w.server.faults.putStatusEarly = ({ path }) => path.endsWith('/snapshots/head.json') ? { status: 503 } : undefined;
        }
        try { storeResult = await w.stores[B].publish(options); }
        finally { delete w.server.faults.putStatusEarly; afterPublish = true; }
        return storeResult;
      },
      async readHead(options) {
        if (afterPublish && (!verified || ++postPublishReads > 1)) throw new Error('temporary pointer read unavailable');
        return w.stores[B].readHead(options);
      },
    };
    const engine = makeEngine(w, wrapped, store);
    const preview = await engine.preview();
    assert.equal(preview.status, 'ready', JSON.stringify(preview));
    assert.equal(preview.plan.items.some((item) => item.action === 'push'), true);
    const approved = await engine.apply({ revision: preview.observation.planRevision, seed: true });
    assert.equal(approved.status, 'unknown', JSON.stringify(approved));
    const operation = (await w.stateOf(B)).operation;
    assert.equal(operation.phase, verified ? 'remote-committed' : 'remote-pending');
    const revision = operation.target.revisionId;
    if (verified) {
      assert.equal(operation.committed.revision, revision);
      for (const field of ['generation', 'validator', 'rawDigest']) assert.equal(typeof operation.committed[field], 'string');
    }
    assert.equal((await w.stores[B].readRevision(revision)).id, revision);
    const headAtAttempt = (await w.stores[B].readHead()).head;
    if (scenario === 'pointer-not-written') {
      assert.equal(headAtAttempt, null);
      assert.equal(storeResult.status, 'unknown');
    } else {
      assert.equal(headAtAttempt.revision, revision);
      assert.equal(storeResult.status, 'applied');
    }
    afterPublish = false;
    if (scenario === 'pointer-not-written') {
      const local = await port.capture();
      const { item, blob } = fileItem('instruction', 'dsh-home', 'AGENTS.md', 'second device first version\n');
      const items = [...local.items.filter((entry) => entry.kind !== 'file'), item];
      const published = await w.publishDirect({ items, blobs: new Map([[item.value.contentDigest, blob]]) });
      assert.equal(published.status, 'applied');
      assert.equal(published.head.parent, null);
      assert.equal((await w.stores[B].listHistory()).some((entry) => entry.head.revision === revision), false);
    } else if (['advanced', 'verified-advanced', 'advanced-after-lost-commit'].includes(scenario)) {
      const newer = await publishFile(w, 'second device next version\n', 'dsh-home');
      assert.equal(newer.parent, revision);
    }
    await writeFile(file, 'later local edit\n');
    unavailable = scenario === 'local-unavailable';
    const recovery = await makeEngine(w, wrapped).recover();
    assert.equal(await readFile(file, 'utf8'), 'later local edit\n');
    assert.equal(writeCalls, 0);
    assert.equal((await tx.status()).lastCommitted, null);
    if (scenario === 'pointer-not-written' || scenario === 'advanced-after-lost-commit') {
      const base = (await w.stateOf(B)).baseRevisionId;
      const next = await unwrapped.preview();
      const item = next.plan?.items?.find((entry) => entry.key === 'file:instruction/agents-home/AGENTS.md');
      const actual = { status: recovery.status, code: recovery.code, adoptedAttemptedRevision: base === revision, nextStatus: next.status, nextAction: item?.action };
      if (scenario === 'pointer-not-written') {
        assert.equal(actual.adoptedAttemptedRevision, false, JSON.stringify(actual));
        assert.notEqual(actual.status, 'applied', JSON.stringify(actual));
      } else {
        assert.deepEqual(actual, { status: 'applied', code: 'remote-only-recovered', adoptedAttemptedRevision: true, nextStatus: 'ready', nextAction: 'push' });
      }
      return;
    }
    assert.equal(recovery.status, 'applied', JSON.stringify(recovery));
    assert.equal((await w.stateOf(B)).baseRevisionId, revision);
    assert.equal((await w.stateOf(B)).operation, null);
  });
}


test('lost reply from real offline pending M5 write keeps the bound journal even when file bytes are present', async (t) => {
  const { port, tx, file } = await fixtureFor(t, false);
  const w = await setupWorld(t, { desktopB: port });
  await publishFile(w, 'server\n');
  let actual;
  const lossy = {
    ...port,
    async apply(request) { actual = await port.apply(request); return { status: 'unknown' }; },
  };
  const result = await pull(makeEngine(w, lossy));
  assert.equal(actual.status, 'restart-pending', JSON.stringify(actual));
  assert.equal(await readFile(file, 'utf8'), 'server\n');
  const journal = (await tx.status()).transaction;
  assert.equal(journal.state, 'restart-pending');
  const attemptId = (await w.stateOf(B)).operation.desktopAttemptId;
  assert.equal(journal.planRevision, `${result.planRevision}#${attemptId}`);
  const state = await w.stateOf(B);
  const actualState = { status: result.status, bound: state.operation?.desktopTransactionId === journal.id, adoptedBase: state.baseRevisionId !== null, exposedUndo: state.undo !== null };
  assert.notEqual(result.status, 'applied', JSON.stringify(actualState));
  assert.equal(actualState.bound, true);
});

test('successful ordinary undo with temporary post-commit capture failure recovers while DAV is offline', async (t) => {
  const { port, tx, file } = await fixtureFor(t);
  const w = await setupWorld(t, { desktopB: port });
  await publishFile(w, 'server\n');
  assert.equal((await pull(makeEngine(w, port))).status, 'applied');
  let stopCapture = false;
  const wrapped = {
    ...port,
    async apply(request) { const result = await port.apply(request); stopCapture = true; return result; },
    async capture(options) {
      if (stopCapture) { stopCapture = false; throw new Error('temporary local capture failure'); }
      return port.capture(options);
    },
  };
  const engine = makeEngine(w, wrapped);
  const result = await engine.undo({ revision: (await w.stateOf(B)).undo.revision });
  assert.equal(result.status, 'unknown');
  assert.equal(await readFile(file, 'utf8'), 'original\n');
  const operation = (await w.stateOf(B)).operation;
  assert.equal(operation.desktopTransactionId, (await tx.status()).lastCommitted.transactionId);
  const offline = {
    ...w.stores[B],
    async readHead() { throw new Error('temporary fixture DAV outage'); },
    async readRevision() { throw new Error('temporary fixture DAV outage'); },
  };
  const recovered = await makeEngine(w, wrapped, offline).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal((await w.stateOf(B)).operation, null);
  assert.equal((await w.stateOf(B)).undo, null);
});
