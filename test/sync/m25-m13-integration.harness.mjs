import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { fileItem, pluginItem } from './helpers/items.mjs';
import { DEVICE_A as A, DEVICE_B as B, setupWorld, SYNC_MODULES } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const portable = '@deepseek-ai/dsh-skill-filesystem';
const rowId = 'portable-skill-row';

async function fixtureWithRow(t, options = {}) {
  const captureSnapshot = snapshot.captureSnapshot;
  const fixture = await makeFixture({
    packages: { [portable]: { name: portable, version, bundle: true } },
    patch: `- id: ${rowId}\n  name: "${portable}"\n  config:\n    watch: true\n${options.disabled === true ? '  disabled: true\n' : ''}`,
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const host = makeLiveHost(fixture);
  // The running Host knows the row, so M5 can apply a row enablement.
  host.entries.push({ options: { id: rowId, name: portable, config: { watch: options.localWatch ?? true } }, entryId: `entry:${rowId}`, fiber: {} });
  if (options.disabled === true) {
    host.state.disabledRows.set(rowId, true);
    host.entries[host.entries.length - 1].options.disabled = true;
  }
  // The fixture Host reads the row enablement from the static patch file, so
  // the runtime inventory reports the state the Host really holds.
  const rawInventory = host.inventory.bind(host);
  host.inventory = async () => {
    const inventory = await rawInventory();
    inventory.rows = inventory.rows.map((row) => ({
      ...row,
      disabled: host.state.disabledRows.has(row.id) ? host.state.disabledRows.get(row.id) : row.disabled,
    }));
    return inventory;
  };
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const captureFor = (activeHost) => async () => {
    const inventory = await activeHost.inventory();
    // The runtime enablement is what the Host really holds, so the capture
    // reports it instead of the static patch file.
    const rows = inventory.rows.filter((entry) => entry.id === rowId).map((entry) => ({
      ...entry,
      managed: true,
      disabled: activeHost.state?.disabledRows?.get(rowId) === true,
    }));
    const plugins = inventory.plugins.filter((entry) => entry.slot === portable).map((entry) => ({ ...entry, ...(rows.length ? { patchId: rowId } : {}) }));
    return captureSnapshot({
      profileDir: fixture.profileDir,
      dshHome: roots['dsh-home'],
      agentsHome: roots['agents-home'],
      dshVersion: version,
      inventory: { ...inventory, plugins, rows, bundleOrder: [], rowOrder: [] },
      pluginConfigs: activeHost.entries.filter((entry) => entry.options.id === rowId).map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })),
    });
  };
  const targetFor = (activeHost) => async () => ({ roots, installed: (await activeHost.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] });
  const transaction = await createTransaction(fixture, { host });
  const portFor = (tx, activeHost = host) => buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: captureFor(activeHost),
    projectSnapshot: snapshot.projectSnapshot,
    transaction: tx,
    target: targetFor(activeHost),
  });
  return { fixture, host, transaction, port: portFor(transaction), portFor, roots };
}



/**
 * The real M4 → M6 → Desktop matrix.
 *
 * Every case pins one rule: an ordinary commit settles exactly when the
 * Desktop can correlate it with this call — through the writer's own
 * transaction id, or through a correlated ordinary proof — and stays pending
 * otherwise. Which of the two happens is decided by the pinned Desktop, and
 * the observed outcome is printed so the two pins can be compared.
 *
 * Pinned Desktop and what it can currently prove:
 *
 * - M5 `9b9af955` (the shipped pin) reports no `lastCommitted.proof` at
 *   all, so no ordinary scenario can be correlated and every ordinary
 *   completion stays pending.
 * - M13 candidate `f9dbfca` reports `proof: { verificationState: 'unverified' }`
 *   for every ordinary scenario below — the file-only live commit, the
 *   registry row enablement and the removal-shaped commits. Under that
 *   candidate the ordinary scenarios therefore cannot be collected either;
 *   the pending outcome is a property of the pinned Desktop, never an
 *   accepted result.
 *
 * The scenarios that are expected to succeed regardless of the pin are kept
 * as such: the offline guarded activation settles through the journal
 * identity, and the independent-attempt and stale-raw cases must never be
 * claimed.
 */

