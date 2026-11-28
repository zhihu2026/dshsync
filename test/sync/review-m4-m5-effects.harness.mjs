import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import * as snapshot from '../../src/snapshot/index.mjs';
import { makeFixture, createTransaction, hashPackageTree } from './helpers/m5-helpers.mjs';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';
const __m4 = await import('../../src/snapshot/index.mjs').catch(() => null);
const __m5 = await import('../../src/desktop/index.mjs').catch(() => null);
const SKIP_REAL = (__m4 && __m5) ? false : upstreamSkipReason;
const version = '0.2.2-rc.5';
const plugin = '@deepseek-ai/dsh-skill-filesystem';
const row = { id:'fs-check', slot:plugin, name:plugin, managed:true, disabled:false, config:{ watch:true } };
const key=`plugin-config:${row.id}#${plugin}#watch`;
const item=(key,kind,value)=>({key,kind,category:'plugin',value,fingerprint:snapshot.itemFingerprint(kind,value)});

for (const protectedTarget of [false,true]) test(`real M4 capture to real M5 offline unset, protected=${protectedTarget}`, async (t) => {
  const fixture=await makeFixture({patch:`- id: ${row.id}\n  name: "${plugin}"\n  config:\n    watch: true\n    localDirectory: /fixture-only\n`});
  t.after(()=>rm(fixture.root,{recursive:true,force:true}));
  const roots={'dsh-home':await realpath(fixture.dshHome),'agents-home':await realpath(fixture.agentsHome)};
  const tx=await createTransaction(fixture,{verifyNow:fixture.inventory});
  const targetRow=protectedTarget? {...row, protected:true}:row;
  const port=buildDesktopPort({profileDir:fixture.profileDir,dshVersion:version,captureSnapshot:()=>snapshot.captureSnapshot({profileDir:fixture.profileDir,dshVersion:version,dshHome:roots['dsh-home'],agentsHome:roots['agents-home'],inventory:{plugins:[],bundleOrder:[],rowOrder:[],rows:[row]},pluginConfigs:[row]}), projectSnapshot:snapshot.projectSnapshot, target:{roots,installed:[],localMappings:[],rows:[targetRow]}, transaction:tx});
  const old=(await port.capture()).items.find(i=>i.key===key);
  assert.equal(old?.value,true);
  const out=await port.apply({planRevision:'review-unset',expectedLocalDigest:await port.localDigest(),actions:[{key,kind:'setting',action:'delete',item:null}],affected:[{key,kind:'setting',action:'delete',beforeFingerprint:old.fingerprint,afterFingerprint:null}]});
  const patch=await readFile(join(fixture.profileDir,'cordis.patch.yml'),'utf8');
  const sample={status:out.status,code:out.code??null,stillPresent:patch.includes('watch: true'),localPreserved:patch.includes('localDirectory: /fixture-only')};
  if(protectedTarget){assert.equal(sample.status,'rejected');assert.equal(sample.stillPresent,true);}
  else {assert.equal(sample.status,'committed');assert.equal(sample.stillPresent,false);assert.equal(sample.localPreserved,true);}
});

test('real M4 protected order survives and unrelated order dimension is omitted', { skip: SKIP_REAL }, async () => {
  const roots={'dsh-home':'/tmp/fixture-dsh','agents-home':'/tmp/fixture-agents'};
  const target={roots, installed:[],localMappings:[],rows:[{id:'fs-check',name:plugin},{id:'protected-local',name:plugin,protected:true}],protectedPackages:['protected-bundle'],protectedRowIds:['protected-local'],bundleOrder:['bundle-a','protected-bundle','bundle-b'],rowOrder:['fs-check']};
  const first=item('order:bundles','order',['bundle-a','bundle-b']);
  const next=item('order:bundles','order',['bundle-b','bundle-a']);
  const rowItem=item(`plugin-row:${row.id}#${plugin}`,'setting',{name:plugin,disabled:false});
  const rowOrder=item('order:rows','order',['fs-check']);
  const source={kind:'dsh-desktop',dshVersion:version,os:'test',profile:'fixture'};
  const captured={schema:snapshot.SNAPSHOT_SCHEMA,source,items:[first,rowItem,rowOrder],blobs:new Map(),omissions:[]};
  let request;
  const port=buildDesktopPort({profileDir:'/tmp/fixture-profile',dshVersion:version,captureSnapshot:async()=>captured,projectSnapshot:snapshot.projectSnapshot,transaction:{async apply(r){request=r;return {status:'committed'};}},target});
  const orderOut=await port.apply({actions:[{key:first.key,kind:'order',action:'restore',item:next}]});
  assert.equal(orderOut.status,'committed',JSON.stringify(orderOut));
  assert.deepEqual(request.order.bundles,['bundle-b','protected-bundle','bundle-a']);
  assert.deepEqual(request.order.managedSlots,['bundle-b','bundle-a']);
  assert.ok(request.order.rows == null,JSON.stringify(request.order));
});

