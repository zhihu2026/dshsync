# DSHSYNC isolated acceptance harness

The local 0.1.4 matrix launches three packaged DeepSeek Harness Desktop instances per DAV implementation. Each group has its own Profile, credentials, workspace and loopback fixture. The acceptance runner keeps test data under a disposable run root.

## Commands

```bash
# harness unit layer (no app launch, no server)
node --test 'test/e2e/*.unit.test.mjs'

# everything below is real: loopback DAV, packaged app, container
DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/webdav.live.test.mjs
DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/desktop.live.test.mjs
DSH_SYNC_ACCEPTANCE_LIVE=1 DSH_SYNC_ACCEPTANCE_DOCKER=1 node --test test/e2e/webdav.live.test.mjs

# 0.1.4 with strong ETag and Apache LOCK, including migration from 0.1.3
node scripts/acceptance/run-acceptance.mjs --layers=dav,apache,desktop,product \
  --tarball=/absolute/path/to/dshsync-0.1.4.tgz \
  --legacy-tarball=/absolute/path/to/dshsync-0.1.3.tgz --keep

# Focused local product run with strong ETag
node scripts/acceptance/run-acceptance.mjs --layers=dav,desktop,product \
  --tarball=/absolute/path/to/dshsync-0.1.4.tgz --drivers=F0,F1,P23,P24 --abort-on-fail --keep

# Real timer and managed instances, optionally run one ID at a time
node scripts/acceptance/run-acceptance.mjs --layers=dav,desktop,product \
  --tarball=/absolute/path/to/dshsync-0.1.4.tgz --drivers=P26,P27 --keep
```

The runner prints verdicts and writes `report.json` and `report.md` into the run root. `--keep` retains that root for inspection. `--layers=apache,desktop,product` selects Apache alone. The runner reads the version from the supplied tarball and rejects unknown driver IDs before startup. For P25, it uses the repository's `dshsync-0.1.3.tgz` when `--legacy-tarball` is absent. If the old package is unavailable, P25 reports a blocker. Set `DSH_SYNC_ACCEPTANCE_LEGACY_TARBALL` to run the archive compatibility unit tests against an artifact stored elsewhere. Formal acceptance uses the exact final tarball on M1 Jenkins.

## What each layer proves

| Layer | Real thing | Verified property |
| --- | --- | --- |
| `dav` | stock WsgiDAV 4.3.3 + cheroot on loopback, own Basic-auth user/password, unique namespace | strong validators, same-size same-second ETag refresh, stale/wrong If-Match 412, duplicate `If-None-Match: *` 412, traversal writes stay inside the namespace |
| `apache` | `local/webdav:2.4.69` container on loopback with `mod_dav`, `mod_dav_fs`, `mod_dav_lock` | only weak ETags are available (ETag CAS impossible, `If-Match: *` and `If-Unmodified-Since` still work), while standard exclusive `LOCK`/`UNLOCK` with `If: (<token>)` is a usable mutually exclusive write path |
| `desktop` | Packaged `0.2.2-rc.5` launched from `Contents/MacOS/DeepSeek Harness` | Distinct `DSH_HOME`, `DSH_AGENTS_HOME`, Electron data, workspace, singleton lock, Host port and browser-session secret for each instance |
| `product` | Owner-authenticated `POST /api/dshSync/*` on the installed package | A/B/C run the v2 drivers through the actual Host in each selected DAV mode |

## Isolation contract

- Each instance gets its own `DSH_HOME`, `DSH_AGENTS_HOME`, `--user-data-dir`,
  pre-seeded workspace and log file, all created under the run root.
- The app is launched as a direct binary (never `open -a`), with
  `--use-mock-keychain`, so `DSH_*` reaches the Host and cookies stay out of the
  login keychain.
- Before every launch `assertPathsWithinRun` refuses any path that escapes the
  run root; after launch `assertDesktopIsolation` refuses shared homes, agent
  roots, Electron data, workspaces, ports, processes, credentials or locks.
- The user's running Desktop is observed by pid only and never signalled.

## Test-only DAV validator override

Stock WsgiDAV derives its ETag from inode + integer mtime + size, so a same-size
rewrite inside one second keeps the same validator and a stale `If-Match` still
succeeds. The harness starts the stock `WsgiDAVApp` but replaces
`wsgidav.util.get_file_etag` with the SHA-256 of the file bytes. Cheroot runs one
request worker so the filesystem provider completes the condition check and PUT
before serving the next competing request. The test uses concurrent clients and
checks one successful creation at the server. WsgiDAV handles authentication,
PROPFIND and conditional requests.

