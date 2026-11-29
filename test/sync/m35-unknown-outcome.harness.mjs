import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createVaultStore } from '../../src/vault/index.mjs';
import { createFileStateStore } from '../../src/sync/state.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { fileItem } from './helpers/items.mjs';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';

async function fixture(t, transport) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const localFile = join(roots['dsh-home'], 'AGENTS.md');
  const pullFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(localFile, 'local base\n');
  await writeFile(pullFile, 'shared base\n');
  const transaction = await createTransaction(files, { host: makeLiveHost(files), newId: () => 'approved-transaction' });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  const serverOptions = transport.startsWith('lock')
    ? { lockDav: true, weakEtags: transport === 'lock', putReturnsEtag: true }
    : { weakEtags: false, putReturnsEtag: true };
  const world = await setupWorld(t, { desktopB: port, serverOptions });
  function engine(desktop = port, dshVersion = version, store = world.stores[B], stateStore = world.states[B], build = createSyncEngine) {
    return build({
      plan: SYNC_MODULES.PLAN_PORT, snapshots: SYNC_MODULES.SNAPSHOT_PORT, documents: SYNC_MODULES.DOCUMENTS_PORT,
      store, peers: world.peerRegistries[B], stateStore, desktop,
      deviceId: B, vaultId: world.vaultId, dshVersion, passphraseProvider: async () => world.passphrase, now: world.clock,
    });
  }
  async function publish(text) {
    const prior = await world.readRemoteItems() ?? await port.capture();
    const { item, blob } = fileItem('instruction', 'agents-home', 'AGENTS.md', text);
    item.fingerprint = snapshot.itemFingerprint(item.kind, item.value);
    const blobs = new Map(prior.snapshot?.blobs ?? prior.blobs);
    blobs.set(item.value.contentDigest, blob);
    const result = await world.publishDirect({ items: [...prior.items.filter((old) => old.key !== item.key), item], blobs });
    assert.equal(result.status, 'applied');
    return result.head;
  }
  async function applyPull(target) {
    const preview = await target.preview();
    assert.match(preview.status, /^(ready|noop)$/);
    return target.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  }
  return { files, port, world, engine, publish, applyPull, localFile, pullFile };
}

function davWrites(world) {
  return world.requestCounts(['PUT', 'DELETE', 'MKCOL', 'MOVE', 'LOCK', 'UNLOCK']);
}

async function prepare(t, transport, remoteOnly) {
  const f = await fixture(t, transport);
  const { files, world, engine, publish, applyPull, localFile } = f;
  await publish('shared base\n');
  await world.engines[B].configure({ mode: 'bidirectional' });
  assert.match((await applyPull(world.engines[B])).status, /^(applied|noop)$/);
  const before = await world.stateOf(B);
  await writeFile(localFile, 'publish local edit\n');
  if (!remoteOnly) await publish('pull server edit\n');
  const directory = join(files.root, 'file-wal');
  const state = await createFileStateStore({ directory });
  await state.write(before);
  const actual = world.stores[B];
  let calls = 0;
  const desktop = { ...f.port, async apply(request) { calls += 1; return f.port.apply(request); } };
  const filePath = `/dshsync/v1/${world.vaultId}/snapshots/head.json`;
  return { ...f, directory, state, desktop, filePath, actual, before, calls: () => calls };
}

async function reopen(f, store = f.actual) {
  const disk = await createFileStateStore({ directory: f.directory });
  return f.engine(f.desktop, version, store, disk);
}

