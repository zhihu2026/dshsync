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

test('direct Verify read failure invalidates the cached ok without Verify recovery', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });

  clock.current = BASE_TIME - 20 * 1000;
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal((await service.listVersions()).find((row) => row.id === version.id).status, 'ok');

  await chmod(version.path, 0o000);
  await assert.rejects(
    service.verifyVersion(version.id),
    (error) => error?.code === 'EACCES',
  );

  const listed = await service.listVersions();
  const row = listed.find((entry) => entry.id === version.id);
  assert.equal(row.status, 'unclassified');
  assert.equal(row.reason, 'temporarily-unreadable');

  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'inconclusive');
  assert.equal(cadence.unresolved, 1);
  assert.equal(cadence.scanned, 0);

  const dueTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: DEADLINE,
  });
  assert.equal(dueTick.ran, false);
  assert.equal(dueTick.reason, 'classification-inconclusive');
  assert.equal((await service.listVersions()).length, 1);
  assert.equal(await exists(version.path), true);
});

test('after permissions recover the due tick publishes without explicit Verify', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });

  clock.current = BASE_TIME - 20 * 1000;
  const original = await service.captureAndBackup(profile.captureOptions);
  const originalStat = await lstat(original.path);

  await chmod(original.path, 0o000);
  await assert.rejects(
    service.verifyVersion(original.id),
    (error) => error?.code === 'EACCES',
  );
  const paused = await service.cadenceStatus();
  assert.equal(paused.status, 'inconclusive');

  await chmod(original.path, 0o600);
  const restored = await lstat(original.path);
  assert.equal(restored.ino, originalStat.ino);
  assert.equal(restored.dev, originalStat.dev);
  assert.equal(restored.size, originalStat.size);
  assert.equal(restored.mtimeMs, originalStat.mtimeMs);

  const recovered = await service.listVersions();
  assert.equal(recovered.find((row) => row.id === original.id).status, 'ok');

  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'ok');
  assert.equal(cadence.createdAt, BASE_TIME - 20 * 1000);

  const dueTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: DEADLINE,
  });
  assert.equal(dueTick.ran, true);
  assert.equal(dueTick.version.createdAt, DEADLINE);
  assert.equal(dueTick.nextDueAt, DEADLINE + HOUR);
  const opened = await service.openVersion(dueTick.version.id);
  assert.equal(opened.metadata.id, dueTick.version.id);
  const reopenedOriginal = await service.openVersion(original.id);
  assert.equal(reopenedOriginal.metadata.id, original.id);
});

test('direct export read failure also invalidates the cached ok', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });

  clock.current = BASE_TIME - 20 * 1000;
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal((await service.listVersions()).find((row) => row.id === version.id).status, 'ok');

  await chmod(version.path, 0o000);
  await assert.rejects(
    service.exportVersion(version.id),
    (error) => error?.code === 'EACCES',
  );
  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'inconclusive');
  assert.equal(cadence.unresolved, 1);

  await chmod(version.path, 0o600);
  const recovered = await service.listVersions();
  assert.equal(recovered.find((row) => row.id === version.id).status, 'ok');
  const tick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, false);
  assert.equal(tick.reason, 'not-due');
});
