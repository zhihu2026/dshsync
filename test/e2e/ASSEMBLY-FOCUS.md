# Focused test-only assembly (preliminary, not acceptance)

Assembled on 2026-11-28 from exact `git archive` objects (read-only; no branch mutation).

| Part | Pin | Paths |
| --- | --- | --- |
| M7 desktop package | `83ad298` | `package.json`, `cordis.patch.yml`, `README.md`, `src/plugin`, `src/client` |
| M4 snapshot | `0e1b579` | `src/snapshot` |
| M5 desktop transaction | `a663df6` (open review blockers; author still working) | `src/desktop` |
| M6 sync coordinator | `e9c58b8` | `src/sync` |
| M10 vault | `1e5532c` | `src/vault` |
| main plan | `ff10882` | `src/plan` |

Reproduce with `node scripts/acceptance/assemble-package.mjs --out=<dir> --m7=… --m4=… --m5=… --m6=… --m10=… --plan=…`
(it uses `git archive` only and prints the produced SHA-256). Rebuilt with the
newer reviewer pins M4 `35d23a2`, M5 `3cb4dfa`, M10 `b7c13ae` (same M7 `83ad298`,
M6 `e9c58b8`, plan `ff10882`) → SHA-256
`cecfbf15f1034eac81ea82cde5b6815950f157bb5e832d591850c563c1ef0922`; F0's
vaultId blocker is expected to persist until a new M7 pin lands.

Assembly directory used for the first run: `/tmp/dshsync-acc-focus.1795817743` (disposable).
Tarball: `/tmp/dshsync-focus-pkg/dshsync-0.1.0-rc.1.tgz`, 68 files,
SHA-256 `4ad9eb3b8028ee68a5e972a73c6af90146206b7cdb5ebf6e18f196529c3000de`.

Command (isolated Desktop + real WsgiDAV only; automatic mode off in the effect step):

```
run-acceptance --layers=dav,desktop,product --tarball=<assembly.tgz> \
  --drivers=F0,F1,F2,P2 --abort-on-fail --keep \
  --disclosure='test-only assembly pins; M5 a663df6 has open review blockers; not release acceptance'
```

## Result (preliminary; these pins have outstanding review blockers)

PASS: S2 (real WsgiDAV validators), S1 (two isolated rc.5 instances), S8 (web boot),
S4 (owner transport), S6 (assembly installed into both isolated profiles),
S9 (client bundle shipped), S7 (read-only surface probe), S5 (user runtime untouched).

FAIL: F0 first connection/paired gate — `connect({pairWith})` returned
`dshsync/not-configured` with message `尚未配置同步目录标识。` (HTTP 200 envelope,
`result.ok:false`). The preceding `saveConnection`/`savePassphrase` calls were
accepted and status reported the secrets configured, but the stored WebDAV
record has no `vaultId`.

Integration evidence:
- M6 `e9c58b8` `src/sync/index.mjs:113-137` `validateWebdav` requires
  `webdav.vaultId` (string) and throws exactly this message at line 121-123.
- M7 `83ad298` `saveConnection` stores only `{baseUrl, username, password}`
  (`src/plugin/secrets.mjs`), and the coordinator input passes
  `webdav: () => secrets.readWebDav()`; no `vaultId` is produced.
- F1 (seed/adopt), F2 (local instruction effect) and P2 (read-only preview)
  were recorded blocked by `--abort-on-fail`; no further mutations were
  attempted after the failed gate. No snapshot or remote writes occurred.

## Routing

Real integration blocker between M7 connection storage and M6 coordinator
contract: either M7 must persist/generate a `vaultId` in the WebDAV record (or a
device-local vault ID setting the coordinator can read), or M6 must derive one
before requiring it. All P1–P21 remain blocked until the exact merged tarball.

Cleanup: both isolated instances stopped, run root removed, only the assembly/tarball
temp paths and shared crash logs (if any) remain; no user DSH/NAS/credentials touched.


## Second focused run (new M7/M6 pins)

Pins: M7 `028d628`, M4 `04af7b7`, M5 `3cb4dfa`, M6 `a9ef741`, M10 `ac351da`,
plan `ff10882`; tarball SHA-256
`12214252986d41d8628da70da4cbbce629385a4b52d10fbef73eb43950cbf341`.
Clean namespace confirmed absent before connect (PROPFIND 404).

- **PASS F0** first connection/paired gate: default `vaultId:'default'`, namespace
  `dshsync/v1/default/`, connect created the namespace, both peer records
  trusted, `writeStrategy:'etag'`.
