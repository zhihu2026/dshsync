import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createLocalBackupService } from '../../src/backup/index.mjs';
import {
  DSH_VERSION,
  PASSPHRASE,
  makeBackupService,
  makeCaptureProfile,
  makeTemp,
} from './helpers.mjs';

const HOUR = 60 * 60 * 1000;
const BASE_TIME = Date.parse('2026-11-28T06:00:00Z');

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

test('a recovered read failure is retried and cadence stays not-due', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  clock.current = BASE_TIME - 20 * 1000;
  const version = await service.captureAndBackup(profile.captureOptions);

  const reopened = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });

  await chmod(version.path, 0o000);
  const during = await reopened.listVersions();
  assert.equal(during.find((row) => row.id === version.id).status, 'unclassified');
  assert.equal(during.find((row) => row.id === version.id).reason, 'temporarily-unreadable');
  const duringCadence = await reopened.cadenceStatus();
  assert.equal(duringCadence.status, 'inconclusive');
  assert.equal(duringCadence.unresolved, 1);
  await assert.rejects(reopened.openVersion(version.id), (error) => error?.code === 'EACCES');

  await chmod(version.path, 0o600);
  const before = await lstat(version.path);
  const listed = await reopened.listVersions();
  const row = listed.find((entry) => entry.id === version.id);
  assert.equal(row.status, 'ok');
  assert.equal(row.createdAt, BASE_TIME - 20 * 1000);
  assert.equal(row.sizeBytes, before.size);

  const cadence = await reopened.cadenceStatus();
  assert.equal(cadence.status, 'ok');
  assert.equal(cadence.createdAt, BASE_TIME - 20 * 1000);

  const tick = await reopened.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, false);
  assert.equal(tick.reason, 'not-due');
  assert.equal((await reopened.listVersions()).length, 1);
  assert.equal(await exists(version.path), true);
  const opened = await reopened.openVersion(version.id);
  assert.equal(opened.metadata.id, version.id);
});

test('unreadable rows consume no authentication budget during recovery', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
    classificationLimit: 1,
  });
  clock.current = BASE_TIME - 20 * 1000;
  const version = await service.captureAndBackup(profile.captureOptions);
  const reopened = await createLocalBackupService({
    directory,
    passphrase: PASSPHRASE,
    dshVersion: DSH_VERSION,
    classificationLimit: 1,
  });

  await chmod(version.path, 0o000);
  const during = await reopened.cadenceStatus();
  assert.equal(during.status, 'inconclusive');
  assert.equal(during.unresolved, 1);
  assert.equal(during.scanned, 0);

  await service.updateSettings({ enabled: false });
  const disabledTick = await reopened.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(disabledTick.ran, false);
  await service.updateSettings({ enabled: true, frequency: '1h' });
  await chmod(version.path, 0o600);

  const after = await reopened.cadenceStatus();
  assert.equal(after.status, 'ok');
  assert.equal(after.createdAt, BASE_TIME - 20 * 1000);
  const tick = await reopened.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, false);
  assert.equal(tick.reason, 'not-due');
  assert.equal((await reopened.listVersions()).length, 1);
});
