# M11 evidence — DSHSYNC local encrypted backup options (review round 11)

Environment: Node v22.22.3 on macOS. No package manifest and no third-party
dependencies. Sources: `src/backup/*.mjs`; tests: `test/backup/*.test.mjs`.
Only `src/backup/**` and `test/backup/**` change; no M2/M4/M5/M6/M7 source was
modified and no real DSH, Magpie or WebDAV data/credentials were used.

## RED provenance

### Original implementation RED (before `src/backup` existed)

```sh
node --test 'test/backup/*.test.mjs'
```

`/tmp/m11-red-1.log`: 3 test files, `0 pass / 3 fail`, each failing at import
with `ERR_MODULE_NOT_FOUND` for `src/backup/index.mjs`; **zero assertions were
reached**. At that moment the files contained **21 authored cases** (6 options,
11 service, 4 privacy). The first implementation run registered 21 tests
(`/tmp/m11-green-1.log`); `/tmp/m11-green-4.log` also passed **21**. A 22nd
wrong-passphrase case was added during hardening, and `/tmp/m11-green-5.log` /
`/tmp/m11-green-6.log` show the 22-case GREEN. The earlier evidence claim that
all 22 final cases existed before implementation is corrected here.

### review-a RED on exact parent 2745d66

`review-a.test.mjs` was authored first and run against
`2745d66bb758b2ba1965bd8ac65d120fa2b8eb55`:

```sh
node --test 'test/backup/review-a.test.mjs'
```

`/tmp/m11-reviewa-red2.log`: **0 pass / 8 fail**. Two failed on ordinary
classification assertions:

```
not ok 1 - truncated versions are corrupt and never exported, opened or scheduled
  'ok' !== 'corrupt'
not ok 2 - a version whose filename digest disagrees with its bytes is corrupt everywhere
  'ok' !== 'corrupt'
```

The other six stopped on the then-current contract: cross-group retention and
durability cases at the missing service-level trusted `dshVersion`, the
`backupNow` assertion in the producer case, the scheduler case on the old
`capture` callback signature, and the settings case with successful construction
followed by the separate overwrite fixture. No failure was a missing module
export. A ninth stale-coordinator case was added while fixing; its successor in
round 3 is the abandoned-lock refusal case.

### review-b RED on exact parent a2ab7d7

`review-b.test.mjs` was authored first and run against the reviewed tip
`a2ab7d713d53d6b63883e13b2c173687db9cc3bd` using a `git archive` checkout with
the current test/helper overlay (the ambiguous-lock-directory case was added
after RED because the parent hangs on that fixture):

```sh
node --test --test-name-pattern='public backup|retention requires|abandoned lock entry|settings files|clock rollback|subsecond|disabled scheduling|bounded list|import rejects|async classification' test/backup/review-b.test.mjs
```

`/tmp/m11-reviewb-red-final.log`: **1 pass / 9 fail**. The one pass is the
async-reader/Synchronous-M2 compatibility case (expected to pass before and after).
The nine ordinary failures were:

```
not ok 1 - the public backup module exposes no raw archive store or writer
  + [Function: createBackupArchiveStore] - undefined
not ok 2 - retention requires the sealed replacement to verify before pruning
  + null - 'replacement-unverified'
not ok 3 - an abandoned lock entry is never deleted and busy remains bounded
  'Missing expected rejection.' (parent removed the old lock and backed up)
not ok 4 - settings files need the complete owned shape and a regular file
  'Missing expected rejection.' (schema+note file accepted; symlink followed)
not ok 5 - a clock rollback never deletes the just-committed restore point
  (corrected fixture places the new version before all existing ones)
not ok 6 - subsecond writes reopen with the same durable timestamp and deadline
  + 1795845600987 - 1795845600000
not ok 7 - disabled scheduling returns without scanning the folder
  EACCES from the parent's folder scan
not ok 8 - bounded list marks overflow rows unclassified while on-demand verification works
  + 'ok' - 'unclassified'
not ok 9 - import rejects malformed omission and stat metadata and derives preview counts
  parent accepted `omissions:[42]` and `totalFileBytes:'unknown'`
```

The ambiguous lock-directory case (old directory at `.dshsync-backup.lock`)
is covered by the final GREEN with a bounded test timeout; it was not part of the
contemporaneous parent run because the parent loops past its deadline there.

### review-c RED on exact parent f8331d8

`review-c.test.mjs` was authored first and run against the reviewed tip
`f8331d89615c9af696284eb8167e45d44c29b384` using a `git archive` checkout with
the current test/helper overlay:

```sh
node --test 'test/backup/review-c.test.mjs'
```

`/tmp/m11-reviewc-red-final2.log`: **1 pass / 7 fail**. The one pass is the
settings-read-with-listing-denied coverage case (execute-only directory), which
is expected to pass before and after. The seven ordinary failures:

