import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createFileStateStore, createInitialState, createMemoryStateStore } from '../../src/sync/state.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { createVaultStore, createWebDavTransport } from '../../src/vault/index.mjs';
import { DOCUMENTS_PORT, PLAN_PORT, SNAPSHOT_PORT } from './helpers/world.mjs';
import { fileItem, settingItem } from './helpers/items.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { SNAPSHOT_SCHEMA } from '../../src/snapshot/index.mjs';
import { captureReplica, emptyReplica } from '../../src/plan/replica.mjs';
import { createHash } from 'node:crypto';
import { createFakeDesktop } from './helpers/fake-desktop.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';
import { startLockDav } from '../vault/helpers/lock-dav.mjs';

const vaultId = 'coordinator-v2';
const dshVersion = '0.2.2-rc.5';
const passphrase = 'isolated coordinator fixture passphrase';

async function setup(t, { disk = false, lock = false } = {}) {
  const server = await (lock ? startLockDav() : startLoopbackDav());
  t.after(() => server.close());
  const directory = disk ? await mkdtemp(joinPath(tmpdir(), 'dshsync-v2-engine-')) : null;
  if (directory) t.after(() => rm(directory, { recursive: true, force: true }));
  const transport = createWebDavTransport({ baseUrl: server.url });
  const snapshots = SNAPSHOT_PORT;
  async function device(name, settings = {}, extras = {}) {
    const deviceId = `device-${name}`;
    const writeStrategy = lock ? 'lock' : 'etag';
    const store = createVaultStore({
      transport, vaultId, deviceId, formatVersion: 2, writeStrategy,
      inspectPublication: async (bytes) => (await DOCUMENTS_PORT.decode(await snapshots.unpack(bytes, passphrase))).snapshot.publication,
    });
    const legacyStore = createVaultStore({ transport, vaultId, deviceId, formatVersion: 1, writeStrategy });
    store.legacyStore = legacyStore;
    await store.ensureNamespace();
    const stateDirectory = directory ? joinPath(directory, name) : null;
    const initial = { ...createInitialState({ deviceId }), vaultId, settings: { mode: 'bidirectional', ...settings } };
    const stateStore = stateDirectory ? await createFileStateStore({ directory: stateDirectory }) : createMemoryStateStore(initial);
    if (directory) await stateStore.write(initial);
    const desktop = createFakeDesktop({ profile: name, ...extras });
    const editTimes = {};
    const build = (patch = {}) => createSyncEngine({
      plan: PLAN_PORT,
      store,
      snapshots,
      documents: DOCUMENTS_PORT,
      desktop: { ...desktop, capture: () => ({ ...desktop.capture(), editTimes: { ...editTimes } }) },
      stateStore,
      deviceId,
      vaultId,
      dshVersion,
      passphraseProvider: async () => passphrase,
      ...patch,
    });
    return { engine: build(), build, desktop, store, stateStore, stateDirectory, editTimes };
  }
  return { server, device, transport };
}

function writeFile(device, path, text, { category = 'skill', time, root = 'agents-home' } = {}) {
  const { item, blob } = fileItem(category, root, path, text);
  device.desktop.setItem(item, blob);
  if (time !== undefined) device.editTimes[item.key] = time;
  return item;
}

function paths(items) {
  return items.map((item) => item.value.path).sort();
}

async function readRemote(device) {
  const { head, raw } = await device.store.readHead();
  const document = await DOCUMENTS_PORT.decode(await SNAPSHOT_PORT.unpack(raw, passphrase));
  return { head, document, bytes: raw };
}

async function seed(device) {
  const result = await device.engine.syncNow({ seed: true });
  assert.equal(result.status, 'applied', JSON.stringify(result));
}

async function join(device) {
  const preview = await device.engine.preview();
  assert.equal(preview.confirmation?.requiredInput, 'confirmFirstPull', JSON.stringify(preview));
  return device.engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

test('v2 first import previews read-only, overwrites only covered selections and can undo', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta', { categories: ['skill'] });
  writeFile(alpha, 'alpha/SKILL.md', 'remote skill');
  writeFile(beta, 'beta/SKILL.md', 'local skill');
  writeFile(beta, 'AGENTS.md', 'local instruction', { category: 'instruction' });
  await seed(alpha);
  const { head, document } = await readRemote(alpha);
  assert.ok(document.snapshot.replica);
  assert.deepEqual(document.snapshot.categories, ['instruction', 'plugin', 'skill']);
  const before = beta.stateStore.snapshot();
  server.requests.length = 0;
  const preview = await beta.engine.preview();
  assert.equal(preview.syncProgress.phase, 'first-import');
  assert.equal(preview.plan.summary.deleteLocal, 1);
  assert.equal(preview.plan.summary.pull, 1);
  assert.deepEqual(beta.stateStore.snapshot(), before);
  assert.equal((await beta.engine.apply({ revision: preview.observation.planRevision })).code, 'confirmation-required');
  const result = await beta.engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(paths(beta.desktop.listItems()), ['AGENTS.md', 'alpha/SKILL.md']);
  assert.deepEqual(result.syncProgress, { phase: 'synced', remoteRevision: head.revision, appliedRevision: head.revision });
  const { status } = await beta.engine.undo({ revision: result.undoRevision });
  assert.equal(status, 'undone');
  assert.deepEqual(paths(beta.desktop.listItems()), ['AGENTS.md', 'beta/SKILL.md']);
  assert.equal((await alpha.store.readHead()).head.revision, head.revision);
  assert.deepEqual(server.requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method)), []);
  assert.equal(server.requests.some(({ path }) => path.includes('/peers/')), false);
});

test('v2 seed loses CAS to an existing head and requires a fresh first import', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'alpha/SKILL.md', 'winner');
  writeFile(beta, 'beta/SKILL.md', 'loser');
  const publish = beta.store.publish;
  let raced = false;
  beta.store.publish = async (input) => {
    if (!raced) {
      raced = true;
      await seed(alpha);
    }
    return publish(input);
  };
  const racedResult = await beta.engine.syncNow({ seed: true });
  assert.equal(racedResult.confirmation?.requiredInput, 'confirmFirstPull', JSON.stringify(racedResult));
  assert.deepEqual(paths(beta.desktop.listItems()), ['beta/SKILL.md']);
  const winningRevision = (await alpha.store.readHead()).head.revision;
  const joined = await join(beta);
  assert.equal(joined.status, 'applied', JSON.stringify(joined));
  assert.deepEqual(paths(beta.desktop.listItems()), ['alpha/SKILL.md']);
  assert.equal((await beta.store.readHead()).head.revision, winningRevision);
});

