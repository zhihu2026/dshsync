# M7 RED → GREEN evidence

Scope: Desktop-only bundle mounting, owner-authenticated UI actions, device-local
settings and secrets, the native Plugins page, and the installable package.
Command for the whole suite:

```bash
cd .tower/worktrees/wt-7
node --test 'test/plugin/*.test.mjs'
```

## 1. Historical loader-only RED (not behavioural proof)

> This first run only proved that the plugin entry/manifest did not exist yet. It is kept for chronology; the behavioural RED is in sections 2 and 6.

```text
$ node --test 'test/plugin/*.test.mjs'
1..11
# tests 11
# suites 0
# pass 0
# fail 11
```

The failures were the expected assertions refusing to pass without the feature:

- `desktop-mount`: `ENOENT .../package.json` and `ENOENT .../cordis.patch.yml` — no bundle manifest or patch existed, so no Desktop-only admission could be proved.
- `secrets` / `settings` / `owner-auth` / `service`: `ERR_MODULE_NOT_FOUND` for `src/plugin/secrets.mjs`, `settings.mjs`, `service.mjs` — no credential store, device-local settings or owner-only service existed.

## 2. Behaviour-level RED during implementation

After the first host implementation and before the fixes, the assertions failed for
behaviour rather than missing files:

```text
# Subtest: category changes persist device-locally and refresh the silent preview
not ok 4 - category changes persist device-locally and refresh the silent preview
  Expected values to be strictly equal:
  true !== false        # the preview still carried the old categories after updateSettings

# Subtest: restore and repair send the validated head generation and opaque tag
not ok 6 - restore and repair send the validated head generation and opaque tag
  + actual   'restore'
  - expected 'repairRemote'   # repair refused because the invalid-head tag was read from the wrong field

# Subtest: the page renders DSH controls, password fields and restart guidance
not ok 8 - the page renders DSH controls, password fields and restart guidance
  TypeError: Cannot read properties of undefined (reading 'status')
  # status.lastRestore was absent; the render path dereferenced undefined
```

Fixes that turned those RED assertions GREEN:

1. `setCategory`/`setInterval`/`setMode` merge the requested change into the local
   settings snapshot before the silent preview, so the preview reflects the new
   category/interval even when the Host response omits a merged copy.
2. `repairBindingOf` reads `invalid.confirmationTag` and falls back to the head's
   top-level `confirmationTag`; the repair now sends the validated head generation
   and opaque confirmation tag instead of a bare `confirm: true`.
3. `renderStatus` and `renderPreview` treat absent `lastRestore`/`plan` fields as absent
   instead of dereferencing them; a stale preview renders its own tag.
4. Test harness: the fake React `createElement` now materializes function components,
   so the shallow render actually sees the DSH `Button`/`Switch`/`SegmentedControl`
   primitives rather than component functions.

## 3. GREEN per file

```text
$ node --test test/plugin/desktop-mount.test.mjs
# tests 3 # pass 3 # fail 0

$ node --test test/plugin/secrets.test.mjs
# tests 5 # pass 5 # fail 0

$ node --test test/plugin/settings.test.mjs
# tests 5 # pass 5 # fail 0

$ node --test test/plugin/owner-auth.test.mjs
# tests 4 # pass 4 # fail 0

$ node --test test/plugin/service.test.mjs
# tests 11 # pass 11 # fail 0

$ node --test test/plugin/client.test.mjs
# tests 9 # pass 9 # fail 0

$ node --test test/plugin/scheduler.test.mjs
# tests 3 # pass 3 # fail 0

$ node --test test/plugin/pack.test.mjs
# tests 3 # pass 3 # fail 0
```

Whole suite:

```text
$ node --test 'test/plugin/*.test.mjs'
# tests 89
# pass 89
# fail 0
# duration_ms ~480
```

## 4. What each task's assertions prove

- **Desktop-only bundle mounting**
  - `package.json` declares `dsh.bundle.platforms: ["darwin"]`, `dsh.bundle.patch`,
    `dsh.client.platform: "web"`, `engines.dsh: ^0.2.2-rc.5`, and no runtime
    `dependencies`.
  - `cordis.patch.yml` has exactly one `dshsync` row whose `!!js` guard is evaluated
    with a real `ctx.get('profileContext')` and `process.platform`: enabled only for
    `desktop` + `darwin`; disabled for web/headless/absent profile and for non-darwin.
  - `mountDecision()` agrees with the patch and is used by the Host body as defense in
    depth.
- **Owner-authenticated UI actions**
  - All 16 public actions are Remote-marked endpoints in declaration order on
    `DshSyncService.prototype`.
  - A non-owner principal is refused with `dshsync/owner-only` before the coordinator is
    called; owner and local in-process calls proceed.
  - The service source registers no `remoteAccess` policy, so the rc.5 Gateway's
    default-deny remains the outer boundary.
  - The client wrapper sends `{ args: {} }` for parameterless methods and
    `{ args: { input } }` for all input methods, matching the Gateway's SRC argument
    contract.
- **Local-only settings and secrets**
  - Defaults: `follow-server`, follow true, 3-minute interval, all three categories on.
  - Intervals are exactly `0|3|15|30|60`; `0` disables follow; invalid values are refused
    without writing.
  - Settings file is written atomically with directory `0700` / file `0600` and survives
    reload; it contains no passphrase/password/secret field.
  - Passphrase and WebDAV login live in `dshsync/passphrase` and `dshsync/webdav`
    credential records; the password is bound to the base URL + username and changing
    either without re-entry is refused (`DSHSYNC_CONNECTION_REENTRY_REQUIRED`).
  - `describe()` exposes only configured flags and base URL/username; status and
    settings surfaces are asserted not to contain the stored values; coordinator errors
    are redacted to `[redacted]`.
- **Native Plugins page**
  - Registers `settings.plugins.tab` with id `dshsync`, locale namespace
    `settings.dshsync`, and DSH primitives.
  - Opening the page loads `status` and then a silent read-only `preview`; the preview
    payload carries categories, mode, plan revision and expected head generation.
  - The page shallow-renders `Button`, `Switch`, `SegmentedControl`, two separate
    password inputs, and restart guidance.
  - Apply sends the preview revision, explicit seed, and conflict choices; `pending`
    and `unknown` outcomes never render as success.
  - Restore/repair send the validated `expectedHeadGeneration` + opaque
    `confirmationTag`; repair additionally needs the explicit confirmation switch.
- **Follow scheduling**
  - The plugin's own timer waits the device-local interval (default 3 minutes) and
    calls the coordinator's pull-only `followOnce`; `0`/follow-off stops it, a
    completed or failed poll schedules the next attempt, and dispose clears it. The
    timer never publishes and never performs sync work itself.
- **Installable package**
  - `npm pack --dry-run --json --ignore-scripts` ships exactly 13 files:
    `README.md`, `cordis.patch.yml`, `package.json`,
    `src/client/client.js`,
    `src/plugin/{coordinator,desktop,index,ports,redact,scheduler,secrets,service,settings}.mjs`.
  - No `test/`, `.tower/`, `node_modules/`, `.tgz`, `.env` or `.credentials` path.
  - `.gitignore` keeps `node_modules/`, `*.tgz`, `.env`, `.credentials.yaml` out of Git;
    `git ls-files` contains no archive or credential file.
  - README covers the app's own rc.5 CLI install, two devices, quit/reopen, the
    “仅本机保留” list and the passphrase; it contains no credential value.

## 5. Not in this evidence

End-to-end two-Desktop + WebDAV acceptance (preview → publish → follow → conflict →
undo) is M8's mission. M7 proves the Desktop entry, package, owner boundary, local
secret/settings handling and UI surface; it does not claim a real sync run. The runtime
coordinator at `src/sync/index.mjs` is M6's module and is loaded optionally; when absent
the page reports `coordinator-unavailable` instead of faking success.


## 6. Review round 1 — genuine behavioural RED then GREEN

A pre-fix snapshot of `HEAD` (tip `1a4b634`) was extracted to `/tmp/m7-pre`;
the new review tests were copied in and run there. This is the behaviour of the
reviewed commit, not a loader-only run.

```text
$ cd /tmp/m7-pre
$ node --test test/plugin/{consent,signature,settings-r1,secrets-r1,redaction-r1,scheduler-service,ui-r1}.test.mjs
# tests 27
# pass 2
# fail 25
```

The 25 failures were the review findings themselves:

- `signature`: six SRC methods declared `input = {}`, which rc.5's reflected signature
  parser rejects; every Remote method's owner call was asserted separately.
- `consent`: a new preview revision/head/connection kept the old conflict choice, seed
  and repair confirmation; restore accepted a status-only tag; repair used a tag from
  the current status after consenting to an older invalid head.
- `redaction`: a marked coordinator error kept the configured secret in message **and**
  details; unknown DTO fields (`passphrase`, `rawConfig`, `sync.raw`) survived; a newly
  submitted draft password was not part of the redaction set.
- `settings-r1`: concurrent disjoint category saves lost one change; a noop/blocked/
  failed poll or `clearLastResult` had no independent undo history; failure code/message
  were not storable.
- `secrets-r1`: a WebDAV URL query/fragment was admitted and projected; binding/password
  reuse was read outside the credential lock, so a stale no-password save could roll back
  a concurrent rotation/forget.
- `scheduler-service`: bidirectional still called zero-arg `followOnce`; a thrown poll
  was logged only and left no visible failure; noop/blocked polls cleared undo; there
  was no `resumeFollow` endpoint for a field-level override.
- `ui-r1`: no two-sided diff/fingerprints/exclusions/localOverride action; no visible own
  device ID; a `pending paired:false` connect result still said “pairing saved”; first
  publication/first pull shared one seed flag; pending apply did not refresh status;
  pending restore-undo cleared `lastRestore`; undo was read from `lastResult` instead of
  independent status.

## 7. GREEN after the review fixes

```text
$ node --test 'test/plugin/*.test.mjs'
# tests 89
# pass 89
# fail 0
```

Per area:

```text
desktop-mount         4/4
secrets               5/5   + secrets-r1 2/2
settings              5/5   + settings-r1 5/5
owner-auth            4/4
service              11/11
signature             2/2
consent               4/4
client                9/9   + ui-r1 10/10
scheduler             4/4   + scheduler-service 4/4
redaction-r1          3/3
ports                 2/2
pack                  3/3
```

`npm pack --dry-run --json --ignore-scripts`: **13 files, 35,250 bytes**, no
`test/`, `.tower/`, `node_modules/`, `.tgz`, `.env` or `.credentials` entry.

The fixes:

- All 16 existing Remote methods (plus `resumeFollow`) are default-free and owner-checked;
  the client sends `{args:{}}` or `{args:{input}}` exactly.
- Consent is keyed by plan revision + head generation/tag + device ID + WebDAV binding +
  mode/categories/digests. Any change resets conflicts, seed, repair consent; apply
  requires every conflict chosen; repair requires the current invalid-head key; restore
  requires a preview observation only.
- Settings derive/validate/persist inside one queued operation; `undoRevision` is
  independent of `lastResult`, survives noop/blocked/failed polls and Clear; confirmed
  undo clears it.
- Redaction has explicit DTO allowlists for status/preview/action/devices/secrets; marked
  errors and details are redacted; newly submitted drafts join the secret set; WebDAV URLs
  with query/fragment are refused.
- Credential binding/password reuse happen inside one `modifyRecord` callback, covering
  concurrent rotation and forget.
- Scheduler is the single owner: it calls M6 `automaticTick()` (both modes), records
  failed/blocked outcomes, waits for an in-flight poll on dispose and does not reschedule
  after disable.
- UI renders the two-sided diff, fingerprints, exclusions, digests, summary, localOverride
  action; shows own `deviceId`; accepts only `paired:true`; uses `seed` for
  `initialize-publish` and `confirmFirstPull` for `first-join-server-authority`; pending
  apply/undo/restore refresh authoritative status without clearing actionable undo or
  pending `lastRestore`.
- Host wiring: `ports.mjs` builds M5 `hostAdapterFromContext` from live ctx services and
  M6 `createDesktopPort` with M4 `captureSnapshot`/`projectSnapshot`, roots and a stage
  root; runtime version/protocol come from `desktop-runtime.json`; absence is an explicit
  unavailable fact, not a fake port.

## 8. Still open before final completion

`src/sync` (M6), `src/desktop` (M5) and `src/snapshot` (M4) are not all on this branch/main,
so the packed artifact is a **pre-integration** package: the adapter correctly reports
`desktop-unavailable` until those modules are merged. A throwaway actual rc.5/rc.4 install
+ owner-transport smoke (M8-coordinated, no production data) is still required; M7 remains
open until it passes.


## 9. Independent actual Desktop mount (pre-integration, not product pass)

Tarball: `npm pack --ignore-scripts` → `dshsync-0.1.0-rc.1.tgz`.
Each run used a fresh `/tmp/dshsync-acc-*` root, the app's own CLI
(`<app>/Contents/Resources/runtime/cli/bin/dsh plugin --profile desktop add <abs.tgz>`)
with isolated `DSH_HOME`/`DSH_AGENTS_HOME`, app launched once for profile init,
fully quit, installed, relaunched, and driven through the instance's own
cookie-authenticated `POST /api/dshSync/<method>` owner transport. No user
profile, saved credential, workspace or running Desktop was used.

rc.5 (`/Applications/DeepSeek Harness.app`, 0.2.2-rc.5):

```text
profile init       ok under <home>/profiles/desktop
plugin add         installed dshsync@0.1.0-rc.1; dependency + dsh.profile.bundles present
pluginInventory    include:dshsync enabled=true fiberPhase=active
dshSync/status     HTTP 200 {desktop:{profile:desktop,platform:darwin,version:0.2.2-rc.5,
                   hostProtocolVersion:4,supported:true},coordinator:{available:false,reason:not-installed},sync:null}
dshSync/preview    HTTP 200 result.ok=false code=DSHSYNC_COORDINATOR_UNAVAILABLE
                   (payload {args:{input:{silent:true}}} proves named-input mapping)
non-owner          POST /api/dshSync/status without cookie -> HTTP 401 unauthorized
page boot graph    contains dshsync/client.js&rev=...
client bundle      boot-graph combo URL -> HTTP 200, contains settings.plugins.tab
                   and settings.dshsync (direct .../client.js without ?rev is 404 by design)
```

rc.4 (`/tmp/dsh-rc4/.../DeepSeek Harness.app`, 0.2.2-rc.4):

```text
plugin add         installed dshsync@0.1.0-rc.1 (engines ^0.2.2-rc.4 admits it)
pluginInventory    include:dshsync enabled=true fiberPhase=active
dshSync/status     HTTP 200 {version:0.2.2-rc.4, hostProtocolVersion:4, supported:true,
                   coordinator unavailable}
non-owner          HTTP 401
client bundle      HTTP 200, settings.plugins.tab + settings.dshsync
```

The mount check caught a real blocker and it is fixed: `apply` was async and
returned the Service instance, which Cordis rejected as `Invalid effect`
(fiberPhase failed, status 404). The plugin now returns `void`; both versions
show `active`. This is **not** a product pass: `src/sync` is absent, so
`deviceId`, settings/category/apply effects and coordinator operations cannot be
exercised; `status.sync` is null and preview is the explicit coordinator-
unavailable result. The merged package must repeat this smoke with M6/M5/M4 and
run actual operation effects.


## 10. Disposable pinned M4/M5/M6 assembly binding (read-only, not end-to-end)

To validate the real Host binding before merges, a throwaway package was assembled
in `/tmp/m7-assembly` from this M7 branch (plugin/client/package/patch) plus exact
read-only source snapshots:
- M4 `feat/dshsync-portable-snapshot-and-privacy-bo` `d38d851` → `src/snapshot`
- M5 `feat/dshsync-exact-install-and-desktop-transa` `9180171` → `src/desktop`
- M6 `feat/dshsync-sync-operation-coordination` `d9454bf` → `src/sync`, `src/plan`, `src/vault`

It was installed in fresh rc.5/rc.4 disposable Desktops exactly as §9. Only
`status` and `preview` were called; no `apply`/`publish`/WebDAV write and no
feature mutation. `/tmp` assembly was removed after the checks.

rc.5 result:

```text
pluginInventory   include:dshsync active
status            desktop: version 0.2.2-rc.5, hostProtocolVersion 4, supported true,
                  hostAdapterAvailable true
                  coordinator:{available:true,reason:null}
                  sync: schemaVersion 1, deviceId dev-…, connected false, paired false,
                  mode follow-server, follow {enabled:true,intervalMinutes:3},
                  version {local:0.2.2-rc.5,remote:null}, code passphrase
preview           HTTP 200 result.ok=false code dshsync/passphrase
                  “口令缺失。请在设备本机设置同步口令。” (read-only block)
non-owner         401
```

rc.4 result (same assembly):

```text
pluginInventory   include:dshsync active
status            desktop version 0.2.2-rc.4, hostProtocolVersion 4, supported true,
                  hostAdapterAvailable true, coordinator available true,
                  sync deviceId dev-…, version.local 0.2.2-rc.4, code passphrase
preview           dshsync/passphrase block, no writes
non-owner         401
```

Binding defects found and fixed in M7:

1. M6 `createDesktopPort` requires M5 `createDesktopTransaction` in addition to
   `hostAdapter`/M4 functions; `ports.mjs` now passes it. Without it the port build
   failed and the coordinator was `factory-failed`.
2. M6 settings DTO uses `intervalMinutes` + category array (`plugin|instruction|skill`);
   M7's device-local object uses `autoIntervalMinutes` + booleans. `index.mjs` now maps
   the object through `coordinatorSettingsOf()`.
3. Cordis `SyncError` codes (e.g. `passphrase`) were degraded to `dshsync/action-failed`;
   the service now preserves them as `dshsync/passphrase` with the redacted message.
4. M6 returned `upgradeFirst: true` (boolean) on an unconfigured vault; M7 renders
   only string upgrade guidance and filed a TowerFinding for M6 (`src/sync`), not
   fixed out of scope.

This validates live facts, selected ctx services, roots, runtime version/protocol,
owner DTOs and input forms, but **not** actual operation effects: preview is blocked
at the missing passphrase, device pairing/WebDAV are unconfigured, and no sync ran.
The exact final packaged tip must repeat §9 plus real operation effects after merges.

## 11. Isolated local-only owner seam (settings + credentials, no sync)

Same pinned assembly as §10, rebuilt from:
- M4 `feat/dshsync-portable-snapshot-and-privacy-bo` `d424762`
- M5 `feat/dshsync-exact-install-and-desktop-transa` `9180171`
- M6 `feat/dshsync-sync-operation-coordination` `d9454bf`
  - `src/vault` tree `1a069d8d580728fc4f9670fa31544d6c349ca0c0`
  - `src/plan` tree `02fefe62aa0fbc42fd1cb0ced56ebd74cd3a0018`
- M10 lock source absent from this assembly (not needed for local-only settings/credential checks).

Fresh isolated rc.5 Desktop; only `status`, passphrase/WebDAV credential actions,
`updateSettings` and `pluginInventory/list` were called. No connect, preview,
publish, apply, restore, WebDAV connection or server write.

```text
initial status     deviceId dev-…, secrets passphrase/webdav configured=false,
                   coordinator available=true
save passphrase    200 {passphrase:{configured:true}}
forget passphrase  200 {passphrase:{configured:false}}; status confirms false
re-save passphrase 200 configured=true
save WebDAV        200 {baseUrl,username}, no password field returned
same binding no password      200 (reuses stored password, response value omitted)
changed binding no password   200 ok=false DSHSYNC_CONNECTION_REENTRY_REQUIRED
changed binding with password 200; status shows the new baseUrl/username, never the password
forget WebDAV      200 configured=false; status confirms false
re-save WebDAV     200; status configured=true
concurrent updateSettings: skills=false + plugins=false -> both HTTP 200 ok
status categories  {plugins:false,instructions:true,skills:false}
no-cookie status   401 unauthorized
credential file    mode 0600, under <instance>/home, records dshsync/passphrase + dshsync/webdav
secret surface scan
  known passphrases/passwords in portable profile files (package.json, cordis.patch.yml,
  pnpm-lock.yaml, state settings.json, workspace.json): none
  known secrets in all RPC response texts: none
restart            same deviceId, same secrets configured flags and categories
no-cookie after restart 401
```

A seam defect found and fixed: with WebDAV configured but no vaultId, coordinator
`status()` could throw `not-configured`, which made `updateSettings` fail even
though the settings were already committed. `syncStatus()` now degrades that
status DTO (code included, no throw), and `updateSettings` tolerates a follow-command
failure while still persisting/returning the local settings. Concurrent category
updates now both return success and persist both changes.

This proves the local-only credential/settings seam and device identity; it is not
a product pass. Actual WebDAV/vault/device pairing and sync effects remain for the
merged package.

## 12. Host boot identity + loader seam (M5 c71d8fb)

The narrow M7 seam for M5 restart recovery is implemented and verified against
pinned M5 `c71d8fb` (R1 fixes), M4 `d424762`, M6 `d9454bf`.

Contract from M5:
- `bootId` = arbitrary non-empty string. M5 stores it in `journal.bootId`, exposes
  `adapter.facts.bootId` / `adapter.host.bootId`, and includes it in
  `transactionOptions().bootId`. `recover()` refuses a `restart-pending` journal
  on the same boot (`restart-not-observed`) and proceeds only on a new boot.
- `services.loader` = the raw Cordis Loader; M5 calls only `loader.entries()` and
  reads `.id`/`.options.disabled` for `rows[].disabledRaw`.

M7 implementation:
- `src/plugin/boot.mjs`: one process-wide
  `globalThis[Symbol.for('@dshsync/host-boot-id')] ??= randomUUID()`.
  Stable across plugin remount, new per Host process; **never** in status/UI/server.
- `ports.mjs` passes `services.loader = ctx.get('loader')`, `bootId: hostBootId()`
  and the other live services to M5 `createDesktopHostAdapter` (direct factory,
  which is the documented production shape; `hostAdapterFromContext` is a
  fallback for older source). `createDesktopPort` still receives M5
  `createDesktopTransaction`.

Assertion-level RED → GREEN (new `boot.test.mjs` + strengthened `ports.test.mjs`):
- RED before `boot.mjs`/direct factory: boot identity missing; ports did not pass
  `loader`/`bootId`; 3 failures.
- GREEN: 4/4; stable same process, different after `resetHostBootIdForTest()`;
  boot id absent from service/status source; adapter receives loader + bootId and
  `facts.bootId`/`host.bootId`/`transactionOptions().bootId` agree.

Pinned M5 suite in its worktree at `c71d8fb`: **72/72**, including
`bootId facts are exposed and carried into transaction options` and
`R1-9b a restart-pending live journal waits for a new Host boot before committing`
(the no-false-commit-on-reload behavior).

Disposable rc.5 assembly (M4 `d424762`, M5 `c71d8fb`, M6 `d9454bf`) mounted:
- `include:dshsync` active;
- `hostAdapterAvailable:true`, `coordinator available:true`, true version/protocol;
- preview read-only blocked `dshsync/passphrase`;
- client boot combo 200 with slot/namespace.
No connect/publish/apply/restore; assembly/run root removed. This is a seam
pass, not product acceptance; actual restart/recover mutation and real fixture
apply remain for M5/M8 after merges.

## 13. M5 fixed-action Host fixture mount diagnosis

M5's `m5hostsmoke` package from `/tmp/m5-driver-clean-VVDQu0/smoke/` installed but
stayed `fiberPhase:null` and `POST /api/m5hostsmoke/run` 404. Root cause was
packaging: the tarball contained `package/desktop/desktop/*` while `index.mjs`
imports `./desktop/index.mjs`, so the host module import failed before a fiber
was created. Flattening `desktop/desktop` → `desktop` (test-only copy, no tracked
M5/M7 source change) makes the same fixture mount.

Fresh isolated rc.5, M8 helper:
```text
install m5hostsmoke@1.0.1      dependency + dsh.profile.bundles present
pluginInventory                include:m5hostsmoke enabled=true fiberPhase=active
POST /api/m5hostsmoke/run      HTTP 200 ok:true
v1-only variant                owner inventory include:m5host-fixture enabled/active;
                               M5 transaction status committed, m5host-fixture@1.0.0
full fixture                   v1 committed; v2 install-failed;
                               rollback-failed “previous m5host-fixture could not be
                               removed before reinstalling”, previousUsable:false;
                               owner inventory after: no restored m5host-fixture
```

The mount fix is M5's packaging; the v2 rollback failure is a separate M5
transaction defect and was routed. M7 shipped API unchanged; no generic endpoint
or user DSH access. Disposable root removed.

## 14. Trusted Magpie skill-source roots

M4 review-f noted M7 supplied no explicit approved source root for Magpie-style
linked global skills. M7 now has a device-local `approvedSourceRoots` setting:

- `src/plugin/sources.mjs` canonicalizes user-selected absolute directories and
  refuses `/`, DSH home, agents home, the Desktop profile control area, ancestors
  of those, descendants of the profile area, files/missing paths, duplicates and
  more than 16 roots. It stats only; it never reads linker destination contents.
- `settings.mjs` persists the array with the existing atomic device-local file.
- `index.mjs`/`service.mjs` validate updates through `sources.mjs` with real
  profile/home facts; `ports.mjs` forwards
  `capture: () => ({approvedSourceRoots})` to M6 `createDesktopPort`, which merges
  it into M4 `captureSnapshot({approvedSourceRoots})`.
- The native page renders the roots with add/remove controls; no broad parent is
  pre-approved.

Assertion RED→GREEN: sources tests (2), settings approved-roots default/persist,
ports capture mapping, service canonicalization/protected refusal, UI add/remove.
Final suite **90/90**; pack **15 files, 40,146 bytes**. A real linked-skill
library + M4 capture/omission case remains in M8's merged real-content acceptance,
and M4 review-f's Profile-canary fix must land before that run.

### M4 `6894cf7` synthetic linked-skill capture

A test-only synthetic layout (outside the repo) used:
- `library/skill-one/{SKILL.md,notes.txt,profile-link.txt}` with `profile-link.txt` →
  `<profileDir>/cordis.patch.yml`;
- `$DSH_AGENTS_HOME/skills/skill-one` → the library skill dir;
- M7 `normalizeApprovedSourceRoots([library], facts)` then M4
  `captureSnapshot({profileDir,dshHome,agentsHome,dshVersion,inventory:{entries:[]},approvedSourceRoots})`.

Result:
- captured `file:skill/agents-home/skill-one/SKILL.md` and `notes.txt`;
- private canary absent from items and blobs;
- initial `6894cf7` reported `symlink-outside-approved`; M4 `f8bfd807` fixed the
  ordering. Re-running the same synthetic layout against `f8bfd807` gives
  `profile-link.txt` reason **`private-profile`**, with marker/resource still
  captured and no canary in items/blobs.
- M7 stores `approvedSourceRoots` as canonical realpaths; M8 must compare with
  `realpath(<run>/approved-library)`.

## 15. WebDAV vault identifier default (F0)

F0 from M8: passphrase/WebDAV stored, but `connect` threw
`not-configured “尚未配置同步目录标识。”` because M7 stored only URL/user/password
while M6 requires `webdav.vaultId`.

M7 fix:
- `secrets.webdav()` always returns a shared `vaultId` (constant `default`, namespace
  `dshsync/v1/default/`), never a per-device generated id;
- an optional explicit identifier must match `[A-Za-z0-9][A-Za-z0-9._-]{2,63}`;
  legacy/no-field updates preserve the stored identifier;
- `describe()`/status expose `vaultId` + `namespace` (copyable metadata, never credentials);
- UI shows/edits/copies the namespace; WebDAV save sends the draft/default;
- consent keys include base+username+vault; apply requires a fresh preview after a
  connection/vault change (`DSHSYNC_RECONNECT_REQUIRED`);
- `services.pluginPackages` is passed to the M5 direct adapter per `3cb4dfa`;
  ports test asserts the loaded-origin service reaches `createDesktopHostAdapter`.
- Any settings change (mode/categories/interval) also increments the preview epoch;
  apply after it requires a fresh preview, so stale sync state is not reused.

Assertion RED→GREEN:
- secrets default/explicit/invalid/legacy-preservation tests;
- status/UI metadata; vault change resets conflicts and blocks stale apply;
- service apply after WebDAV save requires preview;
- ports adapter receives `pluginPackages`;
- real loopback WsgiDAV owner smoke: empty DAV root has `/dshsync/v1/default` 404;
  `connect` with default vault returns `dshsync/connection` because M6 verifies before
  creating the namespace; after MKCOL `/dshsync`, `/dshsync/v1`, `/dshsync/v1/default`
  (201/201/201), `connect` returns 200 ok, `vaultId:'default'`, status `connected:true`,
  namespace PROPFIND 207. M6 owns the namespace-before-verify fix and connection
  identity isolation; routed.

Final suite **90/90**, pack **15 files, 40,146 bytes**. No user DAV/profile; disposable
loopback server and isolated app only.

## 16. Trusted Host cwd/home capture facts + preview fault projection

M4 `4377cbf` requires trusted `hostCwd`/`hostHome` for credentials-local path
resolution. M7 `index.mjs` supplies `process.cwd()` and `homedir()` (the real
Host process facts, never profile text/UI/guess) to M5's direct adapter and M6
`createDesktopPort` (`hostCwd`/`hostHome`) and includes them in the per-capture
`capture` callback together with `approvedSourceRoots`. They are not in status,
preview DTOs, errors or settings.

M4-direct RED→GREEN fixture (isolated synthetic profile + credential provider):
```text
no hostCwd/hostHome, provider dshHome:'':
  omissions [private-boundary-unavailable,row-not-managed] — no ordinary skill bytes
with trusted facts, dshHome:'':
  ordinary skills SKILL.md+notes captured; credential symlink omission private-profile;
  canary absent from items/blobs
with trusted facts, path:'./relative-secret.yaml':
  same ordinary skill capture; private-profile omission; canary absent
```
The real app capture attempt was not completed because the harness launcher did
not write a browser-session credential in that disposable run; M4-direct proves
the Host-fact semantics while M8's real clean-namespace F0 passed on M7
`028d628`+M6 `a9ef741`. M8 should rerun the real capture fixture after this pin.

M8 F1 blocker fixed: `projectPreview` now preserves `status`, `operation`, `code`,
`message`, `guidance` alongside safe `plan/observation/confirmation/localOnly`.
Regression uses the actual Remote preview wrapper for blocked and ready shapes;
host paths/credentials are absent. `message`/`guidance` are redacted by the shared
projector.

M5 `f6dc728` requires non-empty `bootId` and `services.pluginPackages.packageOf`;
M7 passes both (plus absolute hostCwd/hostHome) to the direct adapter. Build
approvals remain a single flat list owned by M5/M6; M7 forwards refusals unchanged.

Final suite **92/92**, pack **15 files, 40,146 bytes**.

## 17. M7 flags -> M6 canonical category array (F1)

M8 F1 was `status:'blocked', operation:'preview', code:'invalid-settings',
message:'categories must be an array'`: M7 `service.preview()` forwarded its
device-local boolean flags object to M6.

Fix:
- `settings.mjs` exports `CATEGORY_SETTING_KEYS`, `categoriesFromSettings`, and
  `coordinatorSettingsOf`; mapping is exactly `plugins→plugin`,
  `instructions→instruction`, `skills→skill`, only flags that are exactly true.
  All false is `[]` (M6 honors “sync nothing”), never `undefined`/default-all.
- The mount boundary, `preview` per-call override, and `updateSettings` mirror all
  use the mapped array. `updateSettings` calls M6 `updateSettings` with the
  canonical shape before `follow`, so apply/automaticTick use the same categories.
- M7 keeps its boolean settings/UI shape; `validateCategories` still validates the
  local merge, then maps.

Tests (actual service Remote wrapper with an M6-shaped coordinator):
- ordered mapping, all-false `[]`, one-category-off;
- preview receives array only; explicit all-false never becomes undefined;
- updateSettings pushes mapped array into the coordinator settings mirror and an
  all-off update sends `[]`.

Final suite **95/95**, pack **15 files, 40,146 bytes**.

## 18. F1 first-seed noop traced to M6 mode/confirmation boundary

M8 pins: M7 `b30cb99`, M4 `24d6842`, M5 `f6dc728`, M6 `b9e7103`,
M10 `f727960`, plan `ff10882`; tarball SHA-256 `b6ec9acb…55b`.

Observed: F1 owner preview `{status:'noop',plan.summary.total:0,items:[],
firstJoin:true,confirmation.kind:'initialize-publish',seedRequired:true}`;
seed apply `noop`, no DAV revision. Direct M4 on the same fixture captures
**5 items** (2 instructions + skill files).

M7-side trace (all green):
- preview payload mode `follow-server` (product default) and categories
  `['plugin','instruction','skill']`; `ports` passes approved roots/
  hostCwd/hostHome; `initProject`/M6 settings mirror uses the same mode.
- M7's default follow mode is not filtering items; the same preview path was
  tested through the actual Remote wrapper.

M6/M3 boundary trace (M3 `ff10882`, plan direct):
```text
mode follow-server, base null, remote null, 1 local item
  -> status noop, items 0, digests.remote null
mode bidirectional, base null, remote null, 1 local item
  -> status ready, items 1 (push), digests.remote null
```
M6 `confirmationOf()` treats `plan.digests.remote === null` as
`initialize-publish`/`seedRequired` regardless of plan mode/status; a
follow-server first seed therefore asks for seed but M3 deliberately no-ops.
This is an M6 semantic/confirmation mismatch, not an M7 capture or category
loss. M6 owns the fix (mode-aware confirmation: follow-server bare remote should
be noop without seed, or initialize-publish must use bidirectional/local
authority). M7 does not switch the user's follow mode implicitly.

No user DSH/DAV; M8's real launch and F0/connect stayed green. F1 remains
blocked pending the M6 fix; real capture fixture follows after unblock.

## 19. First-join mode contract, plain-preview precondition, and real M4 helper proof

Pins for the disposable proof: M7 `db0ce91`, M4
`67dd9524c53565cfc29fe0f0e3d1092d96bfa22b`, M5 `c377b5f`, M6 `cfd7a88`,
M10 `f727960`, plan `ff10882`. M5's later R5 `6a80e4c` changes no service
shape M7 consumes; M7 still passes the real loader/pluginPackages/bootId and
does not build bundle order itself. Unmerged source is referenced diagnostically;
only M7 files are in this branch.