```
not ok 1 - on-disk replacement with the same size and timestamp is not trusted or pruned
  'ok' !== 'corrupt'
not ok 2 - retention and direct verification ignore a stale presentation cache
  direct verify returned corrupt but the cached list still reported ok
not ok 3 - a stale open service cannot publish or prune after the folder is disabled
  stale scheduled service published and pruned despite disabled/retain 30
not ok 4 - settings patches merge over the latest persisted record
  stale instance reset retain to 7
not ok 5 - retention uses the current persisted retain value, not the instance snapshot
  5 versions remained instead of 3
not ok 6 - an inconclusive capped cadence defers instead of treating the group as empty
  capped tick ran instead of returning classification-inconclusive
not ok 7 - explicit null omissions is malformed while omitted omissions stays compatible
  parent accepted omissions:null as ok with zero omissions
```

### review-d RED on exact parent abb1f8e

`review-d.test.mjs` was authored first and run against
`abb1f8ea91e7334f45236072ec5ff8a39f0487f4`:

```sh
node --test 'test/backup/review-d.test.mjs'
```

`/tmp/m11-reviewd-red.log`: **0 pass / 5 fail**.

```
not ok 1 - malformed manifest roots are one typed import outcome for every root shape
  TypeError: Cannot convert undefined or null to object (hasOwnProperty on null root)
not ok 2 - a malformed root is a typed corrupt row and never fails a durable commit
  TypeError from list/classification instead of a typed corrupt row
not ok 3 - capped cadence stays inconclusive while a newer row is unresolved
  cadence returned 'ok' after verifying only an older row
not ok 4 - fully verified nonmatching candidates resolve cadence empty
  cadence stayed 'inconclusive' after every candidate was verified locked
not ok 5 - capped list projects verified cache without extra fresh authentication
  capped row stayed 'unclassified' after Verify returned 'ok'
```

### review-e RED on exact parent 88b2d10

`review-e.test.mjs` was authored first and run against
`88b2d1020d7ce9f0f236c50b65bca6b793b11849`:

```sh
node --test 'test/backup/review-e.test.mjs'
```

`/tmp/m11-reviewe-red.log`: **0 pass / 3 fail**.

```
not ok 1 - an oversized archive verifies corrupt and does not block cadence
  Verify threw CORRUPT_ARCHIVE before caching; cadence stayed blocked
not ok 2 - 513 verified invalid rows conclude empty and allow automatic backup
  cache clear-all lost progress; list/cadence still unclassified/inconclusive
not ok 3 - automatic cadence progresses within budget without prior Verify
  second tick still reported unresolved 250 instead of advancing to 50
```

### review-f RED on exact parent 3e7e69a

`review-f.test.mjs` was authored first and run against
`3e7e69abebf0ed036cc9cb29c8a8a23a2e128231`:

```sh
node --test 'test/backup/review-f.test.mjs'
```

`/tmp/m11-reviewf-red.log`: **0 pass / 2 fail**.

```
not ok 1 - a recovered read failure is retried and cadence stays not-due
  list showed 'corrupt' (parent cached the read failure) and cadence 'empty'
not ok 2 - unreadable rows consume no authentication budget during recovery
  cadence returned 'empty' with unresolved 0 instead of inconclusive/1
```

Replaying the reviewer's exact scenario on the parent: a 20-second-old durable
backup, `listVersions()` while the archive is mode 000, restore to 0600 — the
parent then listed `corrupt`, cadence returned `empty`, and the hourly tick
published a second archive (the pre-fix behaviour this round removes).

## GREEN

Final scoped run:

```sh
node --test 'test/backup/*.test.mjs'
```

```
1..61
# tests 61
# pass 61
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

(`/tmp/m11-scoped-reviewf2.log`.)

Full available suite:

```sh
node --test 'test/*/*.test.mjs'
```

```
1..590
# tests 590
# pass 587
# fail 0
# cancelled 0
# skipped 3
# todo 0
```

(`/tmp/m11-full-reviewf.log`.) The 3 skips are the pre-existing stock Apache
mod_dav cases gated on `DSHSYNC_APACHE_DAV_URL` in
`test/vault/dav-lock-apache.test.mjs`; backup tests have no skips.

Committed-tip verification (`git archive` of **f84bfa4** extracted to
`/tmp/m11-tip8`, no `.git`, no build outputs):

```sh
cd /tmp/m11-tip8
node --test 'test/backup/*.test.mjs'   # 61 pass, 0 fail, 0 skipped
node --test 'test/*/*.test.mjs'        # 590 tests, 587 pass, 3 pre-existing skips, 0 fail
```

(`/tmp/m11-tip8-scoped.log`, `/tmp/m11-tip8-full.log`.)

### review-g RED on exact parent 1a1670a

`review-g.test.mjs` was authored first and run against
`1a1670a4545989f22b48b51960b1ba8f6dbc91d6` (working tree stashed to the parent
content for the run):

```sh
node --test 'test/backup/review-g.test.mjs'
```

`/tmp/m11-reviewg-red.log`: **0 pass / 2 fail**.

```
not ok 1 - retention observing a transient read failure keeps cadence recovering without Verify
  after permission recovery the same instance still listed
  'unclassified/temporarily-unreadable' (parent cached the fresh unresolved
  observation in pruneOwned) instead of 'ok'