for (const transport of ['etag', 'lock']) {
  for (const shape of ['mixed', 'pure']) {
    test(`${transport}: a lost PUT reply and a temporary GET outage settle the exact ${shape} candidate`, async (t) => {
      const f = await prepare(t, transport, shape === 'pure');
      const engine = await reopen(f);
      let dispatched = 0;
      f.world.server.faults.onRequest = ({ method, path }) => {
        if (path !== f.filePath) return undefined;
        if (method === 'PUT') { dispatched += 1; return { dropAfter: true }; }
        if (method === 'GET' && dispatched) return { status: 503 };
        return undefined;
      };
      const pending = await f.applyPull(engine);
      f.world.server.faults.onRequest = null;
      assert.equal(dispatched, 1);
      assert.equal(pending.status, 'unknown', JSON.stringify(pending));
      assert.equal(f.calls(), 0);
      const old = await f.state.read();
      const exact = await f.actual.readHead();
      assert.equal(exact.head.revision, old.operation.target.revisionId);
      assert.equal(old.operation.committed, null);
      assert.equal(old.operation.publishIdentity, undefined);

      const davBefore = davWrites(f.world);
      const recovered = await (await reopen(f)).recover();
      const repeated = await (await reopen(f)).recover();
      const after = await f.state.read();
      assert.equal(davWrites(f.world), davBefore, 'the recovery must not republish');
      assert.deepEqual(await f.actual.readHead(), exact, 'the pointer is left as it is');
      assert.equal(repeated.code, 'nothing-to-recover');
      if (shape === 'pure') {
        // A remote-only publish has no local effect to authorize: the head
        // proves it, and the record settles without a writer.
        assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
        assert.equal(after.baseRevisionId, exact.head.revision);
        assert.equal(f.calls(), 0, 'a remote-only publish needs no local writer');
        assert.equal(after.freshApproval, undefined, 'a read-only settlement arms no gate');
      } else {
        // A mixed operation must not replay its local effect under an
        // approval that cannot be correlated with the publication. The
        // recovery records the bounded unresolved audit and asks for a fresh
        // preview, which is the user-approved path.
        assert.equal(recovered.status, 'stale-preview', JSON.stringify(recovered));
        assert.equal(recovered.code, 'publication-unresolved');
        assert.equal(recovered.reconciled, 'unresolved');
        assert.equal(f.calls(), 0, 'no local writer runs under an uncorrelated approval');
        assert.equal(after.operation, null, 'only the active fence is cleared');
        assert.equal(after.pending, null);
        assert.equal(after.baseRevisionId, f.before.baseRevisionId, 'the base is left where it was');
        assert.deepEqual(after.undo, f.before.undo, 'the undo record is left as it was');
        assert.equal(after.freshApproval?.reason, 'publication-unresolved', 'the gate survives the reconstruction');
        const appliedAgain = await f.applyPull(await reopen(f));
        assert.match(appliedAgain.status, /^(applied|noop)$/, JSON.stringify(appliedAgain));
        assert.equal(await readFile(f.pullFile, 'utf8'), 'pull server edit\n');
        const final = await f.state.read();
        assert.equal(final.baseRevisionId, exact.head.revision);
        assert.equal(final.freshApproval, null, 'an explicit matching approval clears the gate');
      }
    });
  }

  test(`${transport}: a same-revision repair after an unobservable mixed response never replays the old writer`, async (t) => {
    const f = await prepare(t, transport, false);
    const engine = await reopen(f);
    let dispatched = 0;
    f.world.server.faults.onRequest = ({ method, path }) => {
      if (path !== f.filePath) return undefined;
      if (method === 'PUT') { dispatched += 1; return { dropAfter: true }; }
      if (method === 'GET' && dispatched) return { status: 503 };
      return undefined;
    };
    const pending = await f.applyPull(engine);
    f.world.server.faults.onRequest = null;
    assert.equal(dispatched, 1);
    assert.equal(pending.status, 'unknown', JSON.stringify(pending));
    assert.equal(f.calls(), 0);
    const old = await f.state.read();
    const candidate = old.operation.target.revisionId;
    assert.equal(old.operation.publishIdentity, undefined);
    assert.equal(old.operation.committed, null);
    assert.equal((await f.actual.readHead()).head.revision, candidate);

    // Another device repairs the unreadable pointer into a new root that
    // carries the same revision but a different generation and bytes. The
    // revision number is the only thing the old record still shares with the
    // pointer, and it is never enough to replay the old approval.
    const beforeRepair = await f.actual.readHead();
    f.world.server.seedFile(f.filePath, Buffer.from('{"truncated":'));
    const repairStore = f.world.stores[A];
    const invalid = (await repairStore.readHead()).invalid;
    assert.ok(invalid);
    const attempt = repairStore.prepareHeadRepair({
      kind: 'invalid-head', invalid,
      newHead: { format: 'dshsync.head/1', revision: candidate, parent: null, deviceId: A, createdAt: f.world.clock().toISOString() },
    });
    assert.match((await repairStore.repairHead({ attempt })).status, /^(applied|exact-landed)$/);
    const repairedHead = await f.actual.readHead();
    assert.equal(repairedHead.head.revision, candidate);
    assert.notEqual(repairedHead.head.generation, beforeRepair.head.generation);
    assert.notDeepEqual(repairedHead.raw, beforeRepair.raw);

    const davBefore = davWrites(f.world);
    const recovered = await (await reopen(f)).recover();
    const after = await f.state.read();
    assert.equal(davWrites(f.world), davBefore, 'the recovery must not republish');
    assert.equal(f.calls(), 0, 'the old writer is never authorized by a repaired same revision');
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');
    assert.equal(after.baseRevisionId, f.before.baseRevisionId, 'the base is left where it was');
    assert.deepEqual(after.undo, f.before.undo, 'the undo record is left as it was');
    assert.equal(after.operation, null);
    assert.equal(recovered.status, 'stale-preview', JSON.stringify(recovered));
    assert.equal(recovered.code, 'publication-unresolved');
    assert.equal(after.freshApproval?.reason, 'publication-unresolved');
  });

  for (const drift of ['raw', 'semantic']) {
    test(`${transport}: explicit repair is declined when the ${drift} local before-image drifts`, async (t) => {
      const f = await prepare(t, transport, false);
      let published = null;
      const store = {
        ...f.actual,
        async publish(options) {
          published = await f.actual.publish(options);
          assert.equal(published.status, 'applied');
          f.world.server.seedFile(f.filePath, Buffer.from('{"truncated":'));
          return published;
        },
      };
      const applied = await f.applyPull(await reopen(f, store));
      assert.ok(published);
      assert.notEqual(applied.status, 'applied');
      assert.equal(f.calls(), 0);

      const recovery = await reopen(f);
      const blocked = await recovery.recover();
      assert.equal(blocked.code, 'head-invalid', JSON.stringify(blocked));
      const status = await recovery.status();
      assert.equal(status.remote.invalid.reason, 'invalid-json');
      assert.ok(status.remote.invalid.confirmationTag);
      assert.ok(status.remote.headGeneration);

      const rawBefore = await f.port.localDigest();
      const semanticBefore = JSON.stringify((await f.port.capture()).items);
      if (drift === 'raw') {
        await writeFile(join(f.files.profileDir, 'pnpm-lock.yaml'), 'drifted after approval\n');
      } else {
        await writeFile(f.pullFile, 'drifted after approval\n');
      }
      const rawAfter = await f.port.localDigest();
      const semanticAfter = JSON.stringify((await f.port.capture()).items);
      if (drift === 'raw') {
        assert.notEqual(rawAfter, rawBefore, 'the raw before-image drifted');
        assert.equal(semanticAfter, semanticBefore, 'the semantic before-image is unchanged');
      } else {
        assert.equal(rawAfter, rawBefore, 'the raw before-image is unchanged');
        assert.notEqual(semanticAfter, semanticBefore, 'the semantic before-image drifted');
      }

      const davBefore = davWrites(f.world);
      const declined = await recovery.repairRemote({
        expectedHeadGeneration: status.remote.headGeneration,
        confirmationTag: status.remote.invalid.confirmationTag,
      });
      const after = await f.state.read();
      assert.equal(declined.status, 'blocked', JSON.stringify(declined));
      assert.equal(declined.code, 'operation-pending');
      assert.equal(f.calls(), 0, 'the drift never authorizes the old writer');
      assert.equal(davWrites(f.world), davBefore, 'the repair is declined before any write');
      assert.ok(after.operation, 'the old record keeps its fence');
      assert.equal((await f.actual.readHead()).invalid.reason, 'invalid-json', 'the pointer is untouched');
    });
  }

  test(`${transport}: a pending successful publish leaves the explicit repair actionable`, async (t) => {
    const f = await prepare(t, transport, false);
    let published = null;
    const store = {
      ...f.actual,
      async publish(options) {
        published = await f.actual.publish(options);
        assert.equal(published.status, 'applied');
        f.world.server.seedFile(f.filePath, Buffer.from('{"truncated":'));
        return published;
      },
    };
    const applied = await f.applyPull(await reopen(f, store));
    assert.ok(published);
    assert.notEqual(applied.status, 'applied');
    assert.equal(f.calls(), 0);
    const recovery = await reopen(f);
    const blocked = await recovery.recover();
    assert.equal(blocked.code, 'head-invalid', JSON.stringify(blocked));
    const status = await recovery.status();
    assert.equal(status.remote.invalid.reason, 'invalid-json');
    assert.ok(status.remote.invalid.confirmationTag);
    assert.ok(status.remote.headGeneration);
    const before = davWrites(f.world);
    const repaired = await recovery.repairRemote({ expectedHeadGeneration: status.remote.headGeneration, confirmationTag: status.remote.invalid.confirmationTag });
    const after = await f.state.read();
    assert.equal(f.calls(), 0, 'the repair must not write locally');
    assert.equal(repaired.status, 'repaired', JSON.stringify(repaired));
    assert.ok((await f.actual.readHead()).head);
    assert.ok(davWrites(f.world) > before);
    assert.equal(after.baseRevisionId, f.before.baseRevisionId);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');
    // The repair record is cleared on success, so the superseded publication
    // has to be kept in its own bounded audit record.
    assert.equal(after.operation, null);
    assert.ok(after.supersededPublication, 'the superseded evidence survives the repair');
    assert.equal(after.supersededPublication.code, 'published-superseded');
    assert.equal(after.supersededPublication.revision, published.revisionId);
    assert.equal(after.supersededPublication.identity.revision, published.revisionId);
    assert.equal(after.supersededPublication.observed, null);
  });
}

