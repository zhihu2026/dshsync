# M5 evidence — exact install and Desktop transactions

Node ESM `.mjs`, no dependencies. Run:

```
node --test test/desktop/*.test.mjs
```

All fixtures are isolated `mkdtemp` roots with a fake release descriptor and an
in-memory package-manager runner. No test touches `~/.dsh`, the installed app
profile, the PATH `dsh`, or a network registry.

## RED → GREEN

RED baseline (tests written first, `src/desktop/index.mjs` absent):

```
node --test test/desktop/*.test.mjs
# tests 41
# pass 2
# fail 39   (ERR_MODULE_NOT_FOUND: src/desktop/index.mjs)
```

The two passing tests were the read-only rc5 integration checks already valid
without application code. Behavioural RED iterations while wiring the
implementations (same command) went through `20 pass / 21 fail`,
`26 pass / 15 fail` and later adapter RED (`4 pass / 4 fail`), each fixing one
predicate (staging spec parsing, plan row effects, rollback mode/digest
preservation, linked skill-root prior state, journal `after` shape, adapter
entry-id alignment).

Final GREEN:

```
node --test test/desktop/*.test.mjs
# tests 81
# pass 81
# fail 0
```

R2 GREEN (after the reviewer-b fixes and the real Host rerun):

```
node --test test/desktop/*.test.mjs
# tests 91
# pass 91
# fail 0
```

R3 GREEN (after the reviewer-c fixes, the bundled-pnpm driver and the real Host
rerun):

```
node --test test/desktop/*.test.mjs
# tests 111
# pass 111
# fail 0
```

R4 GREEN (after the reviewer-d fixes, from committed `c377b5f`):

```
node --test test/desktop/*.test.mjs
# tests 120
# pass 120
# fail 0
```

R5 GREEN (after the reviewer-e fixes, from committed `6a80e4c`):

```
node --test test/desktop/*.test.mjs
# tests 132
# pass 132
# fail 0
```

R6 GREEN (after the reviewer-f fixes, from committed `880f589`):

```
node --test test/desktop/*.test.mjs
# tests 145
# pass 145
# fail 0
```

R7 GREEN (after the reviewer-g fixes, from committed `2284bfc`):

```
node --test test/desktop/*.test.mjs
# tests 154
# pass 154
# fail 0
```

R8 GREEN (after the reviewer-h fixes, from committed `908d5fa`):

```
node --test test/desktop/*.test.mjs
# tests 165
# pass 164
# fail 0
```

## What the green tests prove (mission task mapping)

1. **Exact reinstall and enable order**
   - `exact install saves an exact version…`: dependency saved as `2.0.0`
     (never a range), frozen install activates the exact package, managed
     `dsh.profile.bundles` order follows the plan while packaged bundles keep
     their slots.
   - `exact replacement reinstalls…`: two installs plus a requested order
     produce `base, web-app, other, new, old`; the trusted inventory's
     out-of-tree loader order matches.
   - A range spec is rejected by the fixture package manager, proving the
     transaction never asks pnpm for a mutable version.

2. **Preflight rejections leave the target byte-identical**
   - toolchain (`toolchain-mismatch`: rc.1 PATH-style CLI, wrong bundled pnpm,
     descriptor mismatch), version gate (`version-mismatch` for plan/inventory),
     `target-busy` (live boot lock), `operation-active` /
     `operation-record-invalid` (run record), `unsupported-source` (short Git
     commit, unverified tarball), `missing-content-fingerprint`,
     `local-mapping-mismatch`, `built-in-mismatch`, `plan-mismatch`
     (preview digest moved), `privacy-violation`, `projection-blocked`,
     `order-not-expressible`, `invalid-path`, `credential-path`.
   - Each compares a full profile snapshot before/after (excluding the
     transaction directory) and finds no change.

3. **Failure rollback including prior plugin loadability**
   - Target frozen-install failure and post-install version drift both restore
     `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
     `cordis.patch.yml`, modes, node_modules and portable files; rollback then
     reads the trusted inventory and proves the old plugin still loads
     (`previousUsable: true`).
   - Stage-only failures (`source-unavailable`, `build-approval-required`) occur
     before any profile write (`targetUntouched: true`, no journal).

4. **Restart/recovery**
   - A successful packaged write without an in-app verifier is
     `restart-pending` with a durable `applying/applied/restart-pending` journal.
   - `recover()` verifies exact versions + bundle order + control-file digest
     and commits after relaunch; a drifted inventory rolls back to the previous
     usable profile; a crash (`state: applying`) rolls back and reports the
     restored state.
   - Journal file is `0600`, directory `0700`, written via temp+fsync+rename,
     no `.tmp` residue.

5. **Local undo**
   - Undo restores the old plugin/version, patch row and lockfile while
     preserving an unrelated dependency and patch row added after commit.
   - Affected-key local edits after commit block with `newer-local-edits` and
     write nothing.
   - Without an in-app verifier undo is `undo-pending`; `recover()` commits it.

6. **Config writer details**
   - Per-row stable-id merge, same plugin in multiple rows, duplicate `config:`
     refused as `patch-ambiguous`, nested map field merge (`providers.zai.
     reasoning`) keeps sibling keys, new row creation, disabled row key.
   - When M4 supplies `applied` leaf entries only those fields are rewritten;
     a private `deviceWidget` echoed in a projected config is preserved as the
     original value.
   - Credentials file content/changes are checked around every install and
     config test and never read by the transaction.

7. **Portable files / linked skill roots**
   - A skill-root symlink is backed up as the link itself under
     `<root>/.dshsync-backups/<tx>/…`, then a real directory + regular file are
     materialized inside the controlled root; the link target (Magpie source)
     is never written to.
   - Parent linked components are handled the same way; rollback removes the
     written file, removes the materialized directory and restores the link.
   - Escapes (`../`), root links, credential paths, non-644/755 modes and
     content-digest mismatches are refused.
   - M4 `planSnapshotFiles` style `{contentDigest, blobs}` writes verify the
     digest before landing.

8. **Production Host adapter and lower-device facts**
   - `createDesktopHostAdapter` assembles the trusted inventory from real rc.4/rc.5
     service shapes (`pluginInventory.list`, `pluginManager.listPlugins/listBundles`,
     `configEditor.entries`): exact versions, registry/git/tarball/local source
     descriptors (no guessing from unverified specs), full content fingerprints,
     bundle order and patchId rows.
   - DSHSYNC self is excluded from packages, bundle order and rows. `rowOrder`
     contains enabled rows only; `rows` and `pluginConfigs` also carry resolvable
     disabled rows with `disabled: true`, so turning a row off captures that
     state. Rows whose patchId cannot be resolved are explicit
     `rowOmissions` (`row-id-unresolved`), never silent deletion.
   - npm-aliased dependencies (`name@npm:real@version`) map their real module
     back to the profile dependency key for rows, order and configs.
   - Fact validation refuses a non-exact `dshVersion`, a non-4 host protocol or a
     missing service. A lower rc.4 Host is reported truthfully; the transaction
     preflight returns `version-mismatch` with zero profile writes.
   - rc.4 and rc.5 both use host protocol 4; the transaction/manager method
     signatures and `ChangeResult` are identical. rc.5 adds
     `setVersionExemption` and `listBundles().update`, both unused here. The
     packaged descriptor names `release.pnpmVersion`/`nodeVersion`; the offline
     verifier accepts both those and the `pnpm`/`node` spelling.

9. **Live in-Host path (rc.5)**
   - Preflight reports `mode:'live'` and `pluginManager`/`configEditor`; the
     offline CLI is never run (runner log empty).
   - Apply uses `pluginManager.installBundle` with `saveExact`, `expected` and
     explicit `approvedBuilds`; config is written through
     `configEditor.edit(entry, current => merge(current, portable))`, so private
     fields survive; verified inventory commits.
   - Failure of the Host manager leaves the target untouched; post-install
     verification failure rolls back through `removeBundle` and proves the prior
     state; `restart-required` becomes `restart-pending`; absence of HMR refuses
     config/row changes (`live-hmr-required`).
   - Live undo removes a committed install through the Host services and clears
     `undoAvailable`, with no remote interaction.
   - Managed bundle order reorder uses rc.5's `setBundleEnabled` toggle sequence
     when the adapter exposes it; otherwise the result is a durable
     `activation-deferred` (`bundle-order-requires-restart`), never success.
   - All package-manager staging runs in the isolated stage root, not the live
     profile.

## Release-pinned Desktop API evidence

- Test `release-pinned integration: the app CLI reports the verified rc.5 release`
  runs only when `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/
  cli/bin/dsh` exists; it executes only `--version` and `plutil` on Info.plist,
  expecting `0.2.2-rc.5`. It never launches the app or reads a credential.
- `PINNED_RELEASE` is `dsh-v0.2.2-rc.5` commit `9c2670d3`, host protocol 4,
  bundled pnpm `11.28.5`. `createDesktopTransaction` refuses any other pin;
  the PATH rc.1 CLI is never executed.
- Trusted inventory shape matches M4 final: `{dshVersion, plugins:[{name,
  version, source, enabled, entryId, patchId, contentFingerprint?}], bundleOrder,
  rowOrder, rows}`; row identity is `patchId`.

## Staged fingerprint parity with M4

M5 uses the injected `fingerprintPackage`; the default in
`src/desktop/fingerprint.mjs` implements `dshsync-package-tree@1`. Direct
comparison against M4's export (`wt-4/src/snapshot/package.mjs`) on a fixture
package tree with a nested directory, a file with a space in its name, a symlink
and an ignored `node_modules` returned the same digest:

```
sha256:9692133ee12c57475662715cb608e07473076267742b7b79feabb0adef2b17a3
sha256:9692133ee12c57475662715cb608e07473076267742b7b79feabb0adef2b17a3
equal true
```

## R1 review fixes (round 1 → round 2)

Behavioral RED assertions were added before the fixes in
`test/desktop/r1-regressions.test.mjs` (finding 1 fail-closed runtime proof,
finding 2 failed live exact reinstall, finding 3 pending-journal exclusion,
finding 4 unaddressable row refusal, finding 5 build approval policy,
finding 7 YAML corruption/typed paths/raw conditions, finding 8 portable
boundaries/binary prior, finding 9 live undo and undo rollback). They were RED
where the old code accepted the probe, and are GREEN with the changes below.

- **Runtime proof (P1 1)**: the adapter now correlates `BundleInfo.rows[].entryId`
  with actual Loader entries, requires `fiberPhase === 'active'`, bundle
  `enabled`, no `BundleInfo.error`, canonical installed name, slot identity and a
  full content fingerprint; `verifyInventoryProof` fails on `not-active`,
  `not-enabled`, `source-unavailable`, `fingerprint-unavailable`, missing rows
  and row order. `proofFromInventory` now carries the previous row order,
  enablement, configs and bundle order for rollback proof.
- **Exact slot provenance/writer (P1 2)**: M4's `slot` is the dependency key;
  registry aliases use `slot@npm:name@version` (`name@npm:...` in the manifest),
  Git retains `commit` + `subdirectory` (`git+https…#commit&path:…`), tarball
  stays verified, keep requires an exact installed fingerprint, keep-local
  checks the trusted installed record, `replacesVersion`/`replacesFingerprint`
  are compared. Live replacement never uses `updateBundle`; it records the exact
  inverse (slot, name, version, recorded spec, bytes route) and performs
  `removeBundle` + exact `installBundle` with `saveExact`/`expected`, so a same-
  version reinstall or downgrade is expressible.
