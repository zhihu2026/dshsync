import test from 'node:test';
import assert from 'node:assert/strict';
import { setupWorld, DEVICE_A as A, DEVICE_B as B, PLAN_PORT, SNAPSHOT_PORT, DOCUMENTS_PORT } from './helpers/world.mjs';
import { fileItem, settingItem } from './helpers/items.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createSyncCoordinator } from '../../src/sync/index.mjs';
import { createFileStateStore } from '../../src/sync/state.mjs';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const field = 'plugin-config:row-1#alpha#color';
const value = (w, id = B) => w.desktops[id].listItems().find((item) => item.key === field)?.value;
const pathOf = (w) => `/dshsync/v1/${w.vaultId}/snapshots/head.json`;
function engine(w, id, o = {}) {
  return createSyncEngine({ plan: PLAN_PORT, snapshots: SNAPSHOT_PORT, documents: DOCUMENTS_PORT, store: w.stores[id], peers: w.peerRegistries[id], stateStore: w.states[id], desktop: w.desktops[id], deviceId: id, vaultId: w.vaultId, dshVersion: w.versions[id], passphraseProvider: async () => w.passphrase, now: w.clock, ...o });
}
async function seed(w) {
  w.desktops[A].setItem(settingItem(field, 'blue'));
  await w.engines[A].configure({mode:'bidirectional'});
  assert.equal((await w.engines[A].syncNow({seed:true})).status, 'applied');
}
async function adopt(w) {
  const e = w.engines[B];
  const p = await e.preview();
  assert.equal((await e.apply({revision:p.observation.planRevision,confirmFirstPull:true})).status, 'applied');
}
async function push(w, color) {
  w.desktops[A].setItem(settingItem(field,color));
  assert.equal((await w.engines[A].syncNow()).status, 'applied');
}
async function unknownPull(w) {
  const e=w.engines[B];
  const p=await e.preview();
  w.desktops[B].failNextApply({status:'unknown',mutate:false});
  assert.equal((await e.apply({revision:p.observation.planRevision})).status,'unknown');
}

test('repair has its exact durable candidate before sending CAS and never misattributes another device repair', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w);
  const url=pathOf(w); w.server.seedFile(url,Buffer.from('{truncated'));
  const baseStore=w.stores[A];
  let preEffect;
  let candidateDigest=null;
  const attempted=engine(w,A,{store:{...baseStore,async repairHead(o){
    preEffect=(await w.stateOf(A)).operation;
    candidateDigest=o.attempt?.digest ?? null;
    if (o.attempt) {
      const other=await w.stores[B].prepareHeadRepair({kind:'invalid-head',invalid:{bytes:o.attempt.original.bytes,etag:o.attempt.original.etag ?? null},newHead:{...o.attempt.head,deviceId:B}});
      await w.stores[B].repairHead({attempt:other});
    } else {
      await w.stores[B].repairHead({...o,newHead:{...o.newHead,deviceId:B}});
    }
    throw Object.assign(new Error('reply unknown'),{code:'WRITE_OUTCOME_UNKNOWN'});
  }}});
  const p=await attempted.status();
  const result=await attempted.repairRemote({expectedHeadGeneration:p.remote.headGeneration,confirmationTag:p.remote.invalid.confirmationTag});
  assert.equal(result.status,'unknown');
  const recovery=await engine(w,A).recover();
  assert.equal((await baseStore.readHead()).head.deviceId,B);
  assert.deepEqual({beforeCAS: !!preEffect, exactCandidate: candidateDigest === preEffect.target.candidateDigest, recovery: recovery.code}, {beforeCAS:true, exactCandidate:true, recovery:'remote-superseded'});
});

test('malformed head repair uses the prepared candidate and recovers its exact landed bytes', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w);
  const url=pathOf(w); w.server.seedFile(url,Buffer.from('{truncated'));
  const baseStore=w.stores[A];
  let prepared=null;
  const attempted=engine(w,A,{store:{...baseStore,async repairHead(o){
    prepared=o.attempt ?? null;
    await baseStore.repairHead(o);
    throw Object.assign(new Error('reply unknown'),{code:'WRITE_OUTCOME_UNKNOWN'});
  }}});
  const p=await attempted.status();
  const result=await attempted.repairRemote({expectedHeadGeneration:p.remote.headGeneration,confirmationTag:p.remote.invalid.confirmationTag});
  assert.equal(result.status,'unknown',JSON.stringify(result));
  assert.equal(prepared?.kind,'invalid-head');
  const head=await baseStore.readHead();
  assert.ok(head.head);
  const recovery=await engine(w,A).recover();
  assert.deepEqual({status:recovery.status,code:recovery.code??null,revision:(await baseStore.readHead()).head.revision},{status:'applied',code:'repair-recovered',revision:head.head.revision});
});