### 19.1 Follow waits, Two-way seeds (M6 ca1c596)

Tower selected the product behavior: an empty server in follow mode waits and
never seeds; the first upload requires the owner to switch Mode to Two-way and
preview again. M6 `ca1c596` (unchanged at `cfd7a88`) supplies
`confirmation.kind:'waiting-for-initial-snapshot'`,
`waitingForInitialSnapshot:true`, `seedRequired:false`, and top-level
`guidance.code:'waiting-for-initial-snapshot'`; bidirectional remains
`initialize-publish` with `seedRequired:true`.

M7 changes:
- `src/plugin/first-seed.mjs` derives a safe `firstSeed` fact from
  `plan.firstJoin===true`, `plan.digests.remote===null`, and a `ready|noop`
  status: `{code, serverEmpty, configuredMode, requiredMode:'bidirectional',
  modeChangeRequired, seedAllowed}`. It never mutates settings.
- `service.preview` attaches the fact to every preview (including silent) and
  `redact.mjs` allowlists it plus `waitingForInitialSnapshot`/`requiredInput`
  in the confirmation.
- The page shows the localized switch guidance whenever the plan waits or the
  mode is blocked, even with a noop plan object, and renders **no seed switch**
  in follow mode; M6's waiting guidance is handled without duplicating it.
- `service.apply` refuses `seed:true` outside bidirectional with
  `DSHSYNC_SEED_REQUIRES_BIDIRECTIONAL` before any M6 call. `confirmFirstPull`
  in follow mode is unchanged. `updateSettings({mode})` still bumps the epoch,
  so a stale follow-mode preview cannot be applied; the client refreshes the
  preview after any settings change.
- README step 4 now documents "follow waits, switch to Two-way, preview, then
  explicitly seed".

Tests (actual Remote wrapper + M6-shaped fake): follow empty preview carries
the waiting fact and refuses a follow seed; bidirectional preview allows and
forwards the seed; client render shows the guidance and no seed switch in
follow, shows the switch and applies the seed in bidirectional; mode remains
unchanged by preview. Suite **105/105**.

### 19.2 Plain preview omits optional preconditions (M8 blocker)

M8's B first-adoption preview returned
`stale-preview/head-generation-mismatch` because M7 converted an absent
`expectedHeadGeneration` into `null`. M6 treats a present member as an
assertion; an explicit `null` is not "no head".

M7 changes (`5bd2b8e`, then `5206605`):
- The client builds the preview payload without `planRevision` /
  `expectedHeadGeneration` unless the current preview observation has string
  values.
- The service forwards those members only when the request owns a non-empty
  string; absent/undefined means plain preview. An explicitly supplied `null`,
  empty string, or non-string is `DSHSYNC_INVALID_INPUT` before any coordinator
  call. No migration shim: M7's own client was the only source of the null
  sentinel, and it now omits it.
- Regression through the actual wrapper joined to a coordinator with an
  existing head: plain preview `ready` with first-adoption confirmation and the
  key absent; supplied matching generation preserved; wrong supplied generation
  `stale-preview/head-generation-mismatch`; supplied null rejected with zero
  coordinator calls; empty/number rejected. Client payload assertions updated.
Suite **105/105**.

### 19.3 M5 R4 activation evidence

M5 `c377b5f` inventories add `loadedEvidence` (`complete`,
`stale-module-namespace`, ...) and keep `loadedOriginVerified`/`loadedVersion`;
no service signature changed. The mount regression now asserts the real
`loader` object (including its `internal.loadCache`) and the installed-action
`pluginPackages.packageOf`/`replace` identities reach M5 unchanged, with a
non-empty, trimmed `bootId`; absent services are not fabricated. M7 surfaces no
new DTO for loaded evidence.

### 19.4 Real M4 `67dd952` helper: pack, install, execute, owner capture

Assembly built from git objects (M8 assembler, read-only), then a normal
`npm pack --ignore-scripts` (no build step):
77 files, 267,037 bytes, SHA-256
`f9384672ad4ea92108992463c0dd5ceb8b5e44046fb771bfc2232210bdb85697`.

Tarball and binary:
- `package/src/snapshot/native/anchor-read` is `-rwxr-xr-x`, 68,648 bytes;
  `anchor_read.c`, `BUILD.sha256`, `BUILD.txt`, build/verify scripts ship beside
  it.
- `file`: Mach-O universal, `x86_64` + `arm64`; `lipo -info` lists both slices;
  both `LC_BUILD_VERSION` entries report `minos 12.0`.
- `codesign` per slice: arm64 has an ad-hoc/linker-signed CodeDirectory and
  `LC_CODE_SIGNATURE`, and `codesign --verify --arch arm64` passes; x86_64 has
  no signature command and no `LC_CODE_SIGNATURE`, so `codesign --verify
  --arch x86_64` reports it as unsigned and strict fat-file verification fails.
  `xattr` shows only `com.apple.provenance`, no `com.apple.quarantine`. Runtime
  execution was observed on arm64 only; the Intel slice is present and
  structurally valid but its runtime is unverified.
- `verify-native.sh`: executable, both slices present, `BUILD.sha256` matches
  `anchor_read.c` (`d1963256…8f`) and `anchor-read` (`017b8b56…ad`), matching
  M4's reported `67dd952` hashes. Rebuild reproducibility is M4's claim; M7
  verified the committed artifact and record, not a rebuild.

Disposable isolated rc.5 proof (two fresh instances, own homes/agents/user-data,
loopback WsgiDAV, no user profile/credential/workspace):
- Exact tarball installed through the bundled CLI on both instances;
  profile dependency + `dsh.profile.bundles` present, version `0.1.0-rc.1`.
- Installed helper on disk mode `755`; `verify-native.sh` from the installed
  path OK. A real bounded-stdin execution of the installed helper returned
  exact bytes with mode `0644` and rejected a `totalBytes` limit with
  `total-too-large`; no compiler or install script ran.
- Owner pairing of the two real device IDs succeeded.
- Follow-mode preview: `noop`, `waiting-for-initial-snapshot`,
  `seedRequired:false`, `firstSeed.modeChangeRequired:true`; `apply(seed:true)`
  refused `DSHSYNC_SEED_REQUIRES_BIDIRECTIONAL`.
- After an explicit Two-way switch and fresh preview: `ready`,
  `initialize-publish`, `seedRequired:true`, `firstSeed.modeChangeRequired:false`;
  preview listed the approved skill's logical paths with no profile canary,
  credential value or physical path.
- Seed apply `applied`; independent remote read found the sealed revision;
  3 archive entries; the approved `SKILL.md` marker and `notes.txt` bytes were
  present and the profile canary absent.

The final candidate assembly (M7 `bf96b3f`, M4 `67dd952`, M5 `6a80e4c`,
M6 `cfd7a88`) is 77 files, 269,531 bytes, SHA-256
`b86cd4c5d2f18e79a9d0468bc043caabd0920c6c161ffe77e11199eb46e24bcc`; the
native path/mode/hash are identical (the M7 delta is refusal projection only).

Limits: this is a focused two-device capture/seed proof, not full product
acceptance (F2/P2/P21 and full merged acceptance remain M8). The disposable run
root was removed; no user DSH/DAV/profile was read or written.

### 19.5 Apply refusals stay auditable without paths or values

M8's B first adoption returned `blocked/projection-incomplete` after the apply
projection dropped M6's `refusals`, leaving no reason codes. `projectResult`
now carries a bounded (20) `refusals` array with only a known `area`, a
shape-validated `reason` code, and shape-validated logical `key`/`name` plus a
known `category`; `path`, `value` and any other member are dropped, malformed
identifiers (any absolute/`..`/backslash shape, unknown area, invalid code) are
dropped, and strings are secret-redacted. The page's apply notice appends the refusal codes
(`area:reason`), so the owner sees why the plan was blocked without physical
paths or values. Regression: a blocked apply preserves safe identifiers, drops
path/value, and the client notice shows the codes only. Suite **107/107**.


## 20. Reviewer-b round: adoption, restore receipt, recovery, scheduling and DTO fixes

Exact review commit `4682289`; fixes below are verified through the actual
owner projection wrapper joined to a real `DshSyncService` and the native page
controller (`test/plugin/contract-ui.test.mjs`), not a handcrafted client fixture.

1. **Existing-server adoption and category rejoin.** `projectPreview` now
   preserves `confirmation.firstPullConfirmationRequired` (and the typed
   `requiredInput`). The client accepts either `firstPullConfirmationRequired`
   or `requiredInput:'confirmFirstPull'` as the explicit first-pull requirement,
   labels the switch `Adopt the server snapshot` (distinct from `seed`), and
   sends `confirmFirstPull:true, seed:false`. Tests cover first
   `first-join-server-authority` and `category-rejoin` through projection → page
   render → apply.
2. **Restore undo receipt.** A successful restore stores the coordinator's
   `restoreRevision` (local receipt) alongside the server-visible `revision`;
   `restoreUndo` prefers an explicit receipt, then the coordinator status
   `restoreRevision`, then the retained local receipt. It never sends the server
   head revision. A blocked/noop restore no longer overwrites the last
   successful receipt; the UI's undo-restore action and availability use the
   local receipt. A real-shaped test asserts server revision and local receipt
   differ and that the undo call carries only the latter.
3. **Owner recovery.** New Remote endpoint `recover` (owner-gated, no input). It
   refuses to call M6 when status shows no pending/unknown transaction, calls
   `coordinator.recover()` only on explicit owner action, then refreshes
   `status`, persists the authoritative `undoRevision`/`restoreRevision`, and
   records the outcome. The page exposes `Recover the unfinished sync` only
   while the transaction is pending/unknown/restart-required, with a hint that
   M6 verifies server/local state and never uploads twice.
4. **One authoritative settings state for automatic effects.** `pollScheduled`
   is serialized with `updateSettings`/`follow` through one promise queue. Before
   `automaticTick` it calls M6 `updateSettings(coordinatorSettingsOf(latest
   local settings))`; if that rebind fails (for example a missing passphrase)
   the tick is blocked (`settings-reconcile-failed`) and no automatic write runs.
   The M6 settings mirror callback now maps `intervalMinutes` and the canonical
   categories array back to M7's `autoIntervalMinutes`/booleans. Tests cover a
   credential outage then recovery, concurrent settings edit + tick ordering,
   and a restart that reconciles persisted settings before its first tick.
5. **Device direction.** The page uses `sync.version.lowerDevice` and authenticated
   rows: `local` lower → upgrade this device; `remote` lower → name the peer; unknown
   direction → a separate version-identity message. It never names a newer peer
   as the device to upgrade. Tests cover both directions and the unknown case.
6. **Normal success with `transaction:null`.** `recordOutcome` omits optional
   null fields and the settings normalizer drops a null transaction instead of
   rejecting it, so an ordinary applied result persists and survives reload/
   restart.
7. **Request-local secret isolation.** `run` captures stored + submitted secret
   values once per call and uses that same list on both the result and exception
   paths; the shared `operationSecrets` array is gone. A concurrent test keeps
   a failing credential write's draft redacted while another owner call
   completes.
8. **Signature evidence correction.** See the corrected §19.4 per-slice result:
   arm64 signed and run-verified; x86_64 unsigned and runtime-unverified. Strict
   fat-file signature verification legitimately fails.

Diagnostic-only additions on top of the reviewed tip: `projectResult` now forwards
bounded `desktopOutcome` (known status/code/reason, transaction tri-state,
changed counts, nested `request` counts, no roots/paths/values) and normalizes
those counts into `requestSummary`. These pins (`40e54f2`, `72e9bd4`) are
diagnostic for M8 and do not claim M6 `c0af466` acceptance.

Both deliverables at fix tip `906e94c`:

- Dependency-free M7 package (`npm pack --ignore-scripts`): **16 files,
  44,489 bytes**, SHA-256
  `dd3170662dce1f2d04f0730df924d6467273d987954f17d90bcd0f066ee962c0`;
  it intentionally ships no `src/sync`/`src/snapshot`/`src/desktop` modules.
- Full diagnostic assembly with M4's current helper pin (`c77029b` adds the
  bounded `list` operation; M7 `fa788cf`, M5 `6a80e4c`, M6 `c0af466`, M10
  `f727960`, plan `ff10882`): **77 files, 277,768 bytes**, SHA-256
  `a12650e8d68eec0ea25f72e863937a70c848cedb9f3c408d638652a4040be85f`.
  `src/snapshot/native/anchor-read` is `-rwxr-xr-x`, 69,496 bytes, sha
  `365eee9f…da`; source `926c92dd…ec`; both slices minos 12.0; arm64 signed,
  x86_64 unsigned (see the per-slice result above).
- Isolated rc.5 install of that tarball: bundle present and active; installed
  helper mode `755`, `verify-native.sh` OK; a real bounded read returned exact
  bytes/mode and a real bounded `list` returned `nested`/`x.txt`; owner status
  reported rc.5 and an available coordinator. The previous `017b8b56` helper
  proof is superseded; M4 owns listing semantics and the prior read behavior is
  unchanged.

Exact suite **119/119**. M4/M5/M6 remain unmerged at this diagnostic pin; M8
owns the merged two-desktop acceptance, including the native page adoption and
restore-undo paths.

## 21. Reviewer-c round: settings port, adoption, receipts, scheduling, device identity

Exact reviewed tip `e5c957a`; fixes verified at `5714280` (docs after it). RED came
from reviewer-c's exact-source analysis and the checked-in contract fixtures;
GREEN is the native controller → real owner projection → M6-shaped coordinator
suite plus an actual mount-settings port test.

1. **Mounted settings callback (P1).** `index.mjs` called
   `localSettingsPatchFromCoordinator` without importing it, so every M6 Follow
   mirror callback threw and every automatic tick recorded
   `settings-reconcile-failed`. The mapper is imported, the mount now uses one
   exported `createSettingsPort(settings)`, and `mount-settings.test.mjs` feeds
   the exact M6 Follow patch (`mode/follow/intervalMinutes/categories`) through
   that port, persists it, blocks a tick during a credential outage, then runs a
   healthy tick after credentials return. An unchanged healthy tick does not
   reconfigure M6; a changed connection binding does.
2. **Confirmable noop adoption and two-step rejoin (P1).** Apply now allows
   `plan.status:'noop'` only when the projected confirmation requires
   `confirmFirstPull`; the empty follow-wait remains non-actionable. When M6
   returns a resolved plan/confirmation after conflict choices, the client
   publishes that plan/observation/confirmation, retains the chosen set, and the
   second explicit confirmation sends the same choices plus
   `confirmFirstPull:true`. Owner-action projection now keeps
   `plan`/`observation`/`localOnly` and `firstPullConfirmationRequired`/
   `requiredInput`.
3. **Recovery identity stays coordinator-owned.** M6 reads its durable WAL plus
   M5's read-only journal status and passes the exact `expectedTransaction` to
   M5 under the recovery lock; M7 exposes no raw journal IDs/digests and sends
   no owner-supplied identity. The owner's explicit no-input recover preserves
   M6's `unverified`/`mismatch` results unchanged and only clears receipts from
   authoritative status. Optional `runningHost` forwarding is M6-owned and
   remains pending its final input contract.

4. **Consecutive restore receipts (P1).** A successful restore refreshes
   authoritative status and atomically updates `sync.restoreRevision` and
   `lastRestore`; two consecutive restores with different receipts send the
   newest local receipt to restore-undo, never the previous status or server
   revision.
5. **Recovery receipts and outcomes (P2).** On verified recovery, authoritative
   `null` `undoRevision`/`restoreRevision` clear the cached receipts
   (`Object.hasOwn` distinguishes them from degraded/omitted status), consumed
   fallbacks no longer enable undo/restore-undo, `changed:null` no longer
   discards the result summary, and pending/unknown repair refreshes status so
   recovery is immediately available.
6. **Foreground preview vs timer (P2).** Reconciliation now runs only when the
   settings/binding signature changes (settings values plus a credential/
   connection epoch), so an unchanged healthy tick never calls M6
   `updateSettings` and cannot clear a foreground preview through that path.
   M6 confirmed that it snapshots the foreground observation before its internal
   tick and restores it when the tick pauses/noops/conflicts or requires
   confirmation; only an actual apply consumes it. M6's exact pin is pending
   (c0af466 stays frozen for M8), so merged observation-lifecycle acceptance
   remains open until that pin. M7 does not auto-apply after a stale notice.
7. **Device guidance (P2).** The page requires a trusted row matching
   `version.remote` and positive `comparison` before naming a lower peer;
   equal-precedence identity differences, unknown ordering and untrusted peers
   show the identity-difference message, never a peer upgrade instruction.
8. **Committed diagnostic (P2).** `desktopOutcome.status:'committed'` is
   accepted; the fixture now uses M6's actual `applied|committed` branch shape
   with `changed`, nested `request` counts, safe `refusals`, and no
   roots/paths/values; nested counts still normalize into `requestSummary`.

Deliverables at `5714280`:
- Dependency-free M7 pack: **16 files, 45,384 bytes**, SHA-256
  `3ebbfe4829f0a96236b8d3103a04935244799fc6878128a2d2c101c25ce08056`.