test('v2 daily CAS retry combines new items and publishes no revision when converged', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'shared/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  writeFile(alpha, 'alpha/SKILL.md', 'alpha edit');
  writeFile(beta, 'beta/SKILL.md', 'beta edit');
  const publish = beta.store.publish;
  let raced = false;
  beta.store.publish = async (input) => {
    if (!raced) {
      raced = true;
      assert.equal((await alpha.engine.syncNow()).status, 'applied');
    }
    return publish(input);
  };
  const merged = await beta.engine.syncNow();
  assert.equal(merged.status, 'applied', JSON.stringify(merged));
  const expected = ['alpha/SKILL.md', 'beta/SKILL.md', 'shared/SKILL.md'];
  const { head, document } = await readRemote(beta);
  assert.deepEqual(paths(document.items), expected);
  assert.deepEqual(paths(beta.desktop.listItems()), expected);
  assert.equal((await alpha.engine.automaticTick()).status, 'applied');
  assert.deepEqual(paths(alpha.desktop.listItems()), expected);
  assert.equal((await beta.engine.syncNow()).status, 'noop');
  assert.equal((await alpha.store.readHead()).head.revision, head.revision);
});

test('v2 captures offline edits before network access and keeps losing candidates without rewriting local time', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'shared/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  writeFile(alpha, 'shared/SKILL.md', 'newer', { time: 2000 });
  await alpha.engine.syncNow();
  const { head: winner, document: winnerDocument } = await readRemote(alpha);
  const old = writeFile(beta, 'shared/SKILL.md', 'older', { time: 1000 });
  const digest = winnerDocument.items[0].value.contentDigest;
  server.faults.onRequest = ({ method }) => method === 'GET' ? { dropBefore: true } : null;
  const offline = await beta.engine.syncNow();
  assert.equal(offline.syncProgress.phase, 'offline', JSON.stringify(offline));
  delete beta.editTimes[old.key];
  delete server.faults.onRequest;
  const restarted = beta.build();
  const result = await restarted.syncNow();
  assert.equal(result.status, 'applied', JSON.stringify(result));
  const { head, document } = await readRemote(beta);
  assert.notEqual(head.revision, winner.revision, 'a concurrent losing event still needs publication');
  assert.equal(document.items[0].value.contentDigest, digest);
  assert.equal(beta.desktop.listItems()[0].value.contentDigest, digest);
  assert.equal((await restarted.syncNow()).status, 'noop');
  assert.equal((await alpha.store.readHead()).head.revision, head.revision);
});

test('v2 preserves disabled category bases and imports a never-adopted category from the server', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta', { categories: ['skill'] });
  writeFile(alpha, 'AGENTS.md', 'remote instruction', { category: 'instruction' });
  writeFile(beta, 'AGENTS.md', 'local instruction', { category: 'instruction', root: 'dsh-home' });
  const first = writeFile(alpha, 'shared/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  await beta.engine.configure({ categories: ['instruction', 'skill'] });
  assert.equal((await beta.engine.syncNow()).confirmation?.requiredInput, 'confirmFirstPull');
  assert.equal((await join(beta)).status, 'applied');
  assert.deepEqual(paths(beta.desktop.listItems()), ['AGENTS.md', 'shared/SKILL.md']);
  await beta.engine.configure({ categories: ['instruction'] });
  alpha.desktop.removeItem(first.key);
  writeFile(alpha, 'remote/SKILL.md', 'new remote');
  await alpha.engine.syncNow();
  await beta.engine.syncNow();
  await beta.engine.configure({ categories: ['instruction', 'skill'] });
  assert.equal((await beta.engine.syncNow()).status, 'applied');
  assert.deepEqual(paths(beta.desktop.listItems()), ['AGENTS.md', 'remote/SKILL.md']);
  assert.deepEqual(paths((await readRemote(beta)).document.items), ['AGENTS.md', 'remote/SKILL.md']);
});

test('v2 follows without publishing and a missing used head cannot seed', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta', { mode: 'follow-server' });
  assert.equal((await beta.engine.syncNow({ seed: true })).code, 'waiting-for-initial-snapshot');
  writeFile(alpha, 'alpha/SKILL.md', 'remote initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  writeFile(beta, 'beta/SKILL.md', 'follower only');
  const before = (await alpha.store.readHead()).head.revision;
  assert.equal((await beta.engine.followOnce()).status, 'applied');
  assert.deepEqual(paths(beta.desktop.listItems()), ['alpha/SKILL.md']);
  assert.equal((await alpha.store.readHead()).head.revision, before);
  server.files.delete(alpha.store.paths.backup);
  const blocked = await alpha.engine.syncNow({ seed: true });
  assert.equal(blocked.code, 'remote-snapshot-missing', JSON.stringify(blocked));
  assert.equal((await alpha.store.readHead()).head, null);
});

test('v2 recovers the newest remote head after a local install rejection without repeating publication', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'initial/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  writeFile(alpha, 'alpha/SKILL.md', 'alpha edit');
  await alpha.engine.syncNow();
  writeFile(beta, 'beta/SKILL.md', 'beta edit');
  beta.desktop.failNextApply({ status: 'rejected', code: 'plugin-install-failed' });
  const failed = await beta.engine.syncNow();
  assert.equal(failed.syncProgress.phase, 'install-failed', JSON.stringify(failed));
  assert.notEqual(failed.syncProgress.remoteRevision, failed.syncProgress.appliedRevision);
  writeFile(alpha, 'later/SKILL.md', 'remote edit after rejection');
  await alpha.engine.syncNow();
  const later = (await alpha.store.readHead()).head.revision;
  const restarted = beta.build();
  const recovered = await restarted.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.deepEqual(paths(beta.desktop.listItems()), ['alpha/SKILL.md', 'beta/SKILL.md', 'initial/SKILL.md', 'later/SKILL.md']);
  assert.equal((await beta.store.readHead()).head.revision, later);
  assert.equal((await restarted.status()).syncProgress.appliedRevision, later);
});

async function publishLegacy(device, items, blobs, version = dshVersion) {
  const source = { kind: 'dsh-desktop', dshVersion: version, os: 'test', profile: 'legacy' };
  const entries = await DOCUMENTS_PORT.encode({ items, source, readBlob: async (ref) => blobs.get(ref.slice('blob:'.length)) });
  return device.store.legacyStore.publish({ sealedBytes: await SNAPSHOT_PORT.pack(entries, passphrase) });
}

test('v2 migrates the verified v1 server image separately from the read-only first import', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  const legacy = fileItem('skill', 'agents-home', 'legacy/SKILL.md', 'old server');
  const old = await publishLegacy(alpha, [legacy.item], new Map([[legacy.item.value.contentDigest, legacy.blob]]));
  assert.equal(old.status, 'applied', JSON.stringify(old));
  writeFile(alpha, 'discarded/SKILL.md', 'local pre-join');
  server.requests.length = 0;
  assert.equal((await join(alpha)).status, 'applied');
  assert.deepEqual(paths(alpha.desktop.listItems()), ['legacy/SKILL.md']);
  assert.equal((await alpha.store.readHead()).head, null);
  assert.deepEqual(server.requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method)), []);
  writeFile(alpha, 'new/SKILL.md', 'post-adoption edit');
  assert.equal((await alpha.engine.automaticTick()).code, 'migration-awaiting-sync');
  assert.equal((await alpha.store.readHead()).head, null);
  const migrated = await alpha.engine.syncNow();
  assert.equal(migrated.status, 'applied', JSON.stringify(migrated));
  assert.equal(migrated.migration, true);
  assert.deepEqual(paths((await readRemote(alpha)).document.items), ['legacy/SKILL.md']);
  assert.equal((await alpha.store.legacyStore.readHead()).head.revision, old.revisionId);
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  assert.deepEqual(paths((await readRemote(alpha)).document.items), ['legacy/SKILL.md', 'new/SKILL.md']);
});