for (const shape of ['mixed', 'pure']) {
  test(`a known successful ${shape} publish is never reported as never written`, async (t) => {
    const f = await prepare(t, 'etag', shape === 'pure');
    const predecessor = f.world.server.files.get(f.filePath);
    let published = null;
    let inaccessible = false;
    const store = {
      ...f.actual,
      async readHead(...args) {
        if (inaccessible) throw new Error('temporary head read failure');
        return f.actual.readHead(...args);
      },
      async publish(options) {
        published = await f.actual.publish(options);
        assert.equal(published.status, 'applied');
        inaccessible = true;
        return published;
      },
    };
    const applied = await f.applyPull(await reopen(f, store));
    assert.equal(applied.status, 'unknown', JSON.stringify(applied));
    const held = await f.state.read();
    assert.equal(held.operation.publishIdentity.revision, published.revisionId);
    // The endpoint restores the pointer it had before the publish.
    f.world.server.files.set(f.filePath, predecessor);
    const davBefore = davWrites(f.world);
    const recovered = await (await reopen(f)).recover();
    const after = await f.state.read();
    assert.equal(f.calls(), 0);
    assert.equal(davWrites(f.world), davBefore);
    assert.notEqual(recovered.code, 'write-not-applied', JSON.stringify(recovered));
    assert.equal(recovered.code, 'published-superseded', JSON.stringify(recovered));
    assert.equal(after.operation, null, 'the record is settled with an audit outcome');
    assert.equal(after.baseRevisionId, f.before.baseRevisionId, 'the base stays where it was');
  });
}