Stock Apache is still exercised separately and reported as it really behaves:
weak validators, no ETag CAS, working standard write locks.

## Shared macOS bookkeeping (limitation)

An isolated Desktop launch still touches a small amount of user-level macOS
state: it may create or update `~/Library/Preferences/com.deepseek.dsh.plist`,
may leave a 0-byte crash log under `~/Library/Logs/DeepSeek Harness`, and runs
one update check. The harness only stats these paths (never reads values),
never replaces or deletes them, and reports the outcome in scenario `S5`. No
supported env/flag was found to redirect them.

## 0.1.4 product drivers

| ID | Required evidence |
| --- | --- |
| `F0` | A can connect and prepare an initial backup before B and C connect. All three have distinct device IDs. The backup folder stays empty with zero PUTs to `dshsync.seal`. |
| `F1` | First import replaces selected instructions, removes a local-only skill, preserves unselected content and local credentials, and supports undo. The file hash, folder listing and PUT counts stay fixed through import and undo. |
| `F2` | With automation off, two PUTs to the same URL propagate independent edits to `agents-home/AGENTS.md` and `dsh-home/AGENTS.md`. |
| `P5` | C adopts A's t1 revision and then saves t2. B saves t3 while its Host is stopped. Both catch-up orders, B then C and C then B, retain B's bytes on A/B/C and in the downloaded backup. An edit reverting to prior bytes also propagates. |
| `P6` | Wrong passphrase preserves local data. Removing `dshsync.seal` from an already used folder reports a missing backup on the device that adopted it and offers no initialization. |
| `P7` | An authentic rc.4 Host is refused against a snapshot from rc.5. The same Profile catches up after launching rc.5. Included by default when `--lower-app` is provided. |
| `P19` | A category without a baseline requires first import. A previously adopted category retains its baseline while disabled and catches up when re-enabled. |
| `P23` | Concurrent seed attempts produce one successful PUT and leave only `dshsync.seal`. The loser explicitly imports the winner. An alternate vault ID at the same URL is refused. A and B each overwrite the same URL once. Each result decrypts independently. |
| `P24` | A skill deletion defeats stale child edits. After re-creation and C's real Host restart, all copies and persisted baselines agree. A repeat round keeps the file hash and PUT counts fixed. |
| `P25` | Two paired 0.1.3 Hosts produce two committed server revisions and a local backup. The upgraded Host imports the latest revision and creates `dshsync.seal`. The driver checks that both old encrypted revisions are retained locally, that their verified cloud copies and device records are retired using conditional deletion, and that unrelated files keep their bytes. C restores the current file, a v1 `.seal` and the legacy `.dshbackup` offline. |
| `P26` | The actual three-minute timer makes one successful PUT and two scheduled followers adopt it. The driver uses only status calls and direct DAV reads during the wait. The disabled skill category keeps its local bytes and prior baseline. |
| `P27` | Three Hosts use the same managed slot with one inherited and two Profile-owned instances. Independent edits to two portable fields, an order-only change and disabling an instance are checked against live Loader, Profile bytes and `dshsync.seal`. The upgrade leg refuses the test-owned tarball on one follower, checks its visible failure phase and old local baseline, then restores the source and checks convergence. |

The runner verifies the tarball SHA-256 and reads installed manifests, matching module bytes, local file modes and durable baselines on A/B/C. For 0.1.4 it fetches the same `dshsync.seal` URL with GET and lists the actual backup folder with `PROPFIND` depth 1. Fresh backup folders must contain exactly that file after publication. The driver's independent unsealing checks effective files, category coverage and `replica.json` publication fields `vaultId`, `deviceId` and `parentRevision`. The WsgiDAV and Apache fixture logs record each PUT result for the fixed URL. Quiet checks compare the file hash, folder listing and attempted and successful PUT counts. P25 uses the original v1 checker for the old artifact.

P26 takes at least three minutes after arming the scheduler. Each status round has a bounded request deadline, polls about every two seconds and reports the remote revision and each Host phase every 30 seconds. The default deadline allows up to 6 minutes and 35 seconds after arming. P26 uses the fixed production interval, regardless of `--follow-wait-ms`. B follows the server. C disables skills and must catch up on instructions while keeping the original skill bytes and skill baseline.

