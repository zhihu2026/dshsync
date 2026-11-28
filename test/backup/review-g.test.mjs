import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat } from 'node:fs/promises';
import { createLocalBackupService } from '../../src/backup/index.mjs';
import {
  DSH_VERSION,
  PASSPHRASE,
  makeBackupService,
  makeCaptureProfile,
} from './helpers.mjs';

const HOUR = 60 * 60 * 1000;
const BASE_TIME = Date.parse('2026-11-28T06:00:00Z');
const DEADLINE = BASE_TIME + HOUR;

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

test('retention observing a transient read failure keeps cadence recovering without Verify', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });

  clock.current = BASE_TIME - 20 * 1000;
  const original = await service.captureAndBackup(profile.captureOptions);
  assert.equal(original.durable, true);

  await chmod(original.path, 0o000);

  clock.current = BASE_TIME - HOUR;
  const earlier = await service.captureAndBackup(profile.captureOptions);
  assert.equal(earlier.durable, true);
  assert.equal(earlier.createdAt, BASE_TIME - HOUR);

  assert.equal(await exists(original.path), true);
  assert.equal(await exists(earlier.path), true);

  await chmod(original.path, 0o600);
  const before = await lstat(original.path);
  const identityUnchanged = before.ino === (await lstat(original.path)).ino;

  const listed = await service.listVersions();
  const originalRow = listed.find((row) => row.id === original.id);
  assert.equal(originalRow.status, 'ok');
  assert.equal(originalRow.createdAt, BASE_TIME - 20 * 1000);
  assert.equal(listed.find((row) => row.id === earlier.id).status, 'ok');

  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'ok');
  assert.equal(cadence.createdAt, BASE_TIME - 20 * 1000);
  assert.equal(cadence.unresolved, 0);
  assert.ok(identityUnchanged);

  const dueTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: DEADLINE,
  });
  assert.equal(dueTick.ran, true);
  assert.equal(dueTick.version.createdAt, DEADLINE);
  assert.equal(dueTick.nextDueAt, DEADLINE + HOUR);

  const after = await service.listVersions();
  assert.equal(after.find((row) => row.id === original.id).status, 'ok');
  assert.equal(after.find((row) => row.id === earlier.id).status, 'ok');
  assert.equal(await exists(original.path), true);
  assert.equal(await exists(earlier.path), true);
  const reopenedOriginal = await service.openVersion(original.id);
  assert.equal(reopenedOriginal.metadata.id, original.id);
  const reopenedEarlier = await service.openVersion(earlier.id);
  assert.equal(reopenedEarlier.metadata.id, earlier.id);
});

test('a fresh unresolved observation invalidates the older cached fact at the shared boundary', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });

  clock.current = BASE_TIME - 20 * 1000;
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal((await service.listVersions()).find((row) => row.id === version.id).status, 'ok');

  await chmod(version.path, 0o000);
  clock.current = BASE_TIME - HOUR;
  await service.captureAndBackup(profile.captureOptions);
  assert.equal(await exists(version.path), true);

  await chmod(version.path, 0o600);
  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'ok');
  assert.equal(cadence.createdAt, BASE_TIME - 20 * 1000);
  const tick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, false);
  assert.equal(tick.reason, 'not-due');
  void directory;
});
