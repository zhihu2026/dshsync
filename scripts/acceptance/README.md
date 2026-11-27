# DSHSYNC isolated acceptance harness

Reproducible end-to-end environment for the DSHSYNC plugin: two real packaged
DeepSeek Harness Desktop instances plus a real WebDAV server, all inside one
disposable run root. Nothing here reads or writes the user's `~/.dsh`, default
Electron user data, saved credentials, real workspaces, NAS, or running Desktop.

## Commands

```bash
# harness unit layer (no app launch, no server)
node --test 'test/e2e/*.test.mjs'

# everything below is real: loopback DAV, packaged app, container
DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/webdav.live.test.mjs
DSH_SYNC_ACCEPTANCE_LIVE=1 node --test test/e2e/desktop.live.test.mjs
DSH_SYNC_ACCEPTANCE_LIVE=1 DSH_SYNC_ACCEPTANCE_DOCKER=1 node --test test/e2e/webdav.live.test.mjs

# one report for the whole environment
node scripts/acceptance/run-acceptance.mjs --layers=dav,apache,desktop,product
```

`run-acceptance.mjs` writes `report.json` and `report.md` into the run root and
prints the same summary; add `--keep` to inspect the root afterwards.

## What each layer proves

| Layer | Real thing | Verified property |
| --- | --- | --- |
| `dav` | stock WsgiDAV 4.3.3 + cheroot on loopback, own Basic-auth user/password, unique namespace | strong validators, same-size same-second ETag refresh, stale/wrong If-Match 412, duplicate `If-None-Match: *` 412, traversal writes stay inside the namespace |
| `apache` | `local/webdav:2.4.69` container on loopback with `mod_dav`, `mod_dav_fs`, `mod_dav_lock` | only weak ETags are available (ETag CAS impossible, `If-Match: *` and `If-Unmodified-Since` still work), while standard exclusive `LOCK`/`UNLOCK` with `If: (<token>)` is a usable mutually exclusive write path |
| `desktop` | `/Applications/DeepSeek Harness.app` 0.2.2-rc.5 launched twice from `Contents/MacOS/DeepSeek Harness` | disjoint `DSH_HOME`, `DSH_AGENTS_HOME`, `--user-data-dir`, workspace, singleton lock, host port and 32-byte browser-session secret; both hosts ready at once |
| `product` | the instance's own owner transport (`POST /api/dshSync/*` with the instance-signed browser cookie) | contracted M7/M6 endpoints exist and the product scenarios run against them |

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
`wsgidav.util.get_file_etag` with the SHA-256 of the file bytes. That single
override is deliberate and test-only: it lets acceptance distinguish "the
protocol works" from "the server's validator clock is coarse". The DAV
implementation, auth, PROPFIND, COPY, MOVE and conditional evaluation are stock.

Stock Apache is still exercised separately and reported as it really behaves:
weak validators, no ETag CAS, working standard write locks.

## Shared macOS bookkeeping (limitation)

An isolated Desktop launch still touches a small amount of user-level macOS
state: it may create or update `~/Library/Preferences/com.deepseek.dsh.plist`,
may leave a 0-byte crash log under `~/Library/Logs/DeepSeek Harness`, and runs
one update check. The harness only stats these paths (never reads values),
never replaces or deletes them, and reports the outcome in scenario `S5`. No
supported env/flag was found to redirect them.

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

`DesktopInstance` accepts any app path, reads its version from the bundle and
gives it its own roots, so a locally built rc.4 app plugs into the same two-
instance scenario. The build keeps the tag's own version and host runtime; no
semver injection.

## Product layer (P1–P16)

```bash
node scripts/acceptance/run-acceptance.mjs --layers=dav,apache,desktop,product \
  --tarball=/path/to/dshsync-0.1.0-rc.1.tgz [--lower-app="/path/to/rc.4/DeepSeek Harness.app"]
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
