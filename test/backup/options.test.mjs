import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKUP_FREQUENCIES,
  BACKUP_RETENTION_OPTIONS,
  DEFAULT_BACKUP_SETTINGS,
  BackupError,
  backupIntervalMs,
  planBackupSchedule,
  validateBackupSettings,
} from '../../src/backup/index.mjs';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function isBackupError(code) {
  return (error) => error instanceof BackupError && error.code === code;
}

test('accepts exactly the offered automatic backup frequencies 0/1h/6h/1d/1w', () => {
  assert.deepEqual([...BACKUP_FREQUENCIES], ['off', '1h', '6h', '1d', '1w']);
  assert.deepEqual(validateBackupSettings({ frequency: 0 }), { enabled: false, frequency: 'off', retain: 7 });
  for (const frequency of ['1h', '6h', '1d', '1w']) {
    const settings = validateBackupSettings({ enabled: true, frequency, retain: 14 });
    assert.deepEqual(settings, { enabled: true, frequency, retain: 14 });
  }
});

test('rejects unsupported frequency, retention and settings values instead of coercing them', () => {
  for (const frequency of ['2h', '12h', '30m', 'daily', 'weekly', '', null, 15]) {
    assert.throws(
      () => validateBackupSettings({ frequency }),
      isBackupError('INVALID_FREQUENCY'),
      `frequency ${JSON.stringify(frequency)}`,
    );
  }
  assert.deepEqual([...BACKUP_RETENTION_OPTIONS], [3, 7, 14, 30]);
  for (const retain of [0, 1, 2, 4, 5, 6, 8, 15, 31, '7', 7.5, null]) {
    assert.throws(
      () => validateBackupSettings({ retain }),
      isBackupError('INVALID_RETENTION'),
      `retain ${JSON.stringify(retain)}`,
    );
  }
  assert.throws(() => validateBackupSettings({ enabled: 'yes' }), isBackupError('INVALID_SETTINGS'));
  assert.throws(() => validateBackupSettings({ directory: '/tmp/x' }), isBackupError('INVALID_SETTINGS'));
  assert.throws(() => validateBackupSettings(null), isBackupError('INVALID_SETTINGS'));
});

test('defaults keep automatic backup off until enabled and retain the newest 7', () => {
  assert.deepEqual(DEFAULT_BACKUP_SETTINGS, { enabled: false, frequency: 'off', retain: 7 });
  assert.deepEqual(validateBackupSettings(), DEFAULT_BACKUP_SETTINGS);
  assert.deepEqual(validateBackupSettings({}), DEFAULT_BACKUP_SETTINGS);
  assert.deepEqual(validateBackupSettings({ enabled: false }), DEFAULT_BACKUP_SETTINGS);
});

test('maps every offered frequency to an exact interval and no interval when off', () => {
  assert.equal(backupIntervalMs('off'), null);
  assert.equal(backupIntervalMs(0), null);
  assert.equal(backupIntervalMs('1h'), HOUR);
  assert.equal(backupIntervalMs('6h'), 6 * HOUR);
  assert.equal(backupIntervalMs('1d'), DAY);
  assert.equal(backupIntervalMs('1w'), 7 * DAY);
});

test('pure schedule runs on first enable and then waits one full interval', () => {
  const now = new Date('2026-11-28T04:00:00Z');
  const disabled = planBackupSchedule({
    settings: { enabled: false, frequency: '6h', retain: 7 },
    now,
    lastBackupAt: null,
  });
  assert.equal(disabled.due, false);
  assert.equal(disabled.reason, 'disabled');
  assert.equal(disabled.nextDueAt, null);

  const off = planBackupSchedule({
    settings: { enabled: true, frequency: 'off', retain: 7 },
    now,
    lastBackupAt: null,
  });
  assert.equal(off.due, false);
  assert.equal(off.reason, 'frequency-off');
  assert.equal(off.nextDueAt, null);

  const first = planBackupSchedule({
    settings: { enabled: true, frequency: '6h', retain: 7 },
    now,
    lastBackupAt: null,
  });
  assert.equal(first.due, true);
  assert.equal(first.reason, 'due');
  assert.equal(first.intervalMs, 6 * HOUR);
  assert.equal(first.nextDueAt, now.getTime() + 6 * HOUR);

  const early = planBackupSchedule({
    settings: { enabled: true, frequency: '6h', retain: 7 },
    now: now.getTime() + 5 * HOUR,
    lastBackupAt: now.getTime(),
  });
  assert.equal(early.due, false);
  assert.equal(early.reason, 'not-due');
  assert.equal(early.nextDueAt, now.getTime() + 6 * HOUR);

  const due = planBackupSchedule({
    settings: { enabled: true, frequency: '6h', retain: 7 },
    now: now.getTime() + 6 * HOUR,
    lastBackupAt: now.getTime(),
  });
  assert.equal(due.due, true);
  assert.equal(due.reason, 'due');
});

test('schedule refuses an unusable clock instead of guessing', () => {
  assert.throws(
    () => planBackupSchedule({ settings: DEFAULT_BACKUP_SETTINGS, now: new Date(Number.NaN), lastBackupAt: null }),
    isBackupError('INVALID_TIME'),
  );
  assert.throws(
    () => planBackupSchedule({ settings: DEFAULT_BACKUP_SETTINGS, now: 0, lastBackupAt: 'yesterday' }),
    isBackupError('INVALID_TIME'),
  );
});

test('a recent manual version defers the first automatic run by one interval', () => {
  const now = new Date('2026-11-28T06:00:00Z');
  const manual = now.getTime() - 10 * 60 * 1000;
  const afterManual = planBackupSchedule({
    settings: { enabled: true, frequency: '1h', retain: 7 },
    now,
    lastBackupAt: manual,
  });
  assert.equal(afterManual.due, false);
  assert.equal(afterManual.reason, 'not-due');
  assert.equal(afterManual.nextDueAt, manual + HOUR);

  const noVersion = planBackupSchedule({
    settings: { enabled: true, frequency: '1h', retain: 7 },
    now,
    lastBackupAt: null,
  });
  assert.equal(noVersion.due, true);
  assert.equal(noVersion.reason, 'due');
});
