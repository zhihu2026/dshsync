import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
      assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
      assert.equal(repeated.code, 'nothing-to-recover');
      assert.equal(after.baseRevisionId, exact.head.revision);
      assert.equal(f.calls(), shape === 'pure' ? 0 : 1, 'the local effect happens at most once');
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
    assert.equal(f.before.baseRevisionId, after.baseRevisionId === undefined ? f.before.baseRevisionId : f.before.baseRevisionId);
    assert.equal(await readFile(f.pullFile, 'utf8'), 'shared base\n');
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