not ok 2 - a fresh unresolved observation invalidates the older cached fact at the shared boundary
  cadence stayed 'inconclusive' instead of resolving 'ok' without manual Verify
```

## GREEN

Final scoped run:

```sh
node --test 'test/backup/*.test.mjs'
```

```
1..63
# tests 63
# pass 63
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

(`/tmp/m11-scoped-reviewg2.log`.)

Full available suite:

```sh
node --test 'test/*/*.test.mjs'
```

```
1..592
# tests 592
# pass 589
# fail 0
# cancelled 0
# skipped 3
# todo 0
```

(`/tmp/m11-full-reviewg.log`.) The 3 skips are the pre-existing stock Apache
mod_dav cases gated on `DSHSYNC_APACHE_DAV_URL` in
`test/vault/dav-lock-apache.test.mjs`; backup tests have no skips.

Committed-tip verification (`git archive` of **b1ed1d5** extracted to
`/tmp/m11-tip9`, no `.git`, no build outputs):

```sh
cd /tmp/m11-tip9
node --test 'test/backup/*.test.mjs'   # 63 pass, 0 fail, 0 skipped
node --test 'test/*/*.test.mjs'        # 592 tests, 589 pass, 3 pre-existing skips, 0 fail
```

(`/tmp/m11-tip9-scoped.log`, `/tmp/m11-tip9-full.log`.)

### review-h RED on exact parent e82d7f2

`review-h.test.mjs` was authored first and run against
`e82d7f2f7ae3796e342aebc1c5d97874b2f77d3d` (working tree stashed to the parent
content for the run):

```sh
node --test 'test/backup/review-h.test.mjs'
```

`/tmp/m11-reviewh-red.log`: **0 pass / 3 fail**.

```
not ok 1 - direct Verify read failure invalidates the cached ok without Verify recovery
  after verifyVersion EACCES on a warm 'ok' cache the list still showed 'ok'
not ok 2 - after permissions recover the due tick publishes without explicit Verify
  parent cadence returned 'ok, scanned:0' and the due tick published a second archive
not ok 3 - direct export read failure also invalidates the cached ok
  parent cadence stayed 'ok' after exportVersion EACCES
```

## GREEN

Final scoped run:

```sh
node --test 'test/backup/*.test.mjs'
```

```
1..66
# tests 66
# pass 66
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

(`/tmp/m11-scoped-reviewh2.log`.)

Full available suite:

```sh
node --test 'test/*/*.test.mjs'
```

```
1..595
# tests 595
# pass 592
# fail 0
# cancelled 0
# skipped 3
# todo 0
```

(`/tmp/m11-full-reviewh2.log`.) The 3 skips are the pre-existing stock Apache
mod_dav cases gated on `DSHSYNC_APACHE_DAV_URL` in
`test/vault/dav-lock-apache.test.mjs`; backup tests have no skips.

Committed-tip verification (`git archive` of **3e39a6a** extracted to
`/tmp/m11-tip10`, no `.git`, no build outputs):

```sh
cd /tmp/m11-tip10
node --test 'test/backup/*.test.mjs'   # 66 pass, 0 fail, 0 skipped
node --test 'test/*/*.test.mjs'        # 595 tests, 592 pass, 3 pre-existing skips, 0 fail
```

(`/tmp/m11-tip10-scoped.log`, `/tmp/m11-tip10-full.log`.)

### review-i RED on exact parent 9e3dbe4

`review-i.test.mjs` was authored first and run against
`9e3dbe46b683f4bafc1f75350770ae9f4e2e2c76` (working tree stashed to the parent
content for the run). Provenance note, stated honestly: the original RED log
`/tmp/m11-reviewi-red.log` recorded **0 pass / 3 fail**, but its third case used
an earlier assertion (`cadence.scanned === 1` after an intervening
`listVersions()`) that could not distinguish parent from fix; the reviewer
overlaid the committed file on the exact parent and observed **1 pass / 2 fail**.
The committed third case has been corrected (below) and re-verified:

```sh
node --test 'test/backup/review-i.test.mjs'
```

Committed corrected test on exact parent 9e3dbe4
(`/tmp/m11-reviewi-parent-corrected.log`): **0 pass / 3 fail** — all three now
fail for the intended reasons, the third with the distinguishing
`cadence.scanned` assertion (`0 !== 1`):
the parent still reused the warm `ok` after `verifyVersion` `UNKNOWN_VERSION`,
after `listVersions() === []`, and cadence consumed a stale cached fact.
Committed corrected test on the fix tip (`/tmp/m11-reviewi-corrected.log`):
**3 pass / 0 fail**.

```
not ok 1 - direct lookup of an absent archive invalidates its cached observation
  after verifyVersion UNKNOWN_VERSION and return under unchanged identity,
  the parent still listed the warm 'ok' instead of re-reading
