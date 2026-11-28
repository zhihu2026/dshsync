import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpath, rm } from 'node:fs/promises';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { captureSnapshot, itemFingerprint } from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { setupWorld, DEVICE_A as A, DEVICE_B as B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT } from './helpers/world.mjs';
import { settingItem } from './helpers/items.mjs';

const version = '0.2.2-rc.5';
const portable = '@deepseek-ai/dsh-skill-filesystem';
const rowId = 'portable-skill-row';

async function fixtureWithRow(t, options = {}) {
  const base = await makeFixture({
    packages: { [portable]: { name: portable, version, bundle: true } },
    patch: `- id: ${rowId}\n  name: "${portable}"\n  config:\n    watch: true\n${options.disabled === true ? '  disabled: true\n' : ''}`,
  });
  t.after(() => rm(base.root, { recursive: true, force: true }));
  const host = makeLiveHost(base);
  host.entries.push({ options: { id: rowId, name: portable, config: { watch: true } }, entryId: `entry:${rowId}`, fiber: {} });
  const roots = { 'dsh-home': await realpath(base.dshHome), 'agents-home': await realpath(base.agentsHome) };
  const captureFor = (activeHost) => async () => {
    const inventory = await activeHost.inventory();
    const rows = inventory.rows.filter((entry) => entry.id === rowId).map((entry) => ({ ...entry, managed: true }));
    const plugins = inventory.plugins.filter((entry) => entry.slot === portable).map((entry) => ({ ...entry, ...(rows.length ? { patchId: rowId } : {}) }));
    return captureSnapshot({
      profileDir: base.profileDir,
      dshHome: roots['dsh-home'],
      agentsHome: roots['agents-home'],
      dshVersion: version,
      inventory: { ...inventory, plugins, rows, bundleOrder: [], rowOrder: [] },
      pluginConfigs: activeHost.entries.filter((entry) => entry.options.id === rowId).map((entry) => ({ id: entry.options.id, name: entry.options.name, config: entry.options.config })),
    });
  };
  const targetFor = (activeHost) => async () => ({ roots, installed: (await activeHost.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] });
  const transaction = await createTransaction(base, { host });
  const m4 = await import('../../src/snapshot/index.mjs');
  const portFor = (tx, activeHost = host) => buildDesktopPort({
    profileDir: base.profileDir,
    dshVersion: version,
    captureSnapshot: captureFor(activeHost),
    projectSnapshot: m4.projectSnapshot,
    transaction: tx,
    target: targetFor(activeHost),
  });
  return { base, host, roots, transaction, port: portFor(transaction), portFor };
}

function engineFor(world, desktop, options = {}) {
  return createSyncEngine({
    plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT,
    store: options.store ?? world.stores[B], peers: world.peerRegistries[B],
    stateStore: options.stateStore ?? world.states[B], desktop,
    deviceId: B, vaultId: world.vaultId, dshVersion: version,
    passphraseProvider: async () => world.passphrase, now: world.clock,
  });
}

function localFileItem(text) {
  const body = Buffer.from(text);
  const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const value = { root: 'agents-home', path: 'AGENTS.md', contentDigest: digest, mode: 0o644 };
  return { item: { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value, fingerprint: itemFingerprint('file', value), ref: `blob:${digest}` }, body };
}

/**
 * A pure remote publish: only the local file changes, the server has no
 * snapshot yet, so the publish writes the server and touches nothing local.
 */
test('a pure remote publish recovers after a later local edit at a stable head', { skip: false }, async (t) => {
  const world = await setupWorld(t);
  const local = localFileItem('local only\n');
  world.desktops[B].setItem(local.item, local.body);
  await world.engines[B].configure({ mode: 'bidirectional' });

  let broken = false;
  const store = {
    ...world.stores[B],
    async publish(options) {
      const result = await world.stores[B].publish(options);
      broken = true;
      return { ...result, status: 'unknown' };
    },
    async readHead(options) {
      if (broken) throw new Error('head read-back unavailable');
      return world.stores[B].readHead(options);
    },
    async readRevision(revision) {
      if (broken) throw new Error('revision read-back unavailable');
      return world.stores[B].readRevision(revision);
    },
  };
  const engine = engineFor(world, world.desktops[B], { store });
  const preview = await engine.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const published = await engine.apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(published.status, 'unknown', JSON.stringify(published));
  const operation = (await world.states[B].read()).operation;
  assert.ok(operation !== null, 'the publish must leave a pending operation');
  assert.equal((operation.localActions ?? []).length, 0, 'a pure remote publish has no local effect');

  // The user keeps editing locally while the recovery is pending.
  const later = localFileItem('later local edit\n');
  world.desktops[B].setItem(later.item, later.body);
  broken = false;

  const recovered = await engine.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal(recovered.code, 'remote-only-recovered');
  assert.equal((await world.states[B].read()).operation, null);
  const localNow = world.desktops[B].listItems().find((entry) => entry.key === later.item.key);
  assert.equal(localNow.value.contentDigest, later.item.value.contentDigest, 'the later local edit must be preserved');
  const head = (await world.stores[B].readHead()).head;
  const base = (await world.stateOf(B)).baseRevisionId;
  assert.equal(base, head.revision, 'the published revision must become the common base');
  const state = await world.stateOf(B);
  assert.equal(state.categoryBases, null, 'a full scope keeps the single common base');
});

