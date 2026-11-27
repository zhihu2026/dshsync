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
$ node scripts/acceptance/run-acceptance.mjs --layers=dav,apache,desktop,product
counts: { "pass": 5, "fail": 0, "blocked": 16 }
acceptanceResult: nonzero
```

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