not ok 2 - a complete empty listing invalidates observations and pauses a due tick
  after listVersions() === [] the parent still listed the returned archive 'ok'
not ok 3 - a readable return is re-read fresh even though it was observed before
  first cadence probe must authenticate fresh (scanned 1) and the second must
  reuse the completed observation (scanned 0)
```

## GREEN

Final scoped run:

```sh
node --test 'test/backup/*.test.mjs'
```

```
1..69
# tests 69
# pass 69
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

(`/tmp/m11-scoped-reviewi1.log`.)

Full available suite:

```sh
node --test 'test/*/*.test.mjs'
```

```
1..598
# tests 598
# pass 595
# fail 0
# cancelled 0
# skipped 3
# todo 0
```

(`/tmp/m11-full-reviewi.log`.) The 3 skips are the pre-existing stock Apache
mod_dav cases gated on `DSHSYNC_APACHE_DAV_URL` in
`test/vault/dav-lock-apache.test.mjs`; backup tests have no skips.

Committed-tip verification (`git archive` of **6c4b2e0** extracted to
`/tmp/m11-tip11`, no `.git`, no build outputs):

```sh
cd /tmp/m11-tip11
node --test 'test/backup/*.test.mjs'   # 69 pass, 0 fail, 0 skipped
node --test 'test/*/*.test.mjs'        # 598 tests, 595 pass, 3 pre-existing skips, 0 fail
```

(`/tmp/m11-tip11-scoped.log`, `/tmp/m11-tip11-full.log`.)

### review-j RED on exact current parent ff23d2c

`review-j.test.mjs` was authored first and run against
`ff23d2c9827ff8971b674245dac3fd4c8f1dae72` via a `git archive` checkout with the
current helper overlay:

```sh
node --test 'test/backup/review-j.test.mjs'
```

Before the compatibility fix, the legacy zero-placeholder cases failed on the
parent with the reviewer's observed behaviour
(`MALFORMED_ARCHIVE/INVALID_METADATA (stats-mismatch)` on import, list `corrupt`,
open/export `CORRUPT_ARCHIVE`); the strict-control case passed both before and
after by design. On the fix tip all three pass (see GREEN below).

## GREEN

Final scoped run:

```sh
node --test 'test/backup/*.test.mjs'
```

