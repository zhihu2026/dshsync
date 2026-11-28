# M11 evidence — DSHSYNC local encrypted backup options

Environment: Node v22.22.3 on macOS. No package manifest and no third-party
dependencies, matching the rest of this repository. Sources: `src/backup/*.mjs`;
tests: `test/backup/*.test.mjs`. Only `src/backup/**` and `test/backup/**` were
added; no M2/M4/M5/M6/M7 source was modified and no real DSH or WebDAV endpoint
was contacted.

## RED (ordinary assertion cases authored before implementation)

Command (same form as the tower's scoped command):

```sh
node --test 'test/backup/*.test.mjs'
```

Before `src/backup` existed: exit 1, 3 test files, **0 pass / 3 fail**, every
file failing at import with `ERR_MODULE_NOT_FOUND` for `src/backup/index.mjs`
(`/tmp/m11-red-1.log`):

```
# Subtest: test/backup/options.test.mjs
not ok 1 - test/backup/options.test.mjs
  code: 'ERR_MODULE_NOT_FOUND',
  url: 'file:///.../wt-11/src/backup/index.mjs'
1..3
# tests 3
# pass 0
# fail 3
```

The 22 assertion-level cases inside those files were written first and cover
frequency acceptance/rejection (0/1h/6h/1d/1w), retention (3/7/14/30), defaults,
pure schedule math, dedicated-folder validation, backup-now write/durable
list/reopen, collision naming, corrupt/foreign archive handling, retention,
disabled scheduling, failed-write preservation, settings persistence without
passphrase/remote fields, wrong passphrase, unknown/traversal ids, export,
privacy markers through a real M4 capture, import preflight and the no-op
WebDAV separation scan.

## GREEN

Final scoped run:

```sh
node --test 'test/backup/*.test.mjs'
```

```
1..22
# tests 22
# pass 22
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

(`/tmp/m11-green-5.log`.)

Implementation iterations: the first green-attempt run was 15/21 with the
remaining failures being test-fixture/order/static-scan issues, then 20/21; the
fixture corrections were: M4 records a home skill as
`files/skill/agents-home/<name>/SKILL.md` (no extra `skills/` segment), sealed
entry order starts with `snapshot.json`, and `settings.frequency`/`retain` reject
explicit `null` instead of defaulting. The final tip is 22/22.

Full available suite:

```sh
node --test 'test/*/*.test.mjs'
```

```
1..551
# tests 551
# pass 548
# fail 0
# cancelled 0
# skipped 3
# todo 0
```

The 3 skips are pre-existing, environment-gated stock Apache mod_dav cases in
`test/vault/dav-lock-apache.test.mjs` (`ok 267`, `ok 268`, `ok 269 - ... # SKIP
set DSHSYNC_APACHE_DAV_URL ...`); backup tests have no skips (`/tmp/m11-full-1.log`).

Clean-tree verification (working tree copied without `.git`/`.tower`):

```sh
rsync -a --exclude .git --exclude .tower ./ /tmp/m11-clean/
cd /tmp/m11-clean
node --test 'test/backup/*.test.mjs'   # 22 pass, 0 fail, 0 skipped
node --test 'test/*/*.test.mjs'        # 551 tests, 548 pass, 3 pre-existing skips, 0 fail
```

(`/tmp/m11-clean-scoped.log`, `/tmp/m11-clean-full.log`.)

Committed-tip verification (`git archive` of commit **958bc47** extracted to
`/tmp/m11-tip`, no `.git`, no build outputs):

```sh
cd /tmp/m11-tip
node --test 'test/backup/*.test.mjs'   # 22 pass, 0 fail, 0 skipped
node --test 'test/*/*.test.mjs'        # 551 tests, 548 pass, 3 pre-existing skips, 0 fail
```

(`/tmp/m11-tip2-scoped.log`, `/tmp/m11-tip2-full.log`.)

## Task evidence map

1. **Ordinary RED before implementation, validated options, folder, backup now,
   durable list/reopen.**
   `test/backup/options.test.mjs` (frequency list incl. `0`→`off`, rejection of
   `'2h'`/`'12h'`/`null`, retention list, defaults, interval mapping, schedule);
   `test/backup/service.test.mjs` "backup now writes one sealed portable archive
   a fresh service can reopen", "refuses a non-dedicated folder...", "identical
   content in the same second never overwrites...".
2. **Service reusing M4 allowlist and M2 formats; write/list/read/export/
   import-validation and cadence/retention seams; durable commit, unrelated
   files, disabled scheduling, defaults.**
   `snapshotEntries` + `packSnapshot` are the only producers; `listVersions`,
   `openVersion`, `exportVersion`, `planSchedule`, `runScheduledBackup`,
   `updateSettings` are exercised. Evidence: "retention keeps the newest 3
   identified versions and preserves everything else", "disabled scheduling
   never captures, never prunes...", "a failed write keeps the previous archive
   and leaves no temporary file", "settings persist...", "a due scheduled run
   captures once...", defaults asserted in `options.test.mjs`.
3. **Privacy, encrypted portable export, failure cases never produce a plan,
   no target writes, separation from WebDAV state.**
   `test/backup/privacy.test.mjs`: synthetic API key/login/device-Profile/
   credential markers are asserted present in the source fixture, then absent
   from decrypted ZIP entries, from the manifest and from the raw envelope
   (latin1 scan); export magic `DSHSEAL1`, relative entry paths, revalidation by
   `validateBackupImport`; wrong passphrase → `WRONG_PASSPHRASE`, DSH mismatch →
   `DSH_VERSION_MISMATCH`, truncated/raw-ZIP/extra-entry/no-ZIP → 
   `MALFORMED_ARCHIVE`/`NOT_ENCRYPTED`, and a non-`dsh-desktop` archive source
   → `MALFORMED_ARCHIVE`, each with `preview:null` and
   `applyPlan:null`; target `package.json`/`cordis.patch.yml` byte-identical
   before/after; `service.applyImport` is undefined. Separation: static scan of
   `src/backup/*.mjs` for WebDAV/vault-store usage plus settings-file key scan.
4. **Scoped + full suite, persistence and old-data compatibility, scoped
   commit, integration contract.**
   Results above; "reopens an archive produced by the shared M2/M4 format, not
   only own writes" writes a `packSnapshot` archive under an own version name
   and opens it; "wrong passphrase..." + cross-instance reopen cover persistence.
   Contract: `src/backup/README.md` (service shapes, settings file, cadence,
   retention/atomicity, import preflight, Desktop wiring). Commit contains only
   `src/backup/**` and `test/backup/**`.

## Independently reviewable effects

- Version names: `dshsync-backup-<YYYYMMDDTHHMMSSZ>-<sequence>-<sha8>.dshbackup`.
- Retention deletes only regular files with that name, `DSHSEAL1` magic and a
  sha256 prefix matching the name; corrupt own-named files stay listed as
  `corrupt`, foreign/look-alike files are never listed or deleted.
- `backupNow` writes via a dot-prefixed temporary file, fsync, exclusive hard
  link, directory fsync; the read-only-folder test confirms the prior archive
  remains and no `.`-prefixed temp is left.
- Settings file is `backup-settings.json` with
  `{schema:"dshsync/backup-settings@1", settings:{enabled,frequency,retain}}`,
  mode 0600, no passphrase/remote keys.
- Inputs are synthetic temp profiles only (`test/backup/helpers.mjs`); no actual
  DSH profile, Magpie archive or WebDAV server is used.
