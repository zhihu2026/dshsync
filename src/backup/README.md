# Local encrypted backups (`src/backup`)

Device-local encrypted backup of the useful DSHSYNC payload. Backups reuse the
reviewed portable snapshot capture (M4, `src/snapshot`) and the M2 ZIP/seal
formats (`src/vault/zip.mjs`, `src/vault/seal.mjs`, `src/vault/snapshot.mjs`).
This module never talks to WebDAV, never reads the live DSH data root, never
writes target configuration and never reads or writes Magpie archives.

The raw archive store is internal. The public module exposes only the service
and its pure helpers; there is no public raw-writer or caller-supplied
classifier entry point.

## Restore groups and version status

Each version is one `DSHSEAL1` envelope (PBKDF2-SHA256 + AES-256-GCM) around an
M4 portable snapshot ZIP. A restore group is the pair of the independent backup
passphrase and the exact DSH build (`dshVersion`). Versions from another
passphrase (`locked`) or another DSH build (`foreign`) are preserved and listed
but are never opened, exported, counted for cadence or deleted by retention.

One bounded authenticated classification is shared by list, read, export,
cadence and retention: envelope size/magic, seal authentication, M2 ZIP limits,
full snapshot layout/fingerprints, bounded source/omission/stat metadata and the
filename sha256 prefix. Authentication uses `crypto.pbkdf2` asynchronously with
M2's exported header/parameters, so routine list/cadence scans do not occupy the
Desktop event loop; M2 itself is unchanged. Results are cached per
id/mtime/size for routine scans.

`listVersions` statuses:

- `ok` — authenticated, filename digest matches, valid snapshot, same passphrase
  and same DSH build; the only normally usable restore point.
- `locked` — sealed with another passphrase; preserved, not counted/deleted.
- `foreign` — authentic but from another DSH build; carries `dshVersion`.
- `corrupt` — bad name/digest, authentication/format/snapshot/metadata failure or
  oversize; preserved and never exported/opened.
- `unclassified` — beyond the bounded classification scan (200 own-named files);
  preserved. `verifyVersion(id)` performs one on-demand authenticated
  verification, and `openVersion`/`exportVersion` perform their own single
  verification, so a capped row can become usable when requested. The UI should
  show `unclassified` with a Verify action rather than offering open/export
  unconditionally. Retention is skipped while any such row remains.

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

The only production writer is `captureAndBackup`. It captures internally with M4
`captureSnapshot` using the default trusted portability policy and fixed
`os`/`profile`; callers never supply a snapshot object, renderer profile values,
`policy`, `dshVersion`, `source` or `snapshot`. Allowed capture options:

`profileDir, dshHome, agentsHome, inventory, pluginConfigs, approvedSourceRoots,
privatePaths, hostCwd, hostHome, limits, excludePackages`

The captured source must match
`{kind:'dsh-desktop', dshVersion, os, profile:'desktop'}`, item/omission counts
are bounded, omission/stat metadata must be internally consistent, and the
snapshot layout/fingerprints are revalidated before sealing.

### Calls

| Call | Result |
| ---- | ------ |
| `service.captureAndBackup(captureOptions)` | Version object (below). |
| `service.runScheduledBackup({ captureOptions, now, lastBackupAt })` | `{ran:false,reason,nextDueAt,plan}` or `{ran:true,version,nextDueAt,plan}`; captures internally. |
| `service.listVersions()` | Newest first, bounded projection: `{id, createdAt, createdAtIso, sequence, sizeBytes, status, reason?, dshVersion?}`. No paths/private data. |
| `service.verifyVersion(id)` | Single authenticated classification: `{id,status,reason,sizeBytes,dshVersion?}`. |
| `service.openVersion(id)` | `{snapshot, metadata}` after one authenticated classification; `ok` only. |
| `service.exportVersion(id)` | `{filename, bytes, createdAtIso, envelopeSha256, sizeBytes}`; sealed envelope, `ok` only. |
| `service.updateSettings(patch)` | Validated settings persisted atomically and returned. |
| `service.settings` | Current validated settings. |
| `service.planSchedule({ now, lastBackupAt })` | Pure `{enabled, frequency, intervalMs, due, nextDueAt, lastBackupAt, reason}`. |
| `service.validateImport(bytes, {dshVersion?})` | Pure import preflight with the service passphrase and trusted version. |

Version object: `{id, path, createdAt, createdAtIso, sizeBytes, envelopeSha256,
schema, dshVersion, itemCount, fileCount, totalFileBytes, durable, durability,
retention:{pruned,retained,failures,skipped}}`.