async function fixture(t, online = true) {
  const files = await makeFixture();
  t.after(() => rm(files.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(files.dshHome), 'agents-home': await realpath(files.agentsHome) };
  const profileFile = join(roots['agents-home'], 'AGENTS.md');
  await writeFile(profileFile, 'original\n');
  let transactionCount = 0;
  const transaction = await createTransaction(files, {
    host: online ? makeLiveHost(files) : undefined,
    newId: () => `tx-r25-${++transactionCount}`,
  });
  const port = buildDesktopPort({
    profileDir: files.profileDir, dshVersion: version, transaction, projectSnapshot: snapshot.projectSnapshot,
    captureSnapshot: () => snapshot.captureSnapshot({
      profileDir: files.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'],
      inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [],
    }),
    target: { roots, installed: [], localMappings: [], rows: [] },
  });
  return { port, profileFile, transaction, files, roots };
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
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  return coordinator.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

/** Whether the pinned Desktop can correlate an ordinary commit with a call. */
async function correlatedProofAvailable(transaction) {
  const status = await transaction.status();
  const proof = status.lastCommitted?.proof ?? null;
  return Boolean(proof && proof.verificationState === 'verified');
}

function report(label, value) {
  process.stderr.write(`MATRIX ${label} ${JSON.stringify(value)}\n`);
}

test('a real ordinary live commit with a lost reply settles only through a correlated proof', async (t) => {
  const { port, profileFile, transaction } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  const lossy = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return { status: 'unknown', code: 'write-outcome-unknown' };
    },
  };
  const coordinator = engine(world, lossy);
  const applied = await pull(coordinator);
  const correlatable = await correlatedProofAvailable(transaction);
  const state = await world.stateOf(B);
  report('lost-reply-live', {
    correlatableProof: correlatable,
    result: applied.status,
    code: applied.code ?? null,
    base: state.baseRevisionId,
    pending: state.operation?.phase ?? null,
  });
  if (correlatable) {
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal(state.operation, null);
    assert.equal(state.baseRevisionId, head.revision);
  } else {
    assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
    assert.ok(state.operation, 'without a correlated proof the operation stays pending');
    assert.equal(state.baseRevisionId, null);
  }
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
});

test('a rebuilt coordinator settles the same lost commit from the proof alone', async (t) => {
  const { port, profileFile, transaction } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  const lossy = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return { status: 'unknown', code: 'write-outcome-unknown' };
    },
  };
  const first = engine(world, lossy);
  const applied = await pull(first);
  const correlatable = await correlatedProofAvailable(transaction);
  if (!correlatable) {
    report('rebuilt-coordinator', { correlatableProof: false, result: applied.status, code: applied.code ?? null });
    assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
    return;
  }
  report('rebuilt-coordinator', { correlatableProof: true, result: applied.status, code: applied.code ?? null });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  // A fresh coordinator over the same durable state must reach the same
  // conclusion without any further write.
  const rebuilt = engine(world, lossy);
  const recovered = await rebuilt.recover();
  assert.equal(recovered.code, 'nothing-to-recover', JSON.stringify(recovered));
  const state = await world.stateOf(B);
  assert.equal(state.operation, null);
  assert.equal(state.baseRevisionId, head.revision);
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
});