import { mkdir, writeFile } from 'node:fs/promises';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createMemoryStateStore } from '../../src/sync/state.mjs';
import { setupWorld, DEVICE_A as A, DEVICE_B as B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT } from './helpers/world.mjs';

for (const upperCase of [true,false]) test(`real M4 → M6 engine/bridge → real M5 file pull shares one canonical approval order, mixed case=${upperCase}`, { skip: SKIP_REAL }, async(t)=>{
  const fixture=await makeFixture();
  t.after(()=>rm(fixture.root,{recursive:true,force:true}));
  const roots={'dsh-home':await realpath(fixture.dshHome),'agents-home':await realpath(fixture.agentsHome)};
  await mkdir(join(roots['agents-home'],'skills'),{recursive:true});
  await writeFile(join(roots['agents-home'],'AGENTS.md'),'before\n');
  await writeFile(join(roots['agents-home'],'skills',upperCase?'Z.md':'z.md'),'Z\n');
  await writeFile(join(roots['agents-home'],'skills','a.md'),'a\n');
  const tx=await createTransaction(fixture,{verifyNow:fixture.inventory});
  const port=buildDesktopPort({profileDir:fixture.profileDir,dshVersion:version,captureSnapshot:()=>snapshot.captureSnapshot({profileDir:fixture.profileDir,dshVersion:version,dshHome:roots['dsh-home'],agentsHome:roots['agents-home'],inventory:{plugins:[],bundleOrder:[],rowOrder:[],rows:[]},pluginConfigs:[]}),projectSnapshot:snapshot.projectSnapshot,target:{roots,installed:[],localMappings:[],rows:[]},transaction:tx});
  const w=await setupWorld(t,{desktopB:port});
  const current=await port.capture();
  const body=Buffer.from('after\n');
  const digest=snapshot.sha256Digest(body);
  const agents=current.items.find(i=>i.value?.path==='AGENTS.md');
  const updated={...agents.value,contentDigest:digest};
  const items=current.items.map(i=>i.key===agents.key? {...agents,value:updated,fingerprint:snapshot.itemFingerprint('file',updated),ref:`blob:${digest}`}:i);
  const blobs=new Map(current.blobs); blobs.set(digest,body);
  await w.publishDirect({items,blobs});
  const e=w.engines[B];
  const p=await e.preview();
  assert.equal(p.status,'ready',JSON.stringify(p));
  const r=await e.apply({revision:p.observation.planRevision,confirmFirstPull:true});
  const got=await readFile(join(roots['agents-home'],'AGENTS.md'),'utf8');
  assert.deepEqual({result:r.status,code:r.code??null,got},{result:'applied',code:null,got:'after\n'});
  const undone=await e.undo({revision:r.undoRevision});
  assert.equal(undone.status,'undone',JSON.stringify(undone));
  assert.equal(await readFile(join(roots['agents-home'],'AGENTS.md'),'utf8'),'before\n');
});