test('a pure remote publish recovers after a later local edit at a moved head', { skip: false }, async (t) => {
  const world = await setupWorld(t);
  const local = localFileItem('local only\n');
  world.desktops[B].setItem(local.item, local.body);
  await world.engines[B].configure({ mode: 'bidirectional' });

  let failPostCommitRead = false;
  const store = {
    ...world.stores[B],
    async publish(options) {
      const result = await world.stores[B].publish(options);
      failPostCommitRead = true;
      return result;
    },
    async readHead(options) {
      if (failPostCommitRead) {
        failPostCommitRead = false;
        throw new Error('post-commit head read unavailable');
      }
      return world.stores[B].readHead(options);
    },
  };
  const engine = engineFor(world, world.desktops[B], { store });
  const preview = await engine.preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const published = await engine.apply({ revision: preview.observation.planRevision, seed: true });
  assert.equal(published.status, 'unknown', JSON.stringify(published));
  const operation = (await world.stateOf(B)).operation;
  assert.ok(operation !== null, 'the publish must leave a pending operation');
  assert.ok(['remote-committed', 'remote-pending'].includes(operation.phase), JSON.stringify(operation.phase));
  const publishedRevision = operation.committed?.revision ?? operation.remoteBefore?.revision ?? operation.target?.revisionId ?? null;
  assert.ok(publishedRevision, 'the published revision must be recorded');

  // Another device publishes the next revision, so the head moved on.
  const remote = await world.readRemoteItems();
  const movedBody = Buffer.from('moved by the other device\n');
  const movedDigest = createHash('sha256').update(movedBody).digest('hex');
  const movedValue = { root: 'agents-home', path: 'AGENTS.md', contentDigest: `sha256:${movedDigest}`, mode: 0o644 };
  const movedFile = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value: movedValue, fingerprint: itemFingerprint('file', movedValue), ref: `blob:sha256:${movedDigest}` };
  await world.publishDirect({
    items: [...remote.items.filter((entry) => entry.key !== movedFile.key), movedFile],
    blobs: new Map([...remote.snapshot?.blobs ?? [], [`sha256:${movedDigest}`, movedBody]]),
  });
  const movedHead = (await world.stores[B].readHead()).head.revision;
  assert.notEqual(movedHead, publishedRevision, 'the other device must move the head on');

  const later = localFileItem('later local edit\n');
  world.desktops[B].setItem(later.item, later.body);

  const recovered = await engine.recover();
  assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
  assert.equal((await world.states[B].read()).operation, null);
  const localNow = world.desktops[B].listItems().find((entry) => entry.key === later.item.key);
  assert.equal(localNow.value.contentDigest, later.item.value.contentDigest, 'the later local edit must be preserved');
  const base = (await world.stateOf(B)).baseRevisionId;
  assert.equal(base, publishedRevision, 'the published revision must become the common base');
  const headNow = (await world.stores[B].readHead()).head;
  assert.notEqual(base, headNow.revision, 'the moved head is a different revision');
});

/**
 * A normal M5 commit whose reply was lost must still be attributable to this
 * call, and a commit that already existed before the call must never be.
 */
test('a pre-existing M5 commit is never attributed to this operation', { skip: false }, async (t) => {
  const world = await setupWorld(t);
  // The fake Desktop reports its committed record, like M5 does.
  world.desktops[B].status = async () => ({ transaction: null, invalidJournal: false, lastCommitted: world.desktops[B].lastCommitted() });
  await world.engines[A].configure({ mode: 'bidirectional' });
  const server = localFileItem('server side\n');
  const seedItems = [{ ...server.item }];
  await world.publishDirect({ items: seedItems, blobs: new Map([[server.item.value.contentDigest, server.body]]) });

  // The first adoption writes locally, so M5 commits and records it.
  const first = engineFor(world, world.desktops[B]);
  const firstPreview = await first.preview({});
  assert.ok(['ready', 'noop'].includes(firstPreview.status), JSON.stringify(firstPreview));
  const firstApplied = await first.apply({ revision: firstPreview.observation.planRevision, confirmFirstPull: true });
  assert.ok(['applied', 'noop'].includes(firstApplied.status), JSON.stringify(firstApplied));
  const priorCommitted = await world.desktops[B].status();
  assert.equal(priorCommitted.lastCommitted?.state, 'committed');
  const priorCommittedId = priorCommitted.lastCommitted.transactionId;

  // The server moves on, so the next plan is a pull with a local write.
  const remote = await world.readRemoteItems();
  const later = localFileItem('later server side\n');
  const blobs = new Map(remote.snapshot?.blobs ?? []);
  blobs.set(later.item.value.contentDigest, later.body);
  await world.publishDirect({ items: [...remote.items.filter((entry) => entry.key !== later.item.key), later.item], blobs });

  const second = engineFor(world, world.desktops[B]);
  const secondPreview = await second.preview({});
  assert.equal(secondPreview.status, 'ready', JSON.stringify(secondPreview));
  assert.equal(secondPreview.plan.items.some((entry) => entry.action === 'pull'), true, JSON.stringify(secondPreview.plan.summary));
  world.desktops[B].failNextApply({ status: 'unknown', mutate: false });
  const secondApplied = await second.apply({ revision: secondPreview.observation.planRevision });
  assert.equal(secondApplied.status, 'unknown', JSON.stringify(secondApplied));
  const secondOperation = (await world.stateOf(B)).operation;
  assert.ok(secondOperation !== null, 'the lost reply must keep the operation');
  assert.notEqual(secondOperation.desktopTransactionId, priorCommittedId, 'a pre-existing commit must not be recorded as this operation');
});

