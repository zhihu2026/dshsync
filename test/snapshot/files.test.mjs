import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  captureSnapshot,
  createPortablePolicy,
  itemFingerprint,
  logicalPathKey,
  snapshotEntries,
  snapshotFromEntries,
  SnapshotError,
} from '../../src/snapshot/index.mjs';
import {
  CANARY,
  byKey,
  jsonText,
  makeProfile,
  makeTemp,
  scanForStrings,
  writeBytes,
  writeText,
} from './helpers.mjs';

const POLICY = createPortablePolicy();

async function captureHome(home, options = {}) {
  return captureSnapshot({
    profileDir: join(home.dshHome, 'profiles', 'desktop'),
    dshHome: home.dshHome,
    agentsHome: home.agentsHome,
    dshVersion: '0.2.2-rc.5',
    policy: POLICY,
    ...options,
  });
}

function fileItems(snapshot) {
  return snapshot.items.filter((item) => item.kind === 'file');
}

test('captures both user-global instruction roots separately with content and modes', async (t) => {
  const home = await makeProfile(t);
  await writeText(join(home.dshHome, 'AGENTS.md'), 'dsh-home rule\n');
  await writeText(join(home.agentsHome, 'AGENTS.md'), 'agents-home rule\n', 0o755);

  const snapshot = await captureHome(home);
  const items = fileItems(snapshot);
  assert.equal(items.length, 2);

  const dsh = byKey(snapshot.items, 'file:instruction/dsh-home/AGENTS.md');
  assert.equal(dsh.category, 'instruction');
  assert.equal(dsh.value.root, 'dsh-home');
  assert.equal(dsh.value.path, 'AGENTS.md');
  assert.equal(dsh.value.mode, 0o644);
  assert.match(dsh.value.contentDigest, /^sha256:/);
  assert.equal(snapshot.blobs.get(dsh.value.contentDigest).toString('utf8'), 'dsh-home rule\n');
  assert.equal(dsh.fingerprint, itemFingerprint('file', dsh.value));
  assert.equal(dsh.ref, `blob:${dsh.value.contentDigest}`);

  const agents = byKey(snapshot.items, 'file:instruction/agents-home/AGENTS.md');
  assert.equal(agents.category, 'instruction');
  assert.equal(agents.value.mode, 0o755);
  assert.equal(snapshot.blobs.get(agents.value.contentDigest).toString('utf8'), 'agents-home rule\n');
  assert.notEqual(dsh.fingerprint, agents.fingerprint);

  const entries = snapshotEntries(snapshot);
  assert.equal(
    entries.some((entry) => entry.path === 'files/instruction/dsh-home/AGENTS.md'),
    true,
  );
  assert.equal(
    entries.some((entry) => entry.path === 'files/instruction/agents-home/AGENTS.md'),
    true,
  );
});

test('captures directory and flat skills, binary resources, and minimal modes', async (t) => {
  const home = await makeProfile(t);
  const alpha = join(home.dshHome, 'skills', 'alpha');
  await writeText(join(alpha, 'SKILL.md'), '---\nname: alpha\ndescription: test\n---\n\nBody\n');
  await writeText(join(alpha, 'run.sh'), '#!/bin/sh\necho ok\n', 0o755);
  await writeBytes(join(alpha, 'assets', 'logo.bin'), Buffer.from([0, 1, 2, 255]));
  await writeText(join(alpha, '.env'), CANARY.credentialFile);
  await writeText(join(alpha, 'auth.json'), CANARY.credentialFile);
  await writeText(join(alpha, '.git', 'config'), CANARY.credentialFile);
  await writeText(join(alpha, 'node_modules', 'dep', 'index.js'), CANARY.credentialFile);
  await writeText(join(home.agentsHome, 'skills', 'beta.md'), '---\nname: beta\ndescription: flat\n---\nFlat body.\n');
  await writeText(join(home.agentsHome, 'skills', 'ignored', 'notes.txt'), 'not a skill\n');

  const snapshot = await captureHome(home);
  const items = fileItems(snapshot);
  const keys = items.map((item) => item.key).sort();
  assert.deepEqual(keys, [
    'file:skill/agents-home/beta.md',
    'file:skill/dsh-home/alpha/SKILL.md',
    'file:skill/dsh-home/alpha/assets/logo.bin',
    'file:skill/dsh-home/alpha/run.sh',
  ]);

  const script = byKey(snapshot.items, 'file:skill/dsh-home/alpha/run.sh');
  assert.equal(script.value.mode, 0o755);
  assert.equal(byKey(snapshot.items, 'file:skill/dsh-home/alpha/SKILL.md').value.mode, 0o644);
  const logo = byKey(snapshot.items, 'file:skill/dsh-home/alpha/assets/logo.bin');
  assert.deepEqual(snapshot.blobs.get(logo.value.contentDigest), Buffer.from([0, 1, 2, 255]));

  const reasons = new Set(snapshot.omissions.map((omission) => omission.reason));
  assert.equal(reasons.has('credential-file'), true);
  assert.equal(reasons.has('excluded-directory'), true);
  assert.equal(jsonText(snapshot.items).includes(home.home), false);

  const hits = scanForStrings(snapshotEntries(snapshot), [CANARY.credentialFile]);
  assert.deepEqual(hits, []);
});

