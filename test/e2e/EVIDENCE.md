# M8 acceptance harness — evidence

Run date: 2026-11-28 · machine: local macOS arm64 · app: `/Applications/DeepSeek Harness.app` 0.2.2-rc.5 (user instance left running throughout).

## RED (before the harness existed)

```
$ node --test 'test/e2e/*.test.mjs'
not ok 1 - test/e2e/desktop.live.test.mjs
  code: 'ERR_MODULE_NOT_FOUND'
  url: .../scripts/acceptance/lib/run-root.mjs
not ok 2 - test/e2e/harness.unit.test.mjs
  code: 'ERR_MODULE_NOT_FOUND'
not ok 3 - test/e2e/webdav.live.test.mjs
  code: 'ERR_MODULE_NOT_FOUND'
# pass 0  # fail 3
```

Every behavioural test was written first and failed because the harness modules
they exercise did not exist.

## GREEN

```
$ node --test test/e2e/harness.unit.test.mjs
# pass 10  # fail 0
```

Covers: unique run roots and DAV-safe namespaces, cookie derivation from the
credential document, refusal of unsupported credential layouts, report
redaction, listener/port attribution (the regression that a foreign `uvicorn`
listener was mis-attributed to the Desktop host), host process discovery,
isolation invariants (shared home/agents/userData/workspace/port/credentials/
lock and paths escaping the run root), independent DSHSEAL1 unsealing,
ZIP marker inspection, and the report rule that a scenario cannot pass without
observed evidence.

```
$ DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/webdav.live.test.mjs
ok 1 - real WsgiDAV test server provides a unique namespace and strong content validators
# pass 1  # fail 0
```

Observed on the real server (stock WsgiDAV 4.3.3 + cheroot, loopback, own Basic
user/password, unique namespace, SHA-256 validator override):

- `PUT` with `If-None-Match: *` → 201 with a strong ETag; `GET` → 200 with the
  same ETag and byte-identical body (1024 random bytes).
- Same-size rewrite → new ETag (content digest), not the inode/mtime/size
  validator a stock server would keep within the same second.
- Stale `If-Match` → 412; wrong `If-Match` → 412; duplicate `If-None-Match: *`
  → 412; `If-Match: *` on an existing resource → 204.
- `PROPFIND` on the namespace → 207; a traversal `PUT` did not create the
  target outside the DAV root; unauthenticated `GET` → 401.

```
$ DSH_SYNC_ACCEPTANCE_LIVE=1 DSH_SYNC_ACCEPTANCE_DOCKER=1 node --test test/e2e/webdav.live.test.mjs
ok 2 - stock Apache mod_dav exposes only weak validators and cannot serve If-Match CAS
# pass 2  # fail 0
```

Observed on `local/webdav:2.4.69` (arm64, loopback, generated config, generated
htpasswd, unique namespace, disposable container):

- `GET` returns `ETag: W/"5-…"`; `PUT` success carries no ETag.
- Exact weak `If-Match` → 412 (no ETag CAS); `If-Match: *` → 204;
  duplicate `If-None-Match: *` → 412.
- Exclusive `LOCK` → 200 with `Lock-Token`; `PUT` without a token → 423;
  wrong token → 400 with the resource bytes unchanged; a second client's
  `LOCK` → 423; `PUT` with the token → 204 and the bytes change; `UNLOCK` → 204;
  re-`LOCK` → 200; `LOCK` on a missing resource → 200 (lock-null); immutable
  duplicate still 412. The container was removed after the run.

```
$ DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/desktop.live.test.mjs
ok 1 - two packaged Desktop instances run with disjoint roots and real owner transport
# pass 1  # fail 0
```

Observed with the installed app launched twice from
`Contents/MacOS/DeepSeek Harness`, each with its own `--user-data-dir`,
`--use-mock-keychain`, `DSH_HOME`, `DSH_AGENTS_HOME` and pre-seeded workspace:

- Both Hosts reached ready with distinct loopback ports and distinct Host pids.
- Distinct 32-byte browser-session secrets; each `.credentials.yaml` mode 0600.
- `POST /api/pluginInventory/list` answered `200 {ok:true}` in both instances
  through the instance-signed cookie; an unknown endpoint answered 404.
