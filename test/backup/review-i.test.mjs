import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, rename } from 'node:fs/promises';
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

async function makeHolding(t) {
  const root = await makeTemp(t, 'holding');
  const holding = join(root, 'holding');
  await mkdir(holding);
  return holding;
}

test('direct lookup of an absent archive invalidates its cached observation', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  const holding = await makeHolding(t);

  clock.current = BASE_TIME - 20 * 1000;
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal((await service.listVersions()).find((row) => row.id === version.id).status, 'ok');

  const holdingPath = join(holding, version.id);
  await rename(version.path, holdingPath);
  await assert.rejects(service.verifyVersion(version.id), (error) => error?.code === 'UNKNOWN_VERSION');
  assert.equal(await exists(holdingPath), true);

  await rename(holdingPath, version.path);
  await chmod(version.path, 0o000);

  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === version.id).status, 'unclassified');
  assert.equal(listed.find((row) => row.id === version.id).reason, 'temporarily-unreadable');
  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'inconclusive');
  assert.equal(cadence.unresolved, 1);
  const dueTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: DEADLINE,
  });
  assert.equal(dueTick.ran, false);
  assert.equal(dueTick.reason, 'classification-inconclusive');

  await chmod(version.path, 0o600);
  const recovered = await service.listVersions();
  assert.equal(recovered.find((row) => row.id === version.id).status, 'ok');
  const cadenceAfter = await service.cadenceStatus();
  assert.equal(cadenceAfter.status, 'ok');
  assert.equal(cadenceAfter.createdAt, BASE_TIME - 20 * 1000);
  // The due time has passed while the file was away; the recovered probe makes
  // cadence `ok` at the original timestamp, so this tick is legitimately due.
  const nextTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: DEADLINE,
  });
  assert.equal(nextTick.ran, true);
  assert.equal(nextTick.version.createdAt, DEADLINE);
  assert.equal(await exists(version.path), true);
  assert.equal((await service.listVersions()).length, 2);
  const opened = await service.openVersion(version.id);
  assert.equal(opened.metadata.id, version.id);
});

test('a complete empty listing invalidates observations and pauses a due tick', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  const holding = await makeHolding(t);

  clock.current = BASE_TIME - 20 * 1000;
  const version = await service.captureAndBackup(profile.captureOptions);
  assert.equal((await service.listVersions()).find((row) => row.id === version.id).status, 'ok');

  const holdingPath = join(holding, version.id);
  await rename(version.path, holdingPath);
  assert.deepEqual(await service.listVersions(), []);
  const cadenceWhileAway = await service.cadenceStatus();
  assert.equal(cadenceWhileAway.status, 'empty');

  await rename(holdingPath, version.path);
  await chmod(version.path, 0o000);

  const listed = await service.listVersions();
  assert.equal(listed.find((row) => row.id === version.id).status, 'unclassified');
  assert.equal(listed.find((row) => row.id === version.id).reason, 'temporarily-unreadable');
  const paused = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: DEADLINE,
  });
  assert.equal(paused.ran, false);
  assert.equal(paused.reason, 'classification-inconclusive');

  await chmod(version.path, 0o600);
  const recovered = await service.listVersions();
  assert.equal(recovered.find((row) => row.id === version.id).status, 'ok');
  const cadenceAfter = await service.cadenceStatus();
  assert.equal(cadenceAfter.status, 'ok');
  assert.equal(cadenceAfter.createdAt, BASE_TIME - 20 * 1000);
  const dueTick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: DEADLINE,
  });
  assert.equal(dueTick.ran, true);
  assert.equal(dueTick.version.createdAt, DEADLINE);
  assert.equal(dueTick.nextDueAt, DEADLINE + HOUR);
  const reopened = await service.openVersion(version.id);
  assert.equal(reopened.metadata.id, version.id);
});

test('a readable return is re-read fresh even though it was observed before', async (t) => {
  const profile = await makeCaptureProfile(t);
  const { service, directory, clock } = await makeBackupService(t, {
    settings: { enabled: true, frequency: '1h', retain: 7 },
  });
  const holding = await makeHolding(t);

  clock.current = BASE_TIME - 20 * 1000;
  const version = await service.captureAndBackup(profile.captureOptions);

  const holdingPath = join(holding, version.id);
  await rename(version.path, holdingPath);
  assert.deepEqual(await service.listVersions(), []);

  await rename(holdingPath, version.path);
  // Cadence is the FIRST probe after the return: it must authenticate the
  // returned archive fresh (scanned 1), proving the empty listing invalidated
  // the old cached fact.
  const cadence = await service.cadenceStatus();
  assert.equal(cadence.status, 'ok');
  assert.equal(cadence.createdAt, BASE_TIME - 20 * 1000);
  assert.equal(cadence.scanned, 1);
  assert.equal(cadence.unresolved, 0);

  // The second probe reuses the completed observation from the first.
  const second = await service.cadenceStatus();
  assert.equal(second.status, 'ok');
  assert.equal(second.createdAt, BASE_TIME - 20 * 1000);
  assert.equal(second.scanned, 0);
  assert.equal(second.unresolved, 0);

  const listed = await service.listVersions();
  const row = listed.find((entry) => entry.id === version.id);
  assert.equal(row.status, 'ok');
  assert.equal(row.createdAt, BASE_TIME - 20 * 1000);
  const tick = await service.runScheduledBackup({
    captureOptions: profile.captureOptions,
    now: BASE_TIME,
  });
  assert.equal(tick.ran, false);
  assert.equal(tick.reason, 'not-due');
  assert.equal((await service.listVersions()).length, 1);
});
