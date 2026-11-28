# Local encrypted backups (`src/backup`)

Device-local encrypted backup of the useful DSHSYNC payload. Backups reuse the
already reviewed portable snapshot allowlist (M4, `src/snapshot`) and the M2
ZIP/seal formats (`src/vault/zip.mjs`, `src/vault/seal.mjs`,
`src/vault/snapshot.mjs`). This module never talks to WebDAV, never reads the
live DSH data root, never writes target configuration and never reads or writes
Magpie archives.

## What is stored

`backupNow` accepts the exact object returned by `captureSnapshot` (M4). The
archive therefore contains only M4 portable items: `snapshot.json` plus
`files/<category>/<root>/<path>` entries. API keys, login state, device-private
Profile fields, credentials files, runtime diagnostics and paths are excluded by
M4 before the ZIP is sealed; M11 inherits that boundary rather than restating it.

Each version is one `DSHSEAL1` envelope (PBKDF2-SHA256 + AES-256-GCM) around
that ZIP, sealed with the user's independent backup passphrase. The passphrase
is supplied per service instance and is never written to disk.

## Settings

```js
import { createLocalBackupService } from '../../src/backup/index.mjs';

const service = await createLocalBackupService({
  directory: '/Users/me/DSHSYNC-Backups', // absolute, existing, dedicated folder
  passphrase,                              // independent from the vault passphrase
  // now: () => new Date(),               // injectable clock for tests/Desktop
});
```

- `DEFAULT_BACKUP_SETTINGS = { enabled: false, frequency: 'off', retain: 7 }`
- `BACKUP_FREQUENCIES = ['off', '1h', '6h', '1d', '1w']`; `0` is accepted as `'off'`.
- `BACKUP_RETENTION_OPTIONS = [3, 7, 14, 30]`.
- `validateBackupSettings` rejects unknown keys and unsupported values; it never
  coerces `null`, `'2h'` or `retain: 4`.
- Persisted state lives only in `<directory>/backup-settings.json` (mode 0600):
  `{ "schema": "dshsync/backup-settings@1", "settings": { "enabled", "frequency", "retain" } }`.
  It contains no passphrase and no remote/vault fields.

## Service contract

| Call | Result |
| ---- | ------ |
| `service.backupNow({ snapshot })` | `{ id, path, createdAt, createdAtIso, sizeBytes, envelopeSha256, schema, dshVersion, itemCount, fileCount, totalFileBytes, pruned, retained, pruneFailures }` |
| `service.captureAndBackup(captureOptions)` | Runs M4 `captureSnapshot(captureOptions)` then `backupNow`; same version shape. |
| `service.listVersions()` | Newest first: `{ id, createdAt, createdAtIso, sequence, sizeBytes, status: 'ok' \| 'corrupt' }`. No passphrase required. |
| `service.openVersion(id)` | `{ snapshot, metadata }` after unseal → ZIP → `snapshotFromEntries`; the snapshot is the same object shape M4/M5 consume. |
| `service.exportVersion(id)` | `{ id, filename, bytes, createdAtIso, envelopeSha256, sizeBytes }`; `bytes` is the stored sealed envelope. |
| `service.updateSettings({ enabled, frequency, retain })` | Validated settings, persisted atomically, returned. |
| `service.settings` | Current validated settings. |
| `service.planSchedule({ now, lastBackupAt })` | Pure `{ enabled, frequency, intervalMs, due, nextDueAt, lastBackupAt, reason }`. |
| `service.runScheduledBackup({ capture, now, lastBackupAt })` | `{ ran: false, reason, nextDueAt }` or `{ ran: true, reason: 'due', version, nextDueAt }`. |
| `service.validateImport(bytes, { dshVersion })` | `validateBackupImport` with the service passphrase. |

Top-level pure helper: `validateBackupImport(bytes, { passphrase, dshVersion })`.

### Cadence seam

`planBackupSchedule` is pure. The first run after enabling is due immediately;
after that a run becomes due once one full interval has elapsed since the newest
committed version (`lastBackupAt` defaults to the newest valid version).
`runScheduledBackup` performs at most one capture/commit and does not schedule
timers. Desktop owns the timer and calls it; while `enabled` is false or
`frequency` is `'off'` it returns `ran: false` without capturing or pruning.

