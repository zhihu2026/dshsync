# Local encrypted backups (`src/backup`)

Device-local encrypted backup of the useful DSHSYNC payload. Backups reuse the
reviewed portable snapshot capture (M4, `src/snapshot`) and the M2 ZIP/seal
formats (`src/vault/zip.mjs`, `src/vault/seal.mjs`, `src/vault/snapshot.mjs`).
This module never talks to WebDAV, never reads the live DSH data root, never
writes target configuration and never reads or writes Magpie archives.

## Version/restore groups

Each version is one `DSHSEAL1` envelope (PBKDF2-SHA256 + AES-256-GCM) around an
M4 portable snapshot ZIP. A restore group is the pair of the independent backup
passphrase and the exact DSH build (`dshVersion`). Versions from another
passphrase (`locked`) or another DSH build (`foreign`) are preserved and listed
but are never opened, exported, counted for cadence or deleted by retention.

## Service

```js
import { createLocalBackupService, validateBackupDirectory } from '../../src/backup/index.mjs';

const directory = await validateBackupDirectory('/Users/me/DSHSYNC-Backups');
const service = await createLocalBackupService({
  directory,        // existing absolute dedicated folder; never auto-created
  passphrase,       // independent backup passphrase, never persisted
  dshVersion,       // exact trusted Desktop version
  now,              // optional injectable clock; M7 passes the real clock
  lockWaitMs,       // optional bounded coordinator wait (default 1000)
  syncDirectory,    // optional deterministic fsync seam for tests/integration
});
```

There is exactly one production writer, `captureAndBackup`. It captures
internally with M4 `captureSnapshot` using the default trusted portability policy
and fixed `os`/`profile`; callers never supply a snapshot object, renderer profile
values, `policy`, `dshVersion`, `source` or `snapshot`. Allowed capture options:

`profileDir, dshHome, agentsHome, inventory, pluginConfigs, approvedSourceRoots,
privatePaths, hostCwd, hostHome, limits, excludePackages`

The captured source is checked against the positive schema
`{kind:'dsh-desktop', dshVersion, os, profile:'desktop'}`, item/omission counts
are bounded and the snapshot layout/fingerprints are revalidated before sealing.

### Calls

| Call | Result |
| ---- | ------ |
| `service.captureAndBackup(captureOptions)` | Version object (below). |
| `service.runScheduledBackup({ captureOptions, now, lastBackupAt })` | `{ran:false,reason,nextDueAt}` or `{ran:true,version,nextDueAt}`; captures internally. |
| `service.listVersions()` | Newest first, bounded projection: `{id, createdAt, createdAtIso, sequence, sizeBytes, status, reason?, dshVersion?}`. No paths/private data. |
| `service.openVersion(id)` | `{snapshot, metadata}` only for `ok`. |
| `service.exportVersion(id)` | `{filename, bytes, createdAtIso, envelopeSha256, sizeBytes}` only for `ok`; sealed envelope, no re-seal, no plaintext. |
| `service.updateSettings(patch)` | Validated settings persisted atomically and returned. |
| `service.settings` | Current validated settings. |
| `service.planSchedule({ now, lastBackupAt })` | Pure `{enabled, frequency, intervalMs, due, nextDueAt, lastBackupAt, reason}`. |
| `service.validateImport(bytes, {dshVersion?})` | Pure import preflight with the service passphrase and trusted version. |

Version object: `{id, path, createdAt, createdAtIso, sizeBytes, envelopeSha256,
schema, dshVersion, itemCount, fileCount, totalFileBytes, durable, durability,
retention:{pruned,retained,failures,skipped}}`.

`listVersions` statuses:

- `ok` — authenticated with this passphrase, full snapshot valid, filename digest
  matches the bytes, same DSH build; the only usable restore point.
- `locked` — sealed with another passphrase; preserved, not counted/deleted.
- `foreign` — authentic but from another DSH build; carries `dshVersion`; preserved.
- `corrupt` — bad name/digest, authentication/format/snapshot failure or oversize;
  preserved and never exported/opened.
- `unclassified` — beyond the bounded classification scan (200 own-named files);
  preserved, and retention is skipped while any remain.

## Settings and folder ownership

- `DEFAULT_BACKUP_SETTINGS = {enabled:false, frequency:'off', retain:7}`.
- `BACKUP_FREQUENCIES = ['off','1h','6h','1d','1w']` (`0` → `off`);
  `BACKUP_RETENTION_OPTIONS = [3,7,14,30]`; strict validation, no coercion.
- Stored only in `<directory>/backup-settings.json` (0600):
  `{ "schema": "dshsync/backup-settings@1", "settings": { "enabled", "frequency", "retain" } }`,
  with no passphrase/remote fields. `readBackupSettings(folder)` and
  `loadBackupSettings(folder)` work without WebDAV state.