/**
 * When the pre-call status cannot be observed, nothing proves the current
 * committed record was created by this call, so it must stay unbound.
 */
test('an unobservable pre-call status never attributes the committed record', { skip: false }, async (t) => {
  const world = await setupWorld(t);
  await world.engines[A].configure({ mode: 'bidirectional' });
  const server = localFileItem('server side\n');
  await world.publishDirect({ items: [{ ...server.item }], blobs: new Map([[server.item.value.contentDigest, server.body]]) });

  // A first adoption commits locally, so a committed record already exists.
  const first = engineFor(world, world.desktops[B]);
  const firstPreview = await first.preview({});
  assert.ok(['ready', 'noop'].includes(firstPreview.status), JSON.stringify(firstPreview));
  const firstApplied = await first.apply({ revision: firstPreview.observation.planRevision, confirmFirstPull: true });
  assert.ok(['applied', 'noop'].includes(firstApplied.status), JSON.stringify(firstApplied));
  const priorCommittedId = world.desktops[B].lastCommitted()?.transactionId;
  assert.equal(typeof priorCommittedId, 'string', 'the fixture must have a pre-existing commit');

  // The pre-call status read fails; the post-call read would succeed.
  let phase = 'before';
  const desktop = {
    ...world.desktops[B],
    async status() {
      if (phase === 'before') throw new Error('pre-call status unavailable');
      return { transaction: null, invalidJournal: false, lastCommitted: world.desktops[B].lastCommitted() };
    },
    async apply(request) {
      phase = 'after';
      return world.desktops[B].apply(request);
    },
  };

  const remote = await world.readRemoteItems();
  const later = localFileItem('later server side\n');
  const blobs = new Map(remote.snapshot?.blobs ?? []);
  blobs.set(later.item.value.contentDigest, later.body);
  await world.publishDirect({ items: [...remote.items.filter((entry) => entry.key !== later.item.key), later.item], blobs });

  const second = engineFor(world, desktop);
  const secondPreview = await second.preview({});
  assert.equal(secondPreview.status, 'ready', JSON.stringify(secondPreview));
  world.desktops[B].failNextApply({ status: 'unknown', mutate: false });
  const secondApplied = await second.apply({ revision: secondPreview.observation.planRevision });
  assert.equal(secondApplied.status, 'unknown', JSON.stringify(secondApplied));

  const operation = (await world.stateOf(B)).operation;
  assert.ok(operation !== null, 'the lost reply must keep the operation');
  assert.notEqual(operation.desktopTransactionId, priorCommittedId, 'an unobservable pre-call status must not adopt a pre-existing commit');
  assert.equal(operation.desktopTransactionId, undefined, 'no evidence may bind a transaction identity');
});

/**
 * A pending journal that cannot name this plan revision cannot be tied to
 * this call, so it must not become the operation's identity.
 */
test('a journal without this plan revision never attributes its transaction', { skip: false }, async (t) => {
  const world = await setupWorld(t);
  await world.engines[A].configure({ mode: 'bidirectional' });
  const server = localFileItem('server side\n');
  await world.publishDirect({ items: [{ ...server.item }], blobs: new Map([[server.item.value.contentDigest, server.body]]) });

  const desktop = {
    ...world.desktops[B],
    async status() {
      return {
        transaction: { id: 'tx-unrelated-journal', direction: 'apply', state: 'applying' },
        invalidJournal: false,
        lastCommitted: null,
      };
    },
  };
  const engine = engineFor(world, desktop);
  const preview = await engine.preview({});
  assert.ok(['ready', 'noop'].includes(preview.status), JSON.stringify(preview));
  world.desktops[B].failNextApply({ status: 'unknown', mutate: false });
  const applied = await engine.apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'unknown', JSON.stringify(applied));

  const operation = (await world.stateOf(B)).operation;
  assert.ok(operation !== null, 'the lost reply must keep the operation');
  assert.equal(operation.desktopTransactionId, undefined, 'a journal that does not name this plan must not be adopted');
});