- Full diagnostic assembly (M7 `5714280`, M4 `b578fa6`, M5 `880f589`, M6
  `c0af466`, M10 `f727960`, plan `ff10882`): **77 files, 283,408 bytes**,
  SHA-256 `36ac5876d2c40f7865510bb8eb0b053e3f4e1df02734d4159e3bddc294e2fdb4`.
  `anchor-read` 69,448 bytes, mode 0755, sha `02614ea6…55`, source
  `0b0d08b1…13`, both slices minos 12.0, arm64 signed/x86_64 unsigned.
- Isolated rc.5 install of that tarball: bundle active (`include:dshsync`),
  helper 755, `verify-native.sh` OK, bounded read exact bytes/mode, bounded
  `list` returned `nested`/`x.txt`, owner status rc.5 with coordinator available.
- Exact suite **127/127**. M4/M5/M6 remain unmerged; M8 owns merged product
  acceptance.

## 22. Reviewer-d round: original apply revision, full settings mirror, undo split

Reviewed exact tip `68c8f8e`; fixes at `87e842e`, `5487b43` (M6 runningHost),
docs after. RED came from reviewer-d's exact M6 source comparison and the
checked-in contract fixtures; GREEN is the native controller → real owner
projection → M6-shaped coordinator tests plus mount-port/scheduler fixtures.

1. **Second rejoin confirmation uses the coordinator's original revision (P1).**
   After conflict choices, M6 returns the recomputed resolved plan plus the
   original `observation.planRevision` and keeps its `lastPreview` there. The
   page displays the resolved plan but binds consent to the observation, and the
   second click now sends `observation.planRevision` (not the resolved plan
   revision) with the retained exact choices and `confirmFirstPull:true`. The
   fixture coordinator rejects any other revision as `revision-mismatch`, so the
   test proves the real M6 request gate rather than accepting any revision.
2. **Full settings mirror before automatic effects (P1).** A fresh mount starts
   unreconciled even with credentials already restored; the first enabled tick
   must call M6 `updateSettings` with full current mode/canonical categories/
   interval before `automaticTick`. A successful Follow (partial follow+interval
   patch) never signs full reconciliation, so a later tick still performs the
   complete mirror. M6 mirror callbacks persist through the actual
   `createSettingsPort`. Restart tests use an independent fresh coordinator call
   log, proving `updateSettings(full)` then `automaticTick` after restart.
3. **Ordinary undo vs restore undo stay independent (P2).** A successful restore
   no longer overwrites the ordinary `undoRevision` (M6 aliases its
   `undoRevision` to the restore receipt); `lastRestore.restoreRevision` and
   `sync.restoreRevision` carry the restore receipt. Ordinary Undo/Undo Restore
   requests and button availability merge the authoritative top-level receipt,
   `sync.undoRevision`/`restoreRevision` and availability without cross-vetoing:
   a first Apply exposes its new receipt immediately even when the old status
   said `undoAvailable:false`, and restore does not make Undo send a restore
   receipt. Recovery's authoritative null receipts still clear both.

4. **Trusted runningHost recovery (new M6 pin).** M6 `2fc6ce9` accepts
   `recover({runningHost:{bootId,inventory}})`. `index.mjs` now provides a
   trusted provider from the mounted M5 host adapter (`hostBootId()` plus
   `readInventory()`), and `service.recover` forwards it only when status marks
   `restartRequired:true`; it sends no `expectedTransaction`/journal identity.
   Non-restart recovery calls `recover()` with no input, and a provider failure
   omits `runningHost`. M6 remains the owner of the WAL↔M5 identity proof and
   reports unverified/mismatch without effect. `c0af466` stays frozen for M8.
   M6's next pin `7672aa1` preserves the foreground owner preview for
   blocked/conflict/stale/confirmation and settled no-op ticks whose head is
   unchanged, while a tick that writes/consumes makes a later apply stale; two
   deterministic foreground→tick→apply tests cover conflict and settled noop.
   M6 still holds completion until M5 separates semantic vs control recovery
   digests.

Deliverables at `5487b43`:
- Dependency-free M7 pack: **16 files, 45,633 bytes**, SHA-256
  `1b103bbf3e33ab91af1cc8bd41909403b26006396dbba3c4c2f33e3073d19515`.
- Full diagnostic assembly (M7 `5487b43`, M4 `a8d8aa1`, M5 `880f589`, M6
  `c0af466`, M10 `f727960`, plan `ff10882`): **77 files, 284,088 bytes**,
  SHA-256 `abb91e6cfd7018c02f7043b6c1605688106b3fa6d786619a741457f4bf4d0f5d`.
  M4's `a8d8aa1` is capture-only; `anchor-read` remains 69,448 bytes, 0755,
  sha `6d67bc32…a5`, source `85b5285d…21`, both slices minos 12.0, arm64
  signed/x86_64 unsigned.
- Isolated rc.5 install at the identical `6f64752` artifact: bundle active
  (`include:dshsync`), helper 755, `verify-native.sh` OK, bounded read exact
  bytes/mode, bounded `list` `nested`/`x.txt`, owner status rc.5 + coordinator
  available. The artifact hash is unchanged at `a8d8aa1`.
- Exact suite **132/132**. M4/M5/M6 remain unmerged; M8 owns merged product
  acceptance and the M6 automaticTick preservation pin.

## 23. Reviewer-e round: preview preservation, full-mirror signing, authoritative receipts

Reviewed exact tip `3611b45`; fixes at `d940958` (docs after). RED came from
reviewer-e's actual-M6-facade reproduction and synthetic owner/controller
fixtures; GREEN is the service/controller suite plus mount/scheduler tests.

1. **Open preview never disables scheduling; it is reported stale only for
   meaningful changes (P2).** A fresh mount still starts unreconciled, so every
   enabled tick performs the required full mirror before any automatic effect;
   an open preview no longer causes an indefinite skip. After the mirror, if
   the mirrored signature differs from the signature captured at preview time,
   the cached preview is invalidated; a truly nonmutating tick (noop/blocked/
   conflict/confirmation with unchanged head) preserves it, while an
   applied/pending/unknown tick or a head change invalidates it. An outdated
   Apply then returns `DSHSYNC_RECONNECT_REQUIRED` instead of applying a stale
   observation. A successful full settings RPC signs the mirror so the next
   tick does not repeat it; partial Follow never signs full reconciliation;
   credential-outage ticks remain blocked. Dependency: M6's
   unchanged-effective-settings `configure` path (`7672aa1` and its next pin)
   must preserve the observation for the no-op case; with the frozen `c0af466`
   facade an actual `configure` can still clear it, which remains an
   unverified M6 dependency until that pin is merged.
2. **Authoritative receipt reconciliation (P2).** `status` merges the active
   binding: explicit `undoAvailable:false`/`undoRevision:null` clears the cached
   ordinary receipt, explicit `restoreAvailable:false`/`restoreRevision:null`
   clears the refresh-restore cache, while a degraded/omitted status leaves the
   cache distinct. A changed connection binding (connect, changed WebDAV
   binding, forget) clears both caches and the preview epoch. Optimistic first
   Apply still shows its new receipt immediately, restore keeps the ordinary
   receipt independent, and restore-undo/undo use the merged authoritative
   values.
3. **Trusted runningHost pid.** M5 R7 requires an alive Host pid; the mount
   provider now sends `{pid: process.pid, bootId, inventory}` only on the
   internal restart-pending recovery path, never through owner input or public
   output. The service validates a positive pid before forwarding; a non-
   restart recovery still calls `recover()` with no input. M6 `2fc6ce9` owns
   inventory validation and the journal proof; renderer never supplies raw IDs.

Deliverables at final behavior tip `4fd5fa2`:
- Dependency-free M7 pack: **16 files, 46,447 bytes**, SHA-256
  `7a67ec2be0f7a59a6c0aff648563a58e85394812f513a150c7e6021fdcf517ba`.
- Full diagnostic assembly (M7 `4fd5fa2`, M4 `a8d8aa1`, M5 `2284bfc`, M6
  `c0af466`, M10 `f727960`, plan `ff10882`): **77 files, 286,855 bytes**,
  SHA-256 `202d2d716f8dcd790fab45c21c4a1bb59b38f53571a22f4ac66b94f4861979db`.
  `anchor-read` unchanged: 0755, 69,448 bytes, sha `6d67bc32…a5`, source
  `85b5285d…21`, both slices minos 12.0, arm64 signed/x86_64 unsigned.
- The isolated rc.5 install/read/list proof at the identical helper artifact
  (`6f64752`/`a8d8aa1`) carries over; M5 R7 and M7 changes are not in the
  native artifact.
- Exact suite **141/141**. M4/M5/M6 remain unmerged; M8 owns merged product
  acceptance, the M6 `7672aa1` merged pin, and Intel runtime.

## 24. Actual M6 facade proof: restart-fresh preview, mirror, ticks and incoming follow

Pins: M7 `4fd5fa2` (docs `ebe1ab8`+), M6 `83341ab`, M4 merged `33d717e`,
M5 `2284bfc`, M10 `f727960`, plan `ff10882`.

A disposable ordinary fixture (no user data) built the real M6 facade with
`test/sync/helpers/world.mjs`: loopback DAV, paired peer registries, fake
Desktops, injected plan/store/peers/snapshots/documents/desktop/state ports, and
M7's actual `createSettingsPort` with **nondefault interval 15** and canonical
M7 category order `plugin,instruction,skill`. A restart-fresh `DshSyncService`
(no reconciliation proof) then drove the native owner path:

- Explicit owner preview: `ready`, `first-join-server-authority`,
  `firstPullConfirmationRequired:true`.
- First full mirror through M6 `updateSettings` (plan-relevant comparison,
  category order irrelevant, interval scheduling-only) preserved the preview;
  two `automaticTick` calls both returned `blocked/confirmation-required`.
- The **original** preview Apply with `confirmFirstPull:true` succeeded
  (`applied`); status returned the same authoritative `undoRevision` in the
  top-level and `sync` receipt with `undoAvailable:true`.
- Then device A published a new instruction value and synced (`applied`).
  A fresh B explicit preview was `ready`; one `automaticTick` applied the
  incoming follow revision. Independent checks: B's local setting became
  `green` and the upstream head revision was unchanged by B's pull.
- An Apply of the older explicit preview returned
  `DSHSYNC_RECONNECT_REQUIRED`, proving the outdated manual plan cannot ride the
  newer automatic result.

This closes reviewer-e's configure→tick→owner-Apply gap on the actual facade
(previous M6 `2ef768a` failed because its effective comparison saw category
order; `83341ab` fixes it). M7's no-indefinite-pause scheduling remains: every
tick runs and mirrors, nonmutating ticks keep the preview, writes/settings
invalidate it.

Deliverables at `4fd5fa2`:
- Dependency-free M7 pack: **16 files, 46,447 bytes**, SHA-256
  `7a67ec2be0f7a59a6c0aff648563a58e85394812f513a150c7e6021fdcf517ba`.
- Full diagnostic assembly (M7 `4fd5fa2`, M4 `33d717e`, M5 `2284bfc`, M6
  `83341ab`, M10 `f727960`, plan `ff10882`): **77 files, 289,138 bytes**,
  SHA-256 `a3a9923a2121f5db8b0f374a44c8320bd536a240458554e2161e516f5b0b3025`.
  `anchor-read` unchanged: 0755, 69,448 bytes, sha `6d67bc32…a5`, source
  `85b5285d…21`, both slices minos 12.0, arm64 signed/x86_64 unsigned.
- Exact suite **141/141**. M5 exact journal/restart-activation proof, final M8
  merged package and Intel runtime remain open.

## 25. Reviewer-f round: page preview validity and current-binding action receipts

Reviewed exact tip `f3663c4`; fixes at `c2ff3b2` (docs after). RED is the
ordinary controller/refresh case; GREEN is the scoped controller suite plus an
actual M6 `83341ab` facade + M7 controller proof on an ordinary loopback world.

1. **Automatic invalidation is surfaced and clears the page (P2).** Service
   status now carries a safe `preview` state (`invalidated`, `valid`,
   `planRevision`, `headGeneration`), projected by redaction. `refreshStatus`
  /`load` consume it: when an automatic writing/head-changing tick invalidated
   the cached preview, the page clears the preview, conflict choices, seed and
   consent and renders Apply disabled; Restore likewise has no observation.
   Preview can then request a fresh unbound observation (no
   `planRevision`/`expectedHeadGeneration`). A stale/reconnect Apply error
   (`DSHSYNC_RECONNECT_REQUIRED` or `stale-preview`) clears the same state and
   refreshes before any M6 apply. A HEAD-identical automatic pull (same
   generation) is covered because invalidation is driven by the tick result,
   not only head comparison.
2. **Only current-binding receipts are actionable (P2).** Status reconciles the
   active binding: explicit undo/restore false/null clears caches,
   `connection-changed` clears old-binding caches, degraded/omitted status stays
   distinguishable. Binding edits (changed WebDAV base/user/vault) and successful
   pairing immediately clear ordinary undo, restore undo and preview on the open
   page before a separate Refresh; `forgetConnection` likewise. Historical
   `lastResult.undoRevision` can no longer supply an action handle; ordinary
   Undo/Undo Restore render and request from the current top-level/sync receipt
   only. Optimistic first-Apply receipt and the independent restore receipt
   remain.

Actual M6 `83341ab` facade + M7 controller proof (ordinary synthetic world,
M6 `test/sync/helpers/world.mjs`, loopback DAV, nondefault interval 15, no user
data):
- Explicit preview `ready` first-pull; two automatic ticks blocked
  confirmation; original Apply `confirmFirstPull` applied with receipt
  `sha256:63d7…96d7`.
- Successful pairing through the native controller immediately cleared ordinary
  undo (`null`), `sync.undoAvailable:false`, restore receipt `null` and preview
  `null` before any refresh.
- Device A published a new instruction; B's fresh preview + one automatic tick
  applied it. Refresh then cleared the page preview, Apply became disabled,
  local value became `green`, upstream head stayed identical (zero upstream
  mutation). The outdated explicit plan could not apply.
- A subsequent Preview sent no `planRevision`/`expectedHeadGeneration`
  (unbound fresh observation).

Deliverables at `c2ff3b2`:
- Dependency-free M7 pack: **16 files, 47,113 bytes**, SHA-256
  `f9be8ad2ff8c55ae32db593436490faeec685435814ced45f544715a363bc380`.
- Full diagnostic assembly at the proof pin (M7 `c2ff3b2`, M4 merged `33d717e`,
  M5 `2284bfc`, M6 `83341ab`, M10 `f727960`, plan `ff10882`): **77 files,
  289,843 bytes**, SHA-256
  `194e58b1d1dfe6b75422e1594a9ee7f2af318d89f097506ff7e9ac3323c23c5e`.
- Evidence correction (reviewer-g): `069775a` is an **M6 branch pin**, absent
  from Main `33d717e`; it is not a merged pin. Its delta adds
  `expectedAfterSnapshotDigest` to ordinary desktop apply and
  `rollbackAfterQuit` to recovery dispatch. Preview/configure/ticks/facade
  recover behavior is unchanged from `83341ab`, so the M7 facade proof stands.
  The `069775a` archive is a reproducible **diagnostic only**; real Desktop
  writer/journal behavior remains a separate proof.
  Helper unchanged 0755/69,448/sha `6d67bc32…a5`, both slices minos 12.0, arm64
  signed/x86_64 unsigned. Exact suite **145/145**.
- M5 restart journal proof, final M8 merged package and Intel runtime remain
  open.


## 26. Reviewer-g round: explicit preview invalidity, stale Restore, pair receipts

Reviewed exact tip `3bfdbb5`; fixes at `7dd3c23` (docs after). RED is the
ordinary controller refresh/pair case; GREEN is the scoped controller suite plus
an actual M6 `83341ab` facade + M7 controller proof on ordinary loopback.

1. **Explicit authoritative `preview.valid:false` disarms the page (P2).**
   Refresh/load now clear the current page preview, choices and consent whenever
   the status carries an object with an own `valid` boolean equal to `false` —
   covering M6/M7 observation loss after Follow, successful Restore, or any
   consumption — in addition to the existing `invalidated:true` and
   revision-mismatch rules. An absent/degraded `preview` field is distinct and
   does not clear the page. A stale Restore (`stale-preview`) clears the stale
   page state and refresh; the retry Preview carries no old
   `planRevision`/`expectedHeadGeneration`.
2. **Pair/reconnect reconcile authoritative receipts (P2).** Service
   `connect` compares the pre/post vault identity: a changed binding clears
   both caches immediately (existing behavior); a same-binding pair only
   invalidates the old preview and leaves the still-valid M6 receipts intact.
   The native controller invalidates the old preview, then performs its own
   automatic status refresh, so same-binding ordinary undo and restore-undo are
   enabled again without a user Refresh, while a changed binding stays cleared.
   Historical `lastResult` still never supplies an action handle. An ordinary
   first Apply and the independent restore receipt remain.
3. **Actual M6 `83341ab` facade + controller proof** (ordinary synthetic world,
   loopback DAV, no user data): turning Follow off after a ready preview left
   `preview:null` and Apply disabled on refresh; an ordinary Apply produced undo
   receipt `sha256:63d7…96d7`; after a local change a Restore applied and
   consumed the preview (`preview:null`, restore receipt
   `sha256:e7ff…5244`, ordinary undo unchanged); a same-binding Pair then
   restored both buttons via its automatic refresh (`undoDisabled:false`,
   `restoreUndoDisabled:false`) while a changed-vault Pair clears (scoped test).