### Version file names

```
dshsync-backup-<YYYYMMDDTHHMMSSZ>-<sequence>-<sha256-prefix-8>.dshbackup
```

`createdAt` comes from the injected clock. Collisions (same second, same or
different content) get the next sequence; `EEXIST` is retried, never overwritten.
Manually supplied archives made with the shared M2/M4 format can be dropped into
the folder under this name and are listed/opened by `openVersion`
(old-format compatibility is exercised by `test/backup/service.test.mjs`).

### Write, retention and rollback

1. M4 `snapshotEntries` validates the allowlist and file digests.
2. M2 `packSnapshot` creates the ZIP and seals it.
3. The envelope is written to a temporary file in the backup folder, fsynced,
   then published with an exclusive hard link and a directory fsync.
4. Only after that commit does retention run.

Retention keeps the newest `retain` versions and deletes only files that are
positively identified as ours: exact version name, regular (non-symlink) file,
`DSHSEAL1` magic and a sha256 prefix matching the name. Foreign files, look-alike
names and corrupt archives are preserved; corrupt own-named files are listed as
`status: 'corrupt'` and `openVersion` rejects them. A failed write (read-only
folder, packing failure, collision exhaustion) leaves the previous version and
unrelated files untouched and leaves no temporary file behind. Retention
failures after a successful commit are reported in `pruneFailures` instead of
rolling back a committed backup.

## Import preflight (no apply path)

```js
const result = await validateBackupImport(bytes, { passphrase, dshVersion });
// success
{ ok: true, code: 'ok', issues: [], applyPlan: null,
  preview: { format, schema, source, itemCount, fileCount, omissionCount,
             totalFileBytes, entries /* path/type/sizeBytes/sha256 */, snapshot } }
// failure
{ ok: false, code: 'WRONG_PASSPHRASE' | 'DSH_VERSION_MISMATCH' |
                'MALFORMED_ARCHIVE' | 'NOT_ENCRYPTED',
  issues, preview: null, applyPlan: null }
```

`applyPlan` is always `null`; this module has no import/apply method and writes
nothing to a target profile. The archive must match the exact current `dshVersion`
from trusted Desktop metadata. Wrong passphrase, mismatched DSH version,
malformed/extra-entry/raw-ZIP input and authentication failures all return
`preview: null` so no execution path can consume them.

## Desktop integration

1. Folder picker → absolute existing folder → `createLocalBackupService`.
2. Settings UI → `updateSettings` (defaults already `enabled:false`, `retain:7`).
3. "Back up now" → `captureAndBackup(captureOptions)`; works while auto is off.
4. Version list → `listVersions()`; row actions → `openVersion` / `exportVersion`
   (Desktop writes the exported envelope to the user-chosen destination).
5. Settings timer → `planSchedule` / `runScheduledBackup` with a trusted clock.
6. Import → `validateBackupImport`; show `preview` with explicit confirmation;
   application must go through the existing M5 Desktop transaction using
   `preview.snapshot`. M11 deliberately provides no apply step.

Failure codes from the service are `BackupError.code`: `INVALID_SETTINGS`,
`INVALID_FREQUENCY`, `INVALID_RETENTION`, `INVALID_TIME`, `INVALID_DIRECTORY`,
`INVALID_PASSPHRASE`, `INVALID_VERSION_ID`, `UNKNOWN_VERSION`, `CORRUPT_ARCHIVE`,
`INVALID_ARCHIVE`, `INVALID_SETTINGS_FILE`, `WRONG_PASSPHRASE`,
`MALFORMED_ARCHIVE`, `INVALID_CAPTURE`, `INVALID_ARCHIVE_INPUT`.

## Non-goals

- No Magpie UI, archive format or data access.
- No WebDAV/live backend, no remote sync, no changes to the DSH data root.
- No login/API-key/device-Profile backup option.
- No timers, daemons or project cron integration.
