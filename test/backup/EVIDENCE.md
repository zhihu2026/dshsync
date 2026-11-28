# M11 evidence — DSHSYNC local encrypted backup options (review round 2)

Environment: Node v22.22.3 on macOS. No package manifest and no third-party
dependencies. Sources: `src/backup/*.mjs`; tests: `test/backup/*.test.mjs`.
Only `src/backup/**` and `test/backup/**` change; no M2/M4/M5/M6/M7 source was
modified and no real DSH, Magpie or WebDAV data/credentials were used.

## RED provenance (corrected after reviewer-a)

### Original implementation RED (parent before `src/backup` existed)

```sh
node --test 'test/backup/*.test.mjs'
```

`/tmp/m11-red-1.log`: 3 test files, `0 pass / 3 fail`, each failing at import
with `ERR_MODULE_NOT_FOUND` for `src/backup/index.mjs`; **zero assertions were
reached**. At that moment the files contained **21 authored cases** (6 options,
11 service, 4 privacy). The first implementation run registered 21 tests
(`/tmp/m11-green-1.log`), and a 22nd wrong-passphrase case was added during
hardening before the final 22-case GREEN (`/tmp/m11-green-4.log`). The previous
evidence text incorrectly claimed all 22 final cases existed before
implementation; this section replaces that claim.

### review-a RED on exact parent 2745d66

`review-a.test.mjs` was authored first and run against
`2745d66bb758b2ba1965bd8ac65d120fa2b8eb55`:

```sh
node --test 'test/backup/review-a.test.mjs'
```

`/tmp/m11-reviewa-red2.log`: **0 pass / 8 fail**. Two cases failed on ordinary
classification assertions before any review fix:

```
not ok 1 - truncated versions are corrupt and never exported, opened or scheduled
  'ok' !== 'corrupt'
not ok 2 - a version whose filename digest disagrees with its bytes is corrupt everywhere
  'ok' !== 'corrupt'
```

The remaining six failed on the parent contract the review requires: cross-group
retention and durability cases stopped at the missing service-level trusted
`dshVersion` (`'dshVersion must be the exact trusted Desktop version'`), the
settings case on `'Missing expected rejection.'` (foreign settings file was
overwritten), and the scheduler case on `'scheduled backups require a capture
function'` (old callback signature). A ninth stale-coordinator case was added
while implementing the fix; it is covered by the final GREEN only. No failure
was a missing module export.

## GREEN

Final scoped run:

```sh
node --test 'test/backup/*.test.mjs'
```