for (const transport of ['etag', 'lock-strong']) {
  test(`${transport}: the stored write mode still owns the pointer after a full matched read back`, async (t) => {
    const f = await prepare(t, transport, false);
    const expectedStrategy = transport === 'etag' ? 'etag' : 'lock';
    const actual = createVaultStore({ transport: f.world.transport, vaultId: f.world.vaultId, deviceId: B, writeStrategy: expectedStrategy });
    assert.equal((await actual.qualifyWriteStrategy()).strategy, expectedStrategy);
    let published = null;
    let reads = 0;
    const store = {
      ...actual,
      async readHead(...args) {
        if (published && ++reads === 2) throw new Error('temporary second head read failure');
        return actual.readHead(...args);
      },
      async publish(options) {
        published = await actual.publish(options);
        assert.equal(published.status, 'applied');
        assert.match(published.etag, /^"/);
        return published;
      },
    };
    const applied = await f.applyPull(await reopen(f, store));
    assert.equal(applied.code, 'post-commit-read-failed', JSON.stringify(applied));
    assert.equal(f.calls(), 0);
    const initial = await f.state.read();
    assert.equal(initial.operation.publishStrategy, expectedStrategy);
    assert.equal(initial.operation.publishIdentity.etag, published.etag);
    assert.ok(initial.operation.committed.rawDigest);
    const reference = await actual.readHead();
    const differentEtag = '"metadata-changed-after-full-observation"';
    if (typeof f.world.server.setEtag === 'function') f.world.server.setEtag(f.filePath, differentEtag);
    else f.world.server.files.get(f.filePath).etag = differentEtag;
    const next = await actual.readHead();
    assert.notEqual(reference.etag, next.etag);
    assert.deepEqual(reference.raw, next.raw);
    const davBefore = davWrites(f.world);
    const recovered = await (await reopen(f, actual)).recover();
    const after = await f.state.read();
    assert.equal(davWrites(f.world), davBefore);
    if (transport === 'etag') {
      assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
      assert.equal(f.calls(), 0, 'no local write runs under a changed strong ETag');
      assert.equal(after.operation.target.revisionId, published.revisionId);
    } else {
      assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
      assert.equal(f.calls(), 1);
      assert.equal(after.baseRevisionId, published.revisionId);
    }
  });
}

test('a healthy legitimate descendant still settles at the published revision', async (t) => {
  const f = await prepare(t, 'etag', false);
  let writerCalls = 0;
  const lossy = {
    ...f.port,
    async apply(request) {
      writerCalls += 1;
      assert.equal((await f.port.apply(request)).status, 'committed');
      return { status: 'unknown' };
    },
    async status() { throw new Error('temporary status failure'); },
  };
  const applied = await f.applyPull(f.engine(lossy, version, f.actual, f.state));
  assert.equal(applied.code, 'desktop-status-unreadable');
  const initial = await f.state.read();
  const candidate = initial.operation.target.revisionId;
  const descendant = await f.publish('later server edit\n');
  assert.equal(descendant.parent, candidate);
  const davBefore = davWrites(f.world);
  const recovered = await (await reopen(f)).recover();
  const after = await f.state.read();
  assert.equal(recovered.code, 'desktop-commit-proof-verified', JSON.stringify(recovered));
  assert.equal(after.baseRevisionId, candidate, 'the base stays at the published revision');
  assert.equal(after.operation, null);
  assert.equal(writerCalls, 1, 'the local effect happened once, during the apply');
  assert.equal(davWrites(f.world), davBefore);
  assert.equal((await f.actual.readHead()).head.revision, descendant.revision);
});

for (const transport of ['etag', 'lock']) {
  test(`${transport}: an immediate reconcile after a same-revision repair never consumes the uncorrelated approval`, async (t) => {
    const f = await prepare(t, transport, false);
    let originalHead = null;
    let repairedHead = null;
    let davAfterRepair = null;
    const store = {
      ...f.actual,
      async publish(options) {
        let dispatched = 0;
        f.world.server.faults.onRequest = ({ method, path }) => {
          if (path !== f.filePath) return undefined;
          if (method === 'PUT') { dispatched += 1; return { dropAfter: true }; }
          if (method === 'GET' && dispatched) return { status: 503 };
          return undefined;
        };
        let unknown;
        try { unknown = await f.actual.publish(options); }
        finally { f.world.server.faults.onRequest = null; }
        assert.equal(dispatched, 1);
        assert.equal(unknown.status, 'unknown');
        originalHead = await f.actual.readHead();
        assert.equal(originalHead.head.revision, unknown.revisionId);
        // Before this call's next read back, another device repairs the
        // pointer into a new root that carries the same revision.
        f.world.server.seedFile(f.filePath, Buffer.from('{"truncated":'));
        const repairStore = f.world.stores[A];
        const invalid = (await repairStore.readHead()).invalid;
        assert.ok(invalid);
        const attempt = repairStore.prepareHeadRepair({
          kind: 'invalid-head', invalid,
          newHead: { format: 'dshsync.head/1', revision: unknown.revisionId, parent: null, deviceId: A, createdAt: f.world.clock().toISOString() },
        });
        assert.match((await repairStore.repairHead({ attempt })).status, /^(applied|exact-landed)$/);
        repairedHead = await f.actual.readHead();
        davAfterRepair = davWrites(f.world);
        return unknown;
      },
    };
    const result = await f.applyPull(await reopen(f, store));
    const after = await f.state.read();
    assert.ok(originalHead && repairedHead);
    assert.notEqual(repairedHead.head.generation, originalHead.head.generation);
    assert.notDeepEqual(repairedHead.raw, originalHead.raw);
    assert.equal(result.status, 'stale-preview', JSON.stringify(result));
    assert.equal(result.code, 'publication-unresolved');
    assert.equal(f.calls(), 0, 'the local writer never runs under the uncorrelated approval');
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');
    assert.equal(after.baseRevisionId, f.before.baseRevisionId);
    assert.deepEqual(after.undo, f.before.undo);
    assert.equal(after.operation, null);
    assert.equal(after.freshApproval?.reason, 'publication-unresolved');
    assert.equal(davWrites(f.world), davAfterRepair, 'no surprise remote mutation after the repair');
    assert.deepEqual(await f.actual.readHead(), repairedHead, 'the repaired pointer is left as it is');
  });

  test(`${transport}: a temporarily unreadable candidate stays retryable and a clean read finishes read-only`, async (t) => {
    const f = await prepare(t, transport, false);
    const engine = await reopen(f);
    let dispatched = 0;
    f.world.server.faults.onRequest = ({ method, path }) => {
      if (path !== f.filePath) return undefined;
      if (method === 'PUT') { dispatched += 1; return { dropAfter: true }; }
      if (method === 'GET' && dispatched) return { status: 503 };
      return undefined;
    };
    assert.equal((await f.applyPull(engine)).status, 'unknown');
    f.world.server.faults.onRequest = null;
    assert.equal(dispatched, 1);
    const before = await f.state.read();
    const revision = before.operation.target.revisionId;
    assert.equal(before.operation.reason, 'reconcile-read-failed');
    const davBefore = davWrites(f.world);
    let revisionReads = 0;
    f.world.server.faults.onRequest = ({ method, path }) => {
      if (method === 'GET' && path.endsWith(`/revisions/${revision}.seal`)) {
        revisionReads += 1;
        return { status: 503 };
      }
      return undefined;
    };
    let unavailable;
    try { unavailable = await (await reopen(f)).recover(); }
    finally { f.world.server.faults.onRequest = null; }
    assert.ok(revisionReads > 0);
    const held = await f.state.read();
    assert.equal(unavailable.code, 'publication-evidence-unavailable', JSON.stringify(unavailable));
    assert.equal(unavailable.status, 'pending');
    assert.equal(held.operation.reason, 'reconcile-read-failed', 'a temporary outage never becomes a rejected representation');
    assert.equal(held.operation.publishIdentity, undefined, 'the original record keeps no invented identity');
    assert.equal(held.baseRevisionId, f.before.baseRevisionId);
    assert.equal(f.calls(), 0);
    assert.equal(davWrites(f.world), davBefore);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');

    const resumed = await (await reopen(f)).recover();
    const after = await f.state.read();
    assert.equal(resumed.status, 'stale-preview', JSON.stringify(resumed));
    assert.equal(resumed.code, 'publication-unresolved');
    assert.equal(after.operation, null);
    assert.equal(after.freshApproval?.reason, 'publication-unresolved');
    assert.equal(f.calls(), 0);
    assert.equal(davWrites(f.world), davBefore);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');

    const applied = await f.applyPull(await reopen(f));
    assert.match(applied.status, /^(applied|noop)$/, JSON.stringify(applied));
    assert.equal(await readFile(f.pullFile, 'utf8'), 'pull server edit\n');
    assert.equal((await f.state.read()).freshApproval, null);
  });

  test(`${transport}: a restarted coordinator keeps the unresolved publication gated against scheduled ticks`, async (t) => {
    const f = await prepare(t, transport, false);
    const first = await reopen(f);
    await first.configure({ mode: 'bidirectional', follow: true, intervalMinutes: 3 });
    let dispatched = 0;
    f.world.server.faults.onRequest = ({ method, path }) => {
      if (path !== f.filePath) return undefined;
      if (method === 'PUT') { dispatched += 1; return { dropAfter: true }; }
      if (method === 'GET' && dispatched) return { status: 503 };
      return undefined;
    };
    assert.equal((await f.applyPull(first)).status, 'unknown');
    f.world.server.faults.onRequest = null;
    assert.equal(dispatched, 1);

    const next = await reopen(f);
    assert.equal((await next.recover()).code, 'publication-unresolved');
    const davBefore = davWrites(f.world);
    for (let index = 0; index < 2; index += 1) {
      const tick = await (await reopen(f)).automaticTick();
      assert.equal(tick.status, 'stale-preview', JSON.stringify(tick));
      assert.equal(tick.code, 'fresh-approval-required');
    }
    const followed = await (await reopen(f)).followOnce();
    assert.equal(followed.status, 'stale-preview', JSON.stringify(followed));
    assert.equal(followed.code, 'fresh-approval-required');
    const early = await (await reopen(f)).apply({ revision: 'without-a-new-preview', confirmFirstPull: true });
    assert.equal(early.status, 'stale-preview', JSON.stringify(early));
    assert.equal(early.code, 'fresh-approval-required');
    assert.equal(f.calls(), 0, 'no scheduled path consumes the gate');
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');
    assert.equal(davWrites(f.world), davBefore, 'the scheduler writes nothing remote either');
    assert.equal((await f.state.read()).freshApproval?.reason, 'publication-unresolved');

    const applied = await f.applyPull(await reopen(f));
    assert.match(applied.status, /^(applied|noop)$/, JSON.stringify(applied));
    assert.equal(await readFile(f.pullFile, 'utf8'), 'pull server edit\n');
    assert.equal((await f.state.read()).freshApproval, null);
    const later = await (await reopen(f)).automaticTick();
    assert.notEqual(later.code, 'fresh-approval-required', JSON.stringify(later));
  });
}

async function leaveFreshApprovalGate(f) {
  const engine = await reopen(f);
  let dispatched = 0;
  f.world.server.faults.onRequest = ({ method, path }) => {
    if (path !== f.filePath) return undefined;
    if (method === 'PUT') { dispatched += 1; return { dropAfter: true }; }
    if (method === 'GET' && dispatched) return { status: 503 };
    return undefined;
  };
  assert.equal((await f.applyPull(engine)).status, 'unknown');
  f.world.server.faults.onRequest = null;
  assert.equal(dispatched, 1);
  const recovered = await (await reopen(f)).recover();
  assert.equal(recovered.code, 'publication-unresolved', JSON.stringify(recovered));
  assert.equal((await f.state.read()).freshApproval?.reason, 'publication-unresolved');
}

for (const transport of ['etag', 'lock']) {
  test(`${transport}: a truncated in-call read back keeps the uncorrelated publication for a later read`, async (t) => {
    const f = await prepare(t, transport, false);
    let normalFile = null;
    let invalidSeen = false;
    let candidate = null;
    const store = {
      ...f.actual,
      async publish(options) {
        let dispatched = 0;
        f.world.server.faults.onRequest = ({ method, path }) => {
          if (path !== f.filePath) return undefined;
          if (method === 'PUT') { dispatched += 1; return { dropAfter: true }; }
          if (method === 'GET' && dispatched) return { status: 503 };
          return undefined;
        };
        let unknown;
        try { unknown = await f.actual.publish(options); }
        finally { f.world.server.faults.onRequest = null; }
        assert.equal(dispatched, 1);
        assert.equal(unknown.status, 'unknown');
        candidate = unknown.revisionId;
        normalFile = f.world.server.files.get(f.filePath);
        f.world.server.seedFile(f.filePath, Buffer.from('{"truncated":'));
        return unknown;
      },
      async readHead(...args) {
        const read = await f.actual.readHead(...args);
        if (normalFile && !invalidSeen) {
          assert.equal(read.invalid?.reason, 'invalid-json');
          invalidSeen = true;
          f.world.server.files.set(f.filePath, normalFile);
        }
        return read;
      },
    };
    const applied = await f.applyPull(await reopen(f, store));
    assert.equal(invalidSeen, true);
    assert.equal(applied.status, 'unknown', JSON.stringify(applied));
    const held = await f.state.read();
    assert.ok(held.operation, 'a malformed read is not proof that nothing happened');
    assert.equal(held.operation.reason, 'head-invalid');
    assert.equal(held.operation.target.revisionId, candidate);
    assert.equal(f.calls(), 0);

    const next = await reopen(f);
    const davBefore = davWrites(f.world);
    const recovery = await next.recover();
    assert.equal(recovery.code, 'publication-unresolved', JSON.stringify(recovery));
    const tick = await next.automaticTick();
    assert.equal(tick.code, 'fresh-approval-required', JSON.stringify(tick));
    assert.equal(f.calls(), 0);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');
    assert.equal(davWrites(f.world), davBefore);
  });

  test(`${transport}: a conflict preview after the gate accepts complete explicit choices only`, async (t) => {
    const f = await prepare(t, transport, false);
    await leaveFreshApprovalGate(f);
    await writeFile(f.pullFile, 'different local edit\n');
    const engine = await reopen(f);
    const preview = await engine.preview();
    assert.equal(preview.status, 'conflict', JSON.stringify(preview));
    assert.equal(preview.plan.conflicts.length, 1);
    const conflictKey = preview.plan.conflicts[0].key;
    const missing = await engine.apply({ revision: preview.observation.planRevision, choices: [], confirmFirstPull: true });
    assert.equal(missing.status, 'conflict', JSON.stringify(missing));
    assert.equal(missing.code, 'unresolved-conflict');
    const incomplete = await engine.apply({ revision: preview.observation.planRevision, choices: [], confirmFirstPull: true });
    assert.equal(incomplete.code, 'unresolved-conflict');
    const wrongKey = await engine.apply({ revision: preview.observation.planRevision, choices: [{ key: 'not-a-conflict', choice: 'remote' }], confirmFirstPull: true });
    assert.equal(wrongKey.code, 'choice-set-mismatch', JSON.stringify(wrongKey));
    assert.equal(f.calls(), 0);
    assert.ok((await f.state.read()).freshApproval, 'a refused choice set leaves the gate in place');
    const applied = await engine.apply({
      revision: preview.observation.planRevision,
      choices: [{ key: conflictKey, choice: 'remote' }],
      confirmFirstPull: true,
    });
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal(await readFile(f.pullFile, 'utf8'), 'pull server edit\n');
    assert.equal((await f.state.read()).freshApproval, null);
  });

  test(`${transport}: an explicit matching noop consumes the gate in the same write`, async (t) => {
    const f = await prepare(t, transport, false);
    await leaveFreshApprovalGate(f);
    await writeFile(f.pullFile, 'pull server edit\n');
    const engine = await reopen(f);
    const preview = await engine.preview();
    assert.equal(preview.status, 'noop', JSON.stringify(preview));
    const applied = await engine.apply({ revision: preview.observation.planRevision, choices: [], confirmFirstPull: true });
    assert.equal(applied.status, 'noop', JSON.stringify(applied));
    assert.equal((await f.state.read()).freshApproval, null);
    const tick = await engine.automaticTick();
    assert.notEqual(tick.code, 'fresh-approval-required', JSON.stringify(tick));
  });

  test(`${transport}: a read-only preview leaves the coordinator state file byte-for-byte intact`, async (t) => {
    const f = await prepare(t, transport, false);
    await leaveFreshApprovalGate(f);
    const statePath = join(f.directory, 'coordinator.json');
    const before = await readFile(statePath, 'utf8');
    const davBefore = davWrites(f.world);
    const engine = await reopen(f);
    const preview = await engine.preview();
    assert.equal(preview.status, 'ready', JSON.stringify(preview));
    assert.equal(f.calls(), 0);
    assert.equal(davWrites(f.world), davBefore);
    assert.equal(await readFile(statePath, 'utf8'), before, 'preview must not rewrite the state file');
  });

  test(`${transport}: scheduler, follower and a wrong revision never consume the gate`, async (t) => {
    const f = await prepare(t, transport, false);
    await leaveFreshApprovalGate(f);
    const davBefore = davWrites(f.world);
    const engine = await reopen(f);
    const preview = await engine.preview();
    assert.equal(preview.status, 'ready', JSON.stringify(preview));
    const gateBefore = (await f.state.read()).freshApproval;
    assert.equal((await engine.automaticTick()).code, 'fresh-approval-required');
    assert.equal((await engine.followOnce()).code, 'fresh-approval-required');
    const wrong = await engine.apply({ revision: 'wrong-revision', choices: [] });
    assert.equal(wrong.code, 'fresh-approval-required', JSON.stringify(wrong));
    assert.deepEqual((await f.state.read()).freshApproval, gateBefore);
    assert.equal(f.calls(), 0);
    assert.equal(davWrites(f.world), davBefore);
    const applied = await engine.apply({ revision: preview.observation.planRevision, choices: [] });
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal((await f.state.read()).freshApproval, null);
  });
}

for (const transport of ['etag', 'lock']) {
  test(`${transport}: a partial explicit noop cannot consume the gate for the original scope`, async (t) => {
    const f = await prepare(t, transport, false);
    await leaveFreshApprovalGate(f);
    const baseline = await f.state.read();
    assert.deepEqual(baseline.freshApproval.categories, ['instruction']);
    const engine = await reopen(f);
    const partial = await engine.preview({ categories: ['skill'] });
    assert.equal(partial.status, 'noop', JSON.stringify(partial));
    assert.deepEqual(partial.observation.categories, ['skill']);
    const applied = await engine.apply({ revision: partial.observation.planRevision, choices: [], confirmFirstPull: true });
    assert.equal(applied.status, 'noop', JSON.stringify(applied));
    const held = await f.state.read();
    assert.equal(held.freshApproval?.id, baseline.freshApproval.id, 'a partial approval leaves the gate in place');
    assert.deepEqual(held.freshApproval.categories, ['instruction']);
    assert.equal(f.calls(), 0);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');
    // Repeated scheduler and follower calls still wait, including after a
    // rebuilt coordinator with no in-memory authorization.
    assert.equal((await (await reopen(f)).automaticTick()).code, 'fresh-approval-required');
    assert.equal((await (await reopen(f)).followOnce()).code, 'fresh-approval-required');
    assert.equal(f.calls(), 0);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');
    // One explicit full-cover approval releases the gate.
    const full = await f.applyPull(await reopen(f));
    assert.match(full.status, /^(applied|noop)$/, JSON.stringify(full));
    assert.equal((await f.state.read()).freshApproval, null);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'pull server edit\n');
  });

  test(`${transport}: a historical gate without category evidence requires full cover`, async (t) => {
    const f = await prepare(t, transport, false);
    await leaveFreshApprovalGate(f);
    const statePath = join(f.directory, 'coordinator.json');
    const raw = JSON.parse(await readFile(statePath, 'utf8'));
    raw.freshApproval = {
      id: raw.freshApproval.id,
      scope: 'apply',
      reason: raw.freshApproval.reason,
    };
    await writeFile(statePath, `${JSON.stringify(raw, null, 2)}\n`);
    const engine = await reopen(f);
    const partial = await engine.preview({ categories: ['skill'] });
    assert.equal(partial.status, 'noop', JSON.stringify(partial));
    assert.equal((await engine.apply({ revision: partial.observation.planRevision, choices: [], confirmFirstPull: true })).status, 'noop');
    assert.ok((await f.state.read()).freshApproval, 'a gate without scope evidence needs full cover');
    assert.equal((await (await reopen(f)).automaticTick()).code, 'fresh-approval-required');
    assert.equal(f.calls(), 0);
    const full = await f.applyPull(await reopen(f));
    assert.match(full.status, /^(applied|noop)$/, JSON.stringify(full));
    assert.equal((await f.state.read()).freshApproval, null);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'pull server edit\n');
  });
}

