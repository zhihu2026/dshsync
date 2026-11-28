import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BackupError,
  createLocalBackupService,
  versionFileName,
} from '../../src/backup/index.mjs';
import { MAX_BACKUP_ARCHIVE_BYTES } from '../../src/backup/classify.mjs';
import {
  DSH_VERSION,
  PASSPHRASE,
  installArchive,
  makeBackupService,
  makeCaptureProfile,
  makeSnapshot,
  makeTemp,
  writeBytes,
} from './helpers.mjs';

const HOUR = 60 * 60 * 1000;
const BASE_TIME = Date.parse('2026-11-28T06:00:00Z');

function isBackupError(code) {
  return (error) => error instanceof BackupError && error.code === code;
}

async function exists(path) {
  try {
    await (await import('node:fs/promises')).lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function installOversized(directory, createdAt) {
  const id = versionFileName({
    createdAt,
    sequence: 1,
    digest8: '00000000',
  });
  const path = join(directory, id);
  await writeFile(path, Buffer.alloc(0));
  await truncate(path, MAX_BACKUP_ARCHIVE_BYTES + 1);
  return { id, path };
}

async function installInvalidRows(directory, count, createdAt = new Date(BASE_TIME)) {
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    const bytes = Buffer.from(`invalid archive row ${index}\n`);
    const digest8 = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    const id = versionFileName({ createdAt, sequence: index + 1, digest8 });
    const path = join(directory, id);
    await writeBytes(path, bytes, 0o600);
    rows.push({ id, path });
  }
  return rows;
}

test('an oversized archive verifies corrupt and does not block cadence', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
    classificationLimit: 1,
  });
  await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# locked newest\n' }),
    passphrase: 'another independent passphrase',
    createdAt: new Date(BASE_TIME),
    sequence: 1,
  });
  const oversized = await installOversized(directory, new Date(BASE_TIME - HOUR));
  const valid = await installArchive(directory, {
    snapshot: makeSnapshot({ agentsText: '# older valid\n' }),
    createdAt: new Date(BASE_TIME - 2 * HOUR),
    sequence: 1,
  });
  clock.current = BASE_TIME;

  assert.equal((await service.verifyVersion(valid.id)).status, 'ok');
  const oversizedStatus = await service.verifyVersion(oversized.id);
  assert.equal(oversizedStatus.status, 'corrupt');
  assert.equal(oversizedStatus.reason, 'archive-too-large');

  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === oversized.id).status, 'corrupt');
  await assert.rejects(service.openVersion(oversized.id), isBackupError('CORRUPT_ARCHIVE'));
  await assert.rejects(service.exportVersion(oversized.id), isBackupError('CORRUPT_ARCHIVE'));

  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'ok');
  assert.equal(cadence.createdAt, BASE_TIME - 2 * HOUR);
  const tick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, true);
  assert.equal(await exists(oversized.path), true);
  const opened = await service.openVersion(tick.version.id);
  assert.equal(opened.metadata.id, tick.version.id);
});

test('513 verified invalid rows conclude empty and allow automatic backup', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  const rows = await installInvalidRows(directory, 513);
  clock.current = BASE_TIME;
  for (const row of rows) {
    const status = await service.verifyVersion(row.id);
    assert.equal(status.status, 'corrupt');
  }

  const listed = await service.listVersions();
  assert.equal(listed.length, 513);
  assert.equal(listed.every((row) => row.status === 'corrupt'), true);
  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'empty');
  const tick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, true);
  const opened = await service.openVersion(tick.version.id);
  assert.equal(opened.metadata.id, tick.version.id);
});

test('automatic cadence progresses within budget without prior Verify', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
    classificationLimit: 200,
  });
  await installInvalidRows(directory, 450);
  clock.current = BASE_TIME;

  const first = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(first.ran, false);
  assert.equal(first.reason, 'classification-inconclusive');
  assert.equal(first.cadence.unresolved, 250);

  await service.listVersions();

  const second = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(second.ran, false);
  assert.equal(second.reason, 'classification-inconclusive');
  assert.equal(second.cadence.unresolved, 50);

  const third = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(third.ran, true);
  const opened = await service.openVersion(third.version.id);
  assert.equal(opened.metadata.id, third.version.id);
});