P27 builds acceptance-only bundle versions with the canonical name and unmodified module bytes of rc.5 `@deepseek-ai/dsh-agent-instructions`. The app's bundled pnpm installs each exact loopback HTTPS tarball into a Profile-owned dependency alias. The isolated Host and package manager trust the temporary CA for the run. The bundle retains the real module dependencies, which pnpm may resolve through its configured registry. The driver checks `maxBytes` and `maxSourceBytes` against the installed DSHSYNC default portable policy. It reads Loader order and fiber state over built-in owner RPC, compares the Profile patch and exact installed package files, and checks the same revision in the portable archive and all three durable baselines.

The runner creates an isolated backup folder for each 0.1.4 scenario. `--preinit-vault` applies to the legacy v1 layout. `--abort-on-fail` stops additional product mutations for that DAV mode after the first failed or blocked case.

The table lists assertions the drivers make. Use the report from running the exact candidate with both DAV layers to establish formal acceptance.

## Version-skew device (P7)

The lower-version device must be an authentic second app release, never a
spoofed `Info.plist` or a PATH CLI. Public tags publish no app archive, so the
documented local unsigned build is the supported route:

```bash
git clone --depth=1 --branch dsh-v0.2.2-rc.4 https://github.com/deepseek-ai/deepseek-harness.git /tmp/dsh-rc4
NODE="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"   # 24.21.0
PNPM="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs" # 11.28.5
cd /tmp/dsh-rc4 && "$NODE" "$PNPM" install --frozen-lockfile
"$NODE" "$PNPM" --filter @deepseek-ai/dsh-desktop run package:mac:arm64:unsigned
```

Pass the resulting application bundle with `--lower-app`. The runner reads the version from the bundle. For 0.1.4 it switches B to rc.4 inside P7 and returns B to rc.5 using the same isolated Profile.

## Legacy v1 product drivers

The original two-device drivers still run against v1 tarballs. Their pairing, conflict-choice and namespace assertions apply to 0.1.3. Use the local v2 drivers above for 0.1.4.

```bash
node scripts/acceptance/run-acceptance.mjs --layers=dav,apache,desktop,product \
  --tarball=/path/to/dshsync-0.1.3.tgz [--lower-app="/path/to/rc.4/DeepSeek Harness.app"]
```

- Without `--tarball` every product scenario is recorded **blocked** and the run
  exits nonzero; nothing is simulated. With a tarball, acceptance stops both
  instances, installs the exact package through the **bundled CLI**
  (`plugin --profile desktop add <tgz>` with `DSH_HOME`/`DSH_AGENTS_HOME` on the
  isolated roots), relaunches on the same roots, reads the installed contract
  (`REMOTE_ENDPOINTS`, `NO_INPUT`, `src/sync`) from the package itself, and runs
  drivers against both DAV modes (content-hash WsgiDAV and stock Apache lock
  mode). Apache stays up until the product layer finishes, so P16 can use it.
- RPC framing follows the plugin's own client exactly:
  `{args:{input:{…}}}` for input actions, `{args:{}}` for
  `status`/`devices`/`forget*`/`clearLastResult`. No argument-shape guessing and
  no retry of mutating calls; surface discovery touches only
  `status`/`devices`/`preview`.
- Driver coverage: P4 mutual disjoint merge plus a late-local-edit stale check, P5 same-item conflict pause and explicit choices, P7 rc.4 start with a real rc.5 relaunch on the same roots (profile bytes/order digest before/after) and post-upgrade convergence, P12 restore plus its undo with a zero-write remote check, P13 test-owned invalid head repaired with the old object preserved in quarantine, P14 address/username binding and forget-then-reentry (full second-server credential rotation is stated as out of scope), P15 independent archive inspection, P16 M10 `writeStrategy:'lock'` and content-bound revision tokens. P8 is blocked on its exact seam: the M5 transaction runs inside the product host and fault injection needs the merged M4 item schema plus a test-owned route to publish a crafted revision; standalone CLI rejection is already proven.
- Outcome attribution: `package-failure` (no coordinator / missing endpoints),
  `product-failure` (stable `DSHSYNC_*` refusal), `harness-defect` (transport or
  driver failure), or `blocked`. Any non-pass keeps the acceptance result
  nonzero.
- Two extra acceptance checks run before the product drivers: **S8** fails the
  run when a new `web-boot` crash log in the shared macOS log directory names one
  of our shell pids (the Host can be "ready" while the UI never rendered), and
  **S9** verifies the installed package really ships the native Plugins-tab
  client bundle. Each instance also gets its own `--disk-cache-dir` so the
  shared Chromium disk cache cannot leak between isolated launches.