- **Write-ahead journal (P1 3–5)**: the journal is created exactly once with
  `open(…,'wx')`; a pending journal blocks a second apply and undo until
  `recover()`. Package/config/enablement/order/file effects are recorded before
  each destructive call, including complete prior configs; every Host result
  (`failed`/`cancelled`/`overridden`/`restart-required`) is inspected. Failure
  always attempts a verified rollback; the journal is deleted only when the
  previous inventory (and portable file state) verifies, otherwise it stays
  `rollback-failed`.
- **No deferred commit (P1 4)**: unaddressable live rows and Hosts without
  managed reorder are refused before mutation. A `restart-pending` live journal
  carries the Host `bootId`; `recover()` on the same boot returns
  `restart-pending`/`restart-not-observed` and only a new boot can commit.
- **Preconditions (P1 5)**: offline preflight/apply/recover/undo inspect the
  boot lock, grouped `.plugin-manager` run record, the actual Host process list
  (a boot lock is not proof the Host stopped) and take the profile write lock;
  recovery and undo are serialized. Offline apply re-reads inventory and the
  local digest under the lock before staging, and the lockfile-only repair path
  no longer falls back to an unfrozen install. Before the frozen run it removes
  only the staged slots so a same-version local copy cannot survive; failure
  still rolls back through the recorded inverse.
- **Build approvals (P1 6)**: staging parses both `Ignored build scripts:` and
  Git prepare (`allowBuilds`) diagnostics; approvals are a subset of the exact
  keys pending for the current resolution (stale keys are `stale-approval`),
  wildcard/credential keys are refused, explicit `false` policy is
  `build-approval-denied`, and keys are YAML-quoted when needed.
- **YAML correctness (P1 7)**: config edits are applied first, then the document
  is re-parsed before writing `disabled` (the stale-offset corruption is fixed);
  M4 applied fields use the `%2E`/`%25` path decoding; no projected config is
  applied without M4 `applied` leaf fields (`invalid-config`); raw Cordis
  disabled conditions are forwarded (`disabledRaw`) and enablement projections
  are refused (`row-conditional`) instead of flattened. Effective row configs
  are verified against inventory configs. The adapter forwards
  `disabledRaw`/`condition` from `services.loader.entries()` and exposes
  `bootId` in `facts`, `host` and `transactionOptions()`.
- **Portable boundary (P1 8)**: writes require a verified content digest, enforce
  M4 category layout and credential components at every path segment, revalidate
  every anchored ancestor and final destination immediately before writing,
  stop at the first applied effect (journal updated per file), store binary prior
  bytes, restore them exactly, and check the whole effect during rollback and
  recovery. Symlinked skill roots are still materialized only inside the
  controlled root with the link backed up.
- **Undo (P1 9)**: live undo is a journaled transaction with `beginJournal`,
  checks each Host result, verifies the target inventory and rolls back to the
  committed state on failure. Live `affectedStateChanged` compares configs,
  installs, enablement, order and files against the committed record, so a
  committed config edit no longer falsely reports `newer-local-edits`. Offline
  undo failure restores the committed portable state (not the pre-apply state).

### Packaged Desktop + bundled pnpm evidence (isolated, no user DSH/NAS)

Using only a `mktemp` HOME/DSH_HOME/user-data and the installed rc.5 app:

- Launch `Contents/MacOS/DeepSeek Harness` with `DSH_HOME=<tmp>`,
  `--user-data-dir=<tmp>` created `profiles/desktop` with base/web bundles and
  printed `dsh web: http://127.0.0.1:<port>`; relaunch after a profile change
  also completed without boot failure and left no stale boot lock.
- Bundled runtime: `runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs`
  reports **11.28.5**; app CLI reports **0.2.2-rc.5**.
- Local fixture tarballs (`fixture-bundle-a` 1.0.0 and 2.0.0, produced by the
  bundled pnpm) installed through the packaged CLI
  (`dsh plugin --profile desktop add <tgz> --save-exact`), recording an exact
  `file:` dependency and adding the bundle.
- Installing a missing tarball exited 254 after bundled pnpm; `package.json` and
  `pnpm-lock.yaml` SHA-256 stayed byte-identical and the old package remained
  loadable at 1.0.0.
- Exact replacement through the same CLI/bundled pnpm installed 2.0.0 into
  `node_modules` and updated the profile dependency; this is the real
  package-manager path behind the fixture tests.

The Host RPC path itself still needs M7's mounted plugin to drive; M5's live
adapter tests use real rc.5 service shapes and the actual tags were compared
(host protocol 4, identical method signatures), but no user DSH profile was
touched.

### P8 acceptance fixture transaction driver (real bundled pnpm)

`test/desktop/fixture-transaction-driver.mjs` runs one real M5 offline transaction
against an isolated profile with the installed app CLI and bundled pnpm. The
driver declares `runtimeProof:'disk'`: verification still enforces exact
versions, source, fingerprint, rows and order, but it does not claim a running
Loader origin (`activeFiberProof:null`, `proofKind:'offline-selected-on-disk'`).
Against a fresh isolated rc.5 profile and two tarballs of the same fixture
bundle (1.0.0/2.0.0), the R3 run produced:
`status:'rolled-back'`, `code:'verify-failed'`, `targetUntouched:true`,
`previousUsable:true`, `oldVersion:'1.0.0'`, order before/after identical,
profile digest after == v1 baseline, `remoteWrites:0`, `v1Status:'committed'`,
journal `recorded:true/rolled-back`, selected-on-disk version 1.0.0 with its
disk verification ok. Active Host fiber proof comes from the real Host run
above, not from this driver.

- v1 had no preinstalled fixture; M5 installed it exactly from a verified local
  tarball artifact (source `tarball` + full staged fingerprint) through bundled
  pnpm, committed, bundle order `["m5-fixture-driver-bundle"]`.
- v2 was requested as an exact replacement with `replacesVersion`/fingerprint;
  the Host-load drift was injected by the driver's verify callback after the
  target mutation, so M5 rolled back through the real lockfile/bundled pnpm.
- Output: `status:"rolled-back"`, `targetUntouched:true`, `previousUsable:true`,
  `oldVersion:"1.0.0"`, enabled order before/after identical, profile digest
  after == v1 baseline, `remoteWrites:0`, journal `recorded:true/rolled-back`,
  selected-on-disk proof `{version:"1.0.0",present:true,verification.ok:true}`. This
  driver is the offline real-pnpm path; `activeFiberProof` is explicitly null and
  real Host active-fiber/order proof must come from owner `pluginInventory/list`
  in the M7/M8 mounted assembly.
- A separate real CLI/pnpm check installed a missing tarball (exit 254) and left
  `package.json`/`pnpm-lock.yaml` SHA-256 identical with the old package still
  loadable; an exact replacement to 2.0.0 succeeded.

### Author integration contract (M6 review-b / M4 review-f)

- **Raw affected guard**: `affected:[{key,kind,action,before:{digest,mode,absent},after:{digest,mode,absent}}]` (also flat `beforeDigest`/`beforeMode`/`beforeAbsent`) is compared to raw file bytes/mode/absence under the profile lock. M4's mode-aware semantic `beforeFingerprint`/`afterFingerprint` are intentionally ignored for files and never treated as byte hashes; mismatches return `local-changed-after-approval`.
- **Portable leaf unset**: `rows.unset:[{rowId,field}]` removes a typed (`%2E`/`%25`) leaf from the row config, preserves sibling/private fields, journals the exact row before/after, supports live ConfigEditor deletion and offline YAML deletion, and verifies the leaf is absent; undo restores the exact prior row.
- **Scoped package removal**: `packages.actions` may carry `action:'remove'` with exact version/fingerprint; the slot dependency and bundle entry are removed, `protectedPackages`/self slots are refused, offline/live removal is journaled, verification requires absence, and undo reinstalls the exact prior source/version.
- **Scoped order**: `order.managedSlots` limits which bundle slots the transaction may reorder/remove; `target.protectedPackages` and DSHSYNC self are excluded. Unmanaged/protected slots keep their array positions even if the full order item lists them.
- **Tagged alias+Git**: adapter parses `slot@git+https://…#<commit>&path:<sub>` into `{kind:'git',url,commit,alias,subdirectory}`, including rc.5's slot-prefixed non-registry specs; pinned Git sources keep the subdirectory for restoration.

### Real Host fixed-action proof (M7/M8 disposable rc.5 assembly, committed fixture)

The reproducible fixture is committed at `test/desktop/host-fixture/` and built from the M5 tip with:

```
node test/desktop/host-fixture/build.mjs /tmp/m5-host-smoke
```

Build output used for the R3 proof: tarball SHA-256
`5856dd9aeb2d284efbab3f98fb4e43665a73ec401cc645c445c5ef9570722cca`
(`m5hostsmoke-1.0.0-rc.1.tgz`, rebuilt from committed `f6dc728`), fixture
package `m5host-fixture` v1 `sha256:014624…`, v2 broken-patch `sha256:9fe6e4…`. It has exactly one owner-only endpoint, no generic
input:

- owner cookie `POST /api/m5hostsmoke/run` with payload `{args:{}}`;
- one fixed sequence: install v1 from a verified file tarball, then request a
  v2 replacement whose `dsh.bundle.patch` points at a missing file; returns
  before/afterV1/after trusted inventories and both M5 results.

Isolated real rc.5 (fresh `HOME`/`DSH_HOME`/`--user-data-dir`; no user DSH):

- HTTP 200 `result.ok:true`; fixture v1 M5 result `committed` with
  `verification.ok:true` and no mismatches. Its package record carried
  `loadedVersion:'1.0.0'`, `loadedPackageName:'m5host-fixture'`,
  `loadedOriginVerified:true`, `enabled:true`, `active:true`,
  `fiberPhase:'active'`, and bundle order base/web/v1 — so verification bound
  the exact slot to the actual Loader origin, not only to the manifest.
- The v2 request performed a real Host mutation (Host removed/replaced the
  slot) before returning `install-failed`; M5 rollback result
  `status:'rolled-back'`, `previousUsable:true`, verification `ok:true`.
- Independent owner inventory after the failure again showed **v1 active at
  `1.0.0`**, same bundle order, same content fingerprint; no v2 package.
- Protected profile state: `package.json` and `pnpm-lock.yaml` mode 0600,
  `cordis.patch.yml` unchanged `[]`, bundle order restored; no remote writes.