test('applies bounded safe traversal and reports omissions without content', async (t) => {
  const home = await makeProfile(t);
  const alpha = join(home.dshHome, 'skills', 'alpha');
  await writeText(join(alpha, 'SKILL.md'), 'skill\n');
  await writeText(join(alpha, 'small.txt'), 'ok\n');
  await writeText(join(alpha, 'big.txt'), '0123456789');
  await writeText(join(alpha, 'deep', 'nested', 'file.txt'), 'deep\n');
  await writeText(join(alpha, 'extra.txt'), 'extra\n');

  const sizeLimited = await captureHome(home, { limits: { maxFileBytes: 5 } });
  assert.equal(byKey(sizeLimited.items, 'file:skill/dsh-home/alpha/small.txt').value.mode, 0o644);
  assert.equal(byKey(sizeLimited.items, 'file:skill/dsh-home/alpha/big.txt'), undefined);
  assert.ok(sizeLimited.omissions.some((omission) => (
    omission.path.endsWith('big.txt') && omission.reason === 'file-too-large'
  )));

  const depthLimited = await captureHome(home, { limits: { maxDepth: 1 } });
  assert.equal(byKey(depthLimited.items, 'file:skill/dsh-home/alpha/deep/nested/file.txt'), undefined);
  assert.ok(depthLimited.omissions.some((omission) => omission.reason === 'too-deep'));

  const countLimited = await captureHome(home, { limits: { maxFiles: 1 } });
  assert.ok(countLimited.omissions.some((omission) => omission.reason === 'too-many-files'));

  const totalLimited = await captureHome(home, { limits: { maxTotalBytes: 20 } });
  assert.equal(byKey(totalLimited.items, 'file:skill/dsh-home/alpha/big.txt') !== undefined, true);
  assert.ok(totalLimited.omissions.some((omission) => omission.reason === 'total-too-large'));

  for (const omission of totalLimited.omissions) {
    assert.equal('value' in omission, false);
    assert.equal('content' in omission, false);
  }
});

test('refuses symlinks that leave an approved root and survives inside-root loops', async (t) => {
  const home = await makeProfile(t);
  const outside = await makeTemp(t, 'outside');
  await writeText(join(outside, 'secret.txt'), CANARY.outsideLink);
  const alpha = join(home.dshHome, 'skills', 'alpha');
  await writeText(join(alpha, 'SKILL.md'), 'skill\n');
  await symlink(join(outside, 'secret.txt'), join(alpha, 'leak.txt'));
  await symlink(outside, join(alpha, 'leak-dir'));
  await symlink('.', join(alpha, 'loop'));

  const snapshot = await captureHome(home);
  assert.equal(byKey(snapshot.items, 'file:skill/dsh-home/alpha/leak.txt'), undefined);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'symlink-outside-approved'));
  assert.equal(jsonText(snapshot.items).includes(CANARY.outsideLink), false);
  const hits = scanForStrings(snapshotEntries(snapshot), [CANARY.outsideLink]);
  assert.deepEqual(hits, []);
});

test('normalizes logical paths for case and Unicode collision detection', () => {
  assert.equal(logicalPathKey('Skills/Foo/SKILL.md'), logicalPathKey('skills/foo/SKILL.md'));
  assert.equal(logicalPathKey('caf\u00e9.md'), logicalPathKey('cafe\u0301.md'));
  assert.notEqual(logicalPathKey('cafe.md'), logicalPathKey('caf\u00e9.md'));
});

test('archive entries round-trip through JSON and verify content digests', async (t) => {
  const home = await makeProfile(t);
  await writeText(join(home.dshHome, 'AGENTS.md'), 'rule\n');
  await writeText(join(home.dshHome, 'skills', 'alpha', 'SKILL.md'), 'body\n');
  const snapshot = await captureHome(home);

  const entries = snapshotEntries(snapshot);
  const manifestEntry = entries.find((entry) => entry.path === 'snapshot.json');
  assert.ok(manifestEntry);
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  assert.equal(manifest.schema, 'dshsync/snapshot@1');
  assert.equal(manifest.source.dshVersion, '0.2.2-rc.5');
  assert.equal('blobs' in manifest, false);

  const restored = await snapshotFromEntries(entries);
  assert.deepEqual(restored.items, snapshot.items);
  assert.equal(restored.blobs.get(byKey(snapshot.items, 'file:instruction/dsh-home/AGENTS.md').value.contentDigest)
    .toString('utf8'), 'rule\n');

  const tampered = entries.map((entry) => (
    entry.path === 'files/instruction/dsh-home/AGENTS.md'
      ? { ...entry, data: Buffer.from('evil\n') }
      : entry
  ));
  await assert.rejects(
    () => snapshotFromEntries(tampered),
    (error) => error instanceof SnapshotError && error.code === 'DIGEST_MISMATCH',
  );

  const missing = entries.filter((entry) => entry.path !== 'files/skill/dsh-home/alpha/SKILL.md');
  await assert.rejects(
    () => snapshotFromEntries(missing),
    (error) => error instanceof SnapshotError && error.code === 'MISSING_BLOB',
  );
});