test('pull-only uncertain recovery rejects a newer head before invoking Desktop', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w); await push(w,'green'); await unknownPull(w);
  await push(w,'red');
  const r=await engine(w,B).recover();
  assert.deepEqual({status:r.status, code:r.code ?? null, value:value(w), operation:(await w.stateOf(B)).operation ?? null}, {status:'stale-preview',code:'remote-superseded',value:'blue',operation:null});
});

test('recovery checks the running version as well as the unchanged paired versions', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w); await push(w,'green'); await unknownPull(w);
  const r=await engine(w,B,{dshVersion:'0.2.3-rc.6'}).recover();
  assert.deepEqual({status:r.status,value:value(w)},{status:'blocked',value:'blue'});
});

test('automatic verified noop must not adopt a later unapproved head as base', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w);
  const previous=(await w.stateOf(B)).baseRevisionId;
  const baseStore=w.stores[B]; let reads=0;
  const e=engine(w,B,{store:{...baseStore,async readHead(...args){ if (++reads === 2) await push(w,'red'); return baseStore.readHead(...args); }}});
  const r=await e.automaticTick();
  const head=(await w.readRemoteItems()).head;
  assert.notEqual(head.revision,previous);
  assert.deepEqual({status:r.status,base:(await w.stateOf(B)).baseRevisionId,value:value(w)}, {status:'stale-preview',base:previous,value:'blue'});
});

test('syncNow no-op first join still requires confirmation and records the approved base', async (t) => {
  const w=await setupWorld(t); await seed(w);
  w.desktops[B].setItem(settingItem(field,'blue'));
  const denied=await w.engines[B].syncNow();
  const approved=await w.engines[B].syncNow({confirmFirstPull:true});
  assert.deepEqual({before:denied.status,after:approved.status,joined:!!(await w.stateOf(B)).baseRevisionId},{before:'blocked',after:'noop',joined:true});
});

test('undo succeeds despite an unrelated capture omission and only touches local state', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w); await push(w,'green');
  const p=await w.engines[B].preview();
  assert.equal((await w.engines[B].apply({revision:p.observation.planRevision})).status,'applied');
  const wrapped={...w.desktops[B], async capture(){return {...await w.desktops[B].capture(), absentKeys:null, omissions:[{category:'skill',scope:'agents-home',path:'elsewhere',reason:'file-too-large'}]};}};
  const e=engine(w,B,{desktop:wrapped});
  const writes=w.requestCounts(['PUT','DELETE','MKCOL']);
  const r=await e.undo();
  assert.equal(w.requestCounts(['PUT','DELETE','MKCOL']),writes);
  assert.deepEqual({status:r.status,code:r.code,value:value(w)},{status:'undone',code:undefined,value:'blue'});
});

test('a damaged referenced revision has an explicit repair route with approval and preserves history', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w); await push(w,'green');
  const store=w.stores[A]; const {head}=await store.readHead();
  const path=store.paths.revisions+head.revision+'.zip';
  const revPath=w.server.filePaths().find(p=>p.includes(head.revision));
  assert.ok(revPath,path);
  w.server.files.delete(revPath);
  const s=await w.engines[B].status();
  const r=await w.engines[B].repairRemote({confirmationTag:s.remote.invalid?.confirmationTag,expectedHeadGeneration:s.remote.headGeneration});
  assert.deepEqual({reason:s.remote.reason,tag:!!s.remote.invalid?.confirmationTag,repair:r.code},{reason:'head-revision-missing',tag:true,repair:null});
});

test('a damaged revision whose original head is intact recovers as not-applied, not superseded', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w); await push(w,'green');
  const {head}=await w.stores[A].readHead();
  const revPath=w.server.filePaths().find(p=>p.includes(head.revision));
  assert.ok(revPath);
  w.server.files.delete(revPath);
  const s=await w.engines[B].status();
  const baseStore=w.stores[B];
  const attempted=engine(w,B,{store:{...baseStore,async repairHead(){throw Object.assign(new Error('reply unknown'),{code:'WRITE_OUTCOME_UNKNOWN'});}}});
  const result=await attempted.repairRemote({confirmationTag:s.remote.invalid?.confirmationTag,expectedHeadGeneration:s.remote.headGeneration});
  assert.equal(result.status,'unknown',JSON.stringify(result));
  const fresh=engine(w,B,{stateStore:w.states[B]});
  const recovery=await fresh.recover();
  assert.deepEqual({status:recovery.status,code:recovery.code??null,operation:((await w.stateOf(B)).operation??null)},{status:'stale-preview',code:'repair-not-applied',operation:null});
});