4. R8 trusted `runningHostProvider` is an **internal function**
   `async () => ({pid, bootId, profileDir, inventory})`, kept inside the
   M7 Host/mount adapter; `profileDir` must be the mounted absolute profile
   directory and inventory carries `dshVersion`. M7 resolves it only on the
   internal restart-pending recover path and never exposes it in owner DTOs,
   renderer inputs or serialized output. M5 review-i deferred trusted provider
   to R9; M6 (`d9aca14`) still forwards the resolved fields but labels restart
   activation unverified. No genuine restart/Intel claim is made.

Deliverables at `7dd3c23`:
- Dependency-free M7 pack: **16 files, 47,253 bytes**, SHA-256
  `5cdb6fe9656ce97aff5b0f8a7c68811e6a39a6001ef107ece0dfff93d6c6b772`.
- Proof-pin full assembly (M7 `7dd3c23`, M4 `33d717e`, M5 `2284bfc`, M6
  `83341ab`, M10 `f727960`, plan `ff10882`): **77 files, 289,981 bytes**,
  SHA-256 `642787c7c68453752a1620600d3ab09801d640549416f737f394dce50eb38165`.
- Branch-diagnostic assembly (same M7/M4/M5/M10/plan, M6 branch `069775a`):
  **77 files, 290,000 bytes**, SHA-256
  `d0feeab8066e3efcacb202583adf3583aba4c41468a2d94ef37787d2417fca08`.
  Helper unchanged 0755/69,448/sha `6d67bc32…a5`, both slices minos 12.0,
  arm64 signed/x86_64 unsigned. Exact suite **148/148**.
- M5 restart journal activation, final M8 merged package and Intel runtime remain
  open.


## 27. Reviewer-h round: immediate action disarm, Restore consumption, authoritative Undo

Reviewed exact tip `1598fe5`; fixes at `c6347d8` (docs after). RED is the
ordinary controller action interval; GREEN is the scoped controller/service
suite plus the actual M6 `83341ab` facade + native controller proof.

1. **Follow action disarms immediately (P2).** Service Follow marks the
   observation consumed through the same invalidation helper; the native
   controller clears preview/choices/consent in the Follow action itself, with
   no separate Refresh. The actual facade/controller proof turned Follow off
   after a ready preview and observed, immediately: `preview:null`, Apply
   disabled, Restore disabled; the next Preview sent neither `planRevision` nor
   `expectedHeadGeneration`.
2. **Restore consumption and stale paths (P2).** M7 marks the observation
   consumed for Restore `restored` **and** `noop` (M6 consumes lastPreview when a
   valid Restore finds identical contents). The controller clears preview and
   consent on a returned stale result and on a thrown ordinary
   `dshsync/stale-preview`/reconnect error, refreshes, and a subsequent Preview
   is unbound. Actual facade/controller proof of identical-content Restore
   returned `noop`: page preview `null`, Restore disabled, retry Preview sent no
   old preconditions.
3. **Owner Undo without a revision (P2).** Service Undo resolves an omitted
   revision only from the current binding's authoritative `undoRevision`; it
   never uses `lastResult.undoRevision` and fails `DSHSYNC_UNDO_UNAVAILABLE`
   before any coordinator call. The historical result remains display data.
   Regression asserts zero coordinator calls and retained display history.
4. **One source of truth for consuming actions.** `markObservationConsumed`
   now covers Follow, settings save, WebDAV connection save (same/changed),
   Apply success/noop, Restore restored/noop, Undo, Restore-undo, Repair
   (repaired/pending/unknown) and verified Recovery; changed binding still uses
   the explicit cache-clearing path. Status exposes `preview.valid:false`
   (explicit invalid/consumed) while an omitted/degraded `preview` object stays
   distinct; controller clears on explicit false and on its own action paths.
   Independent ordinary/restore receipts and stale-refusal safety remain.

Deliverables at `c6347d8`:
- Dependency-free M7 pack: **16 files, 47,448 bytes**, SHA-256
  `04d97676e7c1e7599c0c8376ea484bba7f62fee90bf3968d75584596a434ab5a`.
- Proof-pin full (M7 `c6347d8`, M4 `33d717e`, M5 `2284bfc`, M6 `83341ab`,
  M10 `f727960`, plan `ff10882`): **77 files, 290,172 bytes**, SHA-256
  `ce62fb472cc4046bff092c6fb0af90d4f27c99a0ad02374c3463871800fadf38`.
- M6 branch `069775a` diagnostic: **77 files, 290,192 bytes**, SHA-256
  `c6eb8f721b5625661458e11f8c73476d34ef6a5d8fa865f74373d672f54675a1`.
  Helper unchanged 0755/69,448/sha `6d67bc32…a5`, both slices minos 12.0,
  arm64 signed/x86_64 unsigned. Exact suite **152/152**.
- M5 R9 trusted-provider/restart activation, final M8 merged package and Intel
  runtime remain open.

## 28. Reviewer-i round: one owner-observation lifetime across actions

Reviewed exact tip `af6eda7`; fixes at `d781ed5` (docs after). Reviewer-i is
correct that the previous EVIDENCE repair inventory claim was aspirational: at
`af6eda7` `repairRemote` returned directly without marking consumption. The
single lifetime rule is now actually implemented and tested.

1. **Host status no longer advertises consumed observations (P2).** The
   observation is marked consumed for Apply `applied/noop/pending/unknown/
   stale-preview/failed`, Restore `restored/noop/stale-preview/pending/unknown/
   blocked/failed`, Repair `repaired/pending/unknown/stale-preview/blocked/
   failed`, and passphrase save/forget. A returned `blocked/confirmation-required`
   rejoin result keeps its observation (the client publishes the resolved plan
   for explicit confirmation). `status.preview.valid:false` is the single
   explicit consumed/rejected signal; an omitted/degraded `preview` object
   remains distinct and does not clear. Pending/unknown Apply preserves its
   recovery transaction and the Recover control.
2. **Unconfirmed Pair (P2).** The controller now clears the preview/consent and
   performs its status reconciliation even when the returned Pair is
   unconfirmed, while preserving the failure notice; successful same-binding
   Pair still reconciles both independent receipts.
3. **Passphrase save/forget (P2).** Service marks the observation consumed and
   the controller clears preview/consent immediately, so the old plan and
   explicit consent are not actionable while credentials change; current
   binding undo/restore receipts remain independent and degraded status
   omissions remain distinct.

Actual M6 `83341ab` facade + controller proofs (ordinary loopback/synthetic):
- Pending Apply (`restart-pending` desktop writer): after Apply+Refresh the page
  preview is `null`, Apply disabled, Recover enabled, transaction `pending`, and
  Host status `preview.valid:false` — recovery transaction preserved.
- Unconfirmed Pair (unknown peer): page preview `null`, `sync.paired:false`,
  failure notice preserved ("Device pairing was not confirmed"), Host status
  `preview.valid:false`.
Repair/stale-Restore/passphrase ordinary branches are covered by the
controller/service suite with M6-shaped results; reviewer-i's real M6 scenarios
reproduced them, and M7 now uses the same mark/refresh path.

Deliverables at `d781ed5`:
- Dependency-free M7 pack: **16 files, 47,530 bytes**, SHA-256
  `987e70c37e4425e946b99d40b5f923d371f1e3e9b391f9875fb660b42dc61447`.
- Proof-pin full (M7 `d781ed5`, M4 `33d717e`, M5 `2284bfc`, M6 `83341ab`,
  M10 `f727960`, plan `ff10882`): **77 files, 290,266 bytes**, SHA-256
  `f16fc760ed50733190d40ddd6432d31a481952e487d63413d233b4ae576e00f3`.
- M6 branch `069775a` diagnostic: **77 files, 290,287 bytes**, SHA-256
  `bc66437c253d650f2e1091bd4f287089dba977e75be9a0f213228096c3917eba`.
  Helper unchanged 0755/69,448/sha `6d67bc32…a5`, both slices minos 12.0,
  arm64 signed/x86_64 unsigned. Exact suite **156/156**.
- M5 R9 trusted provider/restart activation, final M8 merged package and Intel
  runtime remain open.

## 29. Magpie parameters: private-LAN HTTP and connection UI

Motivation: user supplied Magpie settings screenshots (`http://192.168.x.x:8080/`,
saved password/passphrase, categories, intervals, backup options). No screenshot
server or credential was contacted; all fixtures are synthetic.

RED: `test/plugin/http-lan.test.mjs` failed before the new module/settings path
existed (missing `insecure-http.mjs`, no settings key, service accepted/stored
the HTTP endpoint). GREEN: 6/6 HTTP tests plus the client page assertions; full
suite **163/163**.

Implemented:
- `src/plugin/insecure-http.mjs`: canonical private-LAN IPv4 endpoint policy.
  Accepts only `http://` private IPv4 (10/8, 172.16/12, 192.168/16) with a valid
  port and safe subfolder; refuses public IPv4, hostnames, credentials/query/
  fragment, encoded path characters, HTTPS for approval, loopback (transport
  already allows it without approval), and more than 8 endpoints.
- Device-local `allowPlainHttpEndpoints` (default `[]`, legacy records off).
  Exact endpoint keys; approvals never cover another address/port/subfolder.
- `saveWebDav` classifies the endpoint before storing: unapproved private HTTP
  fails `DSHSYNC_INSECURE_HTTP_NOT_ALLOWED`, public HTTP fails
  `DSHSYNC_PUBLIC_HTTP_FORBIDDEN`, HTTPS/loopback unchanged. The secret record
  carries `allowInsecureHttp:true` only for the exact approved endpoint; legacy
  absent = false; `readWebDav` exposes the boolean and never logs values.
  Changing base URL/user still requires a new password (`CONNECTION_REENTRY`).
- Index mount passes a recomputed `allowInsecureHttp` to M6 from the current
  settings approval list; M6 already forwards it to M2
  (`allowInsecureHttp` transport option), so **no M6/M2 code change is required**
  for initial permission. Caveat for later integration: M6's engine signature
  does not include this boolean, so revoking permission on a live engine may
  need a re-connect/engine rebuild; M7 therefore refuses to revoke the endpoint
  currently in use until the connection is removed. Suggest M6 include it in
  its engine signature if in-place revocation must be live.