async function publishSkillDivergence(f) {
  const skillDir = join(f.files.agentsHome, 'skills');
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'workstation.md'), '# Workstation skill\n');
  const prior = await f.world.readRemoteItems() ?? await f.port.capture();
  const { item, blob } = fileItem('skill', 'agents-home', 'server.md', '# Server skill\n');
  const blobs = new Map(prior.snapshot?.blobs ?? prior.blobs);
  blobs.set(item.value.contentDigest, blob);
  assert.equal((await f.world.publishDirect({ items: [...prior.items, item], blobs })).status, 'applied');
}

async function loseNextMixedReply(f, engine, preview) {
  let lost = 0;
  f.world.server.faults.onRequest = ({ method, path }) => {
    if (path !== f.filePath) return undefined;
    if (method === 'PUT') { lost += 1; return { dropAfter: true }; }
    if (method === 'GET' && lost > 0) return { status: 503 };
    return undefined;
  };
  let outcome;
  try {
    outcome = await engine.apply({ revision: preview.observation.planRevision, choices: [], confirmFirstPull: true });
  } finally {
    f.world.server.faults.onRequest = null;
  }
  assert.equal(lost, 1);
  return outcome;
}

for (const transport of ['etag', 'lock']) {
  test(`${transport}: a second uncorrelated mixed publish cannot shrink the gate scope`, async (t) => {
    const f = await prepare(t, transport, false);
    await leaveFreshApprovalGate(f);
    const firstGate = (await f.state.read()).freshApproval;
    assert.deepEqual(firstGate.categories, ['instruction']);

    await publishSkillDivergence(f);
    const second = await reopen(f);
    const skillPreview = await second.preview({ categories: ['skill'] });
    assert.equal(skillPreview.status, 'ready', JSON.stringify(skillPreview));
    assert.deepEqual(skillPreview.observation.categories, ['skill']);
    assert.equal(skillPreview.plan.summary.pull, 1);
    assert.equal(skillPreview.plan.summary.push, 1);
    assert.equal((await loseNextMixedReply(f, second, skillPreview)).status, 'unknown');
    assert.equal(f.calls(), 0);
    assert.equal((await (await reopen(f)).recover()).code, 'publication-unresolved');
    const secondGate = (await f.state.read()).freshApproval;
    assert.notEqual(secondGate.id, firstGate.id, 'the gate identity rotates');
    assert.deepEqual(secondGate.categories, ['instruction', 'skill'], 'the new gate unions the old unapproved scope');

    // A fresh skills-only approval may apply its own scope, but it cannot
    // consume the instruction scope the older gate still required.
    const third = await reopen(f);
    const approved = await third.preview({ categories: ['skill'] });
    assert.equal(approved.status, 'ready', JSON.stringify(approved));
    const applied = await third.apply({ revision: approved.observation.planRevision, choices: [], confirmFirstPull: true });
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n', 'the instruction write stays unapproved');
    assert.equal(f.calls(), 1, 'only the approved skill writer ran');
    assert.ok((await f.state.read()).freshApproval, 'the gate keeps the instruction scope');
    assert.equal((await (await reopen(f)).automaticTick()).code, 'fresh-approval-required');
    assert.equal((await (await reopen(f)).followOnce()).code, 'fresh-approval-required');
    assert.equal(f.calls(), 1);

    const full = await f.applyPull(await reopen(f));
    assert.match(full.status, /^(applied|noop)$/, JSON.stringify(full));
    assert.equal(await readFile(f.pullFile, 'utf8'), 'pull server edit\n');
    assert.equal((await f.state.read()).freshApproval, null);
  });

  test(`${transport}: an older gate without scope evidence makes the new gate full scope`, async (t) => {
    const f = await prepare(t, transport, false);
    await leaveFreshApprovalGate(f);
    const statePath = join(f.directory, 'coordinator.json');
    const raw = JSON.parse(await readFile(statePath, 'utf8'));
    raw.freshApproval = { id: raw.freshApproval.id, scope: 'apply', reason: raw.freshApproval.reason };
    await writeFile(statePath, `${JSON.stringify(raw, null, 2)}\n`);

    await publishSkillDivergence(f);
    const second = await reopen(f);
    const skillPreview = await second.preview({ categories: ['skill'] });
    assert.equal(skillPreview.status, 'ready', JSON.stringify(skillPreview));
    assert.equal((await loseNextMixedReply(f, second, skillPreview)).status, 'unknown');
    assert.equal((await (await reopen(f)).recover()).code, 'publication-unresolved');
    const gate = (await f.state.read()).freshApproval;
    assert.deepEqual(gate.categories, ['instruction', 'plugin', 'skill'], 'a gate without scope evidence stays conservative');
    assert.notEqual(gate.id, raw.freshApproval.id);

    const third = await reopen(f);
    const approved = await third.preview({ categories: ['skill'] });
    assert.match((await third.apply({ revision: approved.observation.planRevision, choices: [], confirmFirstPull: true })).status, /^(applied|noop)$/);
    assert.ok((await f.state.read()).freshApproval, 'the full scope is still required');
    assert.equal((await (await reopen(f)).automaticTick()).code, 'fresh-approval-required');
  });
}