- A foreign or malformed settings file is never adopted or overwritten
  (`INVALID_SETTINGS_FILE`). With an owned file present, an explicit `settings`
  option must match it (`SETTINGS_CONFLICT`), otherwise the file is authoritative.
  `updateSettings` re-checks ownership before replacing.

## Cadence

`planBackupSchedule` is pure; M11 never starts timers. If no valid `ok` version
exists, the first tick after enabling is due immediately. If a manual or automatic
`ok` version exists (including one made just before enabling), the first automatic
run is due one full interval after that version; manual backup therefore defers
the first automatic run. After a successful run `nextDueAt = committed createdAt +
interval`, and the explicit `now` stamps the committed version. Disabled or `off`
scheduling captures and prunes nothing.

## Publication, durability and coordination

1. Capture/validate the snapshot, build the ZIP and seal it.
2. Acquire the same-directory coordinator lock `.dshsync-backup.lock` (bounded
   `lockWaitMs`); if it cannot be acquired, fail `BACKUP_BUSY` without publishing.
3. Write a dot-prefixed temporary file, fsync it, hard-link it to the final
   collision-free version name and fsync the directory.
4. Retention runs only inside the same lock and only with positive directory
   fsync evidence. If durability cannot be confirmed, the new version is kept and
   retention is skipped (`skipped:'durability-unconfirmed'`). If a stale
   coordinator was recovered, retention is also skipped
   (`skipped:'coordinator-recovered'`). If the bounded classification cannot cover
   every candidate, retention is skipped (`skipped:'classification-limit'`).
5. Retention keeps the newest `retain` `ok` versions of the same restore group and
   deletes only those; `locked`, `foreign`, `corrupt`, `unclassified` and
   unrelated files are never deleted. Deletion failures are reported in
   `retention.failures`.

Version names remain
`dshsync-backup-<YYYYMMDDTHHMMSSZ>-<sequence>-<sha256-prefix-8>.dshbackup`.
Shared M2/M4 archives dropped into the folder under such a name are classified
and opened when they belong to the current restore group.

## Import preflight (no apply path)

`validateBackupImport(bytes, {passphrase, dshVersion})` shares the same bounded
authenticated inspection as the store:

- success: `{ok:true, code:'ok', issues:[], preview, applyPlan:null}`, where
  `preview` is `{format, schema, source, itemCount, fileCount, omissionCount,
  totalFileBytes, entries, snapshot}`;
- failure: `{ok:false, code, issues, preview:null, applyPlan:null}` with codes
  `WRONG_PASSPHRASE`, `DSH_VERSION_MISMATCH`, `NOT_ENCRYPTED`,
  `MALFORMED_ARCHIVE`.

`applyPlan` is always `null`; M11 has no import/apply method and writes nothing to
a target profile. Desktop must show the bounded preview, obtain explicit
confirmation and use the existing M5 transaction with `preview.snapshot`.

Envelope bound: `SEAL_LIMITS.maxEnvelopeBytes` (536,870,981 bytes) for export and
import; ZIP and snapshot limits from M2/M4 apply inside.

## Desktop integration

1. Folder picker → `validateBackupDirectory` → `createLocalBackupService`.
2. Settings UI → `updateSettings` (defaults are already off/7).
3. Manual backup and scheduled backup → `captureAndBackup` /
   `runScheduledBackup` with owner-only M4 capture options.
4. Version list → `listVersions`; enable `openVersion`/`exportVersion` only for
   `ok`; show `locked`/`foreign`/`corrupt`/`unclassified` with explanations.
5. Export destination writing is Desktop's job; import is preview-only here.
6. M7 owns one backup timer (separate from the WebDAV timer) and passes the real
   clock; M11 stays timer-free.

## Failure codes

`INVALID_SETTINGS`, `INVALID_SETTINGS_FILE`, `SETTINGS_CONFLICT`,
`INVALID_FREQUENCY`, `INVALID_RETENTION`, `INVALID_TIME`, `INVALID_DIRECTORY`,
`INVALID_PASSPHRASE`, `INVALID_DSH_VERSION`, `INVALID_CAPTURE_OPTIONS`,
`INVALID_SNAPSHOT`, `INVALID_SNAPSHOT_SOURCE`, `INVALID_VERSION_ID`,
`UNKNOWN_VERSION`, `LOCKED_ARCHIVE`, `FOREIGN_VERSION`, `CORRUPT_ARCHIVE`,
`BACKUP_BUSY`, `INVALID_CAPTURE`, `INVALID_ARCHIVE_INPUT`, `WRONG_PASSPHRASE`,
`MALFORMED_ARCHIVE`.

## Non-goals

- No Magpie UI, archive format or data access.
- No WebDAV/live backend, no remote sync, no changes to the DSH data root.
- No login/API-key/device-Profile backup option, no caller-supplied snapshot.
- No timers, daemons or project cron integration.
