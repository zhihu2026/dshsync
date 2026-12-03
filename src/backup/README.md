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
filename sha256 prefix. Authentication uses Node `pbkdf2` asynchronously with
M2's exported header/parameters, so routine list/cadence scans do not occupy the
Desktop event loop; M2 itself is unchanged. Routine list results are a bounded
observation cache (up to 4096 entries) keyed by id/mtime/size/inode/device;
`verifyVersion` rewrites that entry with the freshly observed status, and routine
list/cadence scans never clear the whole cache. Observations whose identity
changed are discarded on lookup. At the 4096 cap the oldest observation is
evicted; cadence then reports remaining unknown rows and can re-authenticate them
within its per-call budget, while retention is unaffected and always re-reads
fresh bytes. Destructive retention never consumes this cache: it re-reads and
re-authenticates every candidate fresh, reuses only the just-published
replacement when its identity still matches, and checks
inode/device/size/mtime again immediately before any unlink. An oversized file
(over `SEAL_LIMITS.maxEnvelopeBytes`) is deterministically `corrupt` without
authentication; `verifyVersion` returns that status, while `openVersion`/
`exportVersion` still refuse it.

`listVersions` statuses:

- `ok` — authenticated, filename digest matches, valid snapshot, same passphrase
  and same DSH build; the only normally usable restore point.
- `locked` — sealed with another passphrase; preserved, not counted/deleted.
- `foreign` — authentic but from another DSH build; carries `dshVersion`.
- `corrupt` — bad name/digest, authentication/format/snapshot/metadata failure or
  oversize; preserved and never exported/opened.
- `unclassified` — beyond the bounded classification scan (200 own-named files by
  default) and not yet individually observed, or temporarily unreadable
  (permissions, I/O) at scan time; preserved. Transient read failures are never
  persisted as observations anywhere in the shared cache (list, cadence, Verify,
  just-published and retention paths all go through the same boundary): an
  unresolved fresh observation instead invalidates any older cached fact for that
  row, the row stays retryable, cadence counts it as unresolved, and a recovered
  file is re-read and reported with its real status on the next probe without
  manual Verify. `verifyVersion(id)` performs
  one on-demand classification and reconciles the status; oversized rows are
  deterministically corrupt without authentication. Once observed, a capped
  row is projected with its current cached status (`ok`/`locked`/`foreign`/
  `corrupt`) instead of `unclassified`, without extra fresh authentication.
  `openVersion`/`exportVersion` perform their own single verification. The UI
  should show never-observed capped rows with a Verify action. Cadence continues
  across probes within its per-call authentication budget; retention is skipped
  when the candidate set exceeds the scan bound and still authenticates fresh
  content when it runs.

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
  classificationLimit, // optional bounded scan size (default 200)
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
| `service.verifyVersion(id)` | Single classification that also reconciles the presentation status: `{id,status,reason,sizeBytes,dshVersion?}`. Oversized files return `corrupt/archive-too-large` without authentication; open/export still refuse them. |
| `service.cadenceStatus()` | `{status:'ok'\|'empty'\|'inconclusive', createdAt?, scanned, total, limit}` bounded cadence probe. |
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
- The persisted record is authoritative across service instances. `updateSettings`
  merges the patch over the latest persisted record and writes it under the same
  folder coordinator, so a second instance cannot reset fields changed elsewhere.
  Every commit and scheduled tick re-reads the owned settings under that
  coordinator; a stale in-memory `enabled`/`retain` cannot publish or prune after
  the folder has been disabled. A scheduled commit that finds the folder
  disabled/off before publishing returns without a new archive. If the settings
  file has become foreign/invalid, M11 fails conservatively
  (`INVALID_SETTINGS_FILE`) rather than acting on its snapshot.
- Settings are written only through `updateSettings`; the low-level writer is not
  part of the public module.

## Cadence

`planBackupSchedule` is pure; M11 never starts timers. `runScheduledBackup`
re-reads the folder-owned settings, returns disabled/`frequency:'off'` without
listing the folder, and captures at most once. If no valid `ok` version exists,
the first tick after enabling is due immediately. If a manual or automatic `ok`
version exists (including one made just before enabling), the first automatic run
is due one full interval after that version; manual backup therefore defers the
first automatic run. It returns a post-commit deadline
(`committed createdAt + interval`).