- Native connection UI shows explicit “Allow this LAN plain-HTTP endpoint”
  per endpoint, an allowed-endpoints list with removal (disabled for the in-use
  endpoint), dedicated DSHSYNC directory help (`<base>/dshsync/v1/<id>/`, not
  Magpie's `magpie` folder), and saved password/passphrase state with masked
  placeholders and no values.
- UI/secret projections only include booleans/metadata; `status` and
  `describe` never carry password/passphrase values or raw Host facts.

Supported vs not implemented (relative to the screenshots):
- Supported now: WebDAV address/username/password/passphrase, explicit private
  LAN HTTP approval, dedicated DSHSYNC namespace, mode, auto-sync
  Off/3/15/30/60 min, categories plugin/instruction/skill, preview/apply,
  undo/restore/repair/recovery.
- Not supported by the current snapshot schema/privacy: syncing provider API
  keys/login, model selections, MCP/Hooks/subagents/Claude-plugin trees, Magpie
  memories; those are excluded by the user-global privacy boundary and would
  need an explicit schema mission, not guessed raw profile/category syncing.
- Backup controls from image 1 are planned only, pending M11 rework: auto
  Off/1h/6h/1d/1w, retention 3/7/14/30, chosen local folder, version list,
  backup now, encrypted export/import with validation-preview + explicit
  confirmation and existing Desktop transaction; bounded renderer summary only,
  no raw snapshot, no apply path in M11.

M11 review-a heads-up (not a dependency; no M7 backup code yet): the final
backup service will require the trusted Desktop `dshVersion` in addition to a
user-chosen absolute directory and its own passphrase; the only writer is
`captureAndBackup(captureOptions)` (no caller-provided snapshot/capture callback;
`os/profile/policy/dshVersion/source/snapshot` capture options are rejected),
and scheduled runs capture internally. `listVersions` statuses become
`ok|locked|foreign|corrupt|unclassified`, `open/export` only for `ok`, and
versions carry `durable` plus `retention{pruned,retained,failures,skipped}`;
`BACKUP_BUSY` is explicit and foreign settings files are refused rather than
overwritten. M7 will supply `dshVersion` from trusted Host facts, pass only
bounded approved capture options (no renderer snapshot), project only safe
status/counts in the native list, and keep import as validation summary until an
explicit M5 transaction path is approved. M11 rework is still RED; M7 does not
bind the provisional pin.

M11 answered the pending integration questions (planned final API, exact tip
still under review-a): `createLocalBackupService({directory,passphrase,dshVersion,now})`
is timer-free; `captureAndBackup(captureOptions)` is the only writer and
`captureOptions` is the trusted M4 input set `{profileDir,dshHome,agentsHome,inventory,pluginConfigs,privatePaths,hostCwd,hostHome,limits,excludePackages,approvedSourceRoots}`;
No caller snapshot/callback. Versions are `{id,createdAt,createdAtIso,sequence,sizeBytes,status}`
with `ok|locked|foreign|corrupt|unclassified`; only `ok` open/exports; export
returns sealed bytes up to 536,870,981 with RPC/stream owner-side and M7 owns the
destination. `validateImport` preview keeps the snapshot for M5 and M7 renders
only `source/schema/itemCount/fileCount/entries.length`. `validateBackupDirectory`
is owner-picker only; settings live in `<folder>/backup-settings.json` and
foreign/conflict content refuses. M7 owns one timer and calls
`runScheduledBackup` with the real clock; retention is fsync/lock gated
(`BACKUP_BUSY`, `SETTINGS_CONFLICT`, `LOCKED_ARCHIVE`, `FOREIGN_VERSION`,
`INVALID_CAPTURE_OPTIONS`, `INVALID_SNAPSHOT_SOURCE`). M7 will not wire backup
reads/writes until the final green pin; the plan is UI/contract complete.

## 30. Actual owner→M6 facade→M2 transport proof for LAN HTTP

Disposable proof at M7 `8fd64bd` (behavior `db1c5be`), M6 `83341ab`, merged
M4/M2 `33d717e`; synthetic credentials and a controlled `fetchImpl` at the
network boundary (no real screenshot server, no GUI, global fetch also replaced).

Flow: the actual M7 owner `saveWebDav` and secret provider; a real M6
`createSyncCoordinator` fed by the M7 secret store and settings port;
`ports.transportFactory` built the actual M2 `createWebDavTransport` with the
controlled fetch. Outcomes:

- Unapproved `http://192.168.1.200:8080/`: owner refused
  `DSHSYNC_INSECURE_HTTP_NOT_ALLOWED`, no credential stored, zero fetches.
- Public `http://203.0.113.9:8080/`: refused `DSHSYNC_PUBLIC_HTTP_FORBIDDEN`,
  zero fetches.
- Approved exact endpoint: owner saved; M6 facade received baseUrl
  `http://192.168.1.200:8080` and `allowInsecureHttp:true`; actual M2 request
  went only to that private URL with Basic auth, `redirect:'manual'`; the synthetic
  302 to `http://198.51.100.9/steal` was not followed (one request, public URL
  absent).
- Changed endpoint without its own approval/password: refused before any fetch
  (one prior approved request only, no new request).
- HTTPS and loopback: owner saved without approval; M2 requested the exact
  https/`127.0.0.1` URLs normally.
- `status`/`describe` JSON contained none of the synthetic password values and
  no raw secret. Counts/booleans only were recorded.

No upstream M6/M2 edit was needed for the flag: M6 already validates
`webdav.allowInsecureHttp` and forwards it to the M2 transport factory. The
earlier caveat remains: M6's engine signature does not include that boolean, so
live permission revocation relies on reconnect/engine rebuild; M7 refuses
revoking the in-use endpoint until the connection is removed.

Backup UI seams against the agreed provisional M11 API are planned only: owner
folder picker (`validateBackupDirectory`), trusted `dshVersion`, capture-only
`captureAndBackup(captureOptions)` with no caller snapshot, bounded
`listVersions` statuses, owner-side export bytes, import summary with private
snapshot withheld, and one M7 backup timer. No M11 module is present, no backup
data was written, and no final integration is claimed while M11 review-a is
still in progress.

Backup UI seams are now implemented as pure, dependency-free helpers in
`src/plugin/backup-options.mjs` + tests: image-1 frequencies/retention
(`off|1h|6h|1d|1w`, `3|7|14|30`), bounded version-row projection
(`id/createdAtIso/sizeBytes/status/durable`, only M11 statuses, no paths),
import validation summary (`source/schema/itemCount/fileCount/entriesCount`,
no snapshot/applyPlan), and run/retention summary
(`pruned/retained/failures/skipped`, no bytes/passphrase). No M11 module is
imported and no backup data is written; native controls can bind these
projections when the final pin lands.

## 31. M11 backup owner/UI integration (provisional)

TDD: backup owner wiring tests were added with a fake M11 module for behavior
RED→GREEN; client backup-page assertions cover option/version/import controls.
The final M11 pin `9ab60dc` (docs `f8331d8`) was exercised in a disposable
isolated assembly (M7 `4d618e2`, M4 `33d717e`, M11 `src/backup`) with synthetic
profile/home/agents/backup/export folders; no real DSH or WebDAV data.

Implemented in M7:
- Optional `loadBackupModule` (`src/backup/index.mjs`) plus one separate backup
  poll timer; no timer when backup unavailable/disabled.
- Device-local backup folder setting and independent backup passphrase record;
  owner-only endpoints for status, folder selection, passphrase save/forget,
  settings, list, backup-now, export and import-preview. No renderer snapshot,
  capture path or raw archive bytes cross RPC.
- Folder selection uses the tagged rc.5 owner directory picker
  (`directoryPicker/pick`, `@deepseek-ai/dsh-api-workspace-controller`); the
  renderer calls it through the owner connection. There is no tagged rc.5 file
  picker, so import is an explicit owner-entered absolute file path, read and
  size-bounded by the Host. This limitation is documented in the UI/README.
- Export writes the sealed envelope owner-side to a user-picked folder and
  returns only filename/size/hash; import preview reads the file owner-side and
  returns only source-kind/schema/itemCount/fileCount/entries count. `applyPlan`
  is never exposed; no automatic application.
- Trusted capture options: profileDir, dshHome, agentsHome, inventory (when the
  Host adapter exposes it), approvedSourceRoots, hostCwd/home and
  excludePackages; M11 adds its trusted dshVersion. Status exposes folder name,
  never the absolute path; versions/statuses/retention are bounded metadata.

Actual pin proof (synthetic, disposable):
- Module available; folder configured (`directoryName:'backups'`, absolute path
  absent from DTO); settings `{enabled:true,frequency:'1h',retain:3}`;
  `backupNow` produced a durable version (`status:'ok'` in list), retention
  `pruned:0/retained:1/failures:0/skipped:null`; `verifyVersion` rechecked the
  row as `ok` with size/dshVersion; a pre-existing lock directory made
  `backupNow` fail `dshsync/BACKUP_BUSY` and the lock was left untouched;
  `exportVersion` wrote an 865-byte sealed file owner-side; import validation
  returned `source:'dsh-desktop', schema:'dshsync/snapshot@1', itemCount:3,
  fileCount:1, entriesCount:2`, no apply plan; a timer tick returned
  `ran:false,reason:'not-due'`. No passphrase or absolute backup path appeared in
  the proof output.
- The native version list exposes `verifyVersion` for `unclassified` rows and
  only permits export for a verified `ok` row; lock files are never deleted or
  auto-recovered by M7; import remains bounded preview with no apply path.
- Package allowlist (final M11 pin `9ab60dc`, M7 `6c97ba3`): disposable
  M7+M4+M11 `npm pack --ignore-scripts` produced 66 files, 190,403 bytes,
  SHA-256 `cc5a9f77dd1e4a353e4da6a5a1cb07a680faad328793677e6579cbe01a0dd9f7`,
  including `package/src/backup/*`; no credentials/tests/archives. M7-only pack:
  20 files, 61,107 bytes, SHA-256
  `12c386898330d4cb3f051e6ce8e42de6f41642d97dc3cb8f55fe3964a78dd6ef`.
  M11 remains a separate merged-dependency obligation; this is a provisional
  integration against its final green candidate, not a final release claim.

## 32. Backup pagination, deadlines and safe import file (review-c prep)

At behavior `508e5ff`, M7 backup owner/UI fixes (M11 pin `9ab60dc`; review-c
changes still pending, not cached by M7):

- Pagination: backup status returns a bounded first page (`versionsTotal`,
  `versionsOffset`, `versionsLimit`) and `backupList({offset,limit})` returns
  older rows as bounded pages. The native page has “load older versions”;
  `verifyVersion` returns the exact verified row and the controller merges it
  into the current page, so a row beyond the first 200 is not hidden. Tests use
  260 synthetic rows including `unclassified` beyond the cap.
- Deadlines: M11 numeric `nextDueAt` epoch milliseconds project to an exact ISO
  string; test covers the numeric boundary. Disabled `backupTick` checks
  persisted settings and returns `disabled` without listing versions or running
  a scan; no full listing is a routine scheduler prerequisite. `armBackupTimer`
  reads folder-owned settings first and disables the timer without a list.
- Safe import read: `.dshbackup` extension required; one regular-file
  `O_NOFOLLOW` handle; actual-size bounded read (≤536,870,981) with size-change
  rejection; wrong extension, symlink, directory and oversize are invalid with
  zero writes. DTO never contains the path or bytes. Tests cover wrong
  extension, symlink, directory; disposable proof also covers a real symlink.
- Actual M11 `9ab60dc` disposable proof: backupNow durable version; status
  total/page and ISO nextDue; verify `ok`; pre-existing lock → `BACKUP_BUSY`
  preserved; export 865-byte sealed file; import preview bounded with source
  `dsh-desktop` and no applyPlan; symlink import rejected; disabled tick
  `{ran:false,reason:'disabled'}`; no absolute path/passphrase in output.
- Package: M7+M4+M11 `npm pack --ignore-scripts` 66 files, 191,155 bytes,
  SHA-256 `27f915737478bbe50ab4b6295ab233b15151a82f8aea816603a9e459c93ec963`,
  includes `package/src/backup/*`.

M11 review-c will change cadence (`classification-inconclusive`,
`cadenceStatus`) and folder-authoritative settings; M7 intentionally does not
cache cadence/retention authority and will project the new reason when the final
pin lands. M11 remains an independent merged-dependency obligation.

## 33. Cadence authority, owner off→on timer and the WebDAV backup collection

At code tip `47e5c7d`; `node --test 'test/plugin/*.test.mjs'` → 207 pass / 0
fail. M11 merged pin `0d760a6` (reviewed tip `34363a6`).

**Cadence (backup).** `backupStatus` plans from the cadence probe and the
folder settings read for that call, never from the service instance's cached
copy:

- The deadline follows `cadence.createdAt` (epoch ms → ISO), falling back to the
  listed rows only when the cadence API is absent. The earlier 201-row fixture
  reported `due:true` with a now-deadline while the real `runScheduledBackup`
  said `not-due` at `createdAt + 1h`; this is the fix.
- The cadence DTO also projects `unresolved` when M11 supplies it.
- `backupTick` reads the persisted folder settings before deciding `disabled`,
  so a tick invoked after another process enables backups reaches the
  scheduler. RED→GREEN: source fix stashed, 4 regressions failed; restored, all
  green.
- Ordinary owner off→on: `backupUpdateSettings({enabled:false})` arms no timer,
  then `{enabled:true}` arms exactly one; its delivered callback is wired to
  `service.backupTick()` exactly as `src/plugin/index.mjs:169` wires it and
  reaches M11 `runScheduledBackup`. This path already worked, so it is a
  regression guard, not a fix.

**Scope of the claim.** A tick reads the folder settings for that tick. No claim
is made that a stopped timer autonomously notices another process turning
backups on; no cross-Desktop preference watching was added for a local-only
setting.

**WebDAV backup collection (native configuration).**

- The named collection is the **last segment of the effective base URL**. With
  an explicit `collection`, the base URL is a server root and the single
  validated segment is appended; without one the URL is stored **verbatim**, so
  existing connections and owner callers never migrate silently. The native
  page defaults the field to `dsh备份`; the server invents no default.
- The segment is validated as one path segment (no `/`, `\`, `.`/`..`, control
  characters; ≤64 chars) before it reaches the wire, and is carried **decoded**
  through resolve → provision → transport, which percent-encodes it exactly
  once. A name containing `%` (`a%b`) resolves to `/a%25b` and round-trips.
- **Provisioning is an explicit owner action.** The sole target derives from the
  **saved binding**; a requested collection is a consistency check and a
  mismatch is refused with `DSHSYNC_WEBDAV_COLLECTION_MISMATCH` before any
  transport is constructed (RED→GREEN verified by removing the gate). An
  optional `expectedUrl` lets the native Connect assert the destination it
  renders, so a stale page cannot provision a changed binding.
- The call issues **MKCOL on the child, then a depth-0 PROPFIND on that same
  child**. The parent and any sibling are never touched. The transport base is
  the collection's immediate parent, so the child wire URL is exactly the
  effective approved child URL.
- The collection proof requires a **successful (2xx) property status on the
  requested resource whose `resourcetype` carries a `DAV:collection` child**.
  Refused: an explicitly closed empty `resourcetype` (the typical Apache plain
  file), a populated but childless one, a missing property, a failed property
  status, and a response about a different resource. The XML reader resolves
  prefixes through the document's `xmlns` declarations — an earlier version
  compared the literal prefix `D` against the namespace URI `DAV:` and rejected
  every real collection.
- Idempotent: an existing collection is verified, not recreated (MKCOL
  405/409/200 → probe). The plain-HTTP approval is checked against the effective
  **child** URL. The result exposes the destination and never the credential
  (an allowlist test fails if a password field is added).
- The vault library is loaded as an optional sibling module
  (`src/plugin/vault.mjs`); a package without it reports `not-installed` rather
  than faking a connection.

**Known divergence, pending rebase.** `parseMultiStatus` in
`src/vault/webdav.mjs` is module-private, and `src/vault` is not present on this
branch. M7 therefore carries a small namespace-aware reader inside
`src/plugin/webdav-provision.mjs` applying the same rule. The tower granted a
scope for a narrow read-only export; it will be implemented against the true
repo files after the M7 branch is rebased onto the merged vault, and the
independent reader removed at that point.

**Not done.** No native GUI run, no live DAV access, no real user data. The
package has not been rebuilt or finalized while M6 review is pending.

## 34. Post-rebase: vault collection proof and merged-M11 cadence proof

At code tip after the rebase onto main `9b9af955`. Full stock
`node --test 'test/*/*.test.mjs'` → **1236 pass / 0 fail / 3 skipped** (the 3
skips are the pre-existing stock-Apache tests that need an external
`DSHSYNC_APACHE_DAV_URL`). Scoped: `test/vault` 293 pass, `test/backup` 72
pass, `test/plugin` 208 pass.

**Vault collection proof (scope-granted, narrow, read-only).**
`verifyRequestedCollection` in `src/vault/webdav.mjs`, exported through
`src/vault/index.mjs`, reuses the existing `parseMultiStatus`. It requires
**exactly one** usable entry for **exactly** the requested path, proven by a
`DAV:collection` child of `DAV:resourcetype`; the requested path and the
response href are compared in canonical form, so a server trailing slash and a
percent-encoded name both match while a response about another resource or a
descendant proves nothing. Normal DAV discovery and writes are unchanged —
`test/vault/webdav-transport.test.mjs` and the whole vault suite pass untouched.
The plugin's duplicate XML reader was removed (`src/plugin/webdav-provision.mjs`
231 → 137 lines); it now delegates to the vault.

Behaviours aligned to the vault rather than the reverse: a descendant href and
a response with no successful property status make the discovery parser
**throw** `DAV_DISCOVERY_INVALID`, so the tests assert the throw instead of an
"unknown" result. `test/vault/webdav-collection-proof.test.mjs` covers ordinary
Apache-shaped directory and file responses, the trailing slash, a percent-encoded
name, a name containing a literal `%` (encoded exactly once), a sibling, a
descendant, a failed property status, a childless `resourcetype`, a malformed
body, and a href outside the base path.

**Merged-M11 cadence proof (`test/plugin/merged-cadence-proof.mjs`, run as
`merged-cadence-proof.test.mjs`).** Real merged `src/backup` plus the real M7
owner service over synthetic temporary folders:

- A usable version yields an ISO deadline equal to `cadence.createdAt + one
  interval`.
- 201 newer **unreadable** rows are genuinely unresolved: status shows
  `verificationRequired:true`, `due:false`, `nextDueAt:null`, cadence
  `inconclusive` with `unresolved:201`; the tick defers with
  `classification-inconclusive` and publishes nothing.
- `backupVerifyVersion` returns exactly the requested row.
- **The decisive deadline case:** with the only usable row behind the fresh
  classification cap, the classified page holds **no** usable row
  (`listedOkInFirstPage: 0`), yet the status still reports `due:false` and the
  correct deadline `cadence.createdAt + one interval`. RED→GREEN verified by
  reverting the deadline source to the listed row: the proof then fails with
  "the deadline follows the cadence createdAt, not the (empty) listed page".
- Another service's persisted settings are reflected per call (disabled/off/30),
  the disabled tick returns exactly `{ran:false,reason:'disabled'}`, and
  restoring enabled/1h/14 is observed.
- The output contains no absolute folder path and no passphrase.

**Merged-M11 semantics recorded honestly.** The cadence makes *bounded progress
across probes*: a first probe over 201 deterministically-corrupt newer rows is
inconclusive, a second probe resolves it to `ok`, and a warm service continues
from the cached identity-checked observation. The proof therefore uses
**unreadable** rows for the unresolved state, because determined-corrupt rows do
not keep the result inconclusive in the merged library.

## 35. Collection proof origin, native Connect destination and pack prerequisites

At code tip `5a4ca76` on main `9b9af955`.

**Origin passed to the collection proof.** `provisionCollection` now passes the
transport's `origin` alongside `basePath`. The origin is needed for two
reasons: a relative DAV href can only be resolved against it, and an absolute
href naming a different server must be refused rather than accepted as the
requested resource. Covered with deterministic synthetic responses in
`test/vault/webdav-collection-proof.test.mjs` (relative href, same-origin
absolute href, root-relative href, cross-origin href, plus the existing
wrong-resource check) and through the real transport shape in
`test/plugin/webdav-provision.test.mjs`. RED→GREEN verified: without the
origin, the relative-href case fails and the cross-origin check is bypassed.

**Native Connect destination (real defect, fixed).** The saved base URL already
ends with the collection segment, so deriving the destination by appending the
name again produced a **doubled path** naming a different resource. The Connect
flow asserted that doubled destination, which the service refuses as
`DSHSYNC_WEBDAV_COLLECTION_MISMATCH`, so a fresh connection could never
finish. The destination is now taken as it is when the address already names
the collection. RED→GREEN verified: with the client mock corrected to return
the effective base URL the real service stores, reverting the fix fails both
Connect tests.

**A saved connection is not a working sync.** The page now says plainly that
sync still needs the device-local seal passphrase and a paired second device,
and drops that hint once both are in place. RED→GREEN verified.

**Pack prerequisites (a candidate, not a finalized package).**
`npm pack --ignore-scripts` → 85 entries, 291,596 bytes packed,
SHA-256 `4058aea9f8e6368fb2d6654f4d0c4f489ed76333e0b92ecb859c6e3c4b53e83d`.
The tarball contains `src/backup`, `src/vault`, `src/plugin`, `src/client`
(and the other merged modules); the extracted package loads, the backup module
resolves as available, the vault exports `verifyRequestedCollection`, the
service exports 29 remote endpoints including `provisionWebDavCollection`, and
the disposable merged-M11 cadence proof **runs green against the extracted
package** rather than only against the source tree.

Finality is still pending M6 review; no live DAV, no real credentials or
profile, no DSH launch, quit or profile swap was performed.

## 36. One destination derivation: approval, saved binding and refresh

At code tip `4550b73` on main `9b9af955`.

**Two blockers for the user's exact flow** (`http://192.168.1.200:8080/` plus
the default `dsh备份`) were found and fixed:

- **The approval used the wrong URL.** The visible approval and the approve
  action computed the plain-HTTP key from the **raw draft address**, while the
  owner checks it against the **effective child URL**. The page therefore
  offered to approve a URL the owner would never accept, and the user's flow
  could not complete.
- **The path split kept the leading empty segment.** `path.split('/')` on
  `/dsh%E5%A4%87%E4%BB%BD` yields `["", "dsh备份"]`, so every endpoint except the
  server root looked unsafe and no approval could be produced at all. The path
  is now split **after** the leading slash, matching the owner's own
  `canonicalPath`.

**One derivation.** `effectiveDestination` is the single source for the
displayed destination, the plain-HTTP approval, the saved binding and the
asserted `expectedUrl`, so those four can no longer disagree. The owner side
gained the matching rule in `resolveCollection`: an address that already names
the collection is used as it is, so it is never given a second child.

**Refresh, existing and named bindings.** A refresh hydrates the stored
effective base URL *and* the collection named by its last segment, so
re-saving an already-saved binding appends nothing. A pre-existing custom URL
keeps its own folder name and is not silently given the default one. Explicit
edits remain possible: an owner who types a different address keeps the
collection draft they chose.

**Combined Connect.** A Connect that changes the binding now clears the cached
receipts and the preview consent, exactly as the standalone save does.

**Test pins.** `test/plugin` 225, `test/vault` 299 (3 pre-existing
stock-Apache skips), `test/backup` 72. RED→GREEN verified by reverting the
fixes: without them 4 client tests fail, including the user's approve → save
→ provision flow, and the combined-Connect receipt test fails when the
clearing is removed.

No live service, no real credentials or profile, no Desktop launch, quit,
relaunch or mutation.

## 37. Integration preflight: merged M13 main + M6 exact tip + M7 delta

Preflight only — not a tagged or official pack, no mounting, no app lifecycle,
no profile or DAV access.

**Assembly** (disposable, `/tmp/m7-integration-5c240a4`, built with
`git archive` per exact pin; the old `assemble-package.mjs` was not used and no
stale `src` content was taken):

- base: merged M13 `main` `5c240a448aa38faf7875ebe215086426f143f5b9`
- plus only `src/sync` and `test/sync` from M6 `c0f1489e941f3a898c57b90c0e6f114f92d70b10`
- overlaid only the M7 scoped delta at `daef501` (the files M7 added or changed
  against its rebase base `9b9af955`): `package.json`, `README.md`,
  `cordis.patch.yml`, `.gitignore`, `src/client/client.js`, `src/plugin/**`,
  `test/plugin/**`, `test/vault/webdav-collection-proof.test.mjs`, and the two
  granted vault files `src/vault/{index,webdav}.mjs`.

Byte-verified: every `main` file is identical except the two granted vault
files, whose diff against `main` is purely additive (the
`verifyRequestedCollection` helper and its barrel export); all 45 M6 sync files
are identical to `c0f1489`; every M7 delta file is identical to `daef501`.

**Full suite on that exact assembled source:** `node --test 'test/*/*.test.mjs'`
→ **1440 pass / 0 fail / 3 skipped** (the 3 are the pre-existing stock-Apache
tests needing an external DAV URL). Per directory: sync 103, plugin 225, vault
299, backup 72, desktop 497, snapshot 162, plan 82.

**Pack checks.** `npm run pack:check` → 173 entries; a real
`npm pack --ignore-scripts` → 173 entries, 454,383 bytes, SHA-256
`bd33877c521622f12bf315cd09ad253a50b9f22605efc148b708dcbc7dc5a2b5`. No
`test/`, `.tower/`, `node_modules/`, `*.tgz`, `.env` or `.credentials` entry
leaks.

**Extracted-runtime verify (from the preflight checklist).** M13 vendor parser
present with `LICENSE`, `NOTICE.md` and `dist/index.js` (78 vendor entries);
native helper `src/snapshot/native/anchor-read` at mode `0755`, universal
x86_64+arm64, `verify-native.sh` passing against `BUILD.sha256`; every sibling
module present (`src/plugin/index.mjs`, `src/client/client.js`,
`src/desktop/index.mjs`, `src/snapshot/index.mjs`, `src/vault/index.mjs`,
`src/backup/index.mjs`, `src/sync/index.mjs`, `src/plugin/coordinator.mjs`,
`cordis.patch.yml`); owner routes present (29 `REMOTE_ENDPOINTS` including
`provisionWebDavCollection` and all ten backup routes); the plugin's own sibling
loads resolve from the extracted package (`../sync/index.mjs` coordinator loads
positively, `../backup/index.mjs` and `../vault/index.mjs` available). The
disposable merged-M11 cadence proof runs green against the **extracted**
package.

No integration defect was found, so no product code was changed.

## 38. Exact-tip build for the two-window acceptance

At tip `e60d6b` on merged M6/M13 main `e35cc49f5206e53a3a56b4b5511778006953e019`,
built with a plain `npm pack` from the worktree commit (no assembler).

**Artifact.** `/Users/orion/Documents/AI项目/同步/.tower/artifacts/dshsync-0.1.0-rc.1-e60d6be.tgz`
(identical copy inside the worktree at `.artifact-candidates/`, git-ignored via
`*.tgz`; the `.tower/artifacts/` copy sits outside the worktree so it survives
worktree cleanup). SHA-256
`c8cc5bcbf58c975a1f1ab5eadaffd48037cffe53090774c2bfb34019d574d221`,
467,487 bytes, 173 entries. The filename is distinct from the old rc.1
artifact; the package's internal version stays the normal `0.1.0-rc.1`.

**Whole suite on the exact source:** `node --test 'test/*/*.test.mjs'` →
**1444 tests: 1441 pass, 0 fail, 3 skipped**. The 3 skips are the stock-Apache
env-gated cases (`DSHSYNC_APACHE_DAV_URL`): the mod_dav lock/stale-preview
case, the damaged referenced-revision repair case, and the weak-ETag CAS case.
No required case was excluded.

**`npm run pack:check`** → 173 entries, no bundled dependencies.

**Extraction verification on this artifact:** 173 entries; vendor 78
(`src/desktop/vendor/yaml/` with `LICENSE`, `NOTICE.md`, `dist/index.js`,
`util.js`, `package.json`, and no new `yaml` dependency); native helper
`src/snapshot/native/anchor-read` at mode **0755**, universal x86_64+arm64,
`verify-native.sh` passing (`anchor-read`
`6d67bc3206e9273e0e17a938848bb72cbb85a5428ad3e9e7c9ce0f185f3f59a5`,
`anchor_read.c`
`85b5285d0b6151e8cefbcef0c5c040a306f2f5886813750be1b84b6926cc1c21`); every
URL-loaded sibling module present; **29** owner routes with
`provisionWebDavCollection` and all **10** backup routes; the plugin's runtime
sibling loads resolve from the extracted package (`../backup`, `../vault`
available, `../sync` coordinator loads positively); the packaged sync approval
guard green through the real service fixture (sync suite 103, sync harnesses
205, the unknown-outcome/approval-guard harness 41); no leaked `test/`,
`.tower/`, `node_modules/`, `*.tgz`, `.env` or `.credentials` entries.

**One packaging assertion added** (nothing else changed):
`test/plugin/pack.test.mjs` now asserts that the pack keeps every URL-loaded
runtime module, the native helper's 0755 mode with its `BUILD.sha256`, and the
vendored parser with its licence and notice. Each would otherwise break the
package only when it starts. The mode assertion was verified to fail when the
expected mode is changed.

The real two-window UI acceptance is the tower's and M8's to run on this
bundle; this mission did not install, mount, launch, quit or restart anything,
and touched no real profile, credential, Docker or WebDAV service.

## 39. Packaged GUI failure: the mounted plugin never loaded the DAV transport

**Reported failure.** In the already-running B rc.5 window, `连接并创建备份文件夹`
returned *The WebDAV library is not installed* before any WebDAV request.

**Root cause.** `src/plugin/vault.mjs` provides `loadVaultModule`, but
`src/plugin/index.mjs` `apply()` never called it and never passed a
`vaultModule` to `DshSyncService`. The service therefore kept its default
`{ available: false, reason: 'not-installed' }` and `provisionWebDavCollection`
refused at `src/plugin/service.mjs:1349` before touching the network. The
earlier `webdav-collection-service` tests injected availability directly, so
they never exercised the mount path.

**RED (before any product change).** New `test/plugin/vault-mount.test.mjs`
mounts the plugin through the **real** `apply()` (the DSH Typert protocol, an
app-provided peer dependency, is resolved to a stub through a Node resolver
hook so the production mount path can run), then calls the owner action against
an **in-process ephemeral WebDAV fixture** that records every request:

```
not ok 1 - the mounted plugin provisions the backup collection over a real WebDAV request
  error: 'The WebDAV library is not installed'
  code: 'DSHSYNC_WEBDAV_UNAVAILABLE'
```

The failure was exactly the packaged GUI failure, with no HTTP request made.

**GREEN (minimal wiring).** `apply()` now loads the vault library and passes it
to the service:

- `import { loadVaultModule } from './vault.mjs'`
- `const vaultModule = await loadVaultModule()`
- `vaultModule` in the `DshSyncService` options

The test then passes and proves the **real request path**: a `MKCOL` to
`/owned/dsh%E5%A4%87%E4%BB%BD`, a depth-`0` `PROPFIND` to that same path, and
**exactly two requests** — the parent and any sibling are never touched.
Reverting only the `vaultModule` option reproduces the packaged failure, so
the wiring is both necessary and sufficient.

**Suite.** `node --test 'test/*/*.test.mjs'` → **1445 tests: 1442 pass, 0 fail,
3 skipped** (the same three stock-Apache env-gated cases).

**Scope.** No M14 scope was touched: the desktop layer's discovered-package
staging is not part of this change. No DSH instance, profile, credential or
Docker WebDAV was touched, and no persistent test service was left behind —
the WebDAV fixture is an in-process ephemeral HTTP server closed with the test.

## 40. Apache's redirect for an existing backup collection

**Reported failure.** On the live A window, *Create this folder* returned
`The backup collection could not be created (HTTP 301)`. The Docker access log
showed an authenticated `MKCOL /dsh备份 HTTP/1.1` answered **301** for the
already-created Apache collection, and no PROPFIND followed.

**Cause.** `src/plugin/webdav-provision.mjs` treated any MKCOL status outside
`200/201/204/405/409` as a failure. Apache answers MKCOL on an existing
collection with a redirect to the collection's canonical trailing-slash
address, so the already-created case failed before the verification probe.

**RED (before any product change).** `test/plugin/vault-mount.test.mjs` mounts
the plugin through the real `apply()` path and drives it against an in-process
ephemeral WebDAV fixture with Apache-shaped answers:

```
not ok 2 - an existing Apache collection answered with a redirect is verified instead of failed
  error: 'The backup collection could not be created (HTTP 301)'
  code: 'DSHSYNC_WEBDAV_REQUEST_FAILED'
```

That is the live failure verbatim.

**GREEN.** The provisioning call now reasons about a redirect instead of
following it:

- A redirect on MKCOL is accepted **only** as evidence that the collection
  already exists, and only when the `Location` stays on the approved origin,
  carries no credentials, and names the same path. The server may add the
  canonical trailing slash, so the two are compared without it. The redirect
  is never requested, so no credential is ever sent to another location.
- A redirect to another origin, another path, or a URL carrying credentials is
  refused with `DSHSYNC_WEBDAV_UNSAFE_REDIRECT`, **before** any verification
  request is made.
- The verification probe addresses the collection's canonical trailing-slash
  form explicitly when the server redirects the plain form; that is the same
  collection on the same approved origin, not a followed redirect.
- The 207 proof is unchanged: exactly one usable entry for exactly the
  requested path, proven by a `DAV:collection` child. A proof about another
  resource is still refused with `DSHSYNC_WEBDAV_NOT_A_COLLECTION`.

**Covered** (real mount, real HTTP, ephemeral fixture only): fresh creation
(201 → 207), the Apache-shaped existing collection (301 → verify), the
existing collection answered with 405, a redirect to another server (refused,
never followed, no verification request), and a 207 about a sibling (refused).
Every test also asserts that **no request leaves the selected collection** —
the parent and siblings are never addressed.

**Suite.** `node --test 'test/*/*.test.mjs'` → **1458 tests: 1455 pass, 0 fail,
3 skipped** (the same three stock-Apache env-gated cases).

No Docker WebDAV, no user window, no credential and no persistent test service
was involved; the fixture is an in-process ephemeral HTTP server closed with
the test. No other M7 review gating was changed.


## 41. Reviewer-i reconciliation and stock Apache Unicode redirects

Reviewer-i's three findings were addressed by `38887c7`. The current
`contract-ui` tests now check the Host's observation validity after returned
stale Restore and successful Repair, and inspect Pair's page state immediately
without adding an independent Refresh. Replaying five current cases against
`38887c7^` produced **five assertion failures**: stale Restore, pending Apply,
Repair, unconfirmed Pair, and passphrase change. The same cases pass on the
current implementation; pending recovery, same-binding receipts, degraded
validity, and explicit rejoin confirmation remain covered by the suite.

The mounted WebDAV fixture now requires the saved Basic credentials. It proves
that a non-owner is rejected before any network request, and checks the exact
request paths and depth. Replaying the real mount with the pre-`dcd391c`
`index.mjs` reproduces `DSHSYNC_WEBDAV_UNAVAILABLE`; replaying the pre-`4cc2c37`
provisioner reproduces HTTP 301 rejection.

A disposable **stock Apache 2.4.67** revealed one further defect. Apache's
same-origin `Location` for `dsh备份` writes percent escapes in lowercase, while
the requested URL uses uppercase escapes. Raw pathname comparison at `4cc2c37`
misclassified the identical path as unsafe. Two new tests against that code
failed with `DSHSYNC_WEBDAV_UNSAFE_REDIRECT` for MKCOL 201 then PROPFIND 301,
and for MKCOL 301. The implementation now normalizes only the hex case in
percent-encoded bytes and trailing slashes before comparing the path; it never
decodes a path or follows a redirect. Both cases pass. Separate live loopback
canaries prove that another origin or path, ordinary path-letter case changes,
userinfo, a query, a fragment, a missing `Location`, and a PROPFIND redirect to
another origin remain refused without sending the saved credentials to the
other server. Mutating the comparison to fold ordinary letters, or removing the
userinfo check, makes the respective test fail.

A normal npm tarball was extracted into a disposable directory and its actual
`apply()` mounted with an rc.5/protocol-4-shaped isolated profile, an in-memory
credential port, and a Typert peer-dependency stub. The real packaged Vault,
coordinator, service and HTTP transport were used. On the independent stock
Apache server, an unauthenticated probe returned 401; the owner created
`/owned/dsh备份` with authenticated MKCOL 201, then PROPFIND 301 and depth-0
PROPFIND 207 at the same collection's trailing-slash form. Repeating the owner
action returned MKCOL 301, PROPFIND 301, then PROPFIND 207. A non-owner was
refused before the network. All logged requests targeted that collection; no
real Desktop window, real profile, existing Docker instance, or real user
credential was used. The same disposable Apache also ran the three
`dav-lock-apache.test.mjs` cases: **3 passed, 0 failed, 0 skipped**. The server
and temporary fixture were stopped and removed. An earlier single-process
Apache run timed out in those additional lock tests; the normal multi-process
fixture completed them.

Final checks on the source state:

- `npm test`: **244 passed, 0 failed**.
- `node --test 'test/*/*.test.mjs'`: **1468 passed, 0 failed, 3 skipped**;
  the three stock-Apache cases passed separately against the disposable server
  above. One overlapping suite run failed the out-of-scope test
  `vault-store.test.mjs:111` with statuses `["applied","applied"]`; a focused
  M7 run also reproduced it once. Controlled main and M7 loopback schedules
  showed that two writers observing the same empty head use `If-None-Match: *`
  and produce one 201 plus one 412, while a second writer reading the first
  completed head legitimately uses `If-Match`, returns 204, and makes the first
  revision its parent. The original test relies on an 80 ms delay and supplies
  no common expected ETag, so it does not force a shared observation. Its
  original failing request sequence was not captured. Five subsequent focused
  runs passed on each branch; this test synchronization issue was filed to the
  tower, without changing vault publication code.
- `npm run pack:check` and normal `npm pack` agree on **173 files**, **469087
  bytes**, and SHA-256
  `2f83d70ad9a420dd82697f426a02d9e5bc73624fb4666a6dda9a7af8e89643b1`.
  Every extracted entry matched its tracked worktree bytes; no tests, archives,
  node_modules or credential files were packed. The native helper remained
  mode 0755, its committed source/binary hashes passed, and `lipo` reported
  x86_64 and arm64 slices.

The real packaged rc.5 Desktop mount from earlier evidence is historical. This
run did not start another actual Desktop application, exercise the final merged
main tarball in an existing window, or verify Intel execution; those checks
remain separate from this isolated packaged owner/transport proof.


## 42. Review-c: one WebDAV destination and two-owner bootstrap

Review-c examined `52556ba` and found four issues: provisioning could rewrite a
saved destination, a failed folder operation left the page showing the old
connection, LAN approval could disagree with a lowercase-escaped URL, and the
two-device guide omitted the first folder creation. The implementation was
rebased from `0e3df79` onto merged main `33b8030` without conflicts; the
resulting integrated implementation began at `b93c068`.

**RED.** Mounted service tests on the reviewed code observed MKCOL
`/owned/Team` after a saved and asserted `/owned/Team%20`, and the same wrong
path for an explicit ` Team ` child. Replaying the new native-page integration
against `52556ba` also produced `/owned/Team%20/Team` when the full URL already
named the spaced child. Separate assertions exposed acceptance of empty path
segments and encoded separators, the stale page after a committed save and
403, and disagreement over lowercase percent escapes. An additional test
showed that treating an empty user-info authority (`http://@host`) as a normal
URL silently discards the supplied authority form.

**Destination and credential handling.** `src/client/endpoint.mjs` supplies
one segment-aware endpoint implementation to the Host and to the checked,
generated copy embedded in the native page. `npm run build:client` regenerates
the embedded copy; the plugin suite checks for drift. Meaningful spaces in
folder names are preserved. Percent triplet hex case is canonicalized without
folding ordinary path letters or erasing encoded parent segments. Empty
interior segments, traversal, encoded slash/backslash, malformed escapes,
userinfo, and child encodings the transport cannot reproduce are refused
before a request. The owner service verifies the transport's concrete `urlFor`
against the saved and asserted child before MKCOL. A stale or malformed
explicit assertion is refused before transport construction. Existing LAN
approvals with lowercase escapes remain usable. Equivalent legacy credential
URLs are presented canonically while the stored spelling remains available to
the coordinator, preserving its established connection identity. A two-owner
regression first failed with `connection-changed` when that spelling was
rewritten and now retains the paired connection.

**Page and setup.** After `saveWebDav` succeeds, the controller immediately
reconciles the saved binding, clears the submitted password and preview, and
clears receipts and their top-level/settings availability fields when the
binding changed, before attempting folder creation. A later 403 produces a distinct saved-connection/folder-failed
notice without a separate Refresh. An invalid page draft cannot fall back to
provisioning the previously saved URL. README and page hints now distinguish
saving a connection from creating or verifying the server folder, show the
actual effective URL, and describe A–B–A pairing.

**Actual owners and WebDAV.** Two independent isolated owner mounts used the
real coordinator, local in-memory credentials and authenticated loopback DAV.
Pairing failed while the default folder was absent; after A created it and B
verified it, A–B–A pairing completed. An equivalent lowercase-escape save kept
A paired. No existing app, profile, Docker server, or real credential was used.

The extracted npm package also ran against disposable stock Apache 2.4.67.
Authenticated Unicode create/repeat, a full URL with a trailing space, an
explicit child with surrounding spaces, and an encoded parent path all
completed. Apache redirects an encoded unreserved parent byte to its literal
form; two further mounted tests were RED until redirect comparison normalized
only RFC-unreserved bytes for comparison. The actual MKCOL path retains the
saved encoding, separators and ordinary letter case, and no redirect is
followed. Foreign origin/path, encoded separator, ordinary case changes,
userinfo, query, fragment and missing Location remain rejected. The three
stock-Apache DAV lock/repair/validator tests passed separately: 3/3, no skips.

The final normal npm package and `npm run pack:check` report **176 entries**,
**478970 bytes**, SHA-256
`4d8d6a545b7667835cab331d3da35ad56c1031cb508c6f7a384cdc59b76c0f17`.
Every extracted file matched the source bytes; tests, archives and credentials
were excluded. The packaged helper remained 0755 and its source/binary hashes
passed. A fresh real Desktop GUI or merged-main installed tarball was not run;
the rc.5-shaped mount used an isolated stub Host. Intel execution remains
unverified.

Final integrated checks after the redirect and receipt fixes: `npm test` passed
**272/272**; `node --test 'test/*/*.test.mjs'` ran **1570 tests: 1567 passed,
0 failed, 3 skipped**. Those three environment-gated Apache tests passed in
the separate disposable Apache run above. The integrated base `33b8030` does
not include M17's deterministic fixture change; the previously reported
80 ms concurrency test was included without exclusion and passed in this run.


## 43. Endpoint review: consent after save and redaction-safe retry

The independent review targeted `9120984` and found two native-page issues.
New tests use the actual registered `settings.plugins.tab`, the real owner
service and projected RPC envelopes. Before the fix, both changed Save and
Connect-and-create left first-pull consent unset after Preview because the
page dereferenced `remote.invalid` when `remote` was null. The same two cases
were replayed against `9120984` with real server-backed sync engines, a sealed
snapshot, a fake Desktop and loopback WebDAV: both were RED at consent. The
current implementation handles null and unavailable remote/observation/
confirmation values consistently; both actions now reach native Preview,
first-pull Switch and Apply without Refresh, and the follower's actual blob is
verified. A nonexistent or null remote invalidity does not show repair controls.

The second RED reproduced a folder name containing the synthetic fixture
password and a loopback hostname matching a synthetic password. An additional
synthetic hostname case used a test-only transport mapped to loopback. The Host
correctly redacted its response, but the page compared that presentation
string with the captured real destination and never issued MKCOL. The owner service now returns only a
non-secret `bindingChanged` boolean computed from its unredacted local state;
the page uses that boolean for receipt reconciliation, retains the captured
owner-entered canonical destination locally, and sends that destination as an
assertion to the owner. The owner checks it against the current saved binding
and the transport URL before any request. Host-to-page responses and
diagnostics remain redacted. Distinct bindings that happen to have identical
redacted presentation clear old receipts, while a same-binding save retains
them. Masked status fields are not copied into editable credentials: the owner
must re-enter the affected address, folder, username or vault identifier.

A 403 leaves the committed connection and the owner's local draft available;
the native notice states that the connection was saved and the folder action
failed. A subsequent Create succeeds without Refresh. If the saved binding
changes before retry or between Save and Create, the owner rejects the stale
assertion without a WebDAV request. A controlled credential-read barrier also
exposed a race where a concurrent save could commit before an old MKCOL began.
Save, forget and provisioning now share the existing owner serialization queue;
the test verifies the old request precedes the new commit, or is rejected.

A masked pre-existing LAN approval cannot be round-tripped as an endpoint
identity. The page now submits one owner-entered canonical address for
incremental approval or revocation; the owner updates the real local list,
retains other approvals and refuses revocation of an active connection. A
masked list row is not used as an identity; the owner can enter the exact
address to remove its approval. Approval changes disarm an old preview even
when a subsequent silent preview fails. Tests cover masked hostname approval,
403/retry, removing a different approval, refusing a missing or active one,
removing the entered approval after forgetting the connection, and recovering
when another owner action revokes a previously approved address.

Scoped `npm test` passed **299/299**. The actual npm archive was extracted and
27 registered-slot/owner regression cases passed, including both real
server-backed first pulls. Normal `npm pack` and `npm run pack:check` matched:
**176 files, 479776 bytes**, SHA-256
`59b3526cead4ebcc9ddf8924c43ae147ee33ed9569c87092f9302dc14c34165c`.
Every archived file matched the worktree bytes; tests, credentials, archives
and node_modules were absent. The native helper stayed 0755, both recorded
hashes passed, and lipo reported x86_64 and arm64. This used temporary
fixtures and a stub Host, not an installed GUI or actual user profile.

Final `node --test 'test/*/*.test.mjs'` ran **1597 tests: 1594 passed,
0 failed, 3 skipped**. The known M17 timing-sensitive fixture was included and
passed on base `33b8030`. Against a disposable stock Apache instance, the
three environment-gated DAV tests passed separately (3/3), and the same
extracted package created and verified its Unicode collection twice. No live
Desktop, user profile, Docker WebDAV service or actual credential was used.


## 44. Review: exact credential authority and LAN approval reconciliation

The independent review of `3b33b3f` identified two P2 issues. Tests exercise
registered native Plugins slots, the real owner service, projected RPC results,
and isolated loopback DAV. Before the fix, Save A followed by a same-URL Save B
let A's stale Create use B's credentials; the same failure appeared when B
interleaved between Connect's Save and Create, after Forget/re-save, across
sequential owner service instances sharing a credential store, and after a
password-only replacement. No actual credentials, profile, Desktop/Host, or
user Docker server were used.

The credential record now carries a random 16-byte numeric binding ID. A change
to canonical URL, username, vault ID, or password rotates it; Forget followed
by Save also creates a new ID. Saving the same credentials, including re-entering
the identical password, preserves it. Current native Save/Create/retry sends
both the captured exact URL and ID, and the serialized owner checks both before
DAV access. Password-only replacement rotates Create authority while retaining
same-binding undo and restore receipts. Status, Preview and ordinary reads never
write a legacy record: a legacy credential still works for sync, while native
Create asks the owner to Save first. An explicit Save writes the identity with
the credential atomically; an injected failed write left the original intact.
Legacy direct owner callers that omit the ID, including callers supplying only
`expectedUrl`, retain their current-binding semantics. An unmigrated record was
used by such a caller for an authenticated loopback DAV request without any
credential write. A supplied malformed or stale ID is rejected without transport; an explicitly supplied `undefined`, a
sparse array and out-of-range bytes were RED in two further tests before the
validation fix and GREEN afterward. This does not protect an old cached renderer.
The existing owner queue serializes concurrent actions within one Host service;
persisted IDs also cover sequential services sharing storage, but do not
serialize concurrent separate Hosts.

LAN rows receive owner-derived opaque IDs and active flags independently of
redacted display strings. The page keeps the unsaved draft approval separate,
revokes rows by ID, and reconciles its draft proof against authoritative status
on revoke and Refresh. The persisted active endpoint remains protected, while an
unsaved approved endpoint can be removed, including when both display strings
are masked. Tests also cover an externally revoked approval and reapproval;
secret values are absent from projected results and diagnostics.

After rebasing onto M16's merged `b84c0e8`, `npm test` passed **313/313** and
`node --test 'test/*/*.test.mjs'` ran **1637 tests: 1634 passed, 0 failed,
3 skipped**. The skipped tests require a disposable stock Apache DAV service
for locking, damaged-revision repair and weak ETag behavior; they were not run
in this round. `node src/client/build-endpoint.mjs --check` and
`git diff --check` passed.

Normal `npm pack` and `npm run pack:check` reported the same **176 files**;
the archive was **486068 bytes**, SHA-256
`b4831b9c52021ebafacfad7c61b885caa69ce61be3d5f805639dcb40133112e4`.
Each archived entry was tracked and matched source bytes and mode; tests,
archives, node_modules and credential files were absent. The packaged native
helper's recorded source and binary hashes passed, its mode remained 0755, and
`lipo` reported x86_64 and arm64. After extraction, the registered-slot test
file and its fixture helpers were copied into the temporary tree and all
**72/72** cases passed against the packaged source, including the real
server-backed first-pull and new authority regressions. This is an isolated
stub-Host proof; an installed Desktop GUI/restart and Intel execution remain
downstream checks.


## 45. Review: LAN rows after settings changes and Forget

Independent review of `49fb59d` found two ordinary permission-management
regressions. On the exact reviewed source, registered Plugins slots sharing the
real owner service and isolated settings reproduced both: after the second
slot removed and reapproved B, the first slot's Skills toggle changed labels
from `[A,B,C]` to `[A,C,B]` while retaining the old IDs. Clicking displayed C
removed B. Separately, Forget left the previously active row disabled until
Refresh. Both behaviors were RED for masked and unmasked rows. Additional RED
cases showed the wrong-row removal through mode, interval, and adding or
removing a source root. An intervening credential change also left the first
slot's old draft authority armed after a settings response.

The owner now emits each LAN display endpoint, opaque ID and active flag as a
single redacted row in status. The page renders and revokes that row as a unit;
it does not pair separately replaced label and ID arrays. If the row metadata
is missing, the fallback displays settings labels without actionable IDs.
Every settings update path adopts the returned status rows, and its status
also disarms a draft tied to a different saved binding. A separate RED/GREEN
case exercised the new page with a legacy-shaped Host response lacking row
labels and confirmed that the fallback disables removal; it does not claim to
protect an old cached renderer. Save updates active flags within the existing
row snapshot using the owner-issued active ID; Forget marks the snapshot
inactive immediately. The owner still refuses revocation of an active
connection, and existing draft approvals, credential binding, receipt and
redaction regressions remain covered.

On base `b84c0e8`, the focused cases passed, `npm test` passed **327/327**,
and `node --test 'test/*/*.test.mjs'` ran **1651 tests: 1648 passed, 0 failed,
3 skipped**. The skips were the stock Apache DAV environment-gated lock,
damaged-revision repair and weak-ETag tests. The generated client check and
`git diff --check` passed.

Normal `npm pack` and `npm run pack:check` matched **176 files**, **486137
bytes**, SHA-256
`56bccc22e9c43943eccf70987bbe3fea40d80fd6f08ad28fa36aaf2b6314d58a`.
Each archive entry was tracked and matched source bytes and mode; no tests,
archives, node_modules or credentials were included. The packaged native
helper passed its recorded source and binary hashes, remained 0755, and
contained x86_64 and arm64 slices. After extracting the package and copying in
test fixtures, the registered-slot contract suite passed **86/86**. These
checks used isolated fixtures and loopback DAV only; genuine installed Desktop
GUI/restart and Intel execution remain downstream verification.


## 46. Review: saved binding, Preview and Apply adoption

The independent review of `fa64a94` found a ready plan could be applied from
server B while the page still displayed saved server A after a settings update.
On that exact source a RED test used two registered Plugins slots, one real
owner/credential/settings service, the real current coordinator, and two
separately seeded disposable loopback DAV listeners. The second slot saved and
paired B; the first changed Skills, previewed and applied. The captured
AGENTS.md marker came from B, while the saved-connection banner named A. The
first slot's independent unsaved address, folder and username drafts were
retained. Three further RED cases switched the saved binding before, during,
and after the owner Preview call but before the page received its result.
Each exposed a ready plan under an older server.

Settings responses now adopt the owner status, including the saved credential
presentation, sync state, permissions and reconciled receipts, as a unit; they
do not replace the separate editable draft. Native Preview supplies the
existing credential binding ID when available. The owner verifies it and checks
its existing state epoch before and after the coordinator call. Before exposing
a result, the page reads owner status and checks the binding, preview validity
and observation revision; an intervening change clears the plan. A legacy
credential without an ID still supports native Preview and Apply, without an
identity write. Direct ID-less owner Preview calls remain compatible; supplied
malformed or stale IDs fail before coordinator work. These checks use the
existing same-service owner epoch and persisted binding ID; they do not claim
to serialize concurrent separate Hosts or protect old cached renderers.

The analogous Apply response can no longer reintroduce an old conflict plan or
undo receipt after another slot changes the saved binding. If an Apply returns
but its follow-up status is unavailable, the page does not repeat the action:
it marks verification pending and hides unverified receipts until Refresh.
A matching binding retains a valid returned conflict plan and same-binding
receipts. Pair clears its previous preview before connecting and adopts whole
owner status rather than publishing a partial sync response. Forget immediately
marks the removed connection's sync state disconnected and unpaired while
preserving its existing permission-row and receipt protections. RED/GREEN
cases cover these paths and an owner-reconciled receipt when Preview fails.

On base `b84c0e8`, `npm test` passed **342/342**. The full command
`node --test 'test/*/*.test.mjs'` ran **1666 tests: 1663 passed, 0 failed,
3 skipped**. The skipped tests require stock Apache DAV for lock,
damaged-revision repair and weak-ETag checks. The generated client check and
`git diff --check` passed.

Normal `npm pack` and `npm run pack:check` matched **176 files**, **486876
bytes**, SHA-256
`76c19c4d7c876e73af384c4b58fa5f68d3b92859a31acd9159a1237ffad53326`.
Every archive entry was tracked and matched source bytes and mode; no tests,
archives, node_modules or credentials were included. The packaged native
helper passed its recorded source and binary hashes, remained 0755, and
contained x86_64 and arm64 slices. The extracted package passed **139/139**
cases across the registered-slot, client and UI test files after their test
fixtures were copied into the temporary tree. No live user Desktop/Host,
profile, DAV server or real credential was used. Installed Desktop GUI/restart
and Intel execution remain downstream checks.


## 47. Review: exact observation and authoritative Apply status

On reviewed source `21b1ed8`, RED tests used ordinary registered Plugins slots,
one owner service, the real current coordinator, synthetic desktop contents and
disposable loopback DAV. Republishing the same sealed snapshot produced the
same item-plan revision but a new head generation and confirmation tag. A later
slot's Preview replaced the owner/coordinator observation while the first
response was in flight; the first slot accepted its old observation and
applied the replacement observation. A separate case let the first page adopt
its old observation before the second Preview; its later Apply still changed
the Desktop. Save and Forget of the passphrase also rearmed an in-flight owner
Preview. A controlled real-coordinator barrier showed another Preview entering
between the owner's Apply check and effect.

Each owner Preview now receives a fresh opaque 16-byte observation ID. The page
compares it with the owner's current Preview status before adoption, includes it
in the consent key, and sends it with native Apply and Restore. The owner checks
the supplied ID before the effect; stale or malformed supplied IDs are refused.
The existing owner queue now serializes Preview and observation-dependent actions,
connection changes, passphrase changes and scheduled effects within one Host.
Passphrase Save/Forget also advance the existing invalidation epoch. Direct
legacy callers that omit the observation ID keep their existing path and
coordinator preconditions; a legacy credential without a binding ID continues
to work without an identity write. The handle does not claim to protect an old
cached renderer or serialize concurrent separate Hosts.

Two more real two-slot RED cases delayed the first Apply response while the
second slot first consumed its undo receipt, or consumed it and performed a new
Apply producing a different receipt. The first page previously restored the
old receipt in both cases. It now keeps the fresh owner status and its latest
result, including explicit unavailable/null receipts, instead of rewriting it
from the earlier Apply response. Restore likewise retains fresh status. Fake
successful Apply/Undo state was corrected to mirror coordinator status. Tests
also cover explicit false/null Undo state, unchanged same-binding conflict plans,
ordinary native Apply/Undo/Restore/restore-Undo, identical successive Previews,
malformed IDs, legacy direct calls, and zero Desktop and DAV writes from a stale
Apply.

On base `b84c0e8`, `npm test` passed **358/358**. The full command
`node --test 'test/*/*.test.mjs'` ran **1682 tests: 1679 passed, 0 failed,
3 skipped**. The skipped tests require stock Apache DAV for lock,
damaged-revision repair and weak-ETag checks. The generated client check and
`git diff --check` passed.

Normal `npm pack` and `npm run pack:check` matched **176 files**, **486962
bytes**, SHA-256
`ca0a01c7ba8cc35d520fa6bbdc4cf6810f5db97dd698a307891970e4d2797ec7`.
Every archive entry was tracked and matched source bytes and mode; no tests,
archives, node_modules or credentials were included. The packaged native
helper passed its recorded source and binary hashes, remained 0755, and
contained x86_64 and arm64 slices. After copying test fixtures into the
extracted package, the registered-slot, client, consent and UI test files
passed **160/160** cases. No live user Desktop/Host, profile, DAV server or
real credential was used. Installed Desktop GUI/restart and Intel execution
remain downstream checks.