test('keeps archive bytes unchanged by the JSON manifest', async (t) => {
  const home = await makeProfile(t);
  const alpha = join(home.dshHome, 'skills', 'alpha');
  await writeText(join(alpha, 'SKILL.md'), 'skill\n');
  const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x7f]);
  await writeBytes(join(alpha, 'binary.bin'), bytes);
  const snapshot = await captureHome(home);
  const entries = snapshotEntries(snapshot);
  const binary = entries.find((entry) => entry.path.endsWith('binary.bin'));
  assert.ok(binary);
  assert.deepEqual(binary.data, bytes);
  assert.equal(binary.mode, 0o644);
  const onDisk = await readFile(join(alpha, 'binary.bin'));
  assert.deepEqual(onDisk, bytes);
});


test('file fingerprint binds executable mode and the roundtrip keeps it', async (t) => {
  const home = await makeProfile(t);
  await writeText(join(home.dshHome, 'AGENTS.md'), 'same bytes\n', 0o644);
  const first = await captureHome(home);
  const firstItem = byKey(first.items, 'file:instruction/dsh-home/AGENTS.md');
  const firstDigest = firstItem.value.contentDigest;
  const firstFingerprint = firstItem.fingerprint;

  await writeText(join(home.dshHome, 'AGENTS.md'), 'same bytes\n', 0o755);
  const second = await captureHome(home);
  const secondItem = byKey(second.items, 'file:instruction/dsh-home/AGENTS.md');
  assert.equal(secondItem.value.contentDigest, firstDigest);
  assert.notEqual(secondItem.fingerprint, firstFingerprint);
  assert.equal(secondItem.value.mode, 0o755);

  const restored = await snapshotFromEntries(snapshotEntries(second));
  assert.deepEqual(restored.items, second.items);
  assert.equal(
    restored.blobs.get(byKey(second.items, 'file:instruction/dsh-home/AGENTS.md').value.contentDigest).toString('utf8'),
    'same bytes\n',
  );
});

test('archive restoration rejects a mode that disagrees with the item fingerprint input', async (t) => {
  const home = await makeProfile(t);
  await writeText(join(home.dshHome, 'AGENTS.md'), 'rule\n', 0o644);
  const snapshot = await captureHome(home);
  const entries = snapshotEntries(snapshot).map((entry) => (
    entry.path === 'files/instruction/dsh-home/AGENTS.md' ? { ...entry, mode: 0o755 } : entry
  ));
  await assert.rejects(
    () => snapshotFromEntries(entries),
    (error) => error instanceof SnapshotError && error.code === 'MODE_MISMATCH',
  );
});


test('refuses an instruction root that links outside its approved home', async (t) => {
  const home = await makeProfile(t);
  const outside = await makeTemp(t, 'outside');
  await writeText(join(outside, 'AGENTS.md'), CANARY.outsideLink);
  await symlink(join(outside, 'AGENTS.md'), join(home.dshHome, 'AGENTS.md'));

  const snapshot = await captureHome(home);
  assert.equal(byKey(snapshot.items, 'file:instruction/dsh-home/AGENTS.md'), undefined);
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'symlink-outside-approved'));
  assert.equal(jsonText(snapshot.items).includes(CANARY.outsideLink), false);
});

test('collapses duplicate real directories reached through symlinks deterministically', async (t) => {
  const home = await makeProfile(t);
  await writeText(join(home.dshHome, 'skills', 'shared', 'SKILL.md'), 'shared body\n');
  await symlink('shared', join(home.dshHome, 'skills', 'alias'));

  const snapshot = await captureHome(home);
  const keys = snapshot.items.filter((item) => item.kind === 'file').map((item) => item.key);
  assert.equal(keys.length, 1);
  assert.ok(keys[0].startsWith('file:skill/dsh-home/'));
  assert.ok(snapshot.omissions.some((omission) => omission.reason === 'duplicate-target'));
});

test('archive restoration rejects a manifest whose file value no longer matches its fingerprint', async (t) => {
  const home = await makeProfile(t);
  await writeText(join(home.dshHome, 'AGENTS.md'), 'rule\n', 0o644);
  const snapshot = await captureHome(home);
  const entries = snapshotEntries(snapshot);
  const manifestEntry = entries.find((entry) => entry.path === 'snapshot.json');
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  for (const item of manifest.items) {
    if (item.kind === 'file') item.value.mode = 0o755;
  }
  const tamperedManifest = { ...manifestEntry, data: Buffer.from(`${JSON.stringify(manifest)}\n`) };
  const tampered = entries.map((entry) => (entry.path === 'snapshot.json' ? tamperedManifest : entry));
  await assert.rejects(
    () => snapshotFromEntries(tampered),
    (error) => error instanceof SnapshotError && error.code === 'FINGERPRINT_MISMATCH',
  );
});