test('v2 reports the committed remote revision before a rejected local installation', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'initial/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  const initial = (await alpha.store.readHead()).head.revision;
  writeFile(alpha, 'alpha/SKILL.md', 'remote edit');
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  writeFile(beta, 'beta/SKILL.md', 'local edit');
  beta.desktop.failNextApply({ status: 'rejected', code: 'plugin-install-failed' });
  const failed = await beta.engine.syncNow();
  const { head } = await readRemote(beta);
  assert.deepEqual(failed.syncProgress, { phase: 'install-failed', remoteRevision: head.revision, appliedRevision: initial,
    code: 'plugin-install-failed' });
});

test('v2 retries an unknown publish without creating extra revisions after losing the result', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  writeFile(alpha, 'initial/SKILL.md', 'initial');
  await seed(alpha);
  const publish = alpha.store.publish;
  alpha.store.publish = async (input) => {
    const result = await publish(input);
    assert.equal(result.status, 'applied');
    const error = new Error('simulated reply loss');
    error.code = 'NETWORK';
    throw error;
  };
  writeFile(alpha, 'later/SKILL.md', 'queued edit');
  const lost = await alpha.engine.syncNow();
  assert.equal(lost.code, 'write-outcome-unknown', JSON.stringify(lost));
  const { head } = await readRemote(alpha);
  const restarted = alpha.build();
  const recovered = await restarted.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.syncProgress.appliedRevision, head.revision);
  assert.equal((await restarted.syncNow()).status, 'noop');
  assert.equal((await alpha.store.readHead()).head.revision, head.revision);
});

test('v2 applies a newly recomputed union when the local capture changes after publication', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'noop');
  writeFile(alpha, 'alpha/SKILL.md', 'remote edit');
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  writeFile(beta, 'beta/SKILL.md', 'local edit');
  const publish = beta.store.publish;
  let changed = false;
  beta.store.publish = async (input) => {
    const result = await publish(input);
    if (result.status === 'applied' && !changed) {
      changed = true;
      writeFile(beta, 'later/SKILL.md', 'local edit after publication');
    }
    return result;
  };
  const applied = await beta.engine.syncNow();
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const { document, head } = await readRemote(beta);
  assert.deepEqual(paths(document.items), ['alpha/SKILL.md', 'beta/SKILL.md', 'later/SKILL.md']);
  assert.deepEqual(paths(beta.desktop.listItems()), ['alpha/SKILL.md', 'beta/SKILL.md', 'later/SKILL.md']);
  assert.equal(applied.syncProgress.appliedRevision, head.revision);
});

test('v2 refuses a new omission as proof that an approved local deletion landed', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  await seed(alpha);
  const local = writeFile(beta, 'private/SKILL.md', 'was readable');
  const apply = beta.desktop.apply;
  const engine = beta.build({ desktop: { ...beta.desktop, async apply(input) {
    const result = await apply(input);
    beta.desktop.setOmissions([{ category: 'skill', scope: 'agents-home', path: local.value.path, reason: 'unreadable' }]);
    return result;
  } } });
  const preview = await engine.preview();
  const result = await engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(result.status, 'unknown', JSON.stringify(result));
  assert.equal(result.syncProgress.appliedRevision, null);
});

test('v2 scoped publication keeps the current remote value in disabled categories after a repair', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  const gamma = await device('gamma');
  const original = writeFile(alpha, 'AGENTS.md', 'old instructions', { category: 'instruction' });
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  assert.equal((await join(gamma)).status, 'applied');
  writeFile(gamma, 'AGENTS.md', 'new instructions', { category: 'instruction' });
  assert.equal((await gamma.engine.syncNow()).status, 'applied');
  assert.equal((await beta.engine.syncNow()).status, 'applied');
  await beta.engine.configure({ categories: ['skill'] });
  server.seedFile(alpha.store.paths.backup, Buffer.from('broken-json'));
  const { remote } = await alpha.engine.status();
  assert.equal((await alpha.engine.repairRemote({ expectedHeadGeneration: remote.headGeneration,
    confirmationTag: remote.invalid.confirmationTag })).status, 'repaired');
  writeFile(beta, 'new/SKILL.md', 'only skill changes');
  assert.equal((await beta.engine.syncNow()).status, 'applied');
  const { document } = await readRemote(beta);
  assert.equal(document.items.find((item) => item.key === original.key).value.contentDigest, original.value.contentDigest);
});

test('v2 settles a verified Desktop commit with a later local edit and keeps the new edit pending', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'noop');
  writeFile(alpha, 'downloaded/SKILL.md', 'remote edit');
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  const original = (await alpha.store.readHead()).head.revision;
  let evidence = null;
  let simulateReplyLoss = true;
  let controlImage = `sha256:${beta.desktop.stateDigest()}`;
  const desktop = { ...beta.desktop,
    localDigest: async () => controlImage,
    status: async () => ({ transaction: null, invalidJournal: false, lastCommitted: evidence }),
    async apply(input) {
      const result = await beta.desktop.apply(input);
      if (!simulateReplyLoss) return result;
      simulateReplyLoss = false;
      assert.equal(result.status, 'committed');
      controlImage = `sha256:${beta.desktop.stateDigest()}`;
      evidence = {
        state: 'committed', transactionId: result.transactionId,
        proof: {
          verificationState: 'verified', identityVersion: 1, direction: 'apply', id: result.transactionId,
          planRevision: input.planRevision, dshVersion: input.dshVersion,
          approvedSnapshotDigest: input.approvedSnapshotDigest, approvedLocalDigest: input.approvedLocalDigest,
          expectedAfterSnapshotDigest: input.expectedAfterSnapshotDigest,
          rawBeforeDigest: input.expectedLocalDigest, rawAfterDigest: await this.localDigest(),
        },
      };
      writeFile(beta, 'later/SKILL.md', 'saved after the Desktop commit');
      return { status: 'unknown', code: 'desktop-reply-lost' };
    },
  };
  const started = await beta.build({ desktop }).syncNow();
  assert.equal(started.status, 'unknown', JSON.stringify(started));
  const restarted = beta.build({ desktop });
  const recovered = await restarted.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.syncProgress.phase, 'pending-local');
  assert.equal(recovered.syncProgress.appliedRevision, original);
  assert.equal(beta.desktop.applyCount(), 1);
  assert.equal((await restarted.syncNow()).status, 'applied');
  assert.deepEqual(paths((await readRemote(beta)).document.items), ['downloaded/SKILL.md', 'later/SKILL.md']);
});