`createdAt`/`createdAtIso` are canonical whole UTC seconds, identical after
publication, reopen, list and cadence reconstruction. A manual or scheduled
backup requested at `now` with subsecond precision is stamped at the enclosing
whole second; `nextDueAt` is computed from that committed value
(`committed createdAt + interval`), never from a stale pre-commit plan.

## Settings and folder ownership

- `DEFAULT_BACKUP_SETTINGS = {enabled:false, frequency:'off', retain:7}`.
- `BACKUP_FREQUENCIES = ['off','1h','6h','1d','1w']` (`0` → `off`);
  `BACKUP_RETENTION_OPTIONS = [3,7,14,30]`; strict validation, no coercion.
- Stored only in `<directory>/backup-settings.json` (0600):
  `{ "schema": "dshsync/backup-settings@1", "settings": { "enabled", "frequency", "retain" } }`,
  with no passphrase/remote fields. The file must be a verified regular file
  (symlinks and non-regular entries are refused), must contain exactly `schema`
  and `settings`, and the payload must contain exactly the three settings keys.
  First publication is exclusive; later replacements only happen over an owned
  file. `readBackupSettings(folder)`/`loadBackupSettings(folder)` work without
  WebDAV state.
- A foreign, partial or malformed settings file is never adopted or overwritten
  (`INVALID_SETTINGS_FILE`). With an owned file present, an explicit `settings`
  option must match it (`SETTINGS_CONFLICT`), otherwise the file is authoritative.

## Cadence

`planBackupSchedule` is pure; M11 never starts timers. If no valid `ok` version
exists, the first tick after enabling is due immediately. If a manual or
automatic `ok` version exists (including one made just before enabling), the
first automatic run is due one full interval after that version; manual backup
therefore defers the first automatic run. `runScheduledBackup` short-circuits
disabled and `frequency:'off'` polling before any folder scan, captures at most
once and returns a post-commit deadline. Disabled/off scheduling captures and
prunes nothing.

## Publication, durability and coordination

1. Capture/validate the snapshot, build the ZIP and seal it.
2. Acquire the same-directory coordinator entry `.dshsync-backup.lock` with a
   bounded wait (`lockWaitMs`). Every wait path is deadline-bounded.
3. Write a dot-prefixed temporary file, fsync it, hard-link it to the final
   collision-free version name and fsync the directory.
4. Verify the actual sealed replacement through the same authenticated
   classifier; if it is not a valid `ok` same-group version, retention is skipped
   (`skipped:'replacement-unverified'`).
5. Retention runs only inside the same lock and only with positive directory
   fsync evidence, and always keeps the just-committed version even if the local
   clock moved backward. Outcomes: `skipped:null` (ran),
   `'durability-unconfirmed'`, `'replacement-unverified'`,
   `'classification-limit'`. Deletion failures are reported in
   `retention.failures`.
6. Retention keeps up to `retain` `ok` versions of the same restore group,
   including the just-committed version, and deletes only those; `locked`,
   `foreign`, `corrupt`, `unclassified` and unrelated files are never deleted.

The coordinator is never force-recovered: a pre-existing lock file or directory
is treated as an ambiguous foreign entry and is left byte-for-byte intact. If
the lock cannot be acquired within the bounded wait, the call fails
`BACKUP_BUSY` without publishing. An abandoned lock created by a crashed writer
therefore requires explicit user/owner removal; M11 never deletes it
automatically. There is no lease that another writer can outlive.

Version names:
`dshsync-backup-<YYYYMMDDTHHMMSSZ>-<sequence>-<sha256-prefix-8>.dshbackup`.
Shared M2/M4 archives dropped into the folder under such a name are classified
and opened when they belong to the current restore group.

## Import preflight (no apply path)

`validateBackupImport(bytes, {passphrase, dshVersion})` shares the same bounded
authenticated inspection as the store. Preview counts and total file bytes are
derived from the verified archive entries, never copied from untrusted manifest
stats; omission/stat metadata must pass the same bounded consistency check.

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
2. Settings UI → `updateSettings` (defaults are already off/7); surface
   `SETTINGS_CONFLICT`/`INVALID_SETTINGS_FILE` as folder-owned refusal.
3. Manual backup and scheduled backup → `captureAndBackup` /
   `runScheduledBackup` with owner-only M4 capture options.
4. Version list → `listVersions`; enable `openVersion`/`exportVersion` only for
   `ok`; for `unclassified` offer `verifyVersion` first. Show `locked`/`foreign`/
   `corrupt` with explanations and never delete/export their bytes.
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
