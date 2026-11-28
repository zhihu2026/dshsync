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