test('v2 keeps a restart-pending effect out of the adopted baseline', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'noop');
  const before = (await alpha.store.readHead()).head.revision;
  writeFile(alpha, 'downloaded/SKILL.md', 'remote edit');
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  const target = (await alpha.store.readHead()).head.revision;
  beta.desktop.failNextApply({ status: 'restart-pending', code: 'restart-pending' });
  const deferred = await beta.engine.syncNow();
  assert.deepEqual(deferred.syncProgress, { phase: 'restart-pending', remoteRevision: target,
    appliedRevision: before, code: 'restart-pending' });
  const restarted = beta.build();
  const recovered = await restarted.recover();
  assert.equal(recovered.syncProgress.phase, 'restart-pending');
  assert.equal(recovered.syncProgress.appliedRevision, before);
  assert.equal(beta.desktop.applyCount(), 1);
});

test('v2 undo of the first overwrite does not stage the restored local-only content', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'alpha/SKILL.md', 'remote item');
  writeFile(beta, 'beta/SKILL.md', 'local item');
  await seed(alpha);
  const current = (await alpha.store.readHead()).head.revision;
  const joined = await join(beta);
  assert.equal(joined.status, 'applied');
  assert.equal((await beta.engine.undo({ revision: joined.undoRevision })).status, 'undone');
  const tick = await beta.engine.automaticTick();
  assert.equal(tick.confirmation.requiredInput, 'confirmFirstPull');
  assert.equal((await alpha.store.readHead()).head.revision, current);
  assert.deepEqual(paths(beta.desktop.listItems()), ['beta/SKILL.md']);
});

test('v2 keeps the successful seed adoption when another device advances the head before read-back', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'alpha/SKILL.md', 'initial');
  const publish = alpha.store.publish;
  alpha.store.publish = async (input) => {
    const committed = await publish(input);
    assert.equal(committed.status, 'applied');
    assert.equal((await join(beta)).status, 'applied');
    writeFile(beta, 'beta/SKILL.md', 'subsequent edit');
    assert.equal((await beta.engine.syncNow()).status, 'applied');
    return committed;
  };
  const seeded = await alpha.engine.syncNow({ seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  assert.deepEqual(paths(alpha.desktop.listItems()), ['alpha/SKILL.md', 'beta/SKILL.md']);
});

test('v2 persists event observations in a file state store before any network access', async (t) => {
  const { device, server } = await setup(t, { disk: true });
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'shared/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  const winner = writeFile(beta, 'shared/SKILL.md', 'better edit time', { time: 7000 });
  server.requests.length = 0;
  assert.equal((await beta.engine.observeLocal()).status, 'observed');
  assert.deepEqual(server.requests, []);
  delete beta.editTimes[winner.key];
  writeFile(alpha, 'shared/SKILL.md', 'less recent', { time: 1000 });
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  const newStateStore = await createFileStateStore({ directory: beta.stateDirectory });
  assert.equal((await beta.build({ stateStore: newStateStore }).syncNow()).status, 'applied');
  assert.equal((await readRemote(beta)).document.items[0].value.contentDigest, winner.value.contentDigest);
});

test('v2 retries daily contention using the lock-mode content validator', async (t) => {
  const { device, server } = await setup(t, { lock: true });
  const alpha = await device('alpha');
  const beta = await device('beta');
  const gamma = await device('gamma', { mode: 'follow-server' });
  await seed(alpha);
  assert.equal((await join(beta)).status, 'noop');
  writeFile(alpha, 'alpha/SKILL.md', 'one edit');
  writeFile(beta, 'beta/SKILL.md', 'another edit');
  const publish = beta.store.publish;
  let raced = false;
  beta.store.publish = async (input) => {
    if (!raced) {
      raced = true;
      assert.equal((await alpha.engine.syncNow()).status, 'applied');
    }
    return publish(input);
  };
  const result = await beta.engine.syncNow();
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(beta.store.writeStrategy, 'lock');
  const expected = ['alpha/SKILL.md', 'beta/SKILL.md'];
  assert.deepEqual(paths((await readRemote(beta)).document.items), expected);
  const backupPath = alpha.store.paths.backup;
  const requests = server.requests.filter(({ path }) => path === backupPath);
  assert.ok(requests.some(({ method }) => method === 'LOCK'));
  assert.ok(requests.some(({ method, headers }) => method === 'PUT' && typeof headers.if === 'string'));
  assert.deepEqual(server.filePaths(), [backupPath]);
  server.requests.length = 0;
  assert.equal((await join(gamma)).status, 'applied');
  assert.deepEqual(paths(gamma.desktop.listItems()), expected);
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  assert.deepEqual(paths(alpha.desktop.listItems()), expected);
  assert.deepEqual(server.requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method)), []);
});

test('v2 online restore uses the separate restore undo receipt and performs no publication', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'alpha/SKILL.md', 'remote file');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  writeFile(beta, 'beta/SKILL.md', 'unpublished local edit');
  const preview = await beta.engine.preview();
  server.requests.length = 0;
  const restored = await beta.engine.restore({ expectedHeadGeneration: preview.observation.headGeneration,
    confirmationTag: preview.observation.confirmationTag });
  assert.equal(restored.status, 'applied', JSON.stringify(restored));
  assert.ok(restored.restoreRevision);
  assert.equal(restored.undoRevision, null);
  const status = await beta.engine.status();
  assert.notEqual(status.undoRevision, status.restoreRevision);
  assert.deepEqual(paths(beta.desktop.listItems()), ['alpha/SKILL.md']);
  assert.equal((await beta.engine.restoreUndo({ restoreRevision: restored.restoreRevision })).status, 'undone');
  assert.deepEqual(paths(beta.desktop.listItems()), ['alpha/SKILL.md', 'beta/SKILL.md']);
  assert.deepEqual(server.requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method)), []);
});

test('v2 preserves observed edit time while recovering a previously published remote-only intent', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'shared/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  const publish = beta.store.publish;
  beta.store.publish = async (input) => {
    assert.equal((await publish(input)).status, 'applied');
    throw Object.assign(new Error('lost publish reply'), { code: 'NETWORK' });
  };
  writeFile(beta, 'independent/SKILL.md', 'already published');
  assert.equal((await beta.engine.syncNow()).code, 'write-outcome-unknown');
  beta.store.publish = publish;
  const winner = writeFile(beta, 'shared/SKILL.md', 'most recent edit', { time: 7000 });
  assert.equal((await beta.engine.observeLocal()).status, 'observed');
  delete beta.editTimes[winner.key];
  for (const time of [1000, 2000, 3000, 4000]) {
    writeFile(alpha, 'shared/SKILL.md', `competing edit ${time}`, { time });
    await alpha.engine.observeLocal();
  }
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  const recovered = await beta.build().recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const { document } = await readRemote(beta);
  assert.equal(document.items.find((item) => item.key === winner.key).value.contentDigest, winner.value.contentDigest);
});