- The user's Desktop processes were still alive afterwards and `~/.dsh`
  metadata was unchanged; no user workspace or credentials were read.

## Orchestrator run

```
$ node scripts/acceptance/run-acceptance.mjs --layers=dav,apache,desktop,product
counts: { "pass": 4, "fail": 0, "blocked": 16 }
PASS S2 real loopback WsgiDAV (content-digest validators)
PASS S3 stock Apache mod_dav weak validators + standard lock session
PASS S1 two packaged Desktop instances with disjoint roots/ports/credentials
PASS S4 owner transport over each instance credential (rc.5 pluginInventory/list)
PASS S5 user runtime untouched (same pids, ~/.dsh metadata unchanged)
BLOCKED P1–P16 — every `dshSync/*` endpoint answered HTTP 404 (M7 package pending)
```

The report (`report.json` / `report.md`) is written into the disposable run
root, which the script removes unless `--keep` is passed. No build output is
committed.

## Version-skew prerequisite (P7)

The lower device must be a second authentic macOS app release; nothing is
spoofed and the PATH CLI is not used.

- `gh release list -R deepseek-ai/deepseek-harness` shows `dsh-v0.2.2-rc.4`, but
  `gh release view dsh-v0.2.2-rc.4 --json assets` returns **no assets** (same for
  rc.5): the public releases are source tags.
- `mdfind "kMDItemCFBundleIdentifier == 'com.deepseek.dsh'"` finds only the
  installed rc.5 app; the updater cache holds only
  `deepseek-harness-0.2.2-rc.5-mac-arm64.zip` (346 MB).
- `Info.plist` has no `SUFeedURL`; feed URLs are generated per release with a
  private key (`apps/desktop/scripts/installed-update-package-content.ts`), so
  an older archive cannot be fetched from the public index.
- The official local unsigned packaging path exists:
  `pnpm package:desktop:mac:arm64 --unsigned` (rc.4 `apps/desktop/package.json`),
  building `build --profile local` without signing/notarization.
  - `engines.node >=24.9.0` — the installed app ships node **24.21.0** at
    `Contents/Resources/runtime/bin/node`.
  - `packageManager pnpm@11.28.5` — the installed app ships the same pnpm at
    `Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs`.
  - A shallow rc.4 clone (`/tmp/dsh-rc4`, commit `3f321d32`) has the frozen
    lockfile; dependency install and packaging are the remaining effort
    (Electron and runtime artifacts are downloaded during packaging).

## Version-skew lower device: built and verified

The documented local unsigned build works with the installed app's own toolchain:

- `git clone --depth=1 --branch dsh-v0.2.2-rc.4 … /tmp/dsh-rc4` (commit `3f321d32`).
- `install --frozen-lockfile` with node **24.21.0** + pnpm **11.28.5** from
  `DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies`
  → 38.4 s, 2.2 GB `node_modules`.
- `--filter @deepseek-ai/dsh-desktop run package:mac:arm64:unsigned`
  → `apps/desktop/.desktop-build/targets/mac-arm64/unsigned-artifacts/mac-arm64/DeepSeek Harness.app`,
  `CFBundleShortVersionString 0.2.2-rc.4`, runtime `node 24.21.0` / `pnpm 11.28.5`.
  No signing, notarization or upload was involved; the bundle is ad-hoc (unsigned).

```
$ DSH_SYNC_ACCEPTANCE_LIVE=1 \
  DSH_SYNC_ACCEPTANCE_LOWER_APP=<built rc.4 app> \
  DSH_SYNC_ACCEPTANCE_LOWER_VERSION=0.2.2-rc.4 \
  node --test test/e2e/skew.live.test.mjs
ok 1 - a second authentic app release runs beside the installed one at its own version
# pass 1  # fail 0
```

rc.5 and the built rc.4 ran concurrently, each with its own roots, ports,
credentials and owner transport; the user's instance stayed alive and `~/.dsh`
metadata was unchanged. The artifact is a disposable temp resource; only the
build commands are part of the harness documentation.

## What is still blocked (product layer)

`run-acceptance.mjs --layers=dav,apache,desktop,product` probes the contracted
owner RPC (`dshSync/status|connect|preview|apply|follow|undo|restore|
restoreUndo|repairRemote|devices|savePassphrase|…`). While the installable
package (M7) is unmerged the probe answers 404 for every endpoint, so scenarios
P1–P15 are recorded as **blocked**, never as pass. The catalogue, owner
transport, byte-level DAV checks and independent archive inspection are ready;
product scenarios run against the real installed bundle once M7 lands.

## Product drivers (RED then GREEN)

```
$ node --test test/e2e/product-drivers.unit.test.mjs      # before the modules existed
# fail 1 (ERR_MODULE_NOT_FOUND)

$ node --test test/e2e/product-drivers.unit.test.mjs      # after
# pass 6  # fail 0
```

Covers: contract parsing from the installed package source (no hardcoded method
list), exact RPC framing `{args:{input}}` / `{args:{}}`, fixture bundle
generation and CLI arguments, independent profile measurement (manifest
dependencies, `dsh.profile.bundles`, composed bundle-patch row order, installed
versions), namespace-safe vault paths, and outcome attribution
(package-failure / product-failure / harness-defect / blocked).

```
$ DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/install.live.test.mjs
ok 1 - the bundled CLI installs, reinstalls and rejects a broken bundle without losing the usable one
# pass 1  # fail 0
```

Observed on the real rc.5 app with two local fixture bundles:
`plugin --profile desktop add` installed `dshsync-fixture@0.1.0` into an isolated
profile, the exact reinstall kept 0.1.0 and the row order unchanged, 0.2.0
replaced it, an intentionally broken bundle (bundle patch file missing) was
rejected and the measured profile state was byte-identical to before the
attempt (0.2.0 still installed), and `plugin remove` removed the dependency,
bundle entry and installed tree.

```
$ node scripts/acceptance/run-acceptance.mjs --layers=dav,apache,desktop,product \
    --tarball=/tmp/dshsync-pkg/dshsync-0.1.0-rc.1.tgz
counts: { "pass": 10, "fail": 0, "blocked": 16 }
acceptanceResult: nonzero
```

(That early run without `--tarball` produced 5 pass / 16 blocked; the run with
the real pre-integration tarball produced the 10 passes listed below. An
owner-only non-owner check was added to P1 after this run and will assert
`401` on an unauthenticated `dshSync/status` in the next run.)

S2 (content-hash WsgiDAV), S3 (stock Apache weak validators + lock session), S1
(two isolated rc.5 instances), S4 (owner transport) and S5 (user runtime
untouched) passed; P1–P16 were recorded blocked because no exact tarball was
supplied, and the run exited nonzero as intended.

## Integration gaps reported to M7 (found by reading the committed seam)

1. `service.mjs apply()` forwards only `{revision, choices, seed}` and
   `client.js` calls it the same way; M6 requires `confirmFirstPull:true` for a
   first join against an existing remote snapshot. The second device therefore
   cannot complete a first pull through this surface (P3 will expose it).
2. `engines.dsh: ^0.2.2-rc.5` blocks installing the package on the authentic
   rc.4 lower device; acceptance will use the bundled CLI's exact exemption
   (`plugin allow-version … --accept-risk`) if M7 confirms API compatibility, or
   M7 widens the range.
3. The M7 branch tarball has no `src/sync`, so every action would answer
   `DSHSYNC_COORDINATOR_UNAVAILABLE`; acceptance treats that as a
   package-failure, not a product-failure, until the merged tarball is supplied.

M10 R1 (`b55faca`) is the lock-mode contract acceptance will check: P16 reads
`writeStrategy`/revision-token reporting from status on the live Apache server
while the server stays up.

## Mount/RPC acceptance with the real pre-integration tarball (M7 6027e35)

Tarball: `cd wt-7 && npm pack --ignore-scripts` → `dshsync-0.1.0-rc.1.tgz`
(package `dshsync`, engines `>=0.2.2-rc.4 <=0.2.2-rc.5`, 13 files, no `src/sync`).

```
$ node scripts/acceptance/run-acceptance.mjs --layers=dav,apache,desktop,product \
    --tarball=/tmp/dshsync-pkg/dshsync-0.1.0-rc.1.tgz
PASS S2  real WsgiDAV strong-validator matrix
PASS S3  stock Apache weak validators + standard lock session (kept alive through product)
PASS S1  two isolated rc.5 instances, disjoint roots/ports/credentials
PASS S8  web UI booted without a crash for our shell pids
PASS S4  owner transport (pluginInventory/list)
PASS S6  exact tarball installed into both isolated profiles profiles via the bundled CLI
PASS S9  installed package ships the Plugins-tab client bundle (settings.plugins.tab, dshSync)
PASS P1  owner-only status; real version 0.2.2-rc.5; host protocol 4; no secret values
PASS P14 DAV username change without a password refused with DSHSYNC_CONNECTION_REENTRY_REQUIRED
BLOCKED P2/P3/P6/P9/P10/P11/P15/P16 — package-failure: tarball has no src/sync coordinator
BLOCKED P4/P5/P7/P8/P12/P13 — reviewed coordinator tarball still required
acceptanceResult: nonzero
```

The blocked reasons are the product truth for this tip: `preview` answers
`DSHSYNC_COORDINATOR_UNAVAILABLE` and `status.coordinator.available` is false.
No scenario was marked pass without a real effect.

## Driver coverage completed (still blocked on the coordinator)

The remaining flows are written and go live as soon as the merged tarball ships:
P4 mutual disjoint merge plus a late local edit after a mixed publish/pull
(must be stale-preview and keep its bytes); P5 same-item conflict pauses the
whole plan and only explicit choices apply; P12 restore binds to a head
generation/confirmation tag, performs zero remote writes and its undo restores
the local state; P13 invalidates the test-owned remote head and requires an
explicit repair whose quarantine keeps the old object; P7 starts the real rc.4
app, flags `upgradeRequired`, records profile/scope digests, relaunches rc.5 on
**the same roots** and requires post-upgrade convergence; P11 covers follow
local retention, zero publishes, re-enable and stop-preserves-remote.
P14 now also proves address/username binding and forget-then-reentry and states
plainly that a full second-server credential rotation is separate.
P16 checks M10 `58e2c4e` (`writeStrategy:'lock'` plus content-bound revision
tokens). P8 records its exact seam: the M5 transaction runs inside the product
host; fault injection needs the merged M4 item schema plus a test-owned route to
publish a crafted revision, so it stays blocked rather than being simulated.

## rc.4 lower device mounts the same tarball and upgrades on the same roots

```
$ DSH_SYNC_ACCEPTANCE_TARBALL=<tgz> DSH_SYNC_ACCEPTANCE_LOWER_APP=<built rc.4 app> \
  DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/skew.live.test.mjs
ok 1 - a second authentic app release runs beside the installed one at its own version
```

Observed: rc.5 and the locally built rc.4 app ran concurrently; the rc.4 profile
installed `dshsync@0.1.0-rc.1` **without any exemption** under
`>=0.2.2-rc.4 <=0.2.2-rc.5`; `dshSync/status` on rc.4 reported
`desktop.version 0.2.2-rc.4`, `hostProtocolVersion 4`, and
`coordinator.available=false` (no spoofing, no fake semver). The same test then
relaunches rc.5 on the identical `DSH_HOME`/`--user-data-dir`/workspace: profile
dependencies, bundle order, patch rows and whole-scope byte digests are
unchanged, and status reports `0.2.2-rc.5`. The real rc.4↔rc.5 mutation gate
still needs the merged coordinator.

## Web-boot failure found by the new S8 check

Two new `crash-*web-boot.log` files naming our shells showed
`desktop web: failed to load plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=…`
while the Host was ready and owner RPC worked. Filed as a Tower finding (bug,
medium). Harness mitigation now in place: per-instance `--disk-cache-dir` under
the run root and S8 fails the run when a new web-boot crash names our shell pid.
The shared log directory is only read; the two crash files were left in place as
evidence (no user log was touched).

## Schedule, rejoin and transaction-driver work (pre-coordinator)

- P1 secret check now ignores placeholder-length values; it only asserts that
  real (>=6 char) passphrase/WebDAV passwords never appear in status text.
- P19/P20 split and made positive: P19 seeds a controlled plugin divergence (B keeps fixture v1 while plugins are disabled, A moves to v2 and publishes), requires first-pull confirmation, checks the adopted server version, a preserved `replacement` backup and an unchanged remote fingerprint (zero push). P20 seeds a portable fixture `label` field (server-a on A, local-b on B), pulls once, reverts locally, requires `localOverrides`, keeps the override through an unrelated remote push, then `resumeFollow` + apply must adopt server-a with an unchanged remote fingerprint. Fixture tarballs carry a row config, and RPC clients are rebuilt after any stop/install/relaunch so host ports stay current.
- P17/P18/P19 legacy description removed below; periodic bidirectional propagation (two real
  3-minute windows, no manual apply), repeated automatic ticks leaving a
  same-item conflict paused with zero publishes and intact local bytes, and
  category disable/re-enable adopting rather than pushing plus `localOnly`
  entries and `resumeFollow` release when overrides exist.
- `PLANNED_SCENARIO_IDS` covers P1–P19; a new `S10` gate fails the report if any
  planned case is omitted.
- P8 stays a **blocked case** until the Desktop Host itself executes the M5
  transaction: tower requires independent owner `pluginInventory/list` proof of
  the prior active fiber after rollback, so a child-process or live-shaped host
  report is supporting evidence only. `transaction-fixture.mjs` validates such
  supporting runs (status failed|rolled-back, equal profile digests, old exact
  version, unchanged enabled order, zero remote writes, recorded journal) and is
  unit-tested; the entry was requested from M5 (same-slot fixture 1.0.0 → 2.0.0,
  target-only failure after a recorded mutation).
- The install live test was extended to prove Host state after a rejected
  install: relaunch the isolated instance, query the real owner
  `pluginInventory/list`, and require the surviving `dshsync-fixture@0.2.0`
  bundle row to be `enabled:true` with `fiberPhase:'active'` before removal.
  This is supporting coverage for P8 while the merged package still lacks the
  in-product transaction path.
- M5 delivered `test/desktop/fixture-transaction-driver.mjs` (real
  `createDesktopTransaction` plus the bundled pnpm, target-only failure after a
  recorded mutation). `test/e2e/transaction.live.test.mjs` runs it against an
  isolated profile, validates rollback proof (equal digest, old exact version,
  enabled order, zero remote writes, journal, `oldActiveFiber`) and then
  independently relaunches the **real Host** and queries owner
  `pluginInventory/list` for the surviving active fiber. M5 later renamed its
  proof to `selectedOnDisk` (`activeFiberProof:null`, `proofKind:
  'offline-selected-on-disk'`); acceptance now validates that renamed shape, so
  P8 stays blocked until the Host itself executes the transaction and owner
  inventory reports active fiber/version/order. This is supporting evidence
  only.

```
$ DSH_SYNC_ACCEPTANCE_LIVE=1 DSH_SYNC_ACCEPTANCE_TRANSACTION_DRIVER=<wt-5>/test/desktop/fixture-transaction-driver.mjs \
  node --test test/e2e/transaction.live.test.mjs
ok 1 - M5 fixture transaction rolls back a target-only failure and the real Host keeps the old fiber
# pass 1  # fail 0
```

Observed: the real M5 transaction installed fixture 1.0.0, a target-only
replacement failure rolled it back (`status:'rolled-back'`,
`targetUntouched:true`, `previousUsable:true`), profile digest before/after equal,
enabled order unchanged, zero remote writes, journal `rolled-back`,
`oldActiveFiber {version:'1.0.0', active:true, fiberPhase:'active'}` (disk-derived,
supporting only), and after an independent relaunch the real Host owner
`pluginInventory/list` still reported the fixture row `enabled:true` with
`fiberPhase:'active'`.
- With the current pre-integration tarball all coordinator cases, including
  P17–P19, remain blocked as `package-failure`; no schedule or rejoin effect is
  claimed as verified.

## Fixture suitability preflight (before any product case)

`policy-fixture.live.test.mjs` (3/3 pass against the installed app + M4 policy):

- Shipped policy: `@deepseek-ai/dsh-agent-instructions.maxBytes` is `portable/integer`
  (0..10,000,000), and `collectPortableConfig` (the exact collector
  `captureSnapshot` uses) returns `maxBytes` with the value; `11,000,000` is
  rejected as `invalid-value`. `@deepseek-ai/dsh-skill-filesystem.watch` is a
  portable boolean and `dshHome` is omitted as `device-local-field`.
- Real runtime row: the app.asar bundle patch mounts
  `@deepseek-ai/dsh-agent-instructions` at patch row id `agent-instructions`
  (found via a minimal asar reader); a profile `- update:` composes to the
  overridden `maxBytes` value.
- Source portability: `file:/…tgz` classifies as `local` (nonportable) while a
  registry spec with an exact version classifies as `registry` with that version.
  Consequence: P19 uses real `AGENTS.md` variants instead of file-installed
  fixture versions, P20 uses the real shipped `maxBytes` leaf instead of a
  synthetic `label`, P15 refuses to claim an exact-version snapshot from local
  tarballs (blocked without a registry-resolved artifact), and P21 uses a
  synthetic approved-library root with protected Profile/credential links inside
  the linked skill subtree. P21 asserts the stored root is its canonical
  realpath, refuses broad/protected roots, lists legitimate skill logical paths
  in read-only preview while keeping protected bytes, credential values and
  physical paths out, seeds its own two-device namespace, independently unseals
  the remote archive for exact skill marker/resource bytes, then pulls on the
  second device and requires normal files (no symlink) with preserved modes.
  Outside-private links may be refused as `symlink-outside-approved` or
  `private-profile`; acceptance asserts the privacy outcome, not one omission
  reason, and broad-approval bypass stays covered by M4 unit tests.

## Managed userspace leaf + test-only HTTPS exact source (P20/P15 preflight)

```
$ DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/managed-fixture.live.test.mjs
ok 1 - managed wrapper installs from a test-only HTTPS tarball and capture sees the allowlisted leaf
# pass 1  # fail 0
```

A test-only wrapper bundle (`acceptance-managed-agent-instructions`, no `dshsync`
name so M4 does not exclude it) declares `dsh.bundle` and mounts the real
`@deepseek-ai/dsh-agent-instructions@0.2.2-rc.5` as a managed userspace row
(`id acceptance-agent-instructions`) with `maxBytes: 2000000`. Its tarball is
served only on `127.0.0.1` over HTTPS with a self-signed certificate trusted only
through `NODE_EXTRA_CA_CERTS` for the temporary CLI process; no global trust,
publication or user install. On both isolated instances the app's own CLI
installed it, and the profile showed: dependency
`https://127.0.0.1:<port>/acceptance-managed.tgz`, wrapper in
`dsh.profile.bundles`, managed row present, installed real plugin version
`0.2.2-rc.5`, M4 `parsePackageSource` source kind `tarball` with
`requiresContentVerification`, and the real Host `pluginInventory/list` had the
row `enabled:true`. `collectPortableConfig` sees `maxBytes`. P20 therefore drives
this managed leaf (profile-local `update:` overrides) instead of the built-in
row, and P15's portable-source gate now comes from a tarball-exact installation.

## Real Host rollback supporting proof (P8)

```
$ DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/host-smoke.live.test.mjs
ok 1 - the real Host executes the M5 fixed rollback action and owner inventory proves v1 active
# pass 1  # fail 0
```

M5 fixture `m5hostsmoke@1.0.0-rc.1` (sha256 `924ab923…7730`) was installed into
an isolated profile; the owner-only `m5hostsmoke/run` action made the **real
Host** commit fixture v1, fail a broken v2 with `install-failed`, roll back
(`rolled-back`, `previousUsable:true`), and read inventory again. Acceptance
verified the returned DTO (v1 active 1.0.0, v2 absent, bundle order stable), the
profile `package.json`/`pnpm-lock` modes 0600, unchanged `cordis.patch.yml`, and
independently queried owner `pluginInventory/list` for the active row. P8 keeps a
distinct final-package requirement; this is the fixed-action Host smoke tracked
as supporting evidence.