When no explicit `lastBackupAt` is supplied, the bounded cadence probe
(`latestValidVersion`, limit `classificationLimit`) scans newest-first and
returns `ok`, `empty` or `inconclusive`:

- `ok` only when a valid `ok` version is found and every newer candidate has been
  determined (fresh within the cap, or previously verified in the cache);
- `inconclusive` whenever any newer, still-unresolved candidate could change the
  result — including when a newer row is unresolved and an older verified `ok`
  row exists;
- `empty` only when every candidate has been determined non-matching (fresh or
  previously verified `locked`/`foreign`/`corrupt` rows).

The tick returns `ran:false, reason:'classification-inconclusive', nextDueAt:null,
cadence:{status,scanned,total,limit,unresolved}` and publishes nothing while
inconclusive. Each probe authenticates at most `classificationLimit` previously
unobserved candidates; cached observations and deterministically oversized files
cost no authentication budget. A deferred tick therefore makes bounded progress:
repeated ticks/list/Verify observations carry forward (identity-checked) until a
decision is reached, including concluding `empty` for a fully determined
non-matching set. `service.cadenceStatus()` exposes the same probe.
`verifyVersion(id)` on a capped row records its status; a subsequent probe can use
that continuation without raising the fresh-authentication cap.

Capacity behaviour: list/retention scans are bounded by `classificationLimit`
(default 200); retention is skipped when more candidates exist. The observation
cache holds up to 4096 rows and evicts the oldest at that point; with more than
4096 own versions, cadence can remain `inconclusive` with an `unresolved` count
and re-authenticate evicted rows within its budget, while per-row `verifyVersion`
remains available. Caller-supplied `lastBackupAt` remains an explicit trusted
cadence input and bypasses the probe.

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
   clock moved backward. It uses the current persisted `retain` read under the
   lock, never an instance snapshot. Retention re-reads and authenticates every
   candidate fresh (reusing only the just-published replacement when its
   inode/device/size/mtime still match), reconciles presentation status, and
   checks identity again immediately before unlink. Outcomes: `skipped:null`
   (ran), `'durability-unconfirmed'`, `'replacement-unverified'`,
   `'classification-limit'`. Deletion failures and identity changes are reported
   in `retention.failures`.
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

## File import validation and Desktop restore

`validateBackupImport(bytes, {passphrase, dshVersion})` shares the same bounded
authenticated inspection as the store. Preview counts and total file bytes are
derived from the verified archive entries, never copied from untrusted manifest
stats; omission/stat metadata must pass the same bounded consistency check.
An explicitly present `omissions` value must be an array at the raw manifest
level (M4's null normalization is not allowed to hide a malformed value); an
omitted `omissions` field remains accepted for compatibility. The `snapshot.json`
root must be a JSON object: `null`, scalars, arrays and other non-object roots are
one typed `MALFORMED_ARCHIVE` (null preview/plan) on import and a typed `corrupt`
row in list/Verify/cadence/retention with `CORRUPT_ARCHIVE` on export.

- success: `{ok:true, code:'ok', issues:[], preview, applyPlan:null}`, where
  `preview` is `{format, schema, source, itemCount, fileCount, omissionCount,
  totalFileBytes, entries, snapshot}`;
- failure: `{ok:false, code, issues, preview:null, applyPlan:null}` with codes
  `WRONG_PASSPHRASE`, `DSH_VERSION_MISMATCH`, `NOT_ENCRYPTED`,
  `MALFORMED_ARCHIVE`.

The validator returns `applyPlan: null`. The owner-side file importer in `src/sync/import-file.mjs` builds the plan for the selected categories. It accepts `.seal` and `.dshbackup`, binds confirmation to the file digest and local capture, and applies the change through a Desktop transaction. Its undo receipt survives a restart. The file import leaves the online adoption baseline intact.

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
5. Scheduled tick → surface `classification-inconclusive` with
   `cadence:{status,scanned,total,limit}` and a Verify/retry affordance; do not
   treat it as no-backup/due. `cadenceStatus()` may be polled for the same state.
6. The owner writes the exported file. The file restore controls call `backupImportPreview`, `backupImportApply` and `backupImportUndo`.
7. M7 owns one backup timer (separate from the WebDAV timer) and passes the real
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