test('v2 publishes only metadata when two concurrent edits yield the same file', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'shared/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  writeFile(alpha, 'shared/SKILL.md', 'same edit', { time: 1000 });
  writeFile(beta, 'shared/SKILL.md', 'same edit', { time: 2000 });
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  const original = await readRemote(alpha);
  const outcome = await beta.engine.syncNow();
  assert.equal(outcome.status, 'applied', JSON.stringify(outcome));
  assert.deepEqual(outcome.changed, { local: 0, remote: 0 });
  const merged = await readRemote(beta);
  assert.notEqual(merged.head.revision, original.head.revision);
  assert.deepEqual(merged.document.items, original.document.items);
  assert.notDeepEqual(merged.document.snapshot.replica, original.document.snapshot.replica);
  assert.equal((await beta.engine.syncNow()).status, 'noop');
});

test('v2 deletion clears edits to an old skill generation on returning devices', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  const gamma = await device('gamma');
  const skill = writeFile(alpha, 'skill/SKILL.md', 'old generation');
  const script = writeFile(alpha, 'skill/script.sh', 'old script');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  assert.equal((await join(gamma)).status, 'applied');
  writeFile(beta, 'skill/script.sh', 'edited while disconnected');
  writeFile(beta, 'skill/extra.md', 'created while disconnected');
  alpha.desktop.removeItem(skill.key);
  alpha.desktop.removeItem(script.key);
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  assert.equal((await beta.engine.syncNow()).status, 'applied');
  assert.deepEqual(beta.desktop.listItems(), []);
  const replacement = writeFile(beta, 'skill/SKILL.md', 'new generation');
  assert.equal((await beta.engine.syncNow()).status, 'applied');
  gamma.desktop.removeItem(skill.key);
  gamma.desktop.removeItem(script.key);
  assert.equal((await gamma.engine.syncNow()).status, 'applied');
  assert.deepEqual(paths(gamma.desktop.listItems()), ['skill/SKILL.md']);
  assert.equal(gamma.desktop.listItems()[0].value.contentDigest, replacement.value.contentDigest);
  assert.deepEqual(paths((await readRemote(gamma)).document.items), ['skill/SKILL.md']);
});

test('v2 cannot adopt a v1 seal at the fixed v2 path', async (t) => {
  const { device, server } = await setup(t);
  const beta = await device('beta');
  const snapshot = await DOCUMENTS_PORT.encode({ items: [], source: { kind: 'dsh-desktop', dshVersion, os: 'test', profile: 'legacy' },
    readBlob: async () => undefined });
  const oldSeal = await SNAPSHOT_PORT.pack(snapshot, passphrase);
  server.seedFile(beta.store.paths.backup, oldSeal);
  const betaFile = writeFile(beta, 'local/SKILL.md', 'keep this file');
  const result = await beta.engine.syncNow({ confirmFirstPull: true });
  assert.equal(result.code, 'snapshot-format-unsupported', JSON.stringify(result));
  assert.deepEqual(beta.desktop.listItems(), [betaFile]);
  assert.deepEqual(server.read(beta.store.paths.backup), oldSeal);
});

test('v2 reports synced after recovering an exact Desktop completion proof', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta', {}, { status: true, committedProof: true });
  await seed(alpha);
  assert.equal((await join(beta)).status, 'noop');
  writeFile(alpha, 'arrived/SKILL.md', 'remote edit');
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  const target = (await alpha.store.readHead()).head.revision;
  let reveal = false;
  const desktop = { ...beta.desktop, async status() {
    const actual = await beta.desktop.status();
    return { ...actual, lastCommitted: reveal ? actual.lastCommitted : null };
  } };
  beta.desktop.failNextApply({ status: 'unknown', code: 'desktop-reply-lost', mutate: true });
  assert.equal((await beta.build({ desktop }).syncNow()).status, 'unknown');
  reveal = true;
  const recovered = await beta.build({ desktop }).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.deepEqual(recovered.syncProgress, { phase: 'synced', remoteRevision: target, appliedRevision: target });
});

function rowItem(id, name) {
  return settingItem(`plugin-row:${encodeURIComponent(id)}#${name}`, { name, disabled: true });
}

function fieldItem(id, name, field, value) {
  return settingItem(`plugin-config:${encodeURIComponent(id)}#${name}#${field}`, value);
}

async function publishReplica(device, items, blobs, omissions, categories) {
  const replica = captureReplica({ base: emptyReplica(), items, blobs, deviceId: 'device-publisher', categories });
  const entries = await DOCUMENTS_PORT.encode({ items, replica, categories, omissions,
    publication: { vaultId, deviceId: device.store.deviceId, parentRevision: null },
    source: { kind: 'dsh-desktop', dshVersion, os: 'test', profile: 'publisher' } });
  const published = await device.store.publish({ sealedBytes: await SNAPSHOT_PORT.pack(entries, passphrase), expectedEtag: null });
  assert.equal(published.status, 'applied', JSON.stringify(published));
  return published;
}

test('v2 protects local excluded row and field identities through the production Desktop capture path', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const hidden = rowItem('local-excluded-row', 'test-addon');
  const kept = rowItem('stable-row', 'test-addon');
  const privateField = fieldItem('stable-row', 'test-addon', 'localIdentityField', 'server retained');
  for (const item of [hidden, kept, privateField]) alpha.desktop.setItem(item);
  await seed(alpha);
  alpha.desktop.removeItem(hidden.key);
  alpha.desktop.removeItem(privateField.key);
  const { item, blob } = fileItem('skill', 'agents-home', 'local/SKILL.md', 'new unrelated edit');
  let captured;
  const desktop = buildDesktopPort({
    profileDir: '/isolated/v2-engine-fixture', dshVersion,
    captureSnapshot: async () => {
      const current = alpha.desktop.capture();
      captured = {
        ...current.source,
        schema: SNAPSHOT_SCHEMA,
        source: current.source,
        items: [kept, item],
        blobs: new Map([[item.value.contentDigest, blob]]),
        omissions: [
          { category: 'plugin', subject: 'none', scope: 'test-addon', path: 'local-excluded-row', reason: 'row-excluded' },
          { category: 'plugin', subject: 'none', scope: 'test-addon', path: 'localIdentityField', reason: 'secret-field' },
        ],
      };
      return captured;
    },
    projectSnapshot: async () => ({ plugins: { actions: [] }, configs: { refused: [] }, files: { writes: [], omissions: [] } }),
    transaction: { async apply() { throw new Error('capture-only fixture does not write the Profile'); } },
  });
  const restarted = alpha.build({ desktop });
  const observed = await restarted.observeLocal();
  assert.equal(observed.status, 'observed', JSON.stringify(observed));
  assert.equal(captured.omissions.length, 2);
  const state = await alpha.stateStore.read();
  assert.equal(state.replicaSync.pending.plugin, undefined, 'private omissions must not be captured as plugin deletions');
  assert.ok(state.replicaSync.pending.skill, 'the unrelated observable edit remains queued');
});