test('valid JSON null state fails closed instead of silently creating a fresh state', async (t) => {
  const dir=await mkdtemp(join(tmpdir(),'m6-review-state-')); t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=await createFileStateStore({directory:dir});
  await writeFile(store.file,'null');
  await assert.rejects(store.read(),{name:'StateError'});
});

test('remote-only published result retains only scoped completed rejoin obligations through a local commit', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w);
  const e=w.engines[B];
  await e.configure({categories:['plugin']});
  await e.configure({categories:['plugin','instruction','skill']});
  const file=fileItem('instruction','agents-home','AGENTS.md','new');
  w.desktops[A].setItem(file.item,file.blob);
  assert.equal((await w.engines[A].syncNow()).status,'applied');
  const p=await e.preview({categories:['instruction']});
  assert.equal(p.confirmation.required,true);
  const r=await e.apply({revision:p.observation.planRevision,confirmFirstPull:true});
  assert.equal(r.status,'applied');
  assert.deepEqual((await w.stateOf(B)).rejoinCategories,['skill']);
});

test('status and explicit repair never expose the actual raw DAV validator', async (t) => {
  const w=await setupWorld(t); await seed(w);
  const online=await w.engines[A].status();
  const leak = (value, seen = new Set()) => {
    if (value === null || typeof value !== 'object') {
      return typeof value === 'string' && (value.startsWith('W/') || value.startsWith('"sha256-') || value.startsWith('digest:') || value.startsWith('etag:'));
    }
    if (seen.has(value)) return false;
    seen.add(value);
    for (const [key, child] of Object.entries(value)) {
      if (['etag', 'revisionToken', 'token', 'validator'].includes(key)) return true;
      if (leak(child, seen)) return true;
    }
    return false;
  };
  const interesting=leak(online);
  w.server.seedFile(pathOf(w),Buffer.from('{invalid'));
  const s=await w.engines[A].status();
  const r=await w.engines[A].repairRemote({confirmationTag:s.remote.invalid.confirmationTag,expectedHeadGeneration:s.remote.headGeneration});
  assert.equal(r.status,'repaired');
  const head=await w.stores[A].readHead();
  assert.deepEqual({privateValidator: !!r.revisionToken, raw: JSON.stringify(r).includes(head.etag), interesting}, {privateValidator:false,raw:false,interesting:false});
});