```
1..72
# tests 72
# pass 72
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

(`/tmp/m11-scoped-reviewj.log`.)

Full available suite:

```sh
node --test 'test/*/*.test.mjs'
```

```
1..601
# tests 601
# pass 598
# fail 0
# cancelled 0
# skipped 3
# todo 0
```

(`/tmp/m11-full-reviewj.log`.) The 3 skips are the pre-existing stock Apache
mod_dav cases gated on `DSHSYNC_APACHE_DAV_URL` in
`test/vault/dav-lock-apache.test.mjs`; backup tests have no skips.

Committed-tip verification is recorded after the final review-j commit below.

### Final committed-tip verification (`git archive` of docs tip **42e3ee2**
extracted to `/tmp/m11-tip13`, no `.git`, no build outputs):

```sh
cd /tmp/m11-tip13
node --test 'test/backup/*.test.mjs'   # 72 pass, 0 fail, 0 skipped
node --test 'test/*/*.test.mjs'        # 601 tests, 598 pass, 3 pre-existing skips, 0 fail
```

(`/tmp/m11-tip13-scoped.log`, `/tmp/m11-tip13-full.log`.) Code tip **07c502f**
was verified earlier in this round with the same results
(`/tmp/m11-tip12-scoped.log`, `/tmp/m11-tip12-full.log`).

## review-b fixes and their regressions

1. **Raw writer removed from the public surface; retention verifies the actual
   sealed replacement.**
   `src/backup/index.mjs` no longer exports `createBackupArchiveStore`; only the
   service owns publication, capture policy and classification. Internal
   `store.commit` classifies the just-published file through the same bounded
   authenticated reader and skips retention when it is not an `ok` same-group
   version (`skipped:'replacement-unverified'`).
   Regression: "the public backup module exposes no raw archive store or writer"
   and "retention requires the sealed replacement to verify before pruning".
2. **Coordinator never deletes entries; every wait bounded.**
   `src/backup/store.mjs` treats any pre-existing `.dshsync-backup.lock` file or
   directory as ambiguous foreign data. It never unlinks or recovers it, never
   past a deadline, and fails `BACKUP_BUSY` without publishing. Release removes
   only a lock whose content token is our own. There is no lease a live writer
   can outlive.
   Regressions: "an abandoned lock entry is never deleted and busy remains
   bounded", "an ambiguous lock directory is refused within the bounded wait",
   and the replaced round-2 stale-coordinator test now expects refusal with the
   old entry intact.
3. **Settings complete owned shape and regular-file verification.**
   `loadBackupSettings` opens with `O_NOFOLLOW`, requires a regular file, exactly
   `schema` + `settings`, and exactly the three settings keys; missing/partial
   payloads are refused. Initial publication uses exclusive create; later
   replacement only happens over an owned file. Foreign/incomplete/symlink files
   are never overwritten.
   Regression: "settings files need the complete owned shape and a regular file".
4. **Just-committed restore point survives clock rollback.**
   `pruneOwned(retain, protectId)` always keeps the just-published `ok` version
   and takes at most `retain-1` newest others, deleting only excess `ok` versions.
   Regression: "a clock rollback never deletes the just-committed restore point"
   (new version exists, opens, lists `ok`, and is not in `retention.pruned`).
5. **One durable timestamp representation and spent-free deadline.**
   Publication canonicalizes `createdAt` to whole UTC seconds; filenames,
   reopen/list, cadence and returned version objects all use the same value.
   `runScheduledBackup` returns `nextDueAt = committed createdAt + interval`,
   so a subsecond `now` cannot produce a deadline that a reopened service then
   undercuts.
   Regression: "subsecond writes reopen with the same durable timestamp and
   deadline".
6. **Disabled scheduling avoids the expensive scan; bounded async scans; capped
   rows are verified on demand.**
   `runScheduledBackup` short-circuits disabled/off before `latestCreatedAt` or
   any folder scan. Authentication now uses asynchronous PBKDF2 with
   M2's exported header/parameters (M2 itself unchanged), status results are
   cached per id/mtime/size, and the 200-entry classification cap yields
   `unclassified` rows. `service.verifyVersion(id)` and open/export perform a
   single on-demand authenticated verification for such rows; README/UI contract
   says to show Verify rather than disable permanently. Internal store
   `classificationLimit` lets tests exercise the cap.
   Regressions: "disabled scheduling returns without scanning the folder",
   "bounded list marks overflow rows unclassified while on-demand verification
   works", and "async classification matches the synchronous M2 reader".
7. **Bounded import metadata; derived preview counts.**
   The shared inspection validates omission members (plain object, allowed keys,
   bounded strings) and, when present, a stats block with exactly the four
   non-negative integer keys matching counts/bytes derived from verified entries.
   Preview item/file/byte/omission values are derived from the verified archive,
   not copied from manifest stats.
   Regression: "import rejects malformed omission and stat metadata and derives
   preview counts".
8. **Evidence labels corrected.** The green-4 label is 21 tests, green-5/6 are 22;
   review-a RED description now matches `m11-reviewa-red2.log`; this file records
   the review-b RED separately.

## review-c fixes and their regressions

1. **Fresh, identity-checked destructive retention.**
   `pruneOwned` no longer consumes the presentation `list()` cache. It collects
   candidates with inode/device/mtime/size, re-reads and re-authenticates each
   candidate fresh (reusing only the just-published replacement when identity
   still matches), reconciles the cache with the fresh result, and re-checks
   inode/device/size/mtime immediately before unlink. Direct `verifyVersion`
   rewrites the cached status via `inspectVersion`. Regressions: "on-disk
   replacement with the same size and timestamp is not trusted or pruned",
   "retention and direct verification ignore a stale presentation cache". The
   cache key now includes inode/device, so ordinary replacements invalidate it.
2. **Folder-authoritative settings across instances.**
   `updateSettings` merges its patch over the latest persisted record under the
   folder coordinator; commits/scheduled ticks re-read the owned settings under
   the same lock before publishing/pruning. Scheduled commits abort without
   publishing when the folder is disabled/off. Retention always uses the active
   persisted `retain`; foreign/invalid settings fail conservatively. Regressions:
   "a stale open service cannot publish or prune after the folder is disabled",
   "settings patches merge over the latest persisted record", "retention uses the
   current persisted retain value, not the instance snapshot".
3. **Inconclusive cadence and bounded continuation.**
   `latestValidVersion` distinguishes `ok`/`empty`/`inconclusive`; the service
   exposes `cadenceStatus()` and returns `ran:false,
   reason:'classification-inconclusive'` with the cadence object instead of
   running when the cap hides a possible restore point. `verifyVersion` records a
   verified status that a later tick can use as the continuation. Regression:
   "an inconclusive capped cadence defers instead of treating the group as
   empty" (including a successful retry after on-demand verification).
4. **Raw manifest metadata type before M4 normalization.**
   The classifier parses `snapshot.json` and rejects an explicitly present
   non-array `omissions` before `snapshotFromEntries` normalizes null to `[]`;
   an omitted field remains compatible. Regression: "explicit null omissions is
   malformed while omitted omissions stays compatible".
5. **Documentation/API nit.** async crypto is documented as Node `pbkdf2`
   (no stale API name); the low-level settings writer is no longer exported.

## review-d fixes and their regressions

1. **Typed wrong-root manifests across the shared classifier.**
   `inspectBackupEnvelope` now rejects a parsed `snapshot.json` that is `null`, a
   scalar or an array before the omissions check (and M4 handles object roots with
   an unsupported shape). The result is one typed malformed outcome in every
   consumer: import `MALFORMED_ARCHIVE` with null preview/plan, list/Verify
   `corrupt`, export `CORRUPT_ARCHIVE`, cadence ignores it, retention preserves
   it. A manual commit beside it publishes durably and keeps both files.
   Regressions: "malformed manifest roots are one typed import outcome for every
   root shape" (null/string/number/boolean/array/object), "a malformed root is a
   typed corrupt row and never fails a durable commit".
2. **Verified capped-row projection.**
   `list()` now projects a capped row's current verified cache status
   (`ok`/`locked`/`foreign`/`corrupt`) instead of always `unclassified`; only
   never-verified rows remain `unclassified`. This uses no extra fresh
   authentication, while retention still re-authenticates fresh content.
   Regression: "capped list projects verified cache without extra fresh
   authentication" (classifier call count stays at two after re-list).
3. **Cadence newest-first uncertainty and empty resolution.**
   `latestValidVersion` scans newest-first, fresh up to the cap and then from
   verified cache. It returns `ok` only if every newer row is resolved, stays
   `inconclusive` while any newer unresolved row could change the result, and
   returns `empty` only when every candidate is determined non-matching. The
   cadence object carries `unresolved`. Regressions: "capped cadence stays
   inconclusive while a newer row is unresolved" (no premature tick, resolves
   after verifying both rows, then correctly not-due), and "fully verified
   nonmatching candidates resolve cadence empty" (two verified locked rows →
   empty; list projects locked; the first tick is legitimately due).
4. **Presentation/reason contract:** capped rows may now show verified statuses
   instead of `unclassified`; cadence adds `unresolved` and can resolve `empty`.
   The `classification-inconclusive` reason/`nextDueAt:null` behavior is
   unchanged. M7 was notified.

## review-e fixes and their regressions

1. **Oversized rows reach a known corrupt state on demand.**
   `inspectVersion` now exposes an `allowOversize` path; `verifyVersion` records
   and returns `corrupt/archive-too-large` without reading or authenticating the
   oversized file, while `openVersion`/`exportVersion` still reject
   `CORRUPT_ARCHIVE`. Cadence treats oversized rows as deterministically known
   non-`ok` without spending authentication budget, so an older verified backup
   can be found and automatic backup can proceed. Retention keeps the file.
   Regression: "an oversized archive verifies corrupt and does not block
   cadence" (cap 1; locked newest + oversized middle + valid older).
2. **Bounded continuation preserves verification progress.**
   The observation cache is no longer cleared wholesale at 512; it holds up to
   4096 identity-keyed observations, evicting the oldest at that bound. Routine
   list/cadence scans write/read the same observations without discarding prior
   Verify results. Each cadence probe authenticates at most
   `classificationLimit` previously unobserved candidates; cached and
   deterministic (oversized) rows cost no budget, so repeated ticks advance
   newest-first until `empty`/`ok`.
   Regressions: "513 verified invalid rows conclude empty and allow automatic
   backup" (all verified, all list rows corrupt, cadence empty, tick publishes),
   and "automatic cadence progresses within budget without prior Verify"
   (450 rows: unresolved 250 → 50 after a list call → empty/publish on the third
   tick).
3. **Capacity contract reconciled:** observations up to 4096 (oldest evicted),
   list/retention scan bound 200 (retention skipped above it), per-call fresh
   authentication bound `classificationLimit`; README documents the behaviour
   at these limits. Destructive retention remains fresh/identity-checked.
4. M7 was notified of the public Verify-oversize and cadence-progress contract.

## review-f fixes and their regressions

1. **Transient read failures are retryable, never definitive corruption.**
   `classifyCandidateWithSource` no longer caches `readFile` failures as
   `corrupt/unreadable`. It returns a non-cached
   `{status:'unclassified', reason:'temporarily-unreadable'}` observation, and
   `latestValidVersion` counts such rows as unresolved, so cadence cannot decide
   `empty`/`ok` past a temporarily unreadable newest version. A recovered file is
   re-read on the next list/cadence probe and reported with its real status; DTO
   identity fields (name, createdAt, size) stay coherent. Oversized rows remain
   deterministically corrupt, the per-probe authentication budget and the 4096
   observation capacity are unchanged, and destructive retention still
   re-authenticates fresh content.
   Regressions: "a recovered read failure is retried and cadence stays not-due"
   (mode 000 during list → `unclassified/temporarily-unreadable`, cadence
   inconclusive/1; restore 0600 → list `ok` with unchanged identity, cadence
   `ok` at the original timestamp, tick `not-due`, only the original archive
   remaining and reopenable) and "unreadable rows consume no authentication
   budget during recovery" (inconclusive with `scanned:0, unresolved:1` under
   cap 1; disabled tick publishes nothing; after recovery cadence `ok` and tick
   `not-due`).

## review-g fixes and their regressions

1. **Retryability enforced at the shared observation-cache write boundary.**
   `rememberClassification` now treats `unclassified` as a non-fact: it never
   persists an unresolved result over a prior completed classification and drops
   any stale fact the unresolved observation cannot confirm. This covers every
   cache write path uniformly (routine list/cadence scans, `verifyVersion`,
   the just-published replacement, `pruneOwned` fresh classification and
   oversize handling) instead of adding path-specific exceptions. Oversized
   deterministic `corrupt`, cached completed progress, per-probe fresh-auth
   budget and fresh destructive retention are unchanged.
   Regressions: "retention observing a transient read failure keeps cadence
   recovering without Verify" — a durable backup at 05:59:40, mode 000 while a
   controlled earlier manual commit runs retention, restore 0600 → the same
   instance lists both rows `ok` without manual Verify, cadence `ok` at the
   original timestamp, the real due tick publishes at 06:59:40 with the next
   deadline, fs identity unchanged and both old rows reopenable; and "a fresh
   unresolved observation invalidates the older cached fact at the shared
   boundary" — a warm `ok` cache entry is discarded after retention observed the
   file unreadable, and the next probe re-reads to `ok` with a `not-due` tick.

## review-h fixes and their regressions

1. **Direct-read failures invalidate cached observations at the read boundary.**
   Filesystem read inventory in `src/backup/store.mjs`: coordinator token read
   (lock bookkeeping, no archive observation), routine-scan `readFile`
   (`classifyCandidateWithSource` — already returned a non-cached unresolved
   observation), `inspectVersion` direct `readFile` (shared by `verifyVersion`,
   `openVersion`, `exportVersion` and the just-published replacement check),
   retention `lstatOrNull` identity re-checks, and `nextSequence`/`collectCandidates`
   name scans. Only the `inspectVersion` read could bypass invalidation: it threw
   the raw filesystem error before reaching `rememberClassification`, leaving a
   warm `ok` fact for an identical cache identity. The fix catches the read
   failure, calls `forgetClassification(identity)`, and re-throws the original
   error — public error behaviour (EACCES and friends) is unchanged while every
   caller that directly learns a previously observed archive cannot currently be
   read now invalidates the observation, even with unchanged cache identity. The
   routine-scan path additionally calls `forgetClassification` explicitly for
   symmetry; missing/reappearing regular files are unchanged (a vanished file
   reports `UNKNOWN_VERSION`, and a re-appearing one is re-read fresh because the
   identity-keyed entry no longer matches or was invalidated).
   Regressions: "direct Verify read failure invalidates the cached ok without
   Verify recovery" (warm ok → Verify EACCES → list
   `unclassified/temporarily-unreadable`, cadence `inconclusive` unresolved:1
   scanned:0, real due tick `classification-inconclusive` with no publish and the
   archive preserved), "after permissions recover the due tick publishes without
   explicit Verify" (stat identity unchanged, list recovers to `ok`, cadence `ok`
   at the original timestamp, due tick publishes at exactly 06:59:40 with
   `nextDueAt` 07:59:40, both rows reopen), and "direct export read failure also
   invalidates the cached ok" (export EACCES → cadence inconclusive → recovery →
   not-due).

## review-i fixes and their regressions

1. **Observed absence/nonregular state invalidates cached observations.**
   Reconciliation audit across lookup, enumeration and retention:
   - `inspectVersion` now invalidates the row's cached fact (`forgetClassification`)
     before throwing the existing public `UNKNOWN_VERSION` when the archive is
     missing or no longer a regular file/symlink — covering Verify, open and
     export.
   - `collectCandidates` treats a complete successful directory listing as
     authoritative: it invalidates cached facts for own-named entries that are now
     symlinks/non-regular, and reconciles the whole cache afterwards by dropping
     every cached row absent from the listing. An incomplete/failed scan never
     performs this reconciliation (only a successful `readdir` reaches it), so
     partial visibility cannot masquerade as absence.
   - Retention already re-checks identity before unlink and deletes only fresh
     `ok` rows; no change needed there.
   Together this guarantees the fundamental observed-absence invalidation
   irrespective of identity match, and the existing identity metadata keeps
   ordinary in-place content changes re-checking reliably.
   Regressions (owner moves a backup to a holding directory and restores it):
   "direct lookup of an absent archive invalidates its cached observation"
   (Verify `UNKNOWN_VERSION` while away; returned temporarily unread → list
   `unclassified/temporarily-unreadable`, cadence `inconclusive`, due tick
   deferred; after permission recovery list `ok` at the original whole-second
   timestamp and the due tick publishes with the correct next deadline; original
   archive preserved and reopenable), "a complete empty listing invalidates
   observations and pauses a due tick" (`listVersions() === []` observed, cadence
   `empty`, returned unread → deferred tick, recovered → `ok` and the due tick
   publishes), and "a readable return is re-read fresh even though it was
   observed before" (fresh read happens on the returning probe without manual
   Verify; the follow-up probe consumes the completed observation).
   The earlier EVIDENCE claim that a re-appearing file "is re-read fresh" is now
   actually true and covered by these regressions.

## review-j fixes and their regressions

1. **Genuine M4 legacy zero-placeholder archives are accepted again.**
   `inspectSnapshotMetadata` now treats `stats.totalFileBytes === 0` with
   validated file entries present as the M4 encoder's omitted-stats legacy
   placeholder (`src/snapshot/archive.mjs` unchanged): other counters must still
   match the validated contents, wrong types, mismatched counts and non-placeholder
   byte mismatches stay malformed. Present-day capture remains strict via
   `assertCapturedSnapshotShape`/`inspectSnapshotMetadata` in the producer path,
   which is separate from archive reading. Preview byte totals are always derived
   from validated entries.
   Regressions with an unchanged-M2/M4-produced synthetic legacy archive
   (M4 capture with stats stripped → `snapshotEntries` → `packSnapshot`):
   "a genuine M4 legacy zero-placeholder archive lists, opens, exports and
   imports" (list `ok`, open, sealed export, preview-only import with derived
   bytes > 0, and a later durable commit unaffected), "legacy zero-placeholder
   import derives preview bytes from validated entries", and strict controls
   ("true-stat archives and malformed stats are still classified strictly" —
   accurate stats pass; `totalFileBytes:12345` and `itemCount:99` stay corrupt).
2. **Committed review-i third regression corrected.** The committed test now
   makes cadence the first probe after the return (parent `scanned:0` vs fix
   `scanned:1`) and asserts the second probe reuses the completed observation
   (`scanned:0` both ways). Re-run results are recorded above: exact parent
   9e3dbe4 **0 pass / 3 fail** with the distinguishing third assertion, fix tip
   **3 pass / 0 fail**. Historical provenance is stated honestly: the original
   RED log reached only three module-import failures with zero behavioural
   assertions; the first recorded behavioural RED for this file was the
   earlier-assertion run (1 pass / 2 fail per the reviewer's independent
   overlay), and the corrected committed test now fails 3/3 on the parent.

## Changed behavior covered by ordinary tests

- Options: frequency `0/1h/6h/1d/1w`, retention `3/7/14/30`, strict null/unknown
  rejection, defaults off/7, interval mapping, schedule math incl. manual defer.
- Service: capture-only durable write + cross-instance reopen; collision-free
  same-second versions; corrupt/foreign/unrelated handling; newest-3 same-group
  retention; disabled scheduling; failed write preservation; settings
  persistence/ownership; folder/passphrase/dshVersion refusals; scheduled cadence;
  wrong-passphrase `LOCKED_ARCHIVE`; traversal/unknown ids; shared M2/M4 archive
  compatibility; static no-WebDAV scan.
- Privacy/import: synthetic API key/login/device-Profile/credential markers absent
  from ZIP entries, manifest and raw envelope; sealed portable export and
  revalidation; wrong passphrase/DSH mismatch/malformed/raw-ZIP/extra-entry/
  foreign-source/metadata failures all return `preview:null` and
  `applyPlan:null`; target profile files byte-identical before/after;
  `service.applyImport` undefined.

## Independently reviewable effects

- Public module has no raw store/commit or caller classifier.
- Retention requires verified `ok` same-group entries and always protects the
  just-committed version; `locked/foreign/corrupt/unclassified/unrelated` are
  never deleted.
- Lock entries are never removed unless their content token is our own; no stale
  recovery, no unbounded wait.
- Version name `dshsync-backup-<YYYYMMDDTHHMMSSZ>-<sequence>-<sha8>.dshbackup`,
  timestamp canonical whole seconds everywhere.
- Settings file mode 0600, exact `schema`+`settings` shape, regular file only,
  exclusive first creation.
- All fixtures are temporary synthetic profiles; no actual DSH, Magpie or WebDAV
  endpoint is read or written.