test('v2 publishes safe local coverage omissions and strips private exclusion metadata', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const marker = { category: 'skill', scope: 'agents-home', path: 'missing/SKILL.md', reason: 'marker-unreadable' };
  const rowId = 'opaque-local-only-id';
  const fields = 'opaqueLocalField';
  alpha.desktop.setOmissions([marker,
    { category: 'plugin', subject: 'none', scope: 'test-addon', path: rowId, reason: 'row-excluded' },
    { category: 'plugin', subject: 'none', scope: 'test-addon', path: fields, reason: 'secret-field' },
  ]);
  writeFile(alpha, 'visible/SKILL.md', 'visible');
  await seed(alpha);
  const { document } = await readRemote(alpha);
  assert.deepEqual(document.snapshot.omissions, [marker]);
  const bytes = await alpha.store.readRevision((await alpha.store.readHead()).head.revision);
  const entries = await SNAPSHOT_PORT.unpack(bytes.bytes, passphrase);
  for (const { data } of entries) {
    const text = Buffer.from(data).toString('utf8');
    for (const secret of [rowId, fields, 'test-addon']) assert.equal(text.includes(secret), false);
  }
});

test('v2 remote unreadable marker protects its skill tree and allows the unrelated instruction category', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta', { categories: ['instruction', 'skill'] });
  const remote = fileItem('instruction', 'agents-home', 'AGENTS.md', 'remote instructions');
  const marker = fileItem('skill', 'agents-home', 'held/SKILL.md', 'retained marker');
  await publishReplica(alpha, [remote.item, marker.item],
    new Map([[remote.item.value.contentDigest, remote.blob], [marker.item.value.contentDigest, marker.blob]]),
    [{ category: 'skill', scope: 'agents-home', path: 'held/SKILL.md', reason: 'marker-unreadable' }], ['instruction', 'skill']);
  beta.desktop.setItem(marker.item, marker.blob);
  const child = writeFile(beta, 'held/child.js', 'preserve contents');
  const preview = await beta.engine.preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.deepEqual(preview.plan.categories, ['instruction']);
  assert.deepEqual(preview.plan.omittedCategories, ['skill']);
  const outcome = await beta.engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(outcome.status, 'applied', JSON.stringify(outcome));
  assert.ok(beta.desktop.listItems().some((row) => row.key === child.key));
  assert.deepEqual(paths(beta.desktop.listItems()), ['AGENTS.md', 'held/SKILL.md', 'held/child.js']);
  assert.notEqual(outcome.syncProgress.phase, 'synced');
  assert.equal(outcome.syncProgress.appliedRevision, null);
});

test('v2 recovery merges an edit made after its exact remote-only commit lost the response', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  writeFile(alpha, 'initial/SKILL.md', 'initial');
  await seed(alpha);
  const publish = alpha.store.publish;
  alpha.store.publish = async (input) => {
    assert.equal((await publish(input)).status, 'applied');
    throw Object.assign(new Error('reply lost'), { code: 'NETWORK' });
  };
  writeFile(alpha, 'published/SKILL.md', 'confirmed on server');
  assert.equal((await alpha.engine.syncNow()).code, 'write-outcome-unknown');
  alpha.store.publish = publish;
  writeFile(alpha, 'later/SKILL.md', 'after dispatch');
  const restarted = alpha.build();
  const result = await restarted.recover();
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(paths((await readRemote(alpha)).document.items), ['initial/SKILL.md', 'later/SKILL.md', 'published/SKILL.md']);
  assert.equal(alpha.desktop.applyCount(), 0);
});

test('v2 exposes an unadopted selection and expressly initializes an uncovered category once', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha', { categories: ['skill'] });
  const beta = await device('beta', { categories: ['skill'] });
  writeFile(alpha, 'initial/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  const initial = (await readRemote(alpha)).head.revision;
  await alpha.engine.configure({ categories: ['instruction'] });
  writeFile(alpha, 'AGENTS.md', 'local instruction selected later', { category: 'instruction' });
  const status = await alpha.engine.status();
  assert.equal(status.syncProgress.appliedRevision, null);
  assert.notEqual(status.syncProgress.phase, 'synced');
  const automatic = await alpha.engine.automaticTick();
  assert.equal(automatic.confirmation?.requiredInput, 'seed', JSON.stringify(automatic));
  assert.equal((await readRemote(alpha)).head.revision, initial);
  const preview = await alpha.engine.preview();
  assert.equal(preview.confirmation?.kind, 'category-initialize', JSON.stringify(preview));
  const seeded = await alpha.engine.apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const current = await readRemote(alpha);
  assert.deepEqual(current.document.snapshot.categories, ['instruction', 'skill']);
  assert.deepEqual(paths(current.document.items), ['AGENTS.md', 'initial/SKILL.md']);
  assert.equal((await alpha.engine.syncNow()).status, 'noop');
  assert.equal((await readRemote(alpha)).head.revision, current.head.revision);
  const betaBefore = writeFile(beta, 'AGENTS.md', 'local-only beta instructions', { category: 'instruction' });
  await beta.engine.configure({ categories: ['instruction'] });
  assert.equal((await join(beta)).status, 'applied');
  assert.notEqual(beta.desktop.listItems().find((row) => row.key === betaBefore.key).value.contentDigest, betaBefore.value.contentDigest);
  assert.equal((await readRemote(alpha)).head.revision, current.head.revision);
});

test('v2 only replaces coverage omissions in the publishing selection', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta', { categories: ['instruction'] });
  const remoteOmission = { category: 'skill', scope: 'agents-home', path: 'unreadable/SKILL.md', reason: 'marker-unreadable' };
  await publishReplica(alpha, [], new Map(), [remoteOmission], ['instruction', 'skill']);
  assert.equal((await join(beta)).status, 'noop');
  writeFile(beta, 'AGENTS.md', 'new instruction', { category: 'instruction' });
  const localOmission = { category: 'instruction', scope: 'dsh-home', path: 'AGENTS.md', reason: 'unreadable' };
  const localDisabledOmission = { category: 'skill', scope: 'agents-home', path: 'wrong/SKILL.md', reason: 'marker-unreadable' };
  beta.desktop.setOmissions([localOmission, localDisabledOmission]);
  assert.equal((await beta.engine.syncNow()).status, 'applied');
  const { document } = await readRemote(beta);
  assert.ok(document.snapshot.omissions.some((entry) => entry.path === localOmission.path && entry.scope === localOmission.scope));
  assert.ok(document.snapshot.omissions.some((entry) => entry.path === remoteOmission.path));
  assert.equal(document.snapshot.omissions.some((entry) => entry.path === localDisabledOmission.path), false);
});