```
1..32
# tests 32
# pass 32
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

(`/tmp/m11-scoped-green2.log`.)

Full available suite:

```sh
node --test 'test/*/*.test.mjs'
```

```
1..561
# tests 561
# pass 558
# fail 0
# cancelled 0
# skipped 3
# todo 0
```

(`/tmp/m11-full-reviewa.log`.) The 3 skips are the pre-existing stock Apache
mod_dav cases gated on `DSHSYNC_APACHE_DAV_URL` in
`test/vault/dav-lock-apache.test.mjs`; backup tests have no skips.

Committed-tip verification (`git archive` of **de8f25a** extracted to
`/tmp/m11-tip3`, no `.git`, no build outputs):

```sh
cd /tmp/m11-tip3
node --test 'test/backup/*.test.mjs'   # 32 pass, 0 fail, 0 skipped
node --test 'test/*/*.test.mjs'        # 561 tests, 558 pass, 3 pre-existing skips, 0 fail
```

(`/tmp/m11-tip3-scoped.log`, `/tmp/m11-tip3-full.log`.)

## review-a fixes and their regressions

1. **One bounded authenticated classification for list/read/export/cadence/
   retention, restore-group ownership.**
   `src/backup/classify.mjs` performs one bounded inspection (envelope size/magic,
   PBKDF2-GCM authentication, M2 ZIP limits, full `snapshotFromEntries` layout/
   fingerprints, positive source schema) and binds the filename sha256 prefix to
   the bytes. `src/backup/store.mjs` uses it for `list`, `readEnvelope`/
   `exportVersion`, `latestCreatedAt` (cadence) and `pruneOwned`. Statuses are
   `ok/locked/foreign/corrupt/unclassified`; only `ok` (same passphrase and same
   DSH build) can be opened/exported, counted for cadence or deleted. Classification
   is bounded to 200 own-named versions; any `unclassified` remainder causes
   retention to be skipped. Regressions: `review-a.test.mjs` "truncated versions
   ...", "filename digest disagrees ...", "retention preserves restore points from
   another passphrase or DSH build" (also asserts `LOCKED_ARCHIVE`/`FOREIGN_VERSION`
   for open/export), and the corrupt/foreign preservation case in
   `service.test.mjs`.
2. **Durability and same-directory coordination before retention.**
   `src/backup/atomic.mjs` no longer treats directory-fsync errors as success:
   `publishFileExclusive` returns positive durability evidence, and `store.commit`
   acquires `.dshsync-backup.lock` (bounded wait, stale recovery) before publishing
   and pruning. Fsync failure keeps the new version and skips retention
   (`durability-unconfirmed`); unavailable lock fails `BACKUP_BUSY` without
   publishing; a recovered stale coordinator skips retention
   (`coordinator-recovered`). Regressions: "retention waits for confirmed
   durability ...", "same-directory coordination makes a busy write bounded ...",
   "a recovered stale coordinator skips pruning and keeps the prior restore point".
3. **Public producer constrained to trusted portable capture.**
   The public `backupNow({snapshot})` writer was removed. `captureAndBackup` and
   `runScheduledBackup` capture internally with M4 using the default portability
   policy and fixed `os`/`profile`; capture options are a strict allowlist and
   reject `os/profile/policy/dshVersion/source/snapshot`. The captured source must
   match `{kind:'dsh-desktop', dshVersion, os, profile:'desktop'}` with bounded
   item/omission counts before sealing. Regression: "production writes only from
   internal bounded portable capture" (asserts `service.backupNow === undefined`,
   rejections, and no archive written) plus the managed-plugin privacy capture case.
4. **Settings ownership.**
   `loadBackupSettings` refuses foreign/malformed files; construction with an
   explicit `settings` option against an owned file must match it
   (`SETTINGS_CONFLICT`); `writeBackupSettings` re-checks ownership before replacing.
   Regression: "foreign or conflicting settings files are never overwritten".
5. **P2 scheduler deadline and first-enable semantics.**
   `runScheduledBackup` stamps the explicit `now` into the committed version and
   returns `nextDueAt = committed createdAt + interval`. A recent manual version
   defers the first automatic run by one interval (README + options regression
   "a recent manual version defers the first automatic run by one interval"). The
   late-run regression is "scheduled runs stamp the explicit now and return a
   post-commit deadline".
6. **P2 evidence provenance / whitespace.** This file was rewritten from the
   observed logs above; `git diff --check` is clean at the final tip.

## Changed behavior covered by ordinary tests

- Options: frequency `0/1h/6h/1d/1w`, retention `3/7/14/30`, strict null/unknown
  rejection, defaults off/7, interval mapping, schedule math incl. manual defer.
- Service: capture-only durable write + cross-instance reopen; collision-free
  same-second versions; corrupt/foreign/unrelated file handling; retention of the
  newest 3 same-group versions; disabled scheduling leaves everything intact;
  failed write preserves the previous archive and removes temp files; settings
  persistence/ownership; folder/passphrase/dshVersion refusals; scheduled run
  cadence; wrong-passphrase `LOCKED_ARCHIVE`; traversal/unknown ids; shared
  M2/M4 archive compatibility; static no-WebDAV scan.
- Privacy/import: synthetic API key/login/device-Profile/credential markers absent
  from ZIP entries, manifest and raw envelope; sealed portable export and
  revalidation; wrong passphrase/DSH mismatch/malformed/raw-ZIP/extra-entry/
  foreign-source all return `preview:null` and `applyPlan:null`; target profile
  files byte-identical before/after; `service.applyImport` undefined.

## Independently reviewable effects

- Version name `dshsync-backup-<YYYYMMDDTHHMMSSZ>-<sequence>-<sha8>.dshbackup`.
- Pruning requires `status:'ok'` from the shared classifier (authentication +
  valid snapshot + matching filename digest + same passphrase/DSH group).
- Publication uses dot-prefixed temp + file fsync + exclusive hard link + directory
  fsync; retention only after positive durability, inside the same-directory lock.
- Settings file `backup-settings.json` mode 0600, schema
  `dshsync/backup-settings@1`, no passphrase/remote keys.
- All fixtures are temporary synthetic profiles; no actual DSH, Magpie or WebDAV
  endpoint is read or written.