- The first real run exposed two genuine M5 defects (duplicate manifest
  dependency effects on live rollback, and requiring removal of an already
  absent slot); both were fixed. Later reruns exposed two more: the expected
  full bundle order was derived from raw `package.json`, which still lists the
  excluded `m5hostsmoke` bundle (now stitched from the trusted inventory), and
  the adapter had to prove the loaded origin per required row. The run above is
  the fixed R3 result.
- **R3 real rerun:** the same isolated assembly with the R3 tarball returned
  HTTP 200 `ok:true`; v1 `committed` with `loadedOriginVerified:true`,
  `loadedVersion:'1.0.0'`, active fiber and order base/web/v1; v2
  `install-failed` with `status:'rolled-back'`, `previousUsable:true`; the
  independent owner inventory after the failure still lists v1 active.

Retry/exact-version/undo are covered by the scoped suite: same-version live
replacement failure with an already-absent slot (`R1-2b`), exact replacement and
downgrade, live/offline undo, undo failure restoring the committed portable
state, and package-removal undo. The real Host fixture exercises the failing
replacement/rollback path; retry and undo on real Host remain M7/M8 integration
follow-ups.

## R2 review fixes (reviewer-b 9 P1 items)

The R2 suite is 91/91. Each item maps to behaviours exercised by the named
tests; where a probe was first written RED, the old code accepted the probe.

1. **Fail-closed runtime proof.** `verifyInventoryProof` finds plugins by exact
   slot only (no name fallback), compares full source descriptors (registry
   name/version/alias, Git url/commit/alias/subdirectory, tarball url), requires
   every expected active row to be enabled+active, refuses any actual record for
   a remove proof, reports missing row enablement as
   `row-enablement-unavailable`, decodes `%2E`/`%25` typed unset paths, and
   proves the full bundle order. New `R1-1b` asserts
   `loaded-origin-unverified`, `loaded-version-unavailable` and
   `loaded-version-mismatch`; the real rc.5 run reports
   `loadedOriginVerified:true` with the actual Loader origin.
2. **One durable ownership + write-ahead inverses.** `apply`, `recover` and
   `undo` all run under the same `.dshsync` profile lock; contention returns a
   structured `lock-timeout` refusal. The journal records the inverse before
   every package/config/order/file mutation, checks before/after state, and
   keeps `rollback-failed` when the prior state cannot be verified. Test:
   `apply, recover and undo share one durable ownership lock and refuse on
   contention`.
3. **Recovery gates.** Recovery checks the pinned runtime version and keeps the
   journal on mismatch; a live journal gates on the Host `bootId`; a Host
   `restart-required` becomes `restart-pending` before any active-fiber claim.
   Tests: `recovery refuses a pinned version mismatch…`,
   `R1-9b a restart-pending live journal waits for a new Host boot…`,
   `a live change the Host reports as restart-required stays pending…`.
4. **Scoped revalidation and modes.** After staging, both paths re-check the
   full scoped state: offline compares `stagedState.digest` with the planned
   control digest and takes a fresh inventory before the writer; live re-reads
   the digest and a fresh inventory and re-runs the package action. Control
   files are written with their recorded modes (`writeProfileFiles(…, modes)`),
   unrelated files/modes are untouched, and only typed set/unset leaves are
   edited with scoped inverses. Tests: `live apply installs through the Host
   plugin manager…`, `portable leaf unset removes only the approved typed path…`,
   `only the M4 applied leaf fields are rewritten…`.
5. **Build approvals are explicit limited support.** The live path refuses
   before mutation unless the target profile already holds the exact undecided
   pending build keys (`build-approval-not-pending`); recording a fresh pending
   approval through an installation failure is stated as an M7 follow-up in
   `src/desktop/README.md`. Offline staging still parses and requires the exact
   pending keys. Test: `live build approval requires a target-local pending
   undecided key before any mutation`.
6. **Portable file layout and anchored chains.** M4 skill categories accept
   resource paths under a skill directory, unknown categories are refused,
   workspace modes are preserved, and every inverse revalidates the anchored
   ancestor chain and refuses directory/digest-changed targets. Raw
   `before/after {digest, mode, absent}` guards are compared to bytes (M4
   semantic fingerprints are ignored). Each in-flight effect is journaled
   before its write; new test
   `an interruption after the in-flight journal write rolls the file back and
   never commits` proves recovery rolls it back.
7. **Order only applies reachable whole targets.** Preflight/plan stitch the
   expected order from the trusted inventory (so excluded DSHSYNC/self bundles
   do not leak into the proof), refuse `order-not-expressible` when preserved
   layers would move, and live apply toggles only managed slots. Protected
   target slots cannot be replaced or moved. New regression:
   `the expected full order is stitched from the trusted inventory that
   excludes DSHSYNC self`; tests `a scoped order only reorders managed slots…`
   and `protected target slots cannot be replaced, and live order cannot move
   protected layers`.
8. **Removal stages its own lockfile.** Removal-only plans run
   `pnpm install --lockfile-only` in staging, the staged lockfile is landed
   before verification, absence is verified, and live undo/rollback skips a
   second remove for an already-absent slot (`R1-2b`). Real bundled-pnpm removal
   was also exercised manually (dependency null, bundle removed, lockfile free
   of the slot).
9. **Real Host evidence retained and extended.** The fixed-action rc.5 fixture
   at the R2 tip reran end-to-end: v1 committed with genuine loaded origin and
   order, v2 `install-failed` with a verified `previousUsable` rollback, and an
   independent owner inventory after the failure still showed v1 active. See
   the section above for the new tarball hash and the third defect the rerun
   exposed and fixed.

Source grammar was restored to M4 parity (M4 `35d23a2`): pinned `git+https`
accepts single- and multi-segment repository paths, the alias prefix must name
the slot, and raw whitespace/control characters, queries, fragments, auth, a
trailing slash and unsafe subdirectories are refused.

## R3 review fixes (reviewer-c 9 P1 items)

The R3 suite is 111/111.

1. **Runtime proof is the actual loaded module for every required row.**
   `readInventory` requires a real `loader.entries()` entry and its
   `parent.tree.ctx.baseUrl` for every enabled declared row, resolves
   `pluginPackages.packageOf` and compares the candidate directory with the
   installed slot's real path, name and version. Missing declared rows make the
   bundle inactive; missing evidence is `loadedOriginVerified:false`. The
   adapter refuses construction without `pluginPackages` or a validated
   `bootId`. Tests: `R3-1 loaded origin needs a real Loader entry…`,
   `…rejects a resolver directory outside the installed slot`, `…every declared
   bundle row…`. Provenance resolves keep-local/keep/remove/install by exact
   slot only; a canonical name in another slot is `plan-mismatch`
   (`R3-1 keep-local resolves only the exact slot…`).
2. **Live inverses are durable before the Host call.** Config set/unset journal
   the prior config with `inflight` before `ConfigEditor.edit`, mark
   `notApplied` when the in-lock check refuses, and keep the journal on a failed
   prior verification. Live replacement/removal writes a durable byte backup
   plus prior fingerprint before any destructive Host call; rollback restores
   exact bytes when reinstall differs, otherwise keeps `rollback-failed`. Tests:
   `R3-2 a ConfigEditor mutation that throws…`, `…rollback whose prior state
   does not verify keeps…`, `…failed same-version reinstall restores locally
   modified prior bytes`.
3. **Boot and recovery boundaries.** Live preflight/undo require a non-empty
   boot identity; a live journal without one is `boot-proof-unavailable`; the
   same boot still cannot commit its own `restart-pending` journal. Offline
   recovery performs read-only target/portable verification before quiescence,
   so a compatible later Host with matching state commits; a mutating repair
   validates the pinned toolchain before any write/rollback. Tests: `R3-3 …no
   validated boot identity is refused…`, `…no recorded boot identity`,
   `…offline recovery verifies a compatible later Host read-only…`,
   `…mutating offline repair validates the pinned toolchain…`.
4. **Writer-boundary before-image.** Offline re-reads control text and modes
   under the lock immediately before the control write; a staged chmod is
   `plan-mismatch` and is never reset. Live validates every approved leaf
   inside the ConfigEditor transform against the value under its lock and
   refuses instead of committing over a newer value. Tests: `R3-4 a control-file
   mode change at the offline writer boundary…`, `…live config leaf changed at
   the ConfigEditor entry…`.
5. **Approvals bind to one install and are inverted.** Each approval key maps
   to exactly one planned install (`build-approval-ambiguous`); each install
   receives only its keys, is never resent to later installs, and consumed keys
   are journaled so rollback re-applies them to the profile workspace. Test:
   `R3-5 build approvals bind…`.
6. **Inherited rows and typed undo.** Live apply plans no YAML row rewrite, so
   an addressable inherited row with no local patch edits through ConfigEditor;
   undo restores only approved typed leaves and verifies a typed proof,
   preserving a sibling changed after commit. Whole patch-row deletion is
   refused before mutation (`row-deletion-unsupported`), while `rows.unset`
   remains supported. Tests: `R3-6 an inherited Host row…`, `R3-6 whole
   patch-row deletion is refused…`.
7. **Portable prior state and linked ancestry.** Replacements/deletes require
   the planned prior bytes/mode/symlink target, not only type; every inverse
   revalidates the anchored chain; shared materialized links are restored only
   after the whole batch and then verified. Undo requires
   `portableWritesRestored` before clearing the journal. Tests: `r3-files`
   replacement/delete mode probes and the nested linked-skill batch.
8. **Order inverse uses managed toggles.** The order effect journals
   `managedSlots` and each performed `setBundleEnabled`; rollback/undo invert
   only recorded toggles, never built-in or protected bundles. Test: `R3-8
   order undo and rollback toggle only journaled managed slots`.
9. **Disk proof is separate from Host activation.** The committed offline
   driver declares `runtimeProof:'disk'`; it passes again with real bundled
   pnpm (details above) and is rerun alongside the real rc.5 fixed-action Host.

M4 tip `4377cbf` adds trusted `hostCwd`/`hostHome` for credentials-local; the
adapter exposes both absolute facts when supplied, falling back to the real
Host cwd/HOME only when absolute.

## R4 review fixes (reviewer-d 9 P1 items)

The R4 suite is 120/120 at `c377b5f`.

1. **Activation is an imported module generation, not resolver metadata.**
   The adapter requires `LoaderEntry.moduleNamespace`, maps it through
   `Loader.internal.loadCache` to a module URL inside the installed slot, and
   records the namespace identity per entry. If the package version moves while
   the namespace identity does not, the record is unverified
   (`stale-module-namespace`) instead of adopting the resolver version. This
   matches rc.5 `PluginPackages.replace()` (publication does not reload) and the
   HMR namespace model. Test: `R4-1 resolver metadata moving without a new module
   namespace is not the loaded version`.
2. **Common unset policy/addressability.** Shape, typed-path, secret,
   target/projected/inventory protected/device-local and `managed:false` checks
   run before staging on both paths; live also requires every unset row to be
   addressable, and re-checks policy before the ConfigEditor call. Test: `R4-2`.
3. **Path-scoped config proof and in-writer inverses.** Row verification is a
   recursive leaf-subset compare, so nested siblings survive. Undo/rollback
   transforms check the current value under the ConfigEditor lock against the
   before/after image and refuse a newer third state. Test: `R4-3`.