test('v2 local unreadable marker does not enqueue deletions for the captured skill tree', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  writeFile(alpha, 'held/SKILL.md', 'retained marker');
  const child = writeFile(alpha, 'held/child.js', 'temporarily unreadable child');
  await seed(alpha);
  alpha.desktop.removeItem(child.key);
  alpha.desktop.setOmissions([{ category: 'skill', scope: 'agents-home', path: 'held/SKILL.md', reason: 'marker-unreadable' }]);
  const observed = await alpha.engine.observeLocal();
  assert.equal(observed.status, 'observed');
  assert.equal((await alpha.stateStore.read()).replicaSync.pending.skill, undefined);
  const { head, document } = await readRemote(alpha);
  assert.ok(document.items.some((item) => item.key === child.key));
  await alpha.engine.syncNow();
  assert.equal((await alpha.store.readHead()).head.revision, head.revision);
});

test('v2 local capture keeps a precise private exclusion while recording a different field deletion', async (t) => {
  const { device } = await setup(t);
  const alpha = await device('alpha');
  const row = rowItem('one', 'test-addon');
  const protectedValue = fieldItem('one', 'test-addon', 'localPrivateField', 'retain');
  const removed = fieldItem('one', 'test-addon', 'portableOtherField', 'delete');
  for (const item of [row, protectedValue, removed]) alpha.desktop.setItem(item);
  await seed(alpha);
  alpha.desktop.removeItem(protectedValue.key);
  alpha.desktop.removeItem(removed.key);
  const publicExclusion = { category: 'plugin', subject: 'none', reason: 'protected-field' };
  const desktop = { ...alpha.desktop, capture() {
    return { ...alpha.desktop.capture(), omissions: [publicExclusion], replicaOmissions: [
      { ...publicExclusion, scope: 'test-addon', path: 'localPrivateField' },
    ] };
  } };
  assert.equal((await alpha.build({ desktop }).observeLocal()).status, 'observed');
  const pending = (await alpha.stateStore.read()).replicaSync.pending.plugin;
  assert.equal(pending.generations.find((generation) => generation.key === protectedValue.key).deletes.length, 0);
  assert.equal(pending.generations.find((generation) => generation.key === removed.key).deletes.length, 1);
});

test('v2 uses the original seed approval and sealed candidate after losing its first write receipt', async (t) => {
  const { device, server } = await setup(t, { disk: true });
  const alpha = await device('alpha');
  const beta = await device('beta');
  const initial = writeFile(alpha, 'winner/SKILL.md', 'original seed content');
  writeFile(beta, 'loser/SKILL.md', 'local copy');
  const publish = alpha.store.publish;
  alpha.store.publish = async (input) => {
    assert.equal((await publish(input)).status, 'applied');
    throw Object.assign(new Error('seed receipt lost'), { code: 'NETWORK' });
  };
  assert.equal((await alpha.engine.syncNow({ seed: true })).code, 'write-outcome-unknown');
  alpha.store.publish = publish;
  const stateStore = await createFileStateStore({ directory: alpha.stateDirectory });
  const { operation } = await stateStore.read();
  const expected = (await readRemote(alpha)).head.revision;
  assert.equal(operation.target.revisionId, expected);
  assert.equal(createHash('sha256').update(Buffer.from(operation.target.seal, 'base64')).digest('hex'), expected);
  server.requests.length = 0;
  assert.equal((await alpha.build({ stateStore }).recover()).status, 'applied');
  assert.equal((await join(beta)).status, 'applied');
  assert.deepEqual(beta.desktop.listItems(), [initial]);
  assert.deepEqual(server.filePaths(), [alpha.store.paths.backup]);
  assert.deepEqual(server.requests.filter(({ method }) => ['PUT', 'DELETE', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method)), []);
});

test('v2 does not recreate a missing file after an unacknowledged seed', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  writeFile(alpha, 'seed/SKILL.md', 'possible earlier publication');
  const publish = alpha.store.publish;
  alpha.store.publish = async () => { throw Object.assign(new Error('outcome unknown'), { code: 'NETWORK' }); };
  assert.equal((await alpha.engine.syncNow({ seed: true })).code, 'write-outcome-unknown');
  alpha.store.publish = publish;
  assert.equal((await alpha.build().recover()).code, 'remote-snapshot-missing');
  assert.equal((await alpha.engine.syncNow({ seed: true })).code, 'operation-pending');
  assert.deepEqual(server.filePaths(), []);
});

test('v2 metadata receipt recovery preserves a pre-recovery Y edit on its original observed branch', async (t) => {
  const { device, server } = await setup(t, { disk: true });
  const alpha = await device('alpha');
  const beta = await device('beta');
  const gamma = await device('gamma');
  writeFile(alpha, 'x/SKILL.md', 'x0');
  const y0 = writeFile(alpha, 'y/SKILL.md', 'y0');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  assert.equal((await join(gamma)).status, 'applied');
  writeFile(beta, 'x/SKILL.md', 'x1', { time: 9000 });
  writeFile(beta, 'y/SKILL.md', 'temporary y', { time: 9500 });
  assert.equal((await beta.engine.observeLocal()).status, 'observed');
  writeFile(beta, 'y/SKILL.md', 'y0', { time: 10_000 });
  assert.equal((await beta.engine.syncNow()).status, 'applied');
  writeFile(alpha, 'x/SKILL.md', 'x1', { time: 1000 });
  const publish = alpha.store.publish;
  alpha.store.publish = async (input) => {
    assert.equal((await publish(input)).status, 'applied');
    throw Object.assign(new Error('metadata receipt lost'), { code: 'NETWORK' });
  };
  const lost = await alpha.engine.syncNow();
  assert.equal(lost.code, 'write-outcome-unknown', JSON.stringify(lost));
  assert.equal(alpha.desktop.applyCount(), 0);
  const lostRevision = (await alpha.stateStore.read()).operation.target.revisionId;
  alpha.store.publish = publish;
  const edit = writeFile(alpha, 'y/SKILL.md', 'lower-priority y', { time: 1500 });
  assert.equal((await alpha.engine.observeLocal()).status, 'observed');
  const pending = (await alpha.stateStore.read()).replicaSync.pending.skill;
  const original = pending.generations.find(({ key }) => key === edit.key.toLowerCase()).writes.find(({ item }) =>
    item?.value.contentDigest === edit.value.contentDigest);
  assert.equal(original.editTime, 1500);
  delete alpha.editTimes[edit.key];
  assert.ok(['noop', 'applied'].includes((await gamma.engine.syncNow()).status));
  writeFile(gamma, 'third/SKILL.md', 'third device edits independently');
  assert.equal((await gamma.engine.syncNow()).status, 'applied');
  writeFile(gamma, 'third-again/SKILL.md', 'third device advances beyond the direct parent');
  assert.equal((await gamma.engine.syncNow()).status, 'applied');
  assert.notEqual((await readRemote(gamma)).head.parent, lostRevision);
  alpha.store.readRevision = async () => assert.fail('single-file recovery should use current bytes and its local record');
  const stateStore = await createFileStateStore({ directory: alpha.stateDirectory });
  const recovered = await alpha.build({ stateStore }).recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const { document } = await readRemote(alpha);
  assert.equal(document.items.find(({ key }) => key === y0.key).value.contentDigest, y0.value.contentDigest);
  const concurrency = document.snapshot.replica.generations.find(({ key }) => key === edit.key.toLowerCase()).writes;
  assert.deepEqual(concurrency.find(({ item }) => item?.value.contentDigest === edit.value.contentDigest), original);
  assert.deepEqual(server.filePaths(), [alpha.store.paths.backup]);
});