test('file-backed WAL exposes candidate before publish and local intent before apply, undo, restore and restore-undo', async (t) => {
  const w=await setupWorld(t);
  const root=await mkdtemp(join(tmpdir(),'m6-review-wal-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const stateA=await createFileStateStore({directory:join(root,'a')});
  const stateB=await createFileStateStore({directory:join(root,'b')});
  await stateA.write(await w.stateOf(A)); await stateB.write(await w.stateOf(B));
  const source=w.stores[A]; const desktop=w.desktops[B];
  const gates=[];
  const left=engine(w,A,{stateStore:stateA,store:{...source,async publish(options){
    const record=JSON.parse(await readFile(stateA.file,'utf8')).operation;
    gates.push({kind:'publish',phase:record?.phase,target:record?.target?.revisionId});
    return source.publish(options);
  }}});
  const right=engine(w,B,{stateStore:stateB,desktop:{...desktop,async apply(options){
    const record=JSON.parse(await readFile(stateB.file,'utf8')).operation;
    gates.push({kind:record?.kind,phase:record?.phase,actions:record?.localActions?.length});
    return desktop.apply(options);
  }}});
  w.desktops[A].setItem(settingItem(field,'blue'));
  await left.configure({mode:'bidirectional'});
  assert.equal((await left.syncNow({seed:true})).status,'applied');
  const adopt=await right.preview();
  assert.equal((await right.apply({revision:adopt.observation.planRevision,confirmFirstPull:true})).status,'applied');
  assert.equal((await right.undo()).status,'undone');
  w.desktops[A].setItem(settingItem(field,'green'));
  assert.equal((await left.syncNow()).status,'applied');
  const restore=await right.preview();
  assert.equal((await right.restore({expectedHeadGeneration:restore.observation.headGeneration,confirmationTag:restore.observation.confirmationTag})).status,'restored');
  assert.equal((await right.restoreUndo()).status,'undone');
  for(const gate of gates.filter(g=>g.kind==='publish')) assert.match(gate.target,/^[0-9a-f]{64}$/);
  assert.deepEqual(gates.map(({kind,phase})=>[kind,phase]),[['publish','prepared'],['apply','local-pending'],['undo','local-pending'],['publish','prepared'],['restore','local-pending'],['restoreUndo','local-pending']]);
  assert.equal(gates.filter(g=>g.kind!=='publish').every(g=>g.actions===1),true);
});

test('local recovery installs the same portable field override ledger as synchronous apply', async(t)=>{
  const w=await setupWorld(t); await seed(w); await adopt(w); await push(w,'green'); await unknownPull(w);
  const e=engine(w,B);
  assert.equal((await e.recover()).status,'applied');
  assert.equal(value(w),'green');
  w.desktops[B].setItem(settingItem(field,'blue'));
  const p=await e.preview();
  assert.equal(p.localOnly.some(x=>x.key===field&&x.reason==='local-override'),true,JSON.stringify(p.plan.items.map(x=>x.action)));
});

test('same-generation head token replacement after the approval recheck is stale', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w);
  w.desktops[A].setItem(settingItem(field,'green'));
  const store=w.stores[A]; let reads=0; let phase='preview';
  const e=engine(w,A,{store:{...store,async readHead(...args) {
    if(phase==='apply' && ++reads===3){const url=pathOf(w);w.server.seedFile(url,Buffer.concat([w.server.read(url),Buffer.from('\n')]));}
    return store.readHead(...args);
  }}});
  const p=await e.preview();
  phase='apply';
  const result=await e.apply({revision:p.observation.planRevision});
  assert.ok(reads>=3);
  assert.deepEqual({status:result.status,remote:(await w.readRemoteItems()).items.find(i=>i.key===field).value},{status:'stale-preview',remote:'blue'});
});

test('a same-revision token change without raw change is stale before dispatch', async (t) => {
  const w=await setupWorld(t); await seed(w); await adopt(w);
  w.desktops[A].setItem(settingItem(field,'green'));
  const store=w.stores[A]; let reads=0; let phase='preview';
  const e=engine(w,A,{store:{...store,async readHead(...args) {
    const head=await store.readHead(...args);
    return phase==='apply' && ++reads===3 ? {...head, token:'digest:changed-without-bytes'} : head;
  }}});
  const p=await e.preview();
  phase='apply';
  const result=await e.apply({revision:p.observation.planRevision});
  assert.deepEqual({status:result.status,code:result.code??null},{status:'stale-preview',code:'head-representation-changed'});
});

test('whole patch-row deletion is refused identically at preview and never mutates either side', async(t)=>{
  const w=await setupWorld(t);
  const row=settingItem('plugin-row:row-1#alpha',{name:'alpha',disabled:false});
  await w.publishDirect({items:[row]}); await adopt(w);
  await w.publishDirect({items:[]});
  const remoteHead=(await w.stores[B].readHead()).head;
  const e=w.engines[B];const p=await e.preview();
  assert.deepEqual({preview:p.status,code:p.code??null}, {preview:'blocked',code:'unsupported-effect'});
  assert.deepEqual(p.effect,{key:'plugin-row:row-1#alpha',kind:'setting',reason:'row-removal-unsupported'});
  assert.equal((await w.stores[B].readHead()).head.revision,remoteHead.revision);
  assert.equal((await w.readRemoteItems()).items.length,0);
  assert.equal(w.desktops[B].listItems().some((item)=>item.key==='plugin-row:row-1#alpha'),true);
});

test('explicit restore reapplies the server leaf after a local-only override',async(t)=>{
  const w=await setupWorld(t); await seed(w); await adopt(w); await push(w,'green');
  const e=w.engines[B];let p=await e.preview();
  assert.equal((await e.apply({revision:p.observation.planRevision})).status,'applied');
  w.desktops[B].setItem(settingItem(field,'blue'));
  p=await e.preview();
  assert.equal(p.localOnly.some(x=>x.key===field&&x.reason==='local-override'),true);
  const r=await e.restore({expectedHeadGeneration:p.observation.headGeneration,confirmationTag:p.observation.confirmationTag});
  assert.deepEqual({result:r.status,value:value(w)},{result:'restored',value:'green'});
});