4. **Direction-specific recovery.** An interrupted live undo journal
   (`direction:undo`) is recovered by restoring the committed post-apply slots,
   rows, enablement, managed order and portable after-state, then verified; it
   no longer runs the apply inverse. Test: `R4-4`.
5. **Durable exact prior bytes through undo.** Live replacement/removal keeps a
   symlink-preserving byte backup in the committed record; undo reinstalls the
   prior source, compares the fingerprint, and restores the recorded bytes when
   they differ. Backups are kept until a successful undo or a newer commit
   supersedes them, and are never resubmitted as build approvals. Test: `R4-5`.
6. **Exact build-approval restoration.** Rollback restores the precise prior
   pending/absent value of each consumed key from the pre-apply workspace, then
   verifies it; it no longer grants blanket `true`. Test: `R4-6`.
7. **In-flight managed order.** Toggles are journaled before the Host call and
   rollback inverts them plus recomposes the full prior managed subsequence,
   preserving protected/built-in layers even when a persisted toggle reported
   failure. Test: `R4-7`.
8. **Third-state portable inverses.** Restore requires the current bytes/mode/
   link to match the recorded before or after image; newer local bytes keep the
   journal `rollback-failed` instead of being overwritten, and portable
   restoration must verify before the live journal is cleared. Test: `R4-8`.
9. **Boot/version gates on offline recovery and live undo.** An offline
   restart-pending journal with a recorded boot identity only proceeds after a
   different generation; live undo reads the pinned runtime version before any
   ConfigEditor call and refuses `version-mismatch`. Test: `R4-9`.

### R4 exact-tip real runs

- Fixture rebuilt from `c377b5f`: SHA-256
  `90234b70afe9984cbf454bbcbef6a9f430556655d0da85c82c008a24096783a1`.
- Real isolated rc.5 Host, owner-only `{args:{}}`, HTTP 200: v1 committed with
  `loadedOriginVerified:true`/`loadedEvidence:'complete'`, loaded version 1.0.0,
  active fiber and order base/web/v1; v2 install-failed rolled back
  `previousUsable:true`; owner inventory after the failure still v1 active.
- Bundled-pnpm offline driver: v1 committed; v2 verify-failed, rolled back
  `previousUsable:true`, `targetUntouched:true`, identical digest/order, disk
  proof only (`activeFiberProof:null`).

## R5 review fixes (reviewer-e 9 P1 items)

The R5 suite is 132/132 at `6a80e4c`.

1. **Stable imported generation.** On a stale namespace the adapter keeps the
   previously bound version instead of adopting the resolver's new one, so
   repeated reads stay `stale-module-namespace` until the namespace identity
   actually changes. Same-version reinstalls additionally require
   `loadedGeneration:'advanced'` before verification. The committed fixed-action
   fixture now performs v1 → same-version v1 reinstall → broken v2; the
   same-version step committed with `loadedGeneration:'advanced'`. Tests:
   extended `R4-1` repeated read and `R5-1`; real Host v1b.
2. **Trusted-inventory unset policy.** Unset shape/secret/typed-path/protected/
   device-local checks run after each inventory read, offline planning receives
   the trusted inventory, live re-checks the post-staging inventory before the
   journal, and a later rejection uses rollback (never `targetUntouched`). Tests:
   `R5-2` offline and post-staging live.
3. **One presence-aware encoded leaf effect.** `leaves:[{segments,before,after}]`
   drives apply, undo, apply/undo rollback, recovery and typed proof; nested
   siblings survive and keys containing dots are encoded (`%2E`) instead of
   split. Tests: `R4-3`, `R5-3`, existing inherited-row undo.
4. **Package identity and direction-specific undo recovery.** Effects journal
   before/after version/fingerprint/source and undo progress; undo and
   interrupted-undo recovery reject a same-version third state before the Host
   writer and keep the journal. Tests: `R5-4` undo and recovery.
5. **Exact prior bytes and symlink text.** `cp` uses `verbatimSymlinks`; offline
   frozen-install failures also back up the installed slot and restore its exact
   bytes when the published reinstall differs. Tests: `R5-5` relative symlink
   undo and `R5-5b` offline locally modified tree.
6. **Canonical approval policy.** `allowBuilds` parsing treats zero-indent
   comments inside the block as YAML comments, removes duplicate key lines,
   restores only the recorded prior pending/absent line, verifies a single exact
   value, and refuses to overwrite a newer explicit value. Tests: `R5-6` comment/
   duplicate and newer-false cases; R3/R4 expectations corrected.
7. **Order recorded even without explicit order input.** A replace/remove without
   an explicit order records the full prior order and managed slots, and preflight
   refuses `bundle-order-unrecoverable` when the slot is not the last profile
   bundle, so rollback cannot strand an appended selection. Test: `R5-7`.
8. **File in-flight after image.** Each portable write records its expected after
   digest/mode in the journal before the write; recovery distinguishes an
   unwritten before state from newer third-state bytes and keeps the journal on
   conflict. Test: `R5-8`.
9. **Offline restart evidence.** A restart-pending offline journal only proceeds
   with a validated running Host generation (`recover({bootId})`/Host boot)
   different from the recorded one; no evidence stays `restart-not-observed`.
   Tests: `R4-9`, `R5-9`.

### R5 exact-tip real runs

- Fixture rebuilt from `6a80e4c`: SHA-256
  `ede9506a46216c487645c9778b36b2811baddb87bec6c1070ffa7d9086c2961b`.
- Real isolated rc.5 Host, owner-only `{args:{}}`, HTTP 200: v1 committed; the
  **same-version reinstall** committed with `loadedGeneration:'advanced'`; broken
  v2 install-failed and rolled back `previousUsable:true`; owner inventory after
  the failure still v1 active in base/web/v1 order.
- Bundled-pnpm offline driver: v1 committed; v2 verify-failed rolled back
  `previousUsable:true`, `targetUntouched:true`, identical digest/order; disk
  proof only (`activeFiberProof:null`).

## R6 review fixes (reviewer-f 9 P1 items)

The R6 suite is 145/145 at `880f589`.

1. **Transaction-start activation baseline.** Each same-version proof carries
   per-row activation tokens from the pre-write inventory; verification requires
   every required row token to differ. Partial reloads, one stale row or a
   later policy read no longer certify new bytes. Repeated unchanged reads keep
   the older bound version. Tests: `R6-1`, extended `R4-1`.
2. **protectedRowIds.** Live/offline unset policy includes
   `target.protectedRowIds`, projected-row lists and inventory lists. Test:
   `R6-2`.
3. **Typed shape/owned-leaf inverses.** A leaf that would displace a scalar is
   refused before mutation; one presence-aware leaf transform is used for
   apply/undo/rollback/recovery; post-rollback and typed undo verification check
   only transaction-owned leaves. Tests: `R6-3`, `R4-3`.
4. **Package after images in every path.** Effects record after version,
   fingerprint and source at journal creation, so restart-deferred commits keep
   an undo identity. Undo/recovery and inline rollback compare the disk slot
   identity against before/after and keep the journal on a third state. Test:
   `R6-4`, `R5-4`.
5. **Linked payload and direction-specific bytes.** Backup resolves the slot's
   real payload, preserves internal relative symlink text, refuses payloads
   outside the profile, and offline undo restores the extended prior bytes while
   its inverse skips the apply-direction before backup. Tests: `R6-5b`,
   `R5-5b`; real bundled-pnpm isolated-linker driver also passed.
6. **Pinned YAML approval policy.** `allowBuilds` parsing supports quoted keys/
   values, inline comments, block/flow maps and duplicate detection; pending
   detection and offline approval writing use it. Live rollback reads/compares/
   writes the policy under the profile writer lock and refuses a newer explicit
   value. Tests: `R6-6`, `R6-6b`, `R5-6`.
7. **Order before any Host change.** The journal records the full prior order
   and managed restoration scope before package mutators, including
   package-only replacements without order input. A capable Host may recover
   the managed subsequence; otherwise preflight refuses
   `bundle-order-unrecoverable`. Tests: `R6-7`, `R6-7b`, `R5-7`.
8. **Control-file third states.** Offline rollback compares each control file
   against its recorded before/after image, restores only recorded transitions,
   preserves newer local edits and keeps the journal
   (`control-file-third-state`). Test: `R6-8`.
9. **Running Host restart evidence.** Restart-pending offline activation needs
   `recover({runningHost:{bootId,inventory}})`: a non-empty label or disk-only
   inventory is insufficient; pinned version and loaded inventory are checked.
   Active bypass labels stay `restart-not-observed`. Tests: `R6-9`, `R5-9`,
   updated recovery tests.
10. **Journal identity and in-lock binding.** `status()` exposes read-only
    `id/direction/state/planRevision/approvedSnapshotDigest/approvedLocalDigest/
    expectedAfterSnapshotDigest/envelopeDigest/startedAt`. `recover()`
    `expectedTransaction` is rechecked before and again inside the writer lock;
    mismatches return `rejected`/`desktop-transaction-mismatch` (or
    `desktop-transaction-unverified`) with `targetUntouched:true`. Test:
    `R6-11`.

### R6 exact-tip real runs

- Fixture rebuilt from `880f589`: SHA-256
  `810aa13129695b3d012f5d13062316df8b6fd2cb30b532c4bcfe549dbed11a7b`.
- Real isolated rc.5 Host fixed owner `{args:{}}`, HTTP 200: v1 committed,
  same-version reinstall committed, broken v2 install-failed/rolled-back
  (`previousUsable:true`), owner inventory still v1 active in base/web/v1 order.
- Bundled-pnpm offline driver, hoisted linker: v1 committed; v2 verify-failed
  rolled back with identical digest/order, `previousUsable:true`,
  `targetUntouched:true`, disk-only proof.
- Bundled-pnpm offline driver, isolated linker (`nodeLinker: isolated`, real
  `.pnpm` slot link): same pass. Both supported linker shapes verified.
- Additional M6/M8 file-only adoption trace: M5's ordinary file-only write
  transaction with AGENTS + skill commits and materializes both files
  (`R6-10`); the B adoption unknown is M6's zero-write/guard path, and M6
  c0af466 added `no-file-effects` refusal plus request summaries.

## R7 review fixes (reviewer-g 8 P1 items)

The R7 suite is 154/154 at `2284bfc`.

1. **Writer-boundary activation modes.** Same-version proof baseline is rebuilt
   from the pre-write inventory (post-staging), so staging-side reloads cannot
   satisfy the Host write. Advance proof is required only for same-boot apply;
   later-boot recovery uses loaded-origin proof and offline uses disk proof, so
   regenerated tokens or a new boot do not reject valid restarts. Tests:
   `R6-1`, real Host v1b, offline disk driver.
2. **In-lock typed shape and in-flight before images.** Ancestor shape is
   checked inside the ConfigEditor callback; apply refuses a newly appearing
   scalar, undo/rollback refuse third state, and a ConfigEditor refusal before
   its callback rolls back the untouched row and clears the journal. Offline
   row effects now journal the same presence-aware leaf list and offline undo
   mutates only those leaves. Tests: `R6-3`, `R7-2b`, `R4-3`.