- **FAIL F1** first seed: `dshSync/preview` returns HTTP 200 `result.ok:true`
  with value exactly `{"schemaVersion":1}` — no plan/status/observation. F2 and
  P2 were aborted with no further mutations.
- Initialized-vault diagnostic (synthetic collections only, no product records):
  same F0 pass and the same `{schemaVersion:1}` preview failure; F2/P2 aborted.

Likely integration effect: M7 `projectPreview` keeps only
`schemaVersion|plan|observation|confirmation|localOnly|settings`, so an M6
`blocked`/fault preview (status/operation/code/message) is projected down to
just `schemaVersion`; the underlying code is hidden. M6/M7 need to decide who
preserves the blocked envelope. No pass is claimed for F1/F2/P2.


## Third focused run (M6 b9e7103, newer M4/M10)

Pins: M7 `028d628`, M4 `699cbde`, M5 `3cb4dfa`, M6 `b9e7103`, M10 main
`f727960`, plan `ff10882`; tarball SHA-256
`a83e5a58444a6a7d18b8ab33f654a993eb78cf2bd44ca286edaa8452e0bac006`.
Clean namespace absent before connect (PROPFIND 404).

- PASS F0 (default `vaultId:'default'`, namespace created by connect, both
  owner records trusted, `writeStrategy:'etag'`).
- FAIL F1: `dshSync/preview` still returns exactly `{"schemaVersion":1}`; F2/P2
  abort with no further mutations. This is independent of M6 b9e7103, so the
  M7 preview projection must preserve `status/operation/code/message` (or the
  blocked envelope) before F1/F2/P2 can be exercised.
- M5 R3 candidate `f6dc728` (docs `3e84fa5`, 111 pass) reports real isolated
  rc.5 Host loaded-origin install/rollback and fixture SHA-256
  `5856dd9aeb2d284efbab3f98fb4e43665a73ec401cc645c445c5ef9570722cca`; use it
  in the next assembly once M7 preview fixing lands.


## Fourth focused run (M7 preview projection fix)

Pins: M7 `dd14c13`, M4 `4377cbf`, M5 `f6dc728` (final review pending), M6
`b9e7103`, M10 main `f727960`, plan `ff10882`; tarball SHA-256
`0a651ad7705d7e28b1917f1249715f7c2e019629684af9defcd44819030f08df`.

- PASS F0 (clean namespace, default vaultId/namespace, pair trusted, etag).
- F1 preview now exposes the real blocked envelope (projection fixed):
  `{schemaVersion:1,status:'blocked',operation:'preview',code:'invalid-settings',message:'categories must be an array'}`.
  This is an M7→M6 contract mismatch: M7 passes its settings flags object
  (`{plugins,instructions,skills}`) while M6 expects a category array
  (`normalizeCategories` rejects the object). F2/P2 aborted, no mutations.
- Expected fix: M7 map flags through M6's `categoriesFromSettings` (or M6 accept
  the flags object) before preview/apply; then re-run.


## Fifth focused run (M7 categories fix b30cb99)

Pins: M7 `b30cb99`, M4 `24d6842`, M5 `f6dc728`, M6 `b9e7103`, M10 main
`f727960`, plan `ff10882`; tarball SHA-256
`b6ec9acb7f6e62327305060fe1ad23fd297589b8f9ce1fa319fcfa6cef70455b`.
Fresh empty loopback DAV.

- PASS F0. F1 preview now returns a real M6 plan (not invalid-settings):
  `status:'noop'`, `plan.items.length=0`, `summary.total=0`,
  `firstJoin:true`, `confirmation.kind='initialize-publish'`,
  `seedRequired:true`. Apply with `seed:true` → `status:'noop'`,
  `changed:{local:0,remote:0}`, no remote revision.
- Fixture: synthetic `AGENTS.md` in both dsh-home/agents-home plus
  `agents/skills/focused-first-seed/SKILL.md`; direct M4 `captureSnapshot` on
  the same profile/roots returns 5 items, so the local capture items are lost
  between M4 capture and the M6 plan (or M6 first-seed is noop).
- F2/P2 aborted; no mutations. Next assembly planned with M6 `f662646`.


### f662646 rerun (same blocker)

M6 `f662646` with M7 `b30cb99`, M4 `24d6842`, M5 `f6dc728`, M10 main `f727960`,
plan `ff10882`; tarball SHA-256
`ca343a9d5b724e760e00343d8e55c94fcc8f5199cad20f17f50d5ce767973853`.
F0 still passes; F1 preview/apply still `noop` with `plan.items=0` and
`seed:true` apply `changed:{local:0,remote:0}`, while direct M4 capture on the
same profile/roots yields 5 items. Same exact owner DTO as b9e7103; no
mutations beyond the seed attempt.