- Local measurements never trust the product DTO: profile dependencies,
  `dsh.profile.bundles` order, composed bundle-patch rows and installed package
  versions are read from disk; remote bytes are fetched from the test DAV and
  unsealed with an independent DSHSEAL1 implementation.

### Local artifact fixtures

`test/e2e/install.live.test.mjs` packs two harmless Cordis bundles (0.1.0 and
0.2.0) plus one intentionally broken bundle, and proves through the real rc.5
app CLI that exact install, exact reinstall, version replacement, rejection with
the prior usable profile preserved, and removal all behave. These fixtures are
acceptance tools only; they are not the product package.

## Schedule and transaction seams

- Managed userspace P20 leaf: a test-only wrapper bundle (no `dshsync` name)
  mounts the real `@deepseek-ai/dsh-agent-instructions@0.2.2-rc.5` and is installed
  only from a local HTTPS tarball origin trusted by `NODE_EXTRA_CA_CERTS` for the
  temporary CLI. This gives a managed row (not the M4-excluded built-in), a
  `tarball` source with content verification and an exact version, and lets P20
  drive `maxBytes` through profile-local overrides; P15 uses the v1/v2 tarballs
  for a real A→B exact transition (dependency URL, tree fingerprint, order,
  archive record and untouched target-local credentials). P8 also runs M5's fixed
  `m5hostsmoke/run` Host action as supporting evidence (v1 commit, broken v2
  install-failed, rollback, independent owner inventory).
- `--preinit-vault` creates only synthetic DAV collections under
  `<baseUrl>/dshsync/v1/default` (no head/peer/revision records) for an
  initialized-vault diagnostic; focused runs use `--drivers=… --abort-on-fail`
  and stop after the first failed/unknown step.
- P21 runs last and switches to its own `<baseUrl>-p21` two-device namespace:
  approved library with protected links inside the skill subtree, canonical
  realpath assertion, broad-root refusal, preview logical paths only, seed,
  independent archive unseal, follower pull and materialized normal files with
  preserved modes.
- P19/P20 no longer rely on synthetic or file-installed fixtures: P19 uses real
  `AGENTS.md` instruction variants for the category-rejoin divergence, P20 uses
  the shipped M4-portable `@deepseek-ai/dsh-agent-instructions.maxBytes` leaf (row
  id `agent-instructions` found in the app.asar) with the collectPortableConfig
  preflight, and P21 uses a synthetic approved-library root with protected
  Profile/credential links. P15 stays blocked without a registry-resolved exact
  artifact because `file:` sources are nonportable.
- Legacy description: P19/P20 use acceptance fixture bundles with a portable `label` row config:
  P19 creates a real plugin divergence while the category is disabled and
  requires adoption + backup + zero remote writes; P20 creates a real portable
  field override, keeps it through an unrelated push and requires
  `resumeFollow` + apply to adopt the server value without pushing.
- P17 waits two real 3-minute windows and proves periodic **bidirectional**
  propagation with no manual preview/apply; P18 keeps a same-item conflict
  through two automatic ticks with zero remote writes and unchanged local bytes;
  P19 covers category disable/re-enable (adopt, never push) plus `localOnly`
  entries and `resumeFollow` release of field overrides when the product
  surfaces them. `--follow-wait-ms` tunes each window (default 190 s).
- P8 is driven by M5's fixture transaction entry
  (`test/desktop/fixture-transaction-driver.mjs` in the M5 worktree) supplied
  through `DSH_SYNC_ACCEPTANCE_TRANSACTION_DRIVER` and
  `DSH_SYNC_ACCEPTANCE_TXN_TARBALLS=v1.tgz,v2.tgz`. It runs through Node against
  the isolated profile and must print JSON proving a post-mutation failure,
  `targetUntouched`/`previousUsable`, unchanged profile digest, old exact
  version and enabled order, zero remote writes, a recorded journal and
  `oldActiveFiber`. Acceptance validates those fields, cross-checks the
  installed version against the profile, then relaunches the **real Host** and
  queries owner `pluginInventory/list` for an active fiber. Because the driver's
  active-fiber field is disk-derived, P8 stays blocked until the Host itself
  runs the M5 transaction; the driver is supporting evidence.
  `test/e2e/transaction.live.test.mjs` runs this chain.
- `S10` fails the run when any of the planned P1–P19 cases is missing from the
  report, so alternate IDs cannot silently drop a case.