3. **Offline package images and backup ownership.** Offline undo verifies the
   installed after fingerprint before any write and refuses `package-third-state`;
   restart-recovered commits keep their byte backup for a later undo. Tests:
   `R7-3`, `R7-3b`.
4. **Pinned YAML policy everywhere.** Quoted top-level `allowBuilds`, flow maps
   including empty `{}`, inline comments and duplicate detection use one parser;
   offline undo restores the exact prior pending/absent approval line instead of
   deleting it. Tests: `R7-3c`, `R7-4`, `R6-6`.
5. **Reachable protected order.** Preflight computes the minimal suffix toggle
   set; a protected/built-in layer after the touched package refuses before
   mutation; contiguous restorable tails are recomposed before verification;
   only the necessary bundle set is journaled. Tests: `R7-5`, `R6-7`, `R6-7b`.
6. **Mode and lock-boundary recovery proof.** Journal after modes are recorded;
   recovery rechecks control text, modes and portable after-images inside the
   writer lock and preserves a newer mode/edit (`control-file-third-state`).
   Tests: `R7-6`, `R6-8`.
7. **Running Host/mode evidence.** Restart activation requires an alive
   `runningHost.pid`, pinned version and loaded inventory; config-only pending no
   longer commits from disk; a live journal recovered through an offline
   transaction refuses `host-mode-mismatch` before effects. Tests: `R7-7`,
   `R6-9`.
8. **Separate semantic binding.** `apply.semanticIdentity` persists the caller's
   approved/expected digests separately from raw profile digests; `status()` and
   `recover({expectedTransaction})` compare `approvedLocalDigest`, `state` and
   `startedAt` before and inside the lock. Tests: `R7-8`, `R6-11`.

### R7 exact-tip real runs

- Fixture rebuilt from `2284bfc`: SHA-256
  `f2a1c65092d5b53cb71be4e7035243d4adf1050c351c035754c018182943df52`.
- Real isolated packaged rc.5 fixed owner action `{args:{}}`, HTTP 200: v1
  committed; same-version reinstall committed under the writer-boundary baseline;
  broken v2 install-failed/rolled-back (`previousUsable:true`); owner inventory
  still v1 active in base/web/v1 order.
- Bundled-pnpm offline driver, hoisted and isolated (`nodeLinker: isolated`)
  linker layout: v1 committed; v2 verify-failed rolled back
  `previousUsable:true`, `targetUntouched:true`, identical digest/order, disk
  proof only.
- No real user credentials/files/NAS/DAV or user profile touched.
- M8 provenance follow-up: the adapter now computes registry/tarball source and
  content fingerprint for installed dependencies outside bundle selection too,
  so a normal verified HTTPS wrapper no longer reads as `provenance-unverified`
  merely for being unselected (dedicated adapter regression).

## R8 review fixes (reviewer-h 8 P1 + P2)

The R8 suite is 164/164 at `908d5fa`.

1. **Clean-install physical identity and offline undo.** Every offline install
   effect records its planned after fingerprint/source (and `beforeAbsent`), so
   undo checks the installed slot's exact bytes before removing it; a local note
   under a clean install now returns `package-third-state` with no mutation. Aliases,
   Git and tarball effects keep the manifest spec separate from the installed
   identity. Test: `R8-1`.
2. **Typed offline undo and enablement.** Offline affected-state checks compare the
   owned leaves and recorded enablement rather than the whole YAML row; undo
   restores config leaves and the prior disabled state while preserving an
   unrelated row's newer local edit. Tests: `R8-2`.
3. **Trusted running Host observation.** Restart activation uses a
   `runningHostProvider` observation (alive pid, matching profileDir, pinned
   version, loaded inventory), not caller/disk labels. `rollbackAfterQuit` performs
   a verified rollback without a running Host. Tests: `R8-3`, `R8-9`; M6 real
   pending-journal test confirms binding/mismatch and needs the R8 pin for
   rollbackAfterQuit.
4. **Pinned YAML exact policy.** Quoted top-level headers are detected for additions,
   flow maps with trailing comments parse pending values, scoped keys are quoted
   (`"@scope/name"`), and undo restores the exact prior leaf (including quoting/
   comment/presence). Tests: `R8-4`, `R7-4`, `R7-3c`.
5. **Forward and inverse order across replacement + insertion.** Managed toggle set
   includes the existing suffix plus newly installed slots, so replacing `old`
   and installing `new` reaches `base,web,old,other,new` and undo restores the prior
   order. Protected/built-in layers after the touched slot still refuse before
   mutation. Tests: `R8-5`, `R7-5`.
6. **Mode images.** Offline apply records observed after modes (including newly created
   patch `0600`), recovery rechecks modes under the writer lock, and undo preserves
   a newer user chmod instead of restoring old modes. Tests: `R8-6`, `R7-6`.
7. **Absent-slot rollback and inactive dependencies.** Live rollback skips
   `removeBundle` for a proven absent first-install slot even if the pinned Host
   reports not-removable, and verification does not demand a loaded origin for a
   dependency the target intentionally left unselected. Test: `R8-7`.
8. **Package-introduced rows.** `patch:'create'` rows for an install are allowed
   when the package can introduce them; after verified install they edit through
   ConfigEditor without touching unrelated rows. If still not addressable, apply
   returns `activation-deferred` with a durable pending journal and recovery
   completes the approved row on a later boot. Tests: `R8-8`, `R8-8b`.
P2. **Status/recover identity subset.** Every supplied `expectedTransaction`
   field advertised by `status()` is compared strictly, including
   `approvedLocalDigest`, `state`, `startedAt`, `rawBeforeDigest` and
   `rawAfterDigest`; invalid values are rejected before/in-lock with
   `desktop-transaction-mismatch`. Test: `R7-8` (raw field cases).

### R8 exact-tip real runs

- Fixture rebuilt from `908d5fa`: SHA-256
  `66f61491e4b18cbb81fe9f4d20326ed6144ebd0ac99019e1a625e41f389e2c84`.
- Real isolated packaged rc.5 fixed owner `{args:{}}`, HTTP 200: v1 committed
  (including same-version reinstall generation proof), broken v2 install-failed
  and rolled back `previousUsable:true`; owner inventory still v1 active in
  base/web/v1 order.
- Bundled-pnpm offline driver in hoisted and isolated linker layouts: v1
  committed; v2 verify-failed rolled back `previousUsable:true`,
  `targetUntouched:true`, identical digest/order, disk-only proof.
- No real user credentials/files/NAS/DAV or user profile touched.

## R9 review fixes (reviewer-i 8 P1 + P2)

The R9 suite is 178/178 at product commit `615399d`; `test/desktop/r9-regressions.test.mjs`
holds 13 focused tests. Each fix was written as an ordinary exact-parent RED before
the implementation.

1. **No-Host rollback physical guard.** `recover({rollbackAfterQuit:true})` re-reads the
   actual slot inside the writer lock before any package inverse. A slot matching
   neither the recorded after nor before physical identity (version, fingerprint,
   source, or recorded absence) returns `package-third-state` with the journal kept
   and no mutation. Same-version local bytes and a different installed version are
   both refused; an existing slot without a fingerprint is recorded as present, never
   `beforeAbsent`. Tests: `R9-1`, `R9-1b`.
2. **Manifest spec vs installed identity.** Offline install effects keep `after` as the
   manifest spec (alias/Git/tarball) and record `afterVersion`/`beforeVersion` for the
   physical slot. Offline undo prechecks and live rollback/recovery compare the
   physical fields; only manifest affected-state checks compare `after`. Tests: `R9-2`,
   plus alias/undo and rollback suites.
3. **Restart proof inside the lock; disk rollback proof.** Restart-pending activation
   re-reads the journal and takes/validates the `runningHostProvider` observation
   inside `withProfileLock` (alive pid, matching realpath, pinned version, different
   boot), then verifies with that observed inventory. A no-Host `rollbackAfterQuit`
   verifies disk restoration with `requireLoadedOrigin:false`, so a loaded-origin
   requirement cannot block it. Tests: `R9-3b`, `R8-9`.
4. **Pinned YAML and consumed approvals.** A quoted or commented `allowBuilds` header
   is found for insertion instead of duplicating the header; flow maps keep trailing
   comments; scoped keys emit quoted YAML. Live undo restores the consumed approval
   from the recorded prior policy image after the inventory proof passes. Tests:
   `R9-4`, `R9-4b`, `R8-4`, `R7-4`.
5. **Full deferred plan.** A not-yet-addressable created row journals the remaining
   plan (all row changes, unsets, enablement, portable files, expected order, per-unit
   progress) in `effects.deferredPlan`; recovery resumes units after restart and stays
   `restart-pending` with `row-not-yet-addressable` while any row is missing rather
   than rolling the install back. Tests: `R9-5`, `R9-5b`; status binding `R9-P2a`.
6. **Failed undo keeps the whole committed order.** An implicit managed order is
   journaled as the concrete planned after-order (never `null`), and a failed local
   undo restores that committed subsequence instead of leaving all managed slots
   deselected. Test: `R9-6`.
7. **Staged lockfile rebase.** `absolutizeStagedLockfile` rewrites relative `file:`
   tarball references against the stage directory before the lockfile moves to the
   final profile. Test: `R9-7`; real M8-depth drivers below exercise the deployment
   depth with the bundled pnpm.
8. **Created-row absence proof.** Offline undo of a created row accepts only an
   actually absent row plus absent expected leaves, and removes the originally absent
   `cordis.patch.yml` instead of recreating `[]`. Test: `R9-8`.

P2. **Status identity.** `status()`/`recover()` bind `mode` and `reason` with strict
   equality alongside the digest fields. Verification now rejects an inactive
   dependency the running Host reports active or enabled (`unexpected-active`,
   `unexpected-enabled`). Tests: `R9-P2a`, `R9-P2b`.

### R9 exact-tip real runs

- Fixture rebuilt from `615399d`: tarball SHA-256
  `f119b0660ac015dce1bb2bb566b65666f53ffab7cbec1cb25afdd2fdcfcb88f4`
  (`/tmp/m5-host-r21/m5hostsmoke-1.0.0-rc.1.tgz`).
- Real isolated packaged rc.5 fixed owner endpoint `{args:{}}`, HTTP 200: v1
  committed, v1b same-version reinstall committed, broken v2 `install-failed` and
  rolled back `previousUsable:true`; owner inventory remained v1 active in the
  `base, web, v1` bundle order; no real user profile/credentials touched.
- Bundled-pnpm offline driver at M8 ordinary depth
  `home/state/acceptance-stage`, isolated fresh HOME and the app's bundled pnpm:
  hoisted linker — v1 committed; v2 `verify-failed` rolled back
  `previousUsable:true`, `targetUntouched:true`, identical profile digest
  `sha256:8672725f…` and managed order `['m5host-fixture']`. Isolated linker —
  same v1 commit and v2 rollback, `targetUntouched:true`, identical digest
  `sha256:7c3ccb7c…`, order preserved.