## Sixth focused run (explicit bidirectional seed, M6 ca1c596)

Pins: M7 `b30cb99`, M4 `24d6842`, M5 `f6dc728`, M6 `ca1c596`, M10 main
`f727960`, plan `ff10882`; tarball SHA-256
`102c85b45f743c10827d0a4ba2130770d8ac9d1091c74a20851a8f4851489a89`.
Fresh empty DAV, managed wrapper omitted from focused runs.

- Default follow-server: preview `noop`, no confirmation/seed, guidance
  `waiting-for-initial-snapshot`; `apply(seed:true)` noop/no remote head.
- A explicitly `updateSettings({mode:'bidirectional'})` persisted; preview
  `ready` with seedRequired and plan items; `apply(seed:true)` → `applied`,
  remote revision created and independently unsealed with markers.
- B stayed follow-server; its next preview returns
  `stale-preview/head-generation-mismatch` because M7 sends
  `expectedHeadGeneration:null` and M6 treats null as explicit. First adoption
  blocked; F2/P2 aborted, no further mutations.

`

B adoption retest additions (pending fixed pin): plain preview must be read-only with real head/confirmation, a supplied wrong `expectedHeadGeneration` stays stale, adoption updates local bytes with no remote revision change.


## Seventh focused run (M7 db0ce91, M6 cfd7a88)

Pins: M7 `db0ce91`, M4 `fd049de`, M5 `c377b5f`, M6 `cfd7a88`, M10 main
`f727960`, plan `ff10882`. Fresh empty DAV.

- PASS M7 native helper in package (`S11`: mode 0755, SHA-256 `3e981e68…`).
- PASS F0 and A-side explicit bidirectional seed (plan ready, seed applied,
  archive marker verified).
- FAIL F1 at B first adoption: `apply` → `{status:'blocked',code:'projection-incomplete',
  message:'本机应用被拒绝，本机未修改。', replacement:{localCount:0,remoteCount:0,keys:[]},
  headGeneration:'ff224b84-…'}`. M6 `desktop-port.mjs` rejects when projected file
  omissions overlap changed/deleted files; the DTO does not expose the refusal
  reasons, so the exact omission is hidden. F2/P2 held; no further mutations.


## Eighth focused run (M6 f5745bf, M4 901fd61, M7 4682289)

Pins: M7 `4682289`, M4 `901fd61`, M5 `6a80e4c`, M6 `f5745bf`, M10 main
`f727960`, plan `ff10882`; assembled tarball SHA-256
`7d220cf7540b78a3c269334944bf7a179a7c2afccc59f93994cb84e8e81c55ff`. Fresh empty
DAV.

- S11 PASS: native helper `017b8b56…` mode 0755.
- F0 PASS; default follow waits; A explicit bidirectional seed applied and
  independently unsealed markers verified.
- B follow-server plain preview works (wrong supplied generation stale).
- B adoption `apply{confirmFirstPull}` → `unknown/local-apply-unknown`
  `local-state-mismatch-after-apply`, replacement 0, and **no expected files**
  (`agents/AGENTS.md`, `dsh-home/AGENTS.md`, `skills/focused-first-seed/SKILL.md`)
  on B when inspected before cleanup. `refusals` absent for unknown.
- F2/P2/P21 held; routed to M6.


## Ninth focused run (M7 72e9bd4 + M6 c0af466, canonical run root)

Pins: M7 `72e9bd4` (diagnostic projection pin, not reviewer-final), M4 `901fd61`,
M5 `6a80e4c`, M6 `c0af466`, M10 main `f727960`, plan `ff10882`; tarball SHA-256
`6aef7f1df77b7b66ee0e73e2e8d762972778e184862ac2e50afc6fcc7b560d7d`
(`/tmp/dshsync-assembly-72e9/dshsync-0.1.0-rc.1.tgz`). Fresh empty loopback DAV.
Newer pins were received but deliberately not substituted: M7 `68c8f8e`
(reviewer-c, tarball `36ac5876…`), M4 `b578fa6` (helper `02614ea6…`) and
`6f64752` (helper `6d67bc32…`).

Commands:

```
node scripts/acceptance/assemble-package.mjs --out=/tmp/dshsync-assembly-72e9 \
  --m7=72e9bd4 --m4=901fd61 --m5=6a80e4c --m6=c0af466 --m10=f727960 --plan=ff10882