test('v2 single-file publication authenticates its previous file hash and avoids remote sidecars', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  writeFile(alpha, 'initial/SKILL.md', 'first');
  await seed(alpha);
  const first = await readRemote(alpha);
  assert.equal(alpha.store.singleFile, true);
  assert.deepEqual(first.document.snapshot.publication, { vaultId, deviceId: 'device-alpha', parentRevision: null });
  assert.equal(first.head.generation, first.head.revision);
  assert.equal(first.head.revision, createHash('sha256').update(first.bytes).digest('hex'));
  writeFile(alpha, 'second/SKILL.md', 'second');
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  const latest = await readRemote(alpha);
  assert.equal(latest.document.snapshot.publication.parentRevision, first.head.revision);
  assert.equal(latest.head.generation, latest.head.revision);
  await assert.rejects(alpha.store.readRevision(first.head.revision), { code: 'REVISION_NOT_FOUND' });
  assert.deepEqual(server.filePaths(), [alpha.store.paths.backup]);
  const writes = server.requests.filter(({ method, path }) => method === 'PUT' && path === alpha.store.paths.backup);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].headers['if-none-match'], '*');
  assert.match(writes[1].headers['if-match'], /^".+"$/u);
  const putCount = server.requests.filter(({ method }) => method === 'PUT').length;
  assert.equal((await alpha.engine.syncNow()).status, 'noop');
  assert.equal(server.requests.filter(({ method }) => method === 'PUT').length, putCount);
});

test('v2 single-file repair re-seals a locally verified archive against the damaged file hash', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  writeFile(alpha, 'initial/SKILL.md', 'verified content');
  await seed(alpha);
  const path = alpha.store.paths.backup;
  const corrupted = Buffer.from('isolated intentionally damaged archive');
  server.seedFile(path, corrupted);
  const failed = await alpha.engine.syncNow({ seed: true });
  assert.equal(failed.status, 'blocked');
  assert.deepEqual(server.read(path), corrupted);
  const { remote } = await alpha.engine.status();
  assert.ok(remote.invalid?.confirmationTag);
  const approval = { expectedHeadGeneration: remote.headGeneration, confirmationTag: remote.invalid.confirmationTag };
  const wrongPassphrase = alpha.build({ passphraseProvider: async () => 'different isolated fixture passphrase' });
  assert.equal((await wrongPassphrase.status()).remote.invalid?.confirmationTag, null);
  assert.equal((await wrongPassphrase.repairRemote(approval)).code, 'no-valid-revision');
  const repair = alpha.store.repairHead;
  const altered = Buffer.from('different damaged representation');
  alpha.store.repairHead = async (options) => {
    server.seedFile(path, altered);
    return repair(options);
  };
  assert.equal((await alpha.engine.repairRemote(approval)).status, 'stale-preview');
  assert.deepEqual(server.read(path), altered);
  alpha.store.repairHead = repair;
  server.seedFile(path, corrupted);
  const confirmed = (await alpha.engine.status()).remote;
  const repairEngine = alpha.build({ desktop: { ...alpha.desktop, capture() { assert.fail('repair must use the retained seal'); } } });
  const result = await repairEngine.repairRemote({ expectedHeadGeneration: confirmed.headGeneration, confirmationTag: confirmed.invalid.confirmationTag });
  assert.equal(result.status, 'repaired', JSON.stringify(result));
  const current = await readRemote(alpha);
  assert.equal(current.document.snapshot.publication.parentRevision, createHash('sha256').update(corrupted).digest('hex'));
  assert.deepEqual(paths(current.document.items), ['initial/SKILL.md']);
  assert.deepEqual(server.filePaths(), [path]);
});

test('v2 single-file repair requires confirmation after losing a previously adopted file', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  writeFile(alpha, 'verified/SKILL.md', 'archive copy');
  await seed(alpha);
  const path = alpha.store.paths.backup;
  server.files.delete(path);
  writeFile(alpha, 'not-yet-published/SKILL.md', 'local edit should not enter repair');
  const blocked = await alpha.engine.syncNow({ seed: true });
  assert.equal(blocked.code, 'remote-snapshot-missing', JSON.stringify(blocked));
  assert.equal(server.read(path), null);
  const { remote } = await alpha.engine.status();
  assert.equal(remote.invalid?.reason, 'missing-head');
  const result = await alpha.engine.repairRemote({ expectedHeadGeneration: remote.headGeneration, confirmationTag: remote.invalid.confirmationTag });
  assert.equal(result.status, 'repaired', JSON.stringify(result));
  const current = await readRemote(alpha);
  assert.equal(current.document.snapshot.publication.parentRevision, null);
  assert.deepEqual(paths(current.document.items), ['verified/SKILL.md']);
  assert.deepEqual(paths(alpha.desktop.listItems()), ['not-yet-published/SKILL.md', 'verified/SKILL.md']);
});

test('v2 explicit repair can use the verified archive waiting on a rejected local install', async (t) => {
  const { device, server } = await setup(t);
  const alpha = await device('alpha');
  const beta = await device('beta');
  writeFile(alpha, 'initial/SKILL.md', 'initial');
  await seed(alpha);
  assert.equal((await join(beta)).status, 'applied');
  writeFile(alpha, 'latest/SKILL.md', 'latest authenticated archive');
  assert.equal((await alpha.engine.syncNow()).status, 'applied');
  beta.desktop.failNextApply({ status: 'rejected', code: 'plugin-install-failed' });
  assert.equal((await beta.engine.syncNow()).syncProgress.phase, 'install-failed');
  server.files.delete(beta.store.paths.backup);
  const { remote } = await beta.engine.status();
  const repair = await beta.engine.repairRemote({ expectedHeadGeneration: remote.headGeneration,
    confirmationTag: remote.invalid.confirmationTag });
  assert.equal(repair.status, 'repaired', JSON.stringify(repair));
  assert.deepEqual(paths((await readRemote(beta)).document.items), ['initial/SKILL.md', 'latest/SKILL.md']);
  assert.deepEqual(paths(beta.desktop.listItems()), ['initial/SKILL.md']);
  assert.deepEqual(server.filePaths(), [beta.store.paths.backup]);
});