- The driver actions use absolute `file:` tarball URLs; the relative-path rebase is
  proven by `R9-7` + `absolutizeStagedLockfile` rather than by that driver.

## R10 review fixes (reviewer-k 6 P1 + P2)

The R10 suite is 187/187 at tip `5ffa7d2` (rebased base product `ba392b0`);
`test/desktop/r10-regressions.test.mjs` holds nine focused tests (R10-1, R10-2,
R10-3a, R10-3b, R10-4, R10-5, R10-6, R10-6b, R10-8), all nine RED on the exact
parent `b726e5b` before the fixes.

1. **Every inverse entry guards the physical slot; retry keeps preserved bytes.**
   The physical guard now runs for all offline `rollbackTo` entries (apply failure,
   undo failure, recovery) and reads the slot through `readInventory` plus a direct
   on-disk check, so an untracked occupant under the slot path refuses the inverse
   instead of being replaced. The refusal happens before the journal flips, so a
   repeated `rollbackAfterQuit` keeps `restart-pending` and the bytes the first
   attempt preserved. Recorded-presence with a byte backup is accepted as a
   mid-repair state the inverse rebuilds; own-install residue during a mid-apply
   rollback is removable, while the same drift after a verified install stays
   `package-third-state`. Tests: `R10-1` (+ `R9-1`, `R9-1b`, `R5-5b`).
2. **Canonical identity round-trip.** `reason` is part of the compared identity, so
   `recover({expectedTransaction: (await tx.status()).transaction})` is accepted, and
   the envelope digest is a single `sha256:` prefix. Verified pending raw-digest
   semantics: a deferred journal keeps `rawAfterDigest: null` until recovery verifies
   the applied units; old journals recover through the same path. Tests: `R10-2`,
   `R9-P2a`.
3. **Trusted loaded Host proof for activation.** The running-Host observation must
   report `loadedOriginVerified` for every slot the after-proof expects active; an
   alive pid with a fresh boot label and a disk inventory is refused
   (`restart-not-observed`). The observation is accepted through the actual M6
   argument name `runningHost` as well as `runningHostProvider`, and activation
   verifies with loaded proof even when the transaction was written under
   `runtimeProof:'disk'`. Quiescent `rollbackAfterQuit` stays a separate,
   disk-only proof. Tests: `R10-3a`, `R10-3b`; M6 contract note sent before landing.
4. **Approval YAML agrees with packaged pnpm grammar.** A new child is inserted at
   the existing block children's depth (no two-space insert above a four-space map),
   scalar headers (`allowBuilds: null`/`~`) are rewritten into a block map instead of
   duplicating the root key, wrapped multiline flow maps parse and approve, and flow
   edits split on commas outside quotes. Tests: `R10-4` (+ prior `R8-4`, `R7-4`,
   `R9-4b`).
5. **Deferred recovery reuses the validated unset policy and keeps the pending
   identity.** Each replayed unset re-runs `unsetPolicyRefusal` against the current
   trusted inventory, so a row that became protected/device-local since apply returns
   `row-policy-changed`/`row-protected` with the journal still `restart-pending` and
   no value removed; mid-resume progress no longer flips the journal to `applying`.
   Tests: `R10-5`.
6. **Lockfile relocation quotes what pnpm requires, keys and values in lockstep.**
   Rebases of `file:` tarball paths are serialized as flow scalars (paths containing
   flow indicators, e.g. a folder named `run, local`, are quoted), and the mapping
   keys that embed a `file:` reference are rewritten with the same rule before the
   values, so the key's terminator colon survives and pnpm never reads
   `file:"…tgz:"`. Tests: `R10-6`, `R10-6b` (+ `R9-7`, real M8-depth drivers).

P2. **Created-row absence is proven for the whole row.** The undo proof adds
   `rowsAbsent` for `created:true` rows; an observation that still reports the row
   with any config fails `undo-verify-failed` with `row-still-present` instead of
   checking only the owned leaves. Test: `R10-8`.

Standards follow-up: the dead `offlineRestartGate` (superseded by the in-lock
revalidation) was removed.

### R10 exact-tip real runs

- Fixture rebuilt from `8fa0ea9`: tarball SHA-256
  `ab945e0a58c62e1e57d84b2fc034ee8945fcda1da1cc9ff970dd588683a333eb`
  (`/tmp/m5-host-r22/m5hostsmoke-1.0.0-rc.1.tgz`).
- Real isolated packaged rc.5 fixed owner endpoint `{args:{}}`, HTTP 200 at
  product `8fa0ea9`: v1 committed, v1b same-version reinstall committed, broken
  v2 `install-failed` and rolled back `previousUsable:true`; owner inventory v1
  active in `base, web, v1` bundle order. No user profile/credentials/NAS/DAV
  touched. The `5ffa7d2` lockfile-rebase fix only affects offline staging, so
  the live smoke result carries.
- Bundled-pnpm offline driver at M8 ordinary depth `home/state/acceptance-stage`
  (isolated fresh HOME, app-bundled pnpm 11.28.5), at tip `5ffa7d2`:
  hoisted linker — v1 committed; v2 `verify-failed` rolled back
  `previousUsable:true`, `targetUntouched:true`, identical profile digest and
  managed order `['m5host-fixture']`. Isolated linker — same v1 commit and v2
  rollback, `targetUntouched:true`, digest identical. The first driver attempt
  at `8fa0ea9` failed the frozen install with `ERR_PNPM_BROKEN_LOCKFILE` and
  produced the `5ffa7d2` key/value lockstep rebase fix (`R10-6b`); the runs
  above are that fix's positive controls.

## R11 review fixes (reviewer-l 6 P1 + P2)

The R11 suite is 196/196 at product commit `3312243`;
`test/desktop/r11-regressions.test.mjs` holds nine focused tests. Provenance
correction (reviewer-m): the committed exact-parent overlay at `5f4ee261`
failed 7 of the 9 and passed 2 (`R11-3` and `R11-6` were already green on the
parent); `R11-2` first failed on the new version marker and `R11-P2` on its
reconstructed journal gate, with separate public-flow probes covering their
underlying behaviors before the fixes.

1. **Every inverse path proves the physical slot; a byte backup is not ownership.**
   Offline undo no longer skips removed slots (`R11-1a`: a committed removal whose
   emptied slot gained a v9 package and a local note is refused `package-third-state`
   with the note kept), quit recovery of a pending removal refuses an occupant the
   recorded image does not describe (`R11-1b`), and the shared slot guard no longer
   accepts a historical byte backup as evidence of current ownership — only true
   identity matches plus the narrow mid-apply own-residue acceptance remain.
   `R10-1` still preserves the repeated clean-first-install refusal.
2. **Versioned identity binding survives upgrade; deferred replay records a verified
   control image.** `journalIdentity` publishes `identityVersion: 1` plus the legacy
   double-prefix digest; a caller that persisted the R9-era `sha256:sha256:…`
   binding keeps recovering after upgrade (`R11-2`), while a wrong digest is still
   rejected. Deferred replay persists the verified control files/digest when the
   units complete, so the committed record carries a real `rawAfterDigest` instead
   of null (`R11-2b`). The verified-pending/raw-digest gate proposal was sent to M6
   before landing; M6-side confirmation is still pending and claimed nowhere.
3. **Config- and file-only activation also needs a credible compatible later Host.**
   `validateRunningHostObservation` no longer relies on after-proof plugin entries
   (absent for config/file-only changes): the observation must carry the pinned
   `dshVersion`, so a stripped, alive-pid DTO is refused `restart-not-observed` and
   the same DTO with the real inventory commits (`R11-3`). Quiescent disk-only
   rollback stays separate.
4. **One tokenizer for approval parsing, editing and insertion.** Wrapped flow maps
   strip per-line comments outside quotes, split on commas outside quotes, and
   approve/add/insert uniformly: a pending key followed by `, # review decision`
   and a sibling line now approves without swallowing the sibling (`R11-4`),
   adding to an empty wrapped flow inserts the key, and the offline undo precheck
   reads stored decisions through `parseAllowBuildsPolicy` instead of a plain
   two-space regex. The re-flowed single-line output drops the inline comment
   text but preserves every recorded decision (pnpm grammar-true); noted as a
   formatting tradeoff. Verified against the bundled pnpm grammar probes.
5. **Deferred resume conflicts are structured and keep the pending identity.** File,
   enablement and order phases of deferred replay return
   `needs-attention/deferred-conflict` with `phase` and `rel` (`R11-5`: a local file
   at the planned destination keeps the pending state, the journal stays
   `restart-pending` with persisted progress, the local edit survives, and the
   pre-conflict status identity still binds). The protected-row recheck from R10
   still passes.
6. **Lockfile rebase matches pnpm's own emission grammar.** pnpm 11.28.5 emits
   unquoted plain-scalar keys even with spaces or commas and single-quotes flow
   values containing flow indicators; the rebase now does the same (the R10
   double-quote form was read as a literal quote by the frozen install). The
   key's terminator colon is preserved and the rewrite is idempotent (`R10-6`,
   `R10-6b`, `R11-6`); the full staged→profile frozen round-trip with
   `run, local` and `run local` paths was reproduced with the real bundled pnpm.

P2. **Restart recovery of a pending undo proves created-row absence.** The undo
   journal persists `effects.undoTarget`, and committing a pending undo re-verifies
   with the typed proof (whole-row `rowsAbsent` for created rows, clean-install
   slots required absent, package/order/mode checks included); an observation still
   reporting the created row fails `undo-verify-failed` with `row-still-present`
   (`R11-P2`). The `rowsAbsent` expectation stays on the undo direction only, so
   live compensation's `phase:'after'` proof is unaffected.

Standards: the no-op `guardPackageState` parameter was removed (the physical guard
runs unconditionally on every non-undo inverse); the R10 evidence now counts nine
RED cases correctly.

### R11 exact-tip real runs

- Fixture rebuilt from `3312243`: tarball SHA-256
  `13094f7e8d31a81c75c1784c6395aea28517e3803a4a01dc5c33a2c9559f5566`
  (`/tmp/m5-host-r23/m5hostsmoke-1.0.0-rc.1.tgz`).
- Real isolated packaged rc.5 fixed owner endpoint `{args:{}}`, HTTP 200: v1
  committed (verification ok), v1b same-version reinstall committed
  (verification ok), broken v2 `install-failed` rolled back
  `previousUsable:true`; final active order `base, web, m5host-fixture`; owner
  inventory check passed. No user profile/credentials/NAS/DAV touched.
- Bundled-pnpm offline driver at M8 ordinary depth `home/state/acceptance-stage`
  (isolated fresh HOME, bundled pnpm 11.28.5) at `3312243`: hoisted linker — v1
  committed; v2 `verify-failed` rolled back `previousUsable:true`,
  `targetUntouched:true`, identical profile digest, order preserved. Isolated
  linker — same v1 commit and v2 rollback, `targetUntouched:true`, digest
  identical. Plain paths under both linkers; the spaced/comma grammar was
  verified with the direct pnpm round-trip probe described in finding 6.