node scripts/acceptance/run-acceptance.mjs --layers=dav,desktop,product \
  --tarball=/tmp/dshsync-assembly-72e9/dshsync-0.1.0-rc.1.tgz \
  --drivers=F0,F1,F2,P2,P21 --abort-on-fail --keep \
  --disclosure='fresh empty loopback DAV under canonical /private/tmp roots; pins …'
```

Environment blocker, found read-only (run roots under `/tmp`, retained
`/tmp/dshsync-acc-vaMBby` and `-DvVcuo`):

- B first adoption returned `blocked/projection-incomplete` with
  `refusals:[{area:"file",reason:"no-file-effects"}]`, `logicalWrites=3`,
  `desktopOutcome=null`, no B files, `journal={"present":false}`, head
  unchanged.
- Pre-apply cross-check rebuilt the same remote snapshot from its sealed
  revision (3 file items, 2 blobs, roots `agents-home`/`dsh-home`) and ran the
  packaged M4 `planSnapshotFiles` with B's roots: `plannedWrites=0`, omissions
  `root-ancestor-symlink` for both instruction roots and the skill root.
  macOS `/tmp` is a `/private/tmp` symlink and M4 refuses symlinked root
  ancestors by design, so this was an acceptance-environment defect.
- Separate M6 diagnosability bug: the unsafe-omission predicate compares
  `item.value.category` (value objects carry no category, only items do), so a
  real root omission degraded to the generic `no-file-effects`. Filed as a
  tower finding with code locations; not fixed here.
- Harness fix: `createRunRoot` now defaults to `realpathSync('/tmp')` and
  canonicalizes the root, so every instance home/agents path has no symlinked
  ancestor. Unit test asserts that property.

Canonical-root results (run root `/private/tmp/dshsync-acc-h74IK1`, kept):

- F0 and F1 PASS. A explicit `mode:bidirectional`, seed applied, archive marker
  independently unsealed. B stayed follow-server; plain preview `ready` with a
  real head/tag; wrong generation `stale-preview` without head change.
- B adoption `applied`: `changed:{local:3,remote:0}`, summary
  `pull=3, keep=2`, no refusal; `agents/AGENTS.md`, `dsh-home/AGENTS.md` and
  `skills/focused-first-seed/SKILL.md` materialized with marker bytes and mode
  `0644`; remote fingerprint unchanged around preview/apply
  (`053a270f…f6ba8`, head generation `0213323c-…`); journal settled to
  `last-committed.json`, `pending/operation/localTransaction` all null.
- F2 and P2 PASS: local instruction effect published and adopted with
  `remote:0` on the follower; preview left 88 local files and the head
  fingerprint `9b69ec27…95dd1` unchanged (plan `sha256:dac41e1b…`).
- P21 PASS after three harness corrections, each verified separately:
  1. a fresh `-p21` namespace needs both authenticated peer records, so A and
     B now `connect({pairWith:[A,B]})` there before seeding;
  2. remote inspection must read the `-p21` `basePrefix`, not the default
     namespace (otherwise the archive holds only the earlier seed);
  3. M4 canonical file modes are `0644` (non-executable), so the expected mode
     is `0644`, not the fixture's source `0600`.
  Approved-root result: broad/protected roots refused 3 times; sealed archive
  contains the skill marker and `notes.txt` and no profile/credential bytes;
  B materialized normal files (no symlink) with mode `0644`.
- Final full chain F0/F1/F2/P2/P21: 14/14 PASS, `acceptanceResult:"pass"`.

Earlier same-pin non-canonical attempts and their exact DTOs stay recorded
above in this section; they are environment/observation failures, not product
passes, and were not retro-credited.



## Tenth provisional coverage (newer pins, broad scenarios)

These are provisional diagnostics, not final merged-package acceptance. Each
package is immutable and its results stay separate.

Packages:
- `46f6051839…`: M7 `68c8f8e`, M4 `6f64752`, M5 `880f589`, M6 `c0af466`.
- `cd5f6672…`: M7 `3611b45`, M4 `a8d8aa1`, M5 `880f589`, M6 `7672aa1`
  (helper `6d67bc32…`, 0755).
- `2d8e1e33d2…`: M7 `ebe1ab8`, M4 `33d717e`, M5 `2284bfc`, M6 `2ef768a`.
- `a3a9923a21…`: M7 `ebe1ab8`, M4 `33d717e`, M5 `2284bfc`, M6 `83341ab`;
  identical bytes to M7's reported merged-pin tarball.

Harness fixes required to make these runs meaningful (all test-only):
- `F0` disables automatic follow after pairing. The default three-minute tick
  raced F1's file writes and produced `operation:auto,
  code:local-capture-incomplete` on both devices.
- `F1` keeps seeded test files in the disposable run root; its old cleanup
  made the devices diverge from their published base and produced false
  conflicts in later drivers.
- `P4` edited the same logical instruction on both devices; it now uses
  `agents-home` vs `dsh-home` instruction items and verifies both survive.
- `P5` never wrote the follower file; it now edits A and B instructions
  separately, and only compares target bytes (settings bookkeeping may move).
- `P9` expected an undo receipt for a remote-only push. M6 records ordinary
  undo for local applies; the test now publishes on A, adopts locally on B,
  then undoes on B with the remote fingerprint unchanged.
- `P6` seeds only after A is explicitly bidirectional and treats the product's
  `{status:"blocked", code:"passphrase"}` preview as the expected refusal.
- `P7` refreshes owner RPC clients after the rc.4→rc.5 relaunch and reconnects
  the upgraded device so its new version is registered in the peer record.
- `createProductSession` now exposes `managedLeaf`, `managedSource`,
  `installManaged`, `snapshotModule`, `transactionDriver`,
  `hostRollbackAction`, `readEffectiveLeaf`, `writeRowOverride`; without them
  P20 (and P8/P15 fixtures) were blocked before any product call.

Observed passes on these packages:
- F0/F1/F2/P2/P21 on `46f6051839…` (S11 needs
  `DSH_SYNC_ACCEPTANCE_NATIVE_SHA256=6d67bc32…`).
- F0/F1 and P3/P4/P10 on `cd5f6672…` (managed fixture and scheduled follow
  excluded from the focused run).
- P5/P9/P6 on `2d8e1e33d2…`: same-item preview conflict with byte-identical
  unresolved apply and explicit local resolution; follower pull then ordinary
  undo restoring local bytes with unchanged remote fingerprint; wrong
  passphrase `blocked/passphrase`, local and remote byte-unchanged, still
  unchanged after restart.
- P7 on `2d8e1e33d2…`: rc.4 follower preview `blocked/peer-version-mismatch`;
  upgrade to rc.5 plus reconnect makes the follower preview converge without
  changing profile dependency versions or order.

First blockers found:
- Managed tarball provenance: with the P20 HTTPS wrapper installed, the
  follower capture emits `plugin/acceptance-managed-agent-instructions
  provenance-unverified` (the M4 fallback literal is only reachable when
  capture inventory is absent). With M6 `7672aa1`'s corrected omission
  selector the follower preview is refused with `local-capture-incomplete`;
  M4 merged `33d717e` still emits the same literal on the fallback path. P20
  itself on `a3a9923a21…` stops earlier at the publisher preview with
  "no plan to publish the portable field" (no plan revision), so the
  publisher-side capture also lacks a trusted portable item for the managed
  row. This needs M5/M7 host-inventory verification; it is not a pass and no
  policy was weakened.
- International/native page flows remain unautomated: no native page driver
  exists, so RPC results never stand in for the real UI path.

Not run in this round: P11/P17/P18/P19 (scheduled follow, category rejoin,
follow preservation), P12/P13/P15/P8, and the final P1–P21 matrix on a final
package. Keep prior `/tmp` environment failures separate from these results.


## Eleventh resume: follow/rejoin and scheduler on `a3a9923a`

Exact package `/tmp/dshsync-assembly-8334/dshsync-0.1.0-rc.1.tgz`,
SHA-256 `a3a9923a2121f5db8b0f374a44c8320bd536a240458554e2161e516f5b0b3025`
(M7 `ebe1ab8`, M4 `33d717e`, M5 `2284bfc`, M6 `83341ab`, M10 `f727960`,
plan `ff10882`; native helper `6d67bc32…`, 0755). Run roots are canonical
`/private/tmp/dshsync-acc-*`.

- P19 PASS (`-7GdhIZ`): controlled instruction divergence while the category
  was disabled, re-enable required confirmation, follower adopted the server
  bytes with a replacement backup, remote fingerprint unchanged (zero push).
- P11 PASS (`-7GdhIZ`): follower kept local plugin copies with plugins
  disabled, real 3-minute follow produced no remote publication, stopping kept
  the remote unchanged.
- P7 PASS at the previous package (`2d8e1e33`, run `-46bJv5`): rc.4 follower
  preview `blocked/peer-version-mismatch`; relaunch to rc.5 plus an explicit
  `connect` re-registration converged without changing profile versions/order.
- P17 PASS (`-yarw2t`): real 3-minute automatic follow with no forced tick
  propagated A's `agents-home` edit to B and B's `dsh-home` edit to A while
  each kept its own bytes. Two harness corrections were needed: the
  original test edited the same logical instruction on both devices
  (automatic ticks correctly conflicted), and a 2×interval window was too
  short because the peer revision only lands on a device's next tick; the run
  now waits three intervals.
- P18 PASS (`-mVF4Rc`): two real automatic ticks left the same-item conflict
  paused; remote fingerprint unchanged and local conflict bytes intact.
- P22 owner semantics: enabling Follow is itself a settings change, so it must
  happen before the manual preview. With that order, P22 FAILS on M7
  `ebe1ab8` (`DSHSYNC_RECONNECT_REQUIRED`, run `-iHy3ut`/`-WqDbXx` predecessor)
  but PASSES on M7 `af6eda7`/`ce62fb47…` (`-WqDbXx`): one real blocked tick
  keeps the preview/choices/consent, and the original revision then applies
  with explicit local choices. This is owner-RPC semantics, not a native page
  pass.
- Managed provenance: `readOwnerInventory` (real owner
  `pluginInventory/list`) is now exposed to P20 and its failure message prints
  a bounded audit of the managed row. At old M5 `2284bfc` the owner DTO has
  207 `entries`; `include:agent-instructions` / `@deepseek-ai/dsh-agent-instructions`
  is `enabled:false` and its meta exposes only `title/description`, no
  `source`/`contentFingerprint`. Publisher preview fails with the masked
  envelope `{status:"blocked", code:"unexpected"}` and `lastResult=null`. M5 R8 `bcac71b` says installed dependencies outside bundle
  selection now carry computed `source` and `contentFingerprint`; a candidate
  package `42908a4b…` (M7 `3bfdbb5`, M5 `bcac71b`, M6 `069775a`) is assembled
  for that retest. Note M6 `069775a` is a branch diagnostic, not merged; final
  packages still target merged pins.
- Native page: the dedicated test instance's normally served UI opens (title
  DeepSeek Harness) but lands on workspace selection; no direct sync/Plugins
  route was found, so no native first-adoption pass is claimed. Token and
  cookies stayed in the disposable test instance only.
- M5 R8 also has an independently confirmed stage-directory installer issue
  (local tarball path resolved relative to the stage directory at the current
  acceptance-stage depth); Tower assigned it to M5 as a product issue. Not
  worked around here.

Still pending: P17/P18 final scheduler runs, P22, P20 on old/new provenance pins,
P8/P12/P13/P15, and the final P1–P21 matrix on a final merged package.


## Twelfth checkpoint: native renderer, quit-modal triage, exact process ownership

- The user-visible quit/welcome window belonged to disposable orphaned test
  app `dqBLHg` (parent 1, no `report.json`, test-only user-data), plus a second
  orphan from completed run `FSfkz4`. The ordinary user app PID 14056 was only
  identified, never signalled. No UI quit/close action was sent; after recording
  ownership, only those two orphaned test engines were terminated. No live run
  was interrupted and no data outside `/private/tmp/dshsync-acc-*` was removed.
- Native renderer on a disposable instance: normally served UI → sidebar
  “插件” → “已安装插件” → “查看 dshsync” renders the real dshsync
  v0.1.0-rc.1 plugin page (version, sync documentation, installed row). The page
  detail view did not render the connect/preview/apply controls, so this is
  renderer reachability, not a native sync-page pass. No token or cookie was
  recorded; no user profile was used.


## Thirteenth checkpoint: real native first adoption

Package `a3a9923a…` (M7 `ebe1ab8`, M4 `33d717e`, M5 `2284bfc`,
M6 `83341ab`), run root `/private/tmp/dshsync-acc-56aZZy`, driver `N0`.
A dedicated test instance was held after an A-side seed while B remained
unadopted; `N0` wrote the exact B `mainPid`/root and waited for a release file.

Native actions actually completed with KimiCU targeted by that test PID (never
the user app or shared bundle id):

1. Welcome `添加 API Key` → `稍后配置` (no key entered; the user-confirmed
   title was rendered as `稍后配置` in rc.5).
2. Account menu (`账号菜单`) → `设置` → `内置插件` → tab `DSHSYNC 同步`.
3. The page rendered the real owner state: WebDAV/passphrase configured,
   mode follow-server, interval off, all three categories on, device IDs,
   and an automatic first-join preview `可应用` / `first-join-server-authority`
   with summary `total=5, keep=2, pull=3`.
4. `采用服务器快照` checkbox observed 0 → clicked → AX value 1.
5. `立即同步` clicked; it became disabled afterwards while `撤销上次同步`
   became enabled.

The N0 hold then verified B materialized `agents/AGENTS.md`,
`dsh-home/AGENTS.md` and `skills/native-first-seed/SKILL.md` with the seed
marker and mode `0644`, and the remote fingerprint stayed
`ec09da17…48c4` (zero follower publication). N0 PASS, 11/11; the test
instances exited normally (0 test processes remained, user PID 14056 alive).

## Fourteenth checkpoint: P20 provenance on M5 R8 and native welcome wording

- P20 on package `42908a4b…` (M7 `3bfdbb5`, M4 `33d717e`, M5 `bcac71b`,
  M6 `069775a` branch diagnostic) still stops at the publisher preview with
  `{status:"blocked", code:"unexpected", message:"同步操作失败。"}` and
  `lastResult=null`. Owner `pluginInventory/list` returns 207 `entries`; the
  managed row is `include:agent-instructions` /
  `@deepseek-ai/dsh-agent-instructions`, `enabled:false`, meta keys only
  `title/description`, no `source`/`contentFingerprint`. The owner DTO is a
  different view from M5's adapter inventory, so it cannot by itself prove the
  R8 provenance fields; the masked `unexpected` remains the exact blocker.
- Native welcome on rc.5 rendered `添加 API Key` then `稍后配置` (not
  `稍后再试`); no exit confirmation was present for the disposable instance,
  so the user-supplied “退出 first” step had nothing to accept. Actual steps
  are recorded in the thirteenth checkpoint; no ordinary app was touched.

## Fifteenth preparation: external first publish, folder binding, rollback measurement

Preparation only — no live server, package, or Desktop was used; the
`dsh备份` named collection on the user's Docker WebDAV was neither touched nor
planned for test cleanup.

- `scripts/acceptance/lib/external-publish.mjs` adds the external first-publish
  driver: the publisher writes a local marker, publishes through the real owner
  RPC, the published head and sealed revision are read back from the server and
  unsealed independently, a second device adopts them, and the published bytes
  must stay identical while the follower publishes nothing.
- The product's WebDAV base URL is always `<owned collection>[/<folder>]`; a
  folder is one safe path segment, and the plain-HTTP approval key is the
  percent-encoded canonical path the product stores.
- External P14 now rotates credentials onto a child of the owned collection
  and approves that exact endpoint on its own owner.
- External P8 runs the test-only host fixture transaction, restarts the
  isolated instance and re-reads the owner inventory, then stays blocked with
  the measurement: the final package still has to exercise its own in-product
  transaction.
- Tests use a deterministic in-memory DAV and synthetic sealed archives only.

- Read-through fixes on the first-publish and rotation proofs: a publisher or
  follower apply that is not `applied` blocks instead of passing; the publisher
  marker must be present in the independently decrypted archive and credential
  values must be absent; the follower file must carry the published bytes with
  mode 0644; the published head and revision bytes must be unchanged after the
  follower adopts; the named child must answer 404 before the product connects
  and 207 after the first publish. Credential rotation approves the exact child
  endpoint before the password rule is consulted, compares canonical UTF-8
  paths, stores configuration only, and restores the original binding.
- External runner integration fixes: `runProductLayer` receives the folder as
  an explicit parameter, external runs resolve their drivers through
  `externalRunPlan` (so a selected F3 really executes), the first-publish
  proof must precede every publication case and the version-skew case, and the
  binding-changing cases run last and separately. The invalid-head repair
  preparation proves on a disposable synthetic fixture that the exact replaced
  bytes reach quarantine and the replacement revision stays readable; the live
  repair case stays blocked until the exact contract and package exist.
- External integration follow-up: logical (decoded) paths are used internally
  and the scoped helper percent-encodes each segment on the wire, so the
  named `dsh备份` child is never handed to the helper pre-encoded. F3 and the
  version-skew case P7 must run in separate owned sessions (F3 needs a
  same-version pair; P7 starts at skew), and combining them is refused at
  preflight. A cross-run coverage aggregator (`lib/coverage.mjs`) counts only
  live `pass` results from the same package SHA with verified installed
  evidence; blocked, failed, not-run and foreign-package results never count.
  Named provisioning prepares the M7 `provisionWebDavCollection` owner action
  (404 check, save both bindings, provision once, confirm 207) and is only
  invoked when the run explicitly asks for it.
- Runner/contract follow-up: `runProductLayer` receives `externalProvision` as an
  explicit parameter (the previous `options.externalProvision` reference to a
  main-local binding is gone), the owner provisioning action is exposed by the
  product RPC only when the installed contract declares it, and provisioning
  follows M7's final contract: approve the exact child endpoint, save the
  binding, then `provisionWebDavCollection({expectedUrl, collection})` with the
  M7-shaped response (`collection`, `collectionUrl`, `parentUrl`, `created`,
  `alreadyExisted`). A missing folder, a missing owner capability or a
  collection URL that differs from the approved endpoint is refused before any
  server write. Coverage now reads a structured `install` record (package
  SHA-256 plus per-profile installed evidence) instead of prose, so runs from
  fixture or pre-integration builds can never count as live coverage.
- Managed fixture contract (`lib/managed-contract.mjs`): the synthetic HTTPS
  managed wrapper now has an explicit owner-side contract (exact version, row
  id and slot, field/value, byte fingerprint) and two verifiers —
  `verifyManagedEvidence` (version, bundle membership, managed row present,
  row slot unchanged across a transition, exact content fingerprint, portable
  config value, and no `provenance-unverified` omission) and
  `verifyRollbackEvidence` (v1 committed, broken v2 `install-failed`, rolled
  back with `previousUsable`, prior version still active, unchanged order and
  profile digest). These describe the measurements a live run must produce;
  they never convert a blocked case into a pass by themselves.
- External coverage (`aggregateExternalCoverage`) is now tied to real external
  runner reports: a run contributes only when its install record matches the
  expected package SHA for both profiles, its owned-collection cleanup (S12) is
  confirmed, and native packaging evidence exists for both installed
  profiles; otherwise the run is listed as unverified and contributes nothing,
  while blocked/failed cases stay visible. The runner records
  `report.install` and `report.packaging` (per-profile client bundle digest).
- Attach-only mode prepared (no launch/quit/relaunch): `lib/attach.mjs` reads
  the process and listener tables only, finds already-running Desktop instances
  under one acceptance root, identifies each instance's own `--user-data-dir`
  and its owner Host process plus the single listening port it owns, and
  validates the pair. A missing owner host, a shared user-data directory, a
  shared port, a duplicate instance or an instance outside the acceptance root
  is reported as a concrete blocker; the user instance is never a candidate
  because the acceptance root is required. Nothing in this path launches,
  stops, signals or writes to a process.
- Attach-only runner integration (`lib/attach-run.mjs`): an attachment is only
  built from explicit descriptors (role, exact acceptance root, instance letter,
  main pid, owner host pid, owner port); a descriptor that does not match the
  observed process/host/port is refused with a role-specific problem, and shared
  homes or ports are refused. The plan has no lifecycle action at all, ordinary
  cases run as-is, and cases that intrinsically need a restart, a new package or
  an interactive window (P7/P8/P15/P20/N0) are returned as blocked with a
  concrete reason. `assertNoLifecycleActions` rejects launch/quit/kill/relaunch/
  install/upgrade/profile-cleanup/forget actions, so the attach path cannot
  stop, install into or clean an attached profile.
- Attach-only acceptance entry is now runnable: `scripts/acceptance/run-attach.mjs`
  takes explicit descriptors (`--a-root/--a-pid/--a-host-pid/--a-port` and the
  same for B), a case list and the approved package content digest. The profile
  path is resolved from the observed trusted Host argv, never from a label
  alone; the installed `dshsync` package content is digested over its real
  files (relative path, mode, bytes) and must equal the approved digest — a
  same-semver label or a copied tarball hash is not accepted. The entry graph
  imports no install/launch/desktop-cleanup code and has no delete/forget path;
  a test asserts that. Ordinary cases are planned for the attached pair and
  lifecycle cases (P7/P8/P15/P20/N0) are reported blocked.
- Attach-only measurement hardening: the installed package is only hashed
  after exact canonical containment is proven — the profile must resolve inside
  the expected acceptance root, the `node_modules/<pkg>` entry may be an
  in-profile symlink resolved exactly once, and every file inside must resolve
  inside the package itself (a link escaping the package is reported as
  unverifiable rather than hashed through). The acceptance role is independent
  of the observed instance letter, so two instances from different owned roots
  can fill role A and role B; two descriptors claiming one role are refused.
