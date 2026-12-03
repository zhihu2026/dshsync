import assert from 'node:assert/strict';
import { chmod, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { captureReplica, materializeReplica, mergeReplicas } from '../../src/plan/replica.mjs';
import { captureSnapshot, snapshotEntries, snapshotFromEntries } from '../../src/snapshot/index.mjs';
import { byKey, makeProfile, writeText } from '../snapshot/helpers.mjs';

const key = 'file:skill/dsh-home/alpha/bin/run.sh';
const initialMtime = 1_700_000_000_125;
const contentMtime = 1_700_000_001_250;
const initial = '#!/bin/sh\nexit 0\n';

async function setMtime(path, milliseconds) {
  const mtime = new Date(milliseconds);
  await utimes(path, mtime, mtime);
}

async function skillFixture(t) {
  const profile = await makeProfile(t);
  const directory = join(profile.dshHome, 'skills', 'alpha');
  const script = join(directory, 'bin', 'run.sh');
  await writeText(join(directory, 'SKILL.md'), '# Alpha\n');
  await writeText(script, initial, 0o644);
  await setMtime(script, initialMtime);
  return { script, capture: () => captureSnapshot({ ...profile, dshVersion: '0.2.2-rc.5' }) };
}

function observe(deviceId, snapshot, options = {}) {
  return captureReplica({ ...snapshot, deviceId, categories: ['skill'], ...options });
}

function fileWrite(ledger, deviceId) {
  return ledger.generations.find(generation => generation.key === key).writes.find(event => event.deviceId === deviceId);
}

test('a captured chmod only edit has unknown time and retains its version on later scans', async (t) => {
  const { script, capture } = await skillFixture(t);
  const before = await capture();
  const base = observe('seed', before);

  await chmod(script, 0o600);
  assert.deepEqual(observe('chmod-device', await capture(), { base }), base);

  await chmod(script, 0o711);
  const after = await capture();
  const original = byKey(before.items, key);
  const executable = byKey(after.items, key);
  assert.equal(after.editTimes[key], initialMtime);
  assert.equal(executable.value.contentDigest, original.value.contentDigest);
  assert.equal(executable.value.mode, 0o755);
  assert.notEqual(executable.fingerprint, original.fingerprint);

  const pending = observe('chmod-device', after, { base });
  assert.equal(fileWrite(pending, 'chmod-device').editTime, null);
  const decoded = await snapshotFromEntries(snapshotEntries({ source: before.source, ...materializeReplica(pending) }));
  assert.deepEqual(byKey(decoded.items, key), executable);

  await chmod(script, 0o755);
  await setMtime(script, contentMtime);
  const retried = observe('chmod-device', await capture(), { base, previous: JSON.parse(JSON.stringify(pending)) });
  assert.deepEqual(retried, pending);
});

test('an independent chmod and content save use sequence and device ID for the whole file', async (t) => {
  const a = await skillFixture(t);
  const b = await skillFixture(t);
  const snapshot = await a.capture();
  const base = observe('seed', snapshot);
  await writeText(a.script, '#!/bin/sh\nexit 1\n', 0o755);
  await setMtime(a.script, contentMtime);
  await chmod(b.script, 0o755);

  const content = observe('a', await a.capture(), { base });
  const permissions = observe('b', await b.capture(), { base });
  assert.equal(fileWrite(content, 'a').editTime, contentMtime);
  assert.equal(fileWrite(content, 'a').sequence, fileWrite(permissions, 'b').sequence);
  const merged = materializeReplica(mergeReplicas(content, permissions));
  assert.equal(merged.blobs.get(byKey(merged.items, key).value.contentDigest).toString(), initial);
  assert.equal(byKey(merged.items, key).value.mode, 0o755);
  assert.deepEqual(mergeReplicas(content, permissions), mergeReplicas(permissions, content));

  await writeText(a.script, '#!/bin/sh\nexit 2\n');
  await setMtime(a.script, contentMtime + 1000);
  const newer = observe('a', await a.capture(), { base, previous: content });
  const rematerialized = materializeReplica(mergeReplicas(newer, permissions));
  assert.equal(rematerialized.blobs.get(byKey(rematerialized.items, key).value.contentDigest).toString(), '#!/bin/sh\nexit 2\n');
});

test('a chmod following an unpublished content edit cannot reuse that edit’s time', async (t) => {
  const { script, capture } = await skillFixture(t);
  const base = observe('seed', await capture());
  await writeText(script, '#!/bin/sh\nexit 1\n');
  await setMtime(script, contentMtime);
  const first = observe('editor', await capture(), { base });
  const saved = fileWrite(first, 'editor');
  assert.equal(saved.editTime, contentMtime);

  await chmod(script, 0o755);
  const second = observe('editor', await capture(), { base, previous: first });
  const modeEdit = fileWrite(second, 'editor');
  assert.equal(modeEdit.item.value.contentDigest, saved.item.value.contentDigest);
  assert.equal(modeEdit.item.value.mode, 0o755);
  assert.equal(modeEdit.editTime, null);
  assert.equal(modeEdit.sequence, saved.sequence + 1);
  assert.equal(modeEdit.timeFloor, saved.editTime);
});