## R12 review fixes (reviewer-m 6 P1 + P2)

The R12 suite is 204/204 at product commit `4f2d89e`;
`test/desktop/r12-regressions.test.mjs` holds eight distinct committed tests.
Provenance correction (reviewer-n): the exact-parent overlay at `3af697f`
yielded 6 failed / 2 passed (`R12-6b` and `R12-P2b` passed unchanged on the
parent). `R12-1b` first failed on a newly added hook and `R12-P2a` on the
previous `transaction-changed` diagnostic; a separate ordinary writer-stop
probe confirmed the underlying interruption failure.

1. **Compensation replaces a newer package / interruption strands the old slot.**
   The physical guard now covers undo-direction compensation too: `rollbackTo`
   matches every slot against the committed after image (or the recorded
   absence for clean installs) regardless of direction (`R12-1a`: a v9 package
   and note under the emptied slot refuse `rollbackAfterQuit` of a pending
   undo, note kept). The mutation boundary is durable: `effects.dependencies`
   records `removalBoundary` before the mid-apply slot removals and the journal
   records `frozenInstallStarted`, so quit recovery of an interrupted
   same-version replacement treats the temporarily empty slot as the
   transaction's own in-flight work and completes the verified rollback
   (`R12-1b`); the same boundary does not excuse a post-apply drift
   (`R9-1b` still refuses).
2. **M6 pending digest semantics** — coordinated, not claimed: the M5 side
   publishes a verified control image at deferred-replay completion (R11-2b)
   and `rawAfterDigest` stays null until then; the pending-digest gate and
   versioned binding were sent to M6 via TowerSend before landing. M6's own
   engine gate change is theirs to land; the integrated E2E proof stays a
   recorded known limit until then.
3. **File-only activation from a bare pid/version observation.** The
   observation must carry loaded-origin evidence independent of the
   after-proof's package list: an inventory with every loaded field stripped
   is refused `restart-not-observed` even with the pinned version
   (`R12-3`); the adapter-shaped inventory commits.
4. **Approving two keys in one pass dropped sibling workspace settings.** The
   multi-key loop reused parsed offsets against an already-collapsed document;
   each key now re-parses the current text (`R12-4`: `nodeLinker`,
   `autoInstallPeers` and trailing settings survive a two-key approval, and
   the span rewrite consumes exactly the allowBuilds block). The residual
   duplicated local `stripLineComment` shadow was removed.
5. **Deferred replay adopted a newer local leaf edit as its baseline.** The
   deferred plan persists the approved `beforeConfig` for every row at
   deferral time; replay rechecks the approved before-image leaf-by-leaf and
   returns `deferred-conflict`/`rows` with the pending journal intact and the
   local value preserved (`R12-5`). The equivalent unset path derives its
   image from the same persisted row record.
6. **Frozen install still failed on space/comma folders.** The real failure
   was pnpm's emitted grammar: unquoted plain-scalar keys even with spaces or
   commas, and flow values single-quoted only for flow indicators. The rebase
   keeps keys as pnpm emits them and single-quotes comma values; a quote
   after `file:` is never emitted (`R12-6b` drives the actual bundled pnpm add
   on `run, local` and `run local` paths, rebases the REAL emitted lockfile,
   and frozen-installs at a deeper target profile). The full committed driver
   was additionally exercised with a comma-containing stage path under both
   linkers (v1 commit, v2 rollback, prior usable). No handcrafted fragment is
   used as the sole evidence.
P2. **Pending-undo package absence and compensation direction.** The typed
   undo proof now carries `pluginsAbsent` for clean-install slots, so an
   observation still listing the removed slot (even inactive) fails
   `undo-verify-failed` (`R12-P2a`); `rowsAbsent` applies only to the undo
   target phase, leaving the compensation (`after`) proof expecting created
   rows present; and a one-time `removeBundle` refusal during live undo of a
   committed created row now surfaces the structured `undo-failed` result and
   keeps the committed record retryable instead of blocking the journal
   (`R12-P2b`).

### R12 exact-tip real runs

- Fixture rebuilt from product `4f2d89e`: tarball SHA-256
  `dcb6e057a3dcd536da46f897accb5dc459084f468fc85b234bc4bfbfa5d6dc9d`
  (`/tmp/m5-host-r24/m5hostsmoke-1.0.0-rc.1.tgz`).
- Real isolated packaged rc.5 fixed owner endpoint `{args:{}}`, HTTP 200: v1
  committed (verification ok), v1b same-version reinstall committed
  (verification ok), broken v2 `install-failed` rolled back
  `previousUsable:true`; final active order `base, web, m5host-fixture`. Real
  packaged rc.5 evidence is distinct from the live fake-Host suites, which
  prove transaction semantics only. No user profiles, credentials, NAS/DAV or
  adversarial scenarios touched; ordinary sequential isolated fixtures only.
- Bundled-pnpm offline driver at M8 ordinary depth `home/state/acceptance-stage`
  (isolated fresh HOME, bundled pnpm 11.28.5) at `4f2d89e`: hoisted linker —
  v1 committed; v2 `verify-failed` rolled back `previousUsable:true`,
  `targetUntouched:true`, identical profile digest, order preserved. Isolated
  linker — same v1 commit and v2 rollback, `targetUntouched:true`, digest
  identical. The comma/space lockfile grammar was additionally verified with
  the real-emitted-lock frozen round-trip (`R12-6b`) and a comma-containing
  stage path under both linkers.
- The M6 integrated deferred path remains unverified end-to-end: the pending
  digest gate and versioned binding are coordinated via TowerSend, and the M6
  engine change at d9aca146 is theirs to land. No M5 commit claims M6
  completion.

## R13 review fixes (reviewer-n 5 P1 + P2)

The R13 suite is 210/210 at product commit `c39ce5f`;
`test/desktop/r13-regressions.test.mjs` holds six focused tests, all written
against an ordinary exact-parent RED first (the shared-root pnpm matrix is an
external real-toolchain probe, not a test-only wrapper).

1. **Shared-root literal space/comma stage/profile/source path.** A true
   exact-parent RED was established with the full unmodified committed
   `fixture-transaction-driver.mjs`: the shared `run local` component
   contained fixtures, `state/acceptance-stage` and `profiles/desktop`; v1
   failed `install-failed` and restored the baseline. After the `stage.mjs`
   fix, the same driver was GREEN across `run local` / `run, local` ×
   hoisted / isolated linkers (v1 commit, v2 deliberate verify-failure
   rollback, `previousUsable:true`, `targetUntouched:true`, digest identical,
   exact on-disk selected fingerprint/order). `absolutizeStagedLockfile`
   now rewrites package and snapshot key lines separately from value lines,
   and serializes an entire `file:` reference as one scalar (quote BEFORE
   `file:` in flow values, never `file:'/…'`); the real emitted/rebased lock
   forms and target-depth frozen install were exercised by the driver.
2. **Interrupted removal and direction-aware undo compensation.** A monitored
   mid-apply removal is transaction-owned only when the slot is physically
   absent: a manifest-less directory populated independently with a local note
   is a newer state and survives quit recovery (`R13-2`); the genuine empty
   slot in `R12-1b` still restores. A pending undo's compensation accepts
   either exact physical image (the undo target before image or the committed
   after image); an exact v1→v2 replacement undone to v1 can be rolled forward
   to v2 (`R13-2b`), while later v9 occupants stay refused (`R12-1a`, `R11-1b`).
3. **Pending undo completion proof.** Before clearing an undo journal, recovery
   requires the approved control bytes/modes and portable inverse state, then
   directly checks every affected physical slot against its undo target image
   and verifies the typed row/inventory proof. A newer workspace and portable
   edit are preserved with the journal pending (`R13-3`); an untracked v9
   directory inventory omits is also refused (`R13-3b`).
4. **Deferred unset-only before-image.** `effects.deferredPlan.unset` now
   persists `beforeLeaves` at deferral for unset-only rows, and replay
   compares the approved before-image before the writer. A later local
   `providers.zai.reasoning=max` survives a deferred unset with structured
   `deferred-conflict/unset` and the journal pending (`R13-4`). Legacy
   deferred unsets without a persisted before-image fail closed with the
   same structured conflict rather than adopting a current value.
5. **Built-ins-only later Host.** A genuine adapter-shaped inventory may
   contain no third-party `loadedOriginVerified` records: active built-ins
   carry `loadedEvidence:'built-in'` and `loadedOriginVerified:false`. Such an
   observation now satisfies independent Host/profile/boot evidence for a
   file/config-only transaction (`R13-5`); the bare disk DTO remains refused
   (`R12-3`), and affected third-party slots still require loaded-origin proof.

P2. **Self-contained fixtures and corrected provenance.** `R12-6b` now packs
   the tarball from checked-in `test/desktop/host-fixture/fixture-packages/v1`
   rather than relying on `/tmp/m5-host-r23`; the product driver remains
   unmodified for the shared-root matrix. The R12 overlay count above is
   corrected to eight distinct committed tests, 6 failed / 2 passed on the
   exact parent (`R12-6b` and `R12-P2b` passed unchanged).

### R13 exact-tip real runs

- Fixture rebuilt from `c39ce5f`: tarball SHA-256
  `e3a3a4e80bd54758a784a1027014c1257e5332cdf963aa0d39fd0b4c5efef734`
  (`/tmp/m5-host-r25/m5hostsmoke-1.0.0-rc.1.tgz`).
- Real isolated packaged rc.5 fixed owner endpoint `{args:{}}`, HTTP 200:
  v1 committed (verification ok), v1b same-version reinstall committed
  (verification ok), broken v2 `install-failed` rolled back
  `previousUsable:true`; final active order `base, web, m5host-fixture`. Real
  packaged Host evidence is distinct from the synthetic Host fixture tests.
- The shared-root matrix uses an independently packed disposable local tarball
  and the complete product driver, app-bundled pnpm 11.28.5, no real user
  profile/data/server; `run local` / `run, local` × hoisted / isolated all
  committed v1 and rolled back the deliberately failed v2 with identical
  profile digest and selected package order. The real packaged Host smoke is
  distinct from synthetic Host fixture proofs (`R13-4`, `R13-5`).
- M6's string-only pending digest gate remains a separately tracked integration
  dependency at M6 tip `d9aca146`; this M5 branch does not claim M6 completion.

## R14 review fixes (reviewer-o 3 P1 + P2)

The starting point was `bfb8d837c1ba54ec482808dbbab4e9d234157732`. A clean
archive of that parent with the final `r14-regressions.test.mjs` overlaid
produced five failures: the interrupted first-install occupant, partial control
rollback, scalar ancestor during deferred unset, partial rollback on a
portable-file conflict, and a local link whose target was unavailable. The full product-driver relative-dependency test also failed against
that parent, at its first `run local` / hoisted case. These are ordinary
sequential isolated fixtures; no DAV service or real profile was used.

