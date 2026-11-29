import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureSnapshot, snapshotEntries, snapshotFromEntries } from '../../src/snapshot/index.mjs';
import {
  createZip,
  packSnapshot,
  readZip,
  seal,
  unseal,
} from '../../src/vault/index.mjs';
import {
  createLocalBackupService,
  validateBackupImport,
} from '../../src/backup/index.mjs';
import {
  CANARY,
  DSH_VERSION,
  PASSPHRASE,
  makeCaptureProfile,
  makeSnapshot,
  makeTemp,
  scanEntries,
  scanLatin1,
  writeJson,
  writeText,
} from './helpers.mjs';

const CANARY_VALUES = Object.freeze(Object.values(CANARY));

async function profileFixture(t) {
  const home = await makeTemp(t, 'm11-profile');
  const dshHome = join(home, 'dsh');
  const agentsHome = join(home, 'agents');
  const profileDir = join(dshHome, 'profiles', 'desktop');
  const privateDir = join(dshHome, 'Device-Private-Profile');
  await mkdir(profileDir, { recursive: true });
  await mkdir(agentsHome, { recursive: true });

  await writeJson(join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  });
  await writeText(join(agentsHome, 'AGENTS.md'), '# Agents\n\nBenign portable instructions.\n');
  await writeText(join(agentsHome, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nPortable skill body.\n');

  await writeText(join(dshHome, '.env'), `DSH_API_KEY=${CANARY.apiKey}\nDSH_LOGIN=${CANARY.login}\n`);
  await writeText(join(dshHome, '.credentials.yaml'), `token: ${CANARY.credential}\n`);
  await writeText(join(agentsHome, '.credentials.yaml'), `token: ${CANARY.credential}\n`);
  await writeText(
    join(profileDir, 'cordis.patch.yml.bak-123456'),
    `# private profile backup ${CANARY.deviceProfile}\n`,
  );
  await writeText(
    join(privateDir, 'device.json'),
    `${JSON.stringify({ profile: CANARY.deviceProfile, login: CANARY.login })}\n`,
  );
  return { home, dshHome, agentsHome, profileDir, privateDir };
}

async function makeBackups(t, label = 'm11-backups') {
  const root = await makeTemp(t, label);
  const directory = join(root, 'selected backup folder');
  await mkdir(directory);
  const service = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  return { root, directory, service };
}

async function makeTargetProfile(t) {
  const root = await makeTemp(t, 'm11-target');
  const profileDir = join(root, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  const files = {
    'package.json': '{"name":"target-profile"}\n',
    'cordis.patch.yml': 'plugins: {}\n',
  };
  for (const [name, text] of Object.entries(files)) await writeText(join(profileDir, name), text);
  return { root, profileDir, files };
}

async function readTarget(profileDir, files) {
  const result = {};
  for (const name of Object.keys(files)) result[name] = await readFile(join(profileDir, name), 'utf8');
  return result;
}

test('synthetic API key, login and private Profile markers never enter a backup ZIP', async (t) => {
  const fixture = await profileFixture(t);
  const { directory, service } = await makeBackups(t);

  const version = await service.captureAndBackup({
    profileDir: fixture.profileDir,
    dshHome: fixture.dshHome,
    agentsHome: fixture.agentsHome,
    hostCwd: fixture.home,
    hostHome: fixture.home,
    privatePaths: [fixture.privateDir],
    pluginConfigs: [{
      id: 'row-secret',
      name: '@acme/secret-plugin',
      config: {
        apiKey: CANARY.apiKey,
        login: CANARY.login,
        deviceProfile: { path: CANARY.deviceProfile, login: CANARY.login },
      },
    }],
  });

  const env = await readFile(join(fixture.dshHome, '.env'), 'utf8');
  assert.ok(env.includes(CANARY.apiKey));
  assert.ok(env.includes(CANARY.login));
  const device = await readFile(join(fixture.privateDir, 'device.json'), 'utf8');
  assert.ok(device.includes(CANARY.deviceProfile));
  const credentials = await readFile(join(fixture.dshHome, '.credentials.yaml'), 'utf8');
  assert.ok(credentials.includes(CANARY.credential));

  const raw = await readFile(version.path);
  const entries = readZip(unseal(raw, PASSPHRASE));
  assert.deepEqual(scanEntries(entries, CANARY_VALUES), []);
  assert.deepEqual(scanLatin1(raw, CANARY_VALUES), []);

  const paths = entries.map((entry) => entry.path);
  assert.ok(paths.includes('snapshot.json'));
  assert.ok(paths.includes('files/instruction/agents-home/AGENTS.md'));
  assert.ok(paths.includes('files/skill/agents-home/alpha/SKILL.md'));
  for (const path of paths) {
    assert.equal(path.includes('profiles/desktop'), false, path);
    assert.equal(path.includes('.credentials'), false, path);
    assert.equal(path.includes('.env'), false, path);
    assert.equal(path.includes('Device-Private-Profile'), false, path);
  }

  const manifest = Buffer.from(entries.find((entry) => entry.path === 'snapshot.json').data).toString('utf8');
  assert.equal(manifest.includes(fixture.dshHome), false);
  assert.equal(manifest.includes(fixture.profileDir), false);
  assert.deepEqual(scanLatin1(raw, [fixture.dshHome, fixture.profileDir]), []);
  assert.equal(directory.startsWith(fixture.dshHome), false);
  assert.equal(directory.startsWith(fixture.agentsHome), false);
});

test('exported archive stays sealed, portable and independently reopenable', async (t) => {
  const { directory, service } = await makeBackups(t);
  const profile = await makeCaptureProfile(t);
  await profile.setAgents('# Export me\n');
  const version = await service.captureAndBackup(profile.captureOptions);

  const exported = await service.exportVersion(version.id);
  assert.equal(exported.filename, version.id);
  assert.deepEqual(exported.bytes, await readFile(join(directory, version.id)));
  assert.equal(exported.envelopeSha256, createHash('sha256').update(exported.bytes).digest('hex'));
  assert.equal(exported.bytes.subarray(0, 8).toString('ascii'), 'DSHSEAL1');
  assert.notEqual(exported.bytes.subarray(0, 4).toString('binary'), 'PK\x03\x04');
  assert.deepEqual(scanLatin1(exported.bytes, ['# Export me']), []);

  const entries = readZip(unseal(exported.bytes, PASSPHRASE));
  for (const entry of entries) {
    assert.equal(entry.path.startsWith('/'), false);
    assert.equal(entry.path.includes('\\'), false);
    assert.equal(entry.path.split('/').includes('..'), false);
  }
  assert.deepEqual(entries.map((entry) => entry.path), [
    'snapshot.json',
    'files/instruction/agents-home/AGENTS.md',
  ]);

  const revalidated = await validateBackupImport(exported.bytes, {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(revalidated.ok, true);
  const opened = await service.openVersion(version.id);
  assert.deepEqual(revalidated.preview.snapshot.items, opened.snapshot.items);
});

test('wrong passphrase, DSH mismatch and malformed archives never yield an apply plan', async (t) => {
  const { service } = await makeBackups(t);
  const target = await makeTargetProfile(t);
  const before = await readTarget(target.profileDir, target.files);
  const snapshot = makeSnapshot({ agentsText: '# Import validation\n' });
  const archive = packSnapshot(snapshotEntries(snapshot), PASSPHRASE);

  const wrong = await validateBackupImport(archive, {
    passphrase: 'a different independent passphrase',
    dshVersion: DSH_VERSION,
  });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'WRONG_PASSPHRASE');
  assert.equal(wrong.preview, null);
  assert.equal(wrong.applyPlan, null);

  const mismatchedBoard = await validateBackupImport(archive, {
    passphrase: PASSPHRASE,
    dshVersion: '0.2.3',
  });
  assert.equal(mismatchedBoard.ok, false);
  assert.equal(mismatchedBoard.code, 'DSH_VERSION_MISMATCH');
  assert.equal(mismatchedBoard.applyPlan, null);
  assert.equal(mismatchedBoard.issues.some((issue) => issue.actual === DSH_VERSION), true);

  const foreignSnapshot = packSnapshot(
    snapshotEntries(makeSnapshot({ dshVersion: '0.2.2-rc.4' })),
    PASSPHRASE,
  );
  const mismatchedArchive = await validateBackupImport(foreignSnapshot, {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(mismatchedArchive.code, 'DSH_VERSION_MISMATCH');
  assert.equal(mismatchedArchive.applyPlan, null);

  const truncated = await validateBackupImport(archive.subarray(0, archive.length - 4), {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.code, 'MALFORMED_ARCHIVE');
  assert.equal(truncated.preview, null);
  assert.equal(truncated.applyPlan, null);

  const notEncrypted = await validateBackupImport(createZip(snapshotEntries(snapshot)), {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(notEncrypted.ok, false);
  assert.equal(notEncrypted.code, 'NOT_ENCRYPTED');
  assert.equal(notEncrypted.applyPlan, null);

  const notZip = await validateBackupImport(seal(Buffer.from('this is not zipped'), PASSPHRASE), {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(notZip.code, 'MALFORMED_ARCHIVE');

  const extraEntry = await validateBackupImport(
    seal(createZip([...snapshotEntries(snapshot), { path: 'extra.txt', data: Buffer.from('extra') }]), PASSPHRASE),
    { passphrase: PASSPHRASE, dshVersion: DSH_VERSION },
  );
  assert.equal(extraEntry.code, 'MALFORMED_ARCHIVE');
  assert.equal(extraEntry.applyPlan, null);

  const foreignSource = makeSnapshot({ agentsText: '# Foreign source\n' });
  foreignSource.source = { ...foreignSource.source, kind: 'magpie' };
  const foreignSourceResult = await validateBackupImport(
    packSnapshot(snapshotEntries(foreignSource), PASSPHRASE),
    { passphrase: PASSPHRASE, dshVersion: DSH_VERSION },
  );
  assert.equal(foreignSourceResult.ok, false);
  assert.equal(foreignSourceResult.code, 'MALFORMED_ARCHIVE');
  assert.equal(foreignSourceResult.preview, null);
  assert.equal(foreignSourceResult.applyPlan, null);

  assert.equal(service.applyImport, undefined);
  assert.deepEqual(await readTarget(target.profileDir, target.files), before);
});

test('a valid import returns only a preview and never writes the target profile', async (t) => {
  const { service } = await makeBackups(t);
  const target = await makeTargetProfile(t);
  const before = await readTarget(target.profileDir, target.files);
  const snapshot = makeSnapshot({ agentsText: '# Preview only\n' });
  const archive = packSnapshot(snapshotEntries(snapshot), PASSPHRASE);

  const result = await validateBackupImport(archive, {
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
  });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'ok');
  assert.deepEqual(result.issues, []);
  assert.equal(result.applyPlan, null);
  const viaService = await service.validateImport(archive);
  assert.equal(viaService.ok, true);
  assert.equal(viaService.applyPlan, null);
  assert.equal(viaService.preview.itemCount, snapshot.items.length);
  assert.equal(result.preview.format, 'dshsync/snapshot@1');
  assert.equal(result.preview.source.dshVersion, DSH_VERSION);
  assert.equal(result.preview.itemCount, snapshot.items.length);
  assert.deepEqual(result.preview.snapshot.items, snapshot.items);
  assert.deepEqual(result.preview.entries.map((entry) => entry.path), [
    'snapshot.json',
    'files/instruction/agents-home/AGENTS.md',
  ]);
  for (const entry of result.preview.entries) {
    assert.equal(entry.path.startsWith('/'), false);
    assert.equal(entry.path.split('/').includes('..'), false);
  }

  assert.deepEqual(await readTarget(target.profileDir, target.files), before);
});

test('a local backup archive keeps the serialized omission format only', async (t) => {
  const fixture = await profileFixture(t);
  const { service } = await makeBackups(t);
  const version = await service.captureAndBackup({
    profileDir: fixture.profileDir,
    dshHome: fixture.dshHome,
    agentsHome: fixture.agentsHome,
    pluginConfigs: [{
      id: 'row-secret',
      name: '@acme/secret-plugin',
      config: { apiKey: CANARY.apiKey, login: CANARY.login },
    }],
  });

  const raw = await readFile(version.path);
  const entries = readZip(unseal(raw, PASSPHRASE));
  const manifest = JSON.parse(
    Buffer.from(entries.find((entry) => entry.path === 'snapshot.json').data).toString('utf8'),
  );
  assert.ok(manifest.omissions.length > 0);
  for (const omission of manifest.omissions) {
    assert.equal(Object.keys(omission).every((key) => ['category', 'scope', 'path', 'reason'].includes(key)), true, JSON.stringify(omission));
    assert.equal(Object.hasOwn(omission, 'subject'), false, JSON.stringify(omission));
    assert.equal(Object.hasOwn(omission, 'slot'), false, JSON.stringify(omission));
  }
  const text = JSON.stringify(manifest.omissions);
  assert.equal(text.includes('"subject"'), false, text);
  assert.equal(text.includes('"slot"'), false, text);
  assert.equal(text.includes(fixture.dshHome), false);
  assert.equal(text.includes(fixture.profileDir), false);
  assert.deepEqual(scanLatin1(raw, CANARY_VALUES), []);
});

test('a backup with captured plugin omissions opens in both archive readers', async (t) => {
  const fixture = await profileFixture(t);
  const { service } = await makeBackups(t);
  const version = await service.captureAndBackup({
    profileDir: fixture.profileDir,
    dshHome: fixture.dshHome,
    agentsHome: fixture.agentsHome,
    pluginConfigs: [{ id: 'row-secret', name: '@acme/secret-plugin', config: { apiKey: CANARY.apiKey } }],
  });
  const raw = await readFile(version.path);
  const entries = readZip(unseal(raw, PASSPHRASE));
  const manifest = JSON.parse(Buffer.from(entries.find((entry) => entry.path === 'snapshot.json').data).toString('utf8'));
  assert.ok(manifest.omissions.length > 0);
  for (const omission of manifest.omissions) {
    assert.equal(Object.keys(omission).every((key) => ['category', 'scope', 'path', 'reason'].includes(key)), true);
    assert.equal(Object.hasOwn(omission, 'subject'), false);
    assert.equal(Object.hasOwn(omission, 'slot'), false);
  }
  const decoded = await snapshotFromEntries(entries);
  const opened = await service.openVersion(version.id);
  const imported = await validateBackupImport(raw, { passphrase: PASSPHRASE, dshVersion: DSH_VERSION });
  assert.equal(imported.ok, true);
  assert.deepEqual(opened.snapshot.items, decoded.items);
  assert.deepEqual(imported.preview.snapshot.items, decoded.items);
});


test('round 5: a nameless captured row can be removed from the archive without invalidating its stats', async (t) => {
  const fixture = await profileFixture(t);
  const { service } = await makeBackups(t);
  const options = {
    profileDir: fixture.profileDir,
    dshHome: fixture.dshHome,
    agentsHome: fixture.agentsHome,
    inventory: {
      plugins: [], bundleOrder: [], rowOrder: [], rows: [],
      rowOmissions: [{ entryId: 'synthetic-unknown-entry', reason: 'row-id-unresolved' }],
    },
  };
  const captured = await captureSnapshot({ ...options, dshVersion: DSH_VERSION });
  assert.ok(captured.omissions.some((omission) => omission.subject === 'row' && omission.scope === '$'));
  assert.ok(captured.items.some((item) => item.key === 'file:instruction/agents-home/AGENTS.md'));
  const version = await service.captureAndBackup(options);
  const raw = await readFile(version.path);
  const entries = readZip(unseal(raw, PASSPHRASE));
  const legacyReader = await snapshotFromEntries(entries);
  const opened = await service.openVersion(version.id);
  const imported = await validateBackupImport(raw, { passphrase: PASSPHRASE, dshVersion: DSH_VERSION });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.deepEqual(opened.snapshot.items, legacyReader.items);
  assert.deepEqual(imported.preview.snapshot.items, legacyReader.items);
  assert.ok(legacyReader.omissions.length < captured.omissions.length);
  assert.equal(legacyReader.stats.omissionCount, legacyReader.omissions.length);
  assert.equal(JSON.stringify(legacyReader.omissions).includes('synthetic-unknown-entry'), false);
});

test('round 5: a fresh backup removes unsafe captured filenames but retains a safe relative path', async (t) => {
  const fixture = await profileFixture(t);
  const { service } = await makeBackups(t);
  await writeText(join(fixture.agentsHome, 'skills', 'file:'), 'unsafe\n');
  await writeText(join(fixture.agentsHome, 'skills', '~synthetic-profile'), 'unsafe\n');
  await writeText(join(fixture.agentsHome, 'skills', 'alpha', 'bad:name.md'), 'unsafe\n');
  await writeText(join(fixture.agentsHome, 'skills', 'alpha', 'large.md'), 'x'.repeat(300));
  const options = {
    profileDir: fixture.profileDir,
    dshHome: fixture.dshHome,
    agentsHome: fixture.agentsHome,
    limits: { maxFileBytes: 128 },
  };
  const captured = await captureSnapshot({ ...options, dshVersion: DSH_VERSION });
  for (const path of ['file:', '~synthetic-profile', 'alpha/bad:name.md']) {
    assert.ok(captured.omissions.some((omission) => omission.path === path && omission.reason === 'unsafe-path'), path);
  }
  assert.ok(captured.omissions.some((omission) => omission.path === 'alpha/large.md' && omission.reason === 'file-too-large'));
  const version = await service.captureAndBackup(options);
  const raw = await readFile(version.path);
  const entries = readZip(unseal(raw, PASSPHRASE));
  const opened = await service.openVersion(version.id);
  const imported = await validateBackupImport(raw, { passphrase: PASSPHRASE, dshVersion: DSH_VERSION });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  const omissions = (await snapshotFromEntries(entries)).omissions;
  const text = JSON.stringify(omissions);
  for (const path of ['file:', '~synthetic-profile', 'alpha/bad:name.md']) assert.equal(text.includes(path), false, text);
  assert.ok(omissions.some((omission) => omission.path === 'alpha/large.md'), text);
  assert.equal(opened.snapshot.stats.omissionCount, omissions.length);
});