test('a real offline guarded activation settles and hands the undo back', async (t) => {
  const { port, profileFile, transaction, files } = await fixture(t, false);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  let statusReads = 0;
  let failStatus = false;
  const lossy = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      assert.equal(result.status, 'restart-pending', JSON.stringify(result));
      failStatus = true;
      return { status: 'unknown' };
    },
    async status() {
      if (failStatus && ++statusReads > 1) throw new Error('temporary status failure');
      return port.status();
    },
  };
  const coordinator = engine(world, lossy);
  const applied = await pull(coordinator);
  assert.ok(['pending', 'unknown'].includes(applied.status), JSON.stringify(applied));
  const state = await world.stateOf(B);
  assert.ok(state.operation, 'the parked write keeps the operation');
  assert.equal(state.baseRevisionId, null);
  assert.equal(state.undo, null);

  failStatus = false;
  const provider = async () => ({ pid: process.pid, profileDir: files.profileDir, bootId: 'r25-running-host', inventory: await files.inventory() });
  const recovered = await engine(world, lossy).recover({ runningHostProvider: provider });
  report('offline-guarded-activation', {
    result: recovered.status,
    code: recovered.code ?? null,
    base: (await world.stateOf(B)).baseRevisionId,
    undo: Boolean((await world.stateOf(B)).undo),
  });
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  const after = await world.stateOf(B);
  assert.equal(after.operation, null);
  assert.equal(after.baseRevisionId, head.revision);
  assert.ok(after.undo !== null, 'the settled write exposes its undo');
  assert.equal((await transaction.status()).transaction, null, 'the Desktop journal is settled');
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
});

test('the undo and the next sync work after a settled ordinary commit', async (t) => {
  const { port, profileFile, transaction } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  const head = await publishFile(world, 'approved pull\n');
  const lossy = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      if (result.status === 'committed') return { status: 'unknown', code: 'write-outcome-unknown' };
      return result;
    },
  };
  const coordinator = engine(world, lossy);
  const applied = await pull(coordinator);
  const correlatable = await correlatedProofAvailable(transaction);
  if (!correlatable) {
    report('undo-and-next-sync', { correlatableProof: false, result: applied.status, code: applied.code ?? null });
    assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
    return;
  }
  report('undo-and-next-sync', { correlatableProof: true, result: applied.status, code: applied.code ?? null });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const settled = await world.stateOf(B);
  assert.ok(settled.undo !== null);

  // The undo runs against the same Desktop.
  const undone = await engine(world, port).undo({ revision: settled.undo.revision });
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  assert.equal(await readFile(profileFile, 'utf8'), 'original\n');
  assert.equal((await world.stateOf(B)).undo, null);
  assert.equal((await world.stateOf(B)).baseRevisionId, head.revision, 'the undo keeps the common base');

  // And the next real sync still applies.
  const nextHead = await publishFile(world, 'next server change\n');
  const next = await pull(engine(world, port));
  assert.equal(next.status, 'applied', JSON.stringify(next));
  assert.equal(await readFile(profileFile, 'utf8'), 'next server change\n');
  assert.equal((await world.stateOf(B)).baseRevisionId, nextHead.revision);
  assert.equal((await world.stateOf(B)).operation, null);
});

test('an independent local attempt is never claimed by the coordinator', async (t) => {
  const { port, profileFile, transaction } = await fixture(t, false);
  const world = await setupWorld(t, { desktopB: port });
  await publishFile(world, 'approved pull\n');
  let capturedRequest = null;
  const lossy = {
    ...port,
    async apply(request) {
      capturedRequest = request;
      return { status: 'unknown', code: 'offline-before-writer' };
    },
  };
  const coordinator = engine(world, lossy);
  const applied = await pull(coordinator);
  assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
  const before = await world.stateOf(B);
  assert.ok(before.operation, 'the coordinator keeps its operation');

  // An independent call that carries a different wire identity.
  const independent = await port.apply({ ...capturedRequest, planRevision: 'independent-approved-plan' });
  assert.equal(independent.status, 'restart-pending', JSON.stringify(independent));
  const journal = (await transaction.status()).transaction;
  assert.equal(journal.planRevision, 'independent-approved-plan');

  const recovered = await engine(world, port).recover();
  const after = await world.stateOf(B);
  report('independent-attempt', {
    result: recovered.status,
    code: recovered.code ?? null,
    base: after.baseRevisionId,
    undo: Boolean(after.undo),
    journalParked: (await transaction.status()).transaction?.id ?? null,
  });
  assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(after.baseRevisionId, before.baseRevisionId, 'an independent attempt must not advance the base');
  assert.equal(after.undo, before.undo, 'an independent attempt must not expose an undo');
  assert.equal((await transaction.status()).transaction?.id, journal.id, 'the independent journal stays parked');
  // The bytes on disk belong to the independent attempt; what matters is that
  // the coordinator claims neither the effect nor an undo for it.
  assert.equal(await readFile(profileFile, 'utf8'), 'approved pull\n');
});