- Interrupted rollback no longer treats an arbitrary mismatching occupied
  slot as owned residue. Genuine absence, matching before/after bytes, and a
  fingerprinted image recorded immediately after the transaction's installer
  are distinguished. The later-package test retains the file and journal;
  a slot link whose target is unavailable is also preserved. Absence uses
  `lstat`, so an unreadable or dangling link is not mistaken for an absent slot.
- Rollback prechecks all profile control files and their modes before the
  first control write. It also prechecks portable inverse conflicts before
  those writes. The workspace conflict case retries successfully after the
  local edit is reverted.
- Staging rewrites existing target-relative `file:` dependency references to
  target-based absolute paths in its temporary manifest and lockfile before
  invoking pnpm. It restores the original dependency's manifest specifier in
  the returned target lockfile; the target manifest keeps its original text.
  The full unmodified product driver runs with a separately packed existing
  local dependency in `run local` and `run, local` shared roots under both
  hoisted and isolated linkers. It verifies the existing manifest spelling,
  installed fingerprint, v1 selected fingerprint and version, order, and the
  v2 verification-failure rollback digest. It requires the packaged rc.5
  Desktop runtime, bundled pnpm 11.28.5 and npm; the test skips when the
  Desktop runtime is unavailable and builds all tarballs from this checkout.
- Deferred unset checks the same typed-path shape predicate used by the
  writer; a scalar ancestor is reported as `deferred-conflict`, with pending
  progress and local value preserved. Restoring the container permits retry.

Verification on R14 product commit `a58b019`: `node --test test/desktop/*.test.mjs`
passed 216 tests with no failures or skips, including the four-layout product
matrix. A separately rebuilt isolated packaged rc.5 Host fixture had SHA-256
`3ebd8acd0c0fba5982e41ef91a87b5445fc2906faf054da95ab418cb52ab2cc9`;
its owner endpoint returned HTTP 200, v1 and same-version v1 reinstall
committed, and the deliberate v2 failure rolled back with previousUsable true
and base/web/fixture order. This Host smoke is distinct from the synthetic
Host test for deferred unset. Reviewer-o independently verified the genuine
two-boot built-in Host positive on the parent; the retained Desktop suite also
covers the built-in case, but the genuine two-boot probe was not repeated here.

The follow-up physical-absence check and removal of unused staging serializers
were verified at product commit `1327050` with
`node --test test/desktop/*.test.mjs`: 217 passed, zero failed or skipped. A
fresh packaged rc.5 Host fixture rebuilt at that product commit had SHA-256
`d5829555a15a7b77c93db1be37b4821cd0eab393b20a4b9bf5f2b38e29a659b6`;
its owner endpoint returned HTTP 200, both v1 installs committed, and the v2
install failure rolled back with previousUsable true and the original active
bundle order.

The M6 pending-digest gate remains a separate integration dependency; these
checks make no claim that it is resolved.

## Reviewer-p follow-up

Reviewer-p independently reported that the seven R14 tests overlaid on their
exact parent `bfb8d837` all failed: five transaction regressions, one staging
probe and one full product-driver test. The reviewer-p follow-up parent was
`8a50fad923c7119114f6fc192538a1d40e5d7a19`. In a clean archive of that
parent, the final `r15-regressions.test.mjs` overlay failed
both cases: the linked-skill case changed the manifest before refusing, and
`assert.doesNotReject` caught the deferred-set writer exception. The final
`r15-driver.test.mjs` overlay also failed both relative-tarball cases, at the
first layout each exercised. Each driver test uses an explicitly configured,
initially absent pnpm store, enables pnpm offline mode, and checks pnpm's
reported store and offline configuration.

- Portable inverse preflight now checks the planned removal group, including
  the residual contents of each materialized linked ancestor and the link
  backup. The inverse writer calls the same precheck. A local note beside two
  approved skill files leaves the original journal, controls, both approved
  files and link source untouched; moving the note allows the same bound
  quit-rollback request to restore the link. This is a synthetic fixture.
- Staging resolves all non-absolute `file:` manifest specs relative to the
  target profile, including `file:archives/keep.tgz`. Original importer
  specifiers are restored as quoted YAML scalars, so an existing
  `file:../../fixtures/keep #2.tgz` survives target frozen install. The
  unmodified full product driver tests both spellings in space/comma shared
  roots with hoisted and isolated linkers. Its local-keep and v1/v2 archives
  are generated from isolated local source; it checks target manifest spelling,
  both installed fingerprints, selected version, complete bundle order and
  identical control digest after the deliberately failed update. These are
  real bundled-pnpm disk proofs, not Host activation proofs.
- Deferred set and unset now share a typed before-leaf predicate, including
  the writer's scalar-ancestor check. A local scalar produces a structured
  conflict before an in-flight effect is recorded; restoring the container
  permits retry. The stale residue comment was corrected.

The updated full Desktop suite passed 221 tests with no failures or skips,
including both full-driver tests and the earlier shared-root tests. On product
commit `39dbf29`, the rebuilt isolated packaged rc.5 Host smoke fixture had SHA-256
`bd74b01f91caa233b4d9f2149a16a332cbc92bf255ff907b4813d2b7a3a111ba`.
The owner endpoint returned HTTP 200; v1 and its same-version reinstall
committed, and the deliberately failing v2 install rolled back with
previousUsable true and base/web/fixture order. This real Host smoke is
separate from the synthetic recovery tests above. The current M6 pending
recovery gate remains a separate dependency and was not verified here.

## Reviewer-q offline undo follow-up

The parent was `0cb0d59b673bdfaf434dcb9c4a9556885c0fb151`. A clean archive
of that parent with `r16-regressions.test.mjs` overlaid failed both cases. The
first uses public offline apply → later-boot recover → local note → undo:
manifest and lockfile had already changed before the refusal. The second
reproduces undo compensation after a one-time frozen-install failure: the
committed materialized skill was not restored.

The offline undo writer now runs the complete portable inverse precheck under
the profile lock before creating its journal or changing controls. The
compensation path uses a separate precheck for restoration of the committed
after-image; it does not require the materialized directory to be empty when
it is not restoring the original link. When the original link has already
been restored, compensation verifies that link without reading through it,
then retains the link at the recorded backup path while restoring committed
files. The two new synthetic-fixture cases verify conflict preservation and a
direct retry with two skill files, and separately verify compensation and a
subsequent successful undo after a one-time install failure.

The Desktop suite includes newly measured offline bundled-pnpm tests. The
packaged rc.5 same-version reinstall and rollback evidence in the preceding
section is carried from reviewer-q's independent verification of product
`39dbf29`; a new real Host smoke was not run for this offline-undo change.
M6's pending recovery gate remains separate.

## M14 — the dedicated stage parent of an exact registry install

An exact registry install stages into a dedicated stage parent: a throwaway
copy of the profile is resolved there first, and the live profile is only
touched once the staged tree, the bundle declaration and the full content
fingerprint all verify. The caller may hand over a path whose own directory
does not exist yet — production supplies `join(stateDir, 'stage')` under the
plugin state directory — and `mkdtemp` then failed with ENOENT.

The throw happened inside `stageInstall`, before the transaction journal was
written, so it escaped `apply` and reached the sync layer as a persistent
`unexpected` outcome instead of a typed failure.

### RED

```
node --test test/desktop/r33-stage-root.test.mjs
# tests 6
# pass 0
# fail 6
```

The stack names the boundary exactly:

```
error: "ENOENT: no such file or directory, mkdtemp '.../home/state/stage/dshsync-stage-NOP40L'"
stack:
  async withStageDirectory (src/desktop/util.mjs:79:21)
  async stageInstall (src/desktop/stage.mjs:168:10)
  async liveApply (src/desktop/transaction.mjs:2620:21)
```

### The fix

`ensureStageRoot()` creates the stage parent privately (0700) before the
first throwaway copy; an existing parent keeps its own mode and owner. A
parent that cannot become a directory is reported as a typed `install-failed`
result with `targetUntouched`, so no filesystem error escapes the
transaction and the profile stays untouched.

### GREEN

```
node --test test/desktop/r33-stage-root.test.mjs
# tests 6
# pass 6
# fail 0

node --test test/desktop/*.test.mjs
# tests 503
# pass 503
# fail 0
```

The six cases cover: the exact registry install through a stage parent that
does not exist yet; the private (0700) parent and the cleanup of every
throwaway copy; the preserved order of the unrelated bundles; a failed
install that writes nothing; an unusable stage parent that fails without
touching the profile; and the real registry package `@tt-a1i/archify-dsh`
at `1.1.0` installed exactly through the bundled pnpm.

The fixture's lockfile serializer now quotes a scoped package name the way
pnpm does (`'@tt-a1i/archify-dsh':`); a plain YAML scalar cannot start with
`@`, so the unquoted form made the lockfile evidence unparseable.

### An existing stage parent that cannot hold the copy

Preparing the root and allocating the throwaway copy are one boundary. A
stage parent that exists but cannot hold a child (mode `0500` for its owner)
made `mkdir({recursive:true})` succeed and `mkdtemp` fail with `EACCES`,
which escaped `apply` as an untyped error. The preparation boundary now
covers the child allocation as well, so the refusal is typed and the
existing parent keeps its own mode.

RED against the base implementation:

```
error: "EACCES: permission denied, mkdtemp '.../home/state/stage/dshsync-stage-4lV2Hx'"
# tests 8
# pass 7
# fail 1
```

A parent that exists and is usable keeps its own mode: preparing it never
widens or narrows a directory the caller owns, and the throwaway copy
inside it is created privately by `mkdtemp`.

### The online case runs against an isolated package manager

The online case builds its own environment instead of inheriting the host's:
the public registry is pinned, the home, the store, the cache and every
config directory live inside the fixture, and no credential is passed on.
The effective configuration is probed with the bundled pnpm itself.

The old environment (`{...process.env, HOME: root, CI: 'true'}`) followed
the host's registry and store:

```
OLD env registry : http://127.0.0.1:9/loopback-registry/
OLD env store    : <fixture>/outside/host-store/v11
NEW env registry : https://registry.npmjs.org/
NEW env store    : <fixture>/pnpm/store/v11
```

A reference install that fails for any reason other than an unreachable
registry is an acceptance failure, not a skip; only a connectivity failure
may skip the online case, and it reports itself when it does.

### Final result

```
node --test test/desktop/r33-stage-root.test.mjs
# tests 9
# pass 9
# fail 0
# skipped 0
```

## Known limits

- Offline writes require the packaged app to be fully quit; the live adapter is
  the supported path for automatic follow inside Desktop.
- `configEditor.edit` addresses only live composable rows. A projected config for
  a row that is not addressable returns durable `activation-deferred`
  (`live-row-unavailable`) and stays pending rather than claiming success.
- Bundle-layer order reorder is live only through rc.5 `setBundleEnabled`
  toggling; hosts that do not expose it report `activation-deferred` with the
  quit/reopen instruction.
- `expectedLocalDigest` covers the profile control files (package.json,
  lockfile, workspace, patch). Concurrent edits outside those files are guarded
  at undo time per affected key; unrelated edits are preserved.