test('real M4 → M6 → M5 leaf unset preserves device-local siblings and undo restores the leaf', { skip: SKIP_REAL }, async (t) => {
  const fixture = await makeFixture({ patch: [
    '- id: fs-check',
    `  name: "${plugin}"`,
    '  config:',
    '    watch: true',
    '    includeDefaultRoots: true',
    '    dshHome: /fixture-only',
    '',
  ].join('\n') });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const tx = await createTransaction(fixture, { verifyNow: fixture.inventory });
  let request = null;
  const rawApply = tx.apply;
  tx.apply = async (body) => { request = body; return rawApply(body); };
  const liveTarget = async () => {
    const full = await fixture.inventory();
    return { roots, installed: [], localMappings: [], rows: full.rows.filter((entry) => entry.id === row.id) };
  };
  const port = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: async () => {
      const full = await fixture.inventory();
      const rows = full.rows.filter((entry) => entry.id === row.id);
      const inventory = { ...full, plugins: [], bundleOrder: [], rowOrder: [row.id], rows };
      return snapshot.captureSnapshot({ profileDir: fixture.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'], inventory, pluginConfigs: rows });
    },
    projectSnapshot: snapshot.projectSnapshot,
    target: liveTarget,
    transaction: tx,
  });
  const w = await setupWorld(t, { desktopB: port });
  const watchKey = `plugin-config:${row.id}#${plugin}#watch`;
  const includeKey = `plugin-config:${row.id}#${plugin}#includeDefaultRoots`;
  const current = await port.capture();
  assert.equal(current.items.find((entry) => entry.key === watchKey)?.value, true);
  assert.equal(current.items.find((entry) => entry.key === includeKey)?.value, true);
  await w.publishDirect({ items: current.items, blobs: current.blobs });
  const e = w.engines[B];
  const first = await e.preview();
  assert.ok(['ready', 'noop'].includes(first.status), JSON.stringify(first));
  const adopted = await e.apply({ revision: first.observation.planRevision, confirmFirstPull: true });
  assert.ok(['applied', 'noop'].includes(adopted.status), JSON.stringify(adopted));
  await w.publishDirect({ items: current.items.filter((entry) => entry.key !== watchKey), blobs: current.blobs });
  const p = await e.preview();
  assert.deepEqual({ status: p.status, code: p.code ?? null }, { status: 'ready', code: null });
  const r = await e.apply({ revision: p.observation.planRevision });
  assert.equal(r.status, 'applied', JSON.stringify(r));
  assert.deepEqual(request.rows.unset, [{ rowId: row.id, field: 'watch' }]);
  assert.equal(request.rows.deletes, undefined);
  assert.equal(request.order, null);
  const appliedText = await readFile(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8');
  assert.equal(appliedText.includes('watch: true'), false);
  assert.equal(appliedText.includes('includeDefaultRoots: true'), true);
  assert.equal(appliedText.includes('dshHome: /fixture-only'), true);
  const undone = await e.undo({ revision: r.undoRevision });
  assert.equal(undone.status, 'undone', JSON.stringify(undone));
  const restoredText = await readFile(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8');
  assert.equal(restoredText.includes('watch: true'), true);
  assert.equal(restoredText.includes('dshHome: /fixture-only'), true);
});

test('real M4 → M6 port refuses a whole patch-row deletion before any M5 effect', { skip: SKIP_REAL }, async (t) => {
  const fixture = await makeFixture({ patch: [
    '- id: fs-check',
    `  name: "${plugin}"`,
    '  config:',
    '    watch: true',
    '    localDirectory: /fixture-only',
    '',
  ].join('\n') });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const tx = await createTransaction(fixture, { verifyNow: fixture.inventory });
  const targetRow = { ...row, config: { watch: true } };
  const inventory = { plugins: [], bundleOrder: [], rowOrder: [row.id], rows: [targetRow] };
  const port = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: () => snapshot.captureSnapshot({ profileDir: fixture.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'], inventory, pluginConfigs: [targetRow] }),
    projectSnapshot: snapshot.projectSnapshot,
    target: { roots, installed: [], localMappings: [], rows: [targetRow] },
    transaction: tx,
  });
  const captured = await port.capture();
  const rowKey = `plugin-row:${row.id}#${plugin}`;
  const rowEntry = captured.items.find((entry) => entry.key === rowKey);
  assert.ok(rowEntry);
  const before = await readFile(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8');
  const out = await port.apply({ actions: [{ key: rowKey, kind: 'setting', action: 'delete', item: null }], affected: [{ key: rowKey, kind: 'setting', action: 'delete', beforeFingerprint: rowEntry.fingerprint, afterFingerprint: null }] });
  assert.deepEqual({ status: out.status, code: out.code ?? null }, { status: 'rejected', code: 'unsupported-effect' });
  assert.equal(out.effect.reason, 'row-removal-unsupported');
  assert.equal(await readFile(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), before);
});

test('follow-server first join waits without seed and bidirectional seed publishes the captured snapshot', { skip: SKIP_REAL }, async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  await writeFile(join(roots['dsh-home'], 'AGENTS.md'), 'home instructions\n');
  await writeFile(join(roots['agents-home'], 'AGENTS.md'), 'agent instructions\n');
  await mkdir(join(roots['agents-home'], 'skills', 'focused-first-seed'), { recursive: true });
  await writeFile(join(roots['agents-home'], 'skills', 'focused-first-seed', 'SKILL.md'), 'focused skill\n');
  const tx = await createTransaction(fixture, { verifyNow: fixture.inventory });
  const port = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: () => snapshot.captureSnapshot({ profileDir: fixture.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'], inventory: { plugins: [], bundleOrder: [], rowOrder: [], rows: [] }, pluginConfigs: [] }),
    projectSnapshot: snapshot.projectSnapshot,
    target: { roots, installed: [], localMappings: [], rows: [] },
    transaction: tx,
  });
  const current = await port.capture();
  const localFiles = current.items.filter((entry) => entry.kind === 'file');
  assert.ok(localFiles.length >= 3, JSON.stringify(current.items.map((entry) => entry.key)));
  const w = await setupWorld(t, { desktopB: port });
  const e = w.engines[B];
  const follow = await e.preview();
  assert.deepEqual(
    { status: follow.status, total: follow.plan.summary.total, seed: follow.confirmation.seedRequired, required: follow.confirmation.required, waiting: follow.confirmation.waitingForInitialSnapshot, guidance: follow.guidance?.code ?? null },
    { status: 'noop', total: 0, seed: false, required: false, waiting: true, guidance: 'waiting-for-initial-snapshot' },
  );
  const followApply = await e.apply({ revision: follow.observation.planRevision, seed: true });
  assert.deepEqual({ status: followApply.status, remote: await w.readRemoteItems() }, { status: 'noop', remote: null });
  await e.configure({ mode: 'bidirectional' });
  const upload = await e.preview();
  assert.equal(upload.status, 'ready', JSON.stringify(upload));
  assert.equal(upload.confirmation.seedRequired, true);
  assert.equal(upload.plan.summary.push >= localFiles.length, true, JSON.stringify(upload.plan.summary));
  const seeded = await e.apply({ revision: upload.observation.planRevision, seed: true });
  assert.equal(seeded.status, 'applied', JSON.stringify(seeded));
  const remote = await w.readRemoteItems();
  assert.ok(remote?.head, 'expected a remote revision after bidirectional seed');
  assert.ok(remote.items.filter((entry) => entry.kind === 'file').length >= localFiles.length);
  assert.equal((await w.states[B].read()).baseRevisionId, remote.head.revision);
});


import { pluginItem } from './helpers/items.mjs';

test('real M4 → M6 → M5 pending-journal binding or verified rollback after an installation failure', { skip: SKIP_REAL }, async (t) => {
  const fixture = await makeFixture({ patch: [
    '- id: fs-check',
    `  name: "${plugin}"`,
    '  config:',
    '    watch: true',
    '',
  ].join('\n') });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const tx = await createTransaction(fixture, { verifyNow: fixture.inventory });
  const liveTarget = async () => {
    const full = await fixture.inventory();
    return { roots, installed: full.plugins, localMappings: [], rows: full.rows, bundleOrder: full.bundleOrder };
  };
  const port = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: async () => {
      const full = await fixture.inventory();
      const rows = full.rows.filter((entry) => entry.id === row.id);
      const inventory = { ...full, plugins: [], bundleOrder: [], rowOrder: [row.id], rows };
      return snapshot.captureSnapshot({ profileDir: fixture.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'], inventory, pluginConfigs: rows });
    },
    projectSnapshot: snapshot.projectSnapshot,
    target: liveTarget,
    transaction: tx,
  });
  const w = await setupWorld(t, { desktopB: port });
  const current = await port.capture();
  const fpRoot = join(fixture.root, 'fp-runner');
  await mkdir(fpRoot, { recursive: true });
  await fixture.runner.materialize(fpRoot, [fixture.runner.recordedEntry('dsh-new-bundle', '2.0.0')]);
  const extraFingerprint = await hashPackageTree(fpRoot);
  const extraValue = { name: 'dsh-new-bundle', version: '2.0.0', source: { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, contentFingerprint: extraFingerprint };
  const extra = { key: 'plugin:dsh-new-bundle', kind: 'plugin', category: 'plugin', value: extraValue, fingerprint: snapshot.itemFingerprint('plugin', extraValue) };
  await w.publishDirect({ items: [...current.items, extra], blobs: current.blobs });
  const patchBefore = await readFile(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8');
  const preview = await w.engines[B].preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  if (applied.status !== 'pending') {
    assert.equal(applied.status, 'unknown', JSON.stringify(applied));
    assert.equal(applied.pending?.reason, 'staged-content-mismatch', JSON.stringify(applied));
    assert.equal((await tx.status()).transaction, null, 'a verified rollback leaves no pending journal');
    assert.equal(await readFile(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), patchBefore);
    return;
  }
  const journalStatus = await tx.status();
  const journal = journalStatus.transaction;
  assert.ok(journal, JSON.stringify(journalStatus));
  const state = await w.states[B].read();
  assert.equal(journal.id, state.operation.desktopTransactionId);
  assert.equal(journal.planRevision, state.operation.planRevision);
  assert.equal(journal.approvedSnapshotDigest, state.operation.approvedSnapshotDigest);
  assert.equal(journal.approvedLocalDigest, state.operation.approvedLocalDigest);
  assert.equal(journal.expectedAfterSnapshotDigest, state.operation.expectedAfterSnapshotDigest);
  assert.equal(journal.rawBeforeDigest, state.operation.desktopRawBeforeDigest);
  assert.equal(journal.rawAfterDigest, state.operation.desktopRawAfterDigest);
  const journalBefore = JSON.stringify(journalStatus.transaction);
  const mismatched = await w.states[B].read();
  mismatched.operation.desktopTransactionId = 'wrong-transaction-id';
  const beforeState = await w.states[B].read();
  await w.states[B].write(mismatched);
  const fresh = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: w.states[B], desktop: port, deviceId: B, vaultId: w.vaultId, dshVersion: w.versions[B], passphraseProvider: async () => w.passphrase, now: w.clock });
  const blocked = await fresh.recover();
  assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
  assert.equal(blocked.code, 'desktop-transaction-mismatch');
  assert.equal(JSON.stringify((await tx.status()).transaction), journalBefore);
  assert.equal(await readFile(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), patchBefore);
  await w.states[B].write(beforeState);
});


test('real M4 → M6 → M5 file-only apply leaves a genuine pending journal with exact identity and rollback', { skip: SKIP_REAL }, async (t) => {
  const fixture = await makeFixture({ patch: [
    '- id: fs-check',
    `  name: "${plugin}"`,
    '  config:',
    '    watch: true',
    '',
  ].join('\n') });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': await realpath(fixture.dshHome), 'agents-home': await realpath(fixture.agentsHome) };
  const tx = await createTransaction(fixture);
  const liveTarget = async () => {
    const full = await fixture.inventory();
    return { roots, installed: full.plugins, localMappings: [], rows: full.rows, bundleOrder: full.bundleOrder };
  };
  const port = buildDesktopPort({
    profileDir: fixture.profileDir,
    dshVersion: version,
    captureSnapshot: async () => {
      const full = await fixture.inventory();
      const rows = full.rows.filter((entry) => entry.id === row.id);
      const inventory = { ...full, plugins: [], bundleOrder: [], rowOrder: [row.id], rows };
      return snapshot.captureSnapshot({ profileDir: fixture.profileDir, dshVersion: version, dshHome: roots['dsh-home'], agentsHome: roots['agents-home'], inventory, pluginConfigs: rows });
    },
    projectSnapshot: snapshot.projectSnapshot,
    target: liveTarget,
    transaction: tx,
  });
  const w = await setupWorld(t, { desktopB: port });
  const current = await port.capture();
  const body = Buffer.from('server agents\n');
  const digest = snapshot.sha256Digest(body);
  const fileValue = { root: 'agents-home', path: 'AGENTS.md', contentDigest: digest, mode: 0o644 };
  const file = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', value: fileValue, fingerprint: snapshot.itemFingerprint('file', fileValue), ref: `blob:${digest}` };
  const blobs = new Map(current.blobs); blobs.set(digest, body);
  await w.publishDirect({ items: [...current.items, file], blobs });
  const preview = await w.engines[B].preview();
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'pending', JSON.stringify(applied));
  const journalStatus = await tx.status();
  const journal = journalStatus.transaction;
  assert.ok(journal, JSON.stringify(journalStatus));
  const state = await w.states[B].read();
  assert.equal(journal.id, state.operation.desktopTransactionId);
  assert.equal(journal.direction, 'apply');
  assert.equal(journal.planRevision, state.operation.planRevision);
  assert.equal(journal.dshVersion, state.operation.localDshVersion);
  assert.equal(journal.approvedSnapshotDigest, state.operation.approvedSnapshotDigest);
  assert.equal(journal.approvedLocalDigest, state.operation.approvedLocalDigest);
  assert.equal(journal.expectedAfterSnapshotDigest, state.operation.expectedAfterSnapshotDigest);
  assert.equal(journal.rawBeforeDigest, state.operation.desktopRawBeforeDigest);
  assert.equal(journal.rawAfterDigest, state.operation.desktopRawAfterDigest);
  const journalBefore = JSON.stringify(journalStatus.transaction);
  const wrongIdentityRejection = await tx.recover({ expectedTransaction: { id: 'wrong-in-lock-id' } });
  assert.equal(wrongIdentityRejection.status, 'rejected', JSON.stringify(wrongIdentityRejection));
  assert.equal(wrongIdentityRejection.code, 'desktop-transaction-mismatch');
  assert.equal(wrongIdentityRejection.targetUntouched, true);
  assert.equal(JSON.stringify((await tx.status()).transaction), journalBefore);
  const targetPath = join(roots['agents-home'], 'AGENTS.md');
  const targetBefore = await readFile(targetPath, 'utf8');
  const baseState = await w.states[B].read();
  assert.equal(baseState.operation.phase, 'local-pending', JSON.stringify(baseState.operation));
  const mismatched = await createMemoryStateStore(baseState).read();
  mismatched.operation.desktopTransactionId = 'wrong-transaction-id';
  const mismatchStore = createMemoryStateStore(baseState);
  await mismatchStore.write(mismatched);
  const fresh = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: mismatchStore, desktop: port, deviceId: B, vaultId: w.vaultId, dshVersion: w.versions[B], passphraseProvider: async () => w.passphrase, now: w.clock });
  const blocked = await fresh.recover();
  assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
  assert.equal(blocked.code, 'desktop-transaction-mismatch');
  assert.equal(JSON.stringify((await tx.status()).transaction), journalBefore);
  assert.equal(await readFile(targetPath, 'utf8'), targetBefore);
  const rollbackStore = createMemoryStateStore(baseState);
  const rollbackEngine = createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[B], peers: w.peerRegistries[B], stateStore: rollbackStore, desktop: port, deviceId: B, vaultId: w.vaultId, dshVersion: w.versions[B], passphraseProvider: async () => w.passphrase, now: w.clock });
  const remoteHeadBefore = (await w.stores[A].readHead()).head;
  const rolled = await rollbackEngine.recover({ rollbackAfterQuit: true });
  if (rolled.status === 'blocked' && rolled.code === 'desktop-rolled-back') {
    assert.equal((await rollbackStore.read()).operation, null);
    assert.equal((await tx.status()).transaction, null);
    await assert.rejects(readFile(targetPath), { code: 'ENOENT' });
    assert.equal((await w.stores[A].readHead()).head.revision, remoteHeadBefore.revision);
  } else {
    assert.equal(rolled.status, 'unknown', JSON.stringify(rolled));
    assert.equal(['desktop-needs-attention', 'desktop-rollback-failed', 'desktop-failed', 'previous-state-mismatch'].includes(rolled.code), true, JSON.stringify(rolled));
    assert.equal(rolled.transaction?.reason, 'rollback-failed', JSON.stringify(rolled));
    const journalAfter = (await tx.status()).transaction;
    assert.equal(journalAfter.state, 'rollback-failed');
    for (const field of ['id', 'direction', 'planRevision', 'dshVersion', 'approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest', 'rawBeforeDigest', 'rawAfterDigest', 'startedAt', 'envelopeDigest']) {
      assert.equal(journalAfter[field], journal[field], field);
    }
    assert.equal((await rollbackStore.read()).operation.desktopTransactionId, journal.id);
    await assert.rejects(readFile(targetPath), { code: 'ENOENT' });
  }
});