test('an unreadable or stale current raw image keeps the operation pending', async (t) => {
  const { port, profileFile, transaction, files } = await fixture(t);
  const world = await setupWorld(t, { desktopB: port });
  await publishFile(world, 'approved pull\n');
  // The reply and the status are both lost at call time, so the operation
  // stays pending and the settlement is left to the recovery.
  let statusUnreadable = true;
  const lossy = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return { status: 'unknown', code: 'write-outcome-unknown' };
    },
    async status() {
      if (statusUnreadable) throw new Error('temporary status failure');
      return port.status();
    },
  };
  const applied = await pull(engine(world, lossy));
  assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
  assert.ok((await world.stateOf(B)).operation, 'an unreadable status keeps the operation pending');

  // A later local edit makes the proof's after-image stale.
  const patchPath = join(files.profileDir, 'cordis.patch.yml');
  const patch = await readFile(patchPath, 'utf8');
  await writeFile(patchPath, `${patch}# later local edit\n`);
  statusUnreadable = false;
  const correlatable = await correlatedProofAvailable(transaction);
  report('stale-raw', { correlatableProof: correlatable, result: applied.status, code: applied.code ?? null });
  const recovered = await engine(world, port).recover();
  report('stale-raw-recovery', { result: recovered.status, code: recovered.code ?? null });
  if (correlatable) {
    // The real control image changed, so the proof's raw after-image no
    // longer describes the current state.
    assert.equal(recovered.code, 'desktop-after-image-unverified', JSON.stringify(recovered));
    assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
    assert.ok((await world.stateOf(B)).operation, 'a stale current image keeps the operation pending');
    assert.equal((await world.stateOf(B)).baseRevisionId, null, 'a stale current image must not advance the base');
    assert.equal((await world.stateOf(B)).undo, null, 'a stale current image must not expose an undo');
  } else {
    assert.notEqual(recovered.status, 'applied', JSON.stringify(recovered));
  }
  void profileFile;
});

/**
 * The exact registry case: the running Host really holds the row enablement,
 * the approved plan changes it, and the reply is lost. The enablement order
 * must survive, and the next sync must still apply.
 */
test('a real registry row enablement with a lost reply keeps the enablement order', async (t) => {
  const { fixture, host, transaction, port } = await fixtureWithRow(t, { disabled: true });
  const world = await setupWorld(t, { desktopB: port });
  const local = await port.capture();
  // The server enables the row; this device still holds it disabled, so the
  // approved local effect is the enablement.
  const { itemFingerprint } = await import('../../src/snapshot/index.mjs');
  const items = local.items.map((entry) => {
    if (entry.key !== `plugin-row:${rowId}#${portable}`) return entry;
    const value = { ...entry.value, disabled: false };
    return { ...entry, value, fingerprint: itemFingerprint('setting', value) };
  });
  await world.publishDirect({ items, blobs: new Map(local.blobs ?? []) });

  const lossy = {
    ...port,
    async apply(request) {
      const result = await port.apply(request);
      if (result.status === 'committed') return { status: 'unknown', code: 'write-outcome-unknown' };
      return result;
    },
  };
  const applied = await pull(engine(world, lossy));
  const correlatable = await correlatedProofAvailable(transaction);
  const state = await world.stateOf(B);
  report('registry-row-enablement', {
    correlatableProof: correlatable,
    result: applied.status,
    code: applied.code ?? null,
    base: state.baseRevisionId,
    pending: state.operation?.phase ?? null,
  });
  if (correlatable) {
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal(state.operation, null);
  } else {
    assert.notEqual(applied.status, 'applied', JSON.stringify(applied));
    assert.ok(state.operation, 'without a correlated proof the operation stays pending');
  }
  // The Host really holds the enabled row.
  const runtimeRow = (await host.inventory()).rows.find((entry) => entry.id === rowId);
  assert.equal(runtimeRow?.disabled, false, 'the runtime inventory must report the enabled row');
  void fixture;
});
