# M8 acceptance — exact-package audit checkpoint

Date: 2026-11-30 · machine: local macOS arm64 · app: `/Applications/DeepSeek Harness.app` 0.2.2-rc.5 (both user instances left running throughout) · branch: `feat/dshsync-two-isolated-desktops-webdav-acc` · base: `main`

This file records what is **observed** about the exact package under test and the
real two-desktop layout. It is an audit checkpoint, not a pass record: no
dual-Desktop scenario is marked as formally accepted here, and every
candidate/simulation result reported so far is explicitly excluded from that
count.

## 1. Exact package identity (closed chain)

The package under test is the tarball
`.artifact-candidates/dshsync-0.1.0-rc.1-f0de12e.tgz`.

```
$ shasum -a 256 '/Users/orion/Documents/AI项目/同步/.artifact-candidates/dshsync-0.1.0-rc.1-f0de12e.tgz'
ca0a01c7ba8cc35d520fa6bbdc4cf6810f5db97dd698a307891970e4d2797ec7
```

The tarball holds 176 entries under `package/` (`README.md`, `cordis.patch.yml`,
`package.json`, `src/…`). Its **content-tree** digest was computed with the
harness's own function — `packageContentDigest` in
`scripts/acceptance/lib/attach-entry.mjs:12`, which hashes
`relative-path\0mode\0` + bytes over the sorted file list — so the number below
is the same number the harness compares against:

| tree | files | content digest |
| --- | --- | --- |
| tarball `package/` | 176 | `sha256:db2de200ceb35d88afe251ad546410e0d13a7c81a52365a749cea216bc295d10` |
| role A installed `node_modules/dshsync` | 176 | `sha256:db2de200ceb35d88afe251ad546410e0d13a7c81a52365a749cea216bc295d10` |
| role B installed `node_modules/dshsync` | 176 | `sha256:db2de200ceb35d88afe251ad546410e0d13a7c81a52365a749cea216bc295d10` |

`verifyPackageContainment` (`scripts/acceptance/lib/attach-containment.mjs`)
returned `ok=true` for both roles, and both installed trees are real
directories (not symlinks) inside their own profile.

Consequences, stated precisely:

- The tarball whose bytes hash to `ca0a01c7…` is the **same content** that is
  installed on both desktops. The two digests are different measurements — tar
  file bytes versus installed tree bytes — and both are recorded so they are not
  confused later.
- The approved `--expected-digest` for an attach run is
  `sha256:db2de200ceb35d88afe251ad546410e0d13a7c81a52365a749cea216bc295d10`.
- The installed package version is `0.1.0-rc.1` on both roles; the hosting
  Desktop build is `0.2.2-rc.5` on both roles. The package is *older* than the
  host application and that is the intended configuration for this acceptance.

## 2. Source provenance of the tarball

| ref | what it is |
| --- | --- |
| `f0de12e` | the pack commit the tarball is named after |
| `8db0fdd` | the `main` tip the regression run was executed on |

```
$ git diff --name-status f0de12e 8db0fdd
M	test/vault/vault-store.test.mjs
```

The only difference between the pack commit and the regression tip is one test
file. No packaged source changed, so "the package source" is identical between
the two refs. The two regression counts below are therefore from the same
package source and must not be conflated.

## 3. Regression counts (kept separate, as required)

| when | tip | tests | pass | fail | skip |
| --- | --- | --- | --- | --- | --- |
| at pack time | `f0de12e` | 1682 | 1679 | 0 | 3 |
| at the current `main` | `8db0fdd` | 1683 | 1680 | 0 | 3 |

Command: `node --test --test-reporter=spec 'test/*/*.test.mjs'`. The three skips
are the stock Apache integration tests, which are opt-in.

The attach harness's own unit suite was re-run on this branch during this audit
and is green: `node --test test/e2e/attach*.unit.test.mjs` → 22 tests, 22 pass,
0 fail.

## 4. The real two-desktop layout

Two independent acceptance roots are running:

```
role A: root /private/tmp/dshsync-acc-lIuPl5   Desktop pid 37587   Host pid 37598   Host port 64148
role B: root /private/tmp/dshsync-acc-ZHWdfb   Desktop pid 37837   Host pid 37871   Host port 65028
```

Ports were read only, with `lsof -nP -iTCP -sTCP:LISTEN`. No process was
started, stopped, signalled or otherwise operated.

**Both roles use the observed directory letter `B`.** Each root contains both
`instances/A` and `instances/B`; `instances/A` is a leftover from an earlier
layout and is not the live instance. The live mapping is:

| role | root | observed instance | profile |
| --- | --- | --- | --- |
| A | `/private/tmp/dshsync-acc-lIuPl5` | `instances/B` | `…/instances/B/home/profiles/desktop` |
| B | `/private/tmp/dshsync-acc-ZHWdfb` | `instances/B` | `…/instances/B/home/profiles/desktop` |

The role letter and the observed instance letter are **independent**. Role A
uses instance `B` here; role B also happens to use instance `B`, but its role
does not require that letter.

## 5. Installed package inventory difference

| role | `node_modules` entries | Archify |
| --- | --- | --- |
| A | `dshsync` | absent |
| B | `@tt-a1i`, `dshsync` | `@tt-a1i/archify-dsh` 1.1.0 |

Only the `dshsync` package itself is in scope for the exact-package audit, and
it is byte-identical on both roles (§1). The Archify difference is a separate,
intentional asymmetry of the two fixtures.

## 6. Role B — formal package preview (observed, not a dual-Desktop pass)

A focused preview against the formal package on role B completed with one pass.
A fresh AX observation afterwards showed:

- `total=3`, `keep=3`, `pull=0`, `push=0`, `conflict=0`
- all three rows (`bundles`, `order:rows`, `plugin:@tt-a1i/archify-dsh`) are `keep`
- `base`, `local` and `remote` digests are equal
- `docker exec sha256sum head.json` is `e3068f4c12725c4141b769e931985a1e876720d12aa125b3fbfa8612272e062d`
  both before and after
- both rc.5 peers are authenticated in the UI

Nothing was published. The `lastResult=applied` value visible in the GUI is
historical seed state, not the result of this preview.

This is a **single-role preview**, so it is not counted as a dual-Desktop
acceptance.

## 7. Role A — pending legacy request (state only)

Role A's `.dshsync` state holds one pending legacy request. A read-only check
recomputed the exact profile controls digest and compared it with the WAL's
`approvedTransactionDigest`: the approved digest exists but does not match the
current value. The only persisted receipt is `last-committed.json`, whose
reported wire attempt identity and `rawBeforeDigest` both disagree with the
pending WAL. The WAL contains no `desktopDispatch` and no token.

Conclusion: there is no evidence in the state that would allow this legacy
request to be cleared or re-authorised, so it was left untouched. No content of
that state is reproduced here.

This is a **product-level blocker for role A**, independent of the package
audit: role A cannot reach a clean first-adoption state on its own.

## 8. Native backup directory picker unavailable on the rc.5 host (new blocker)

The native backup area is not configured on role B, and the native UI path to
configure it fails on the formal package. After an AX click on "选择文件夹",
no file dialog appeared and the GUI reported:

```
typert gateway: directoryPicker/pick: active Service "directoryPickerController" is unavailable
```

The state remains "no directory selected" and **no backup setting was written**.

Consequences:

- The "local backup directory configured" acceptance item cannot be completed
  through the native UI on this host build.
- The error identifies an unavailable picker service; whether the gap is in
  the rc.5 host or package registration remains unverified. Separating those
  possibilities requires a dedicated investigation outside this branch's scope
  (`test/e2e/**` and `scripts/acceptance/**`).
- No workaround was applied and no product code was changed here.

## 9. Harness contract check: instance letters vs. acceptance roles

Two harness functions disagree about what an "instance letter" is, and the
difference matters for the real layout in §4.

`collectAttachedInstances` (`scripts/acceptance/lib/attach-run.mjs:18-63`) —
**the function the acceptance entry actually runs** — resolves `home`, `agents`
and `workspace` from *each descriptor's own* root and the *observed* instance
letter, and its comment states the rule explicitly: "the role is the acceptance
role; the instance letter is only the observed directory name and may repeat
across independent roots". It also enforces role uniqueness, home uniqueness and
port uniqueness. Against the real layout it resolves role A to
`/private/tmp/dshsync-acc-lIuPl5/instances/B/home` and role B to
`/private/tmp/dshsync-acc-ZHWdfb/instances/B/home`. The two homes and owner
ports differ, so this function's uniqueness checks pass; that alone does not
prove every isolation property.

`validateAttachedPair` (`scripts/acceptance/lib/attach.mjs:84-107`) — **not
called by any production path**; the only references in the repository are
`test/e2e/attach.unit.test.mjs:48,51,57` — hardcodes the assumption that one
instance lives under `instances/A` and the other under `instances/B` of a
*single* shared acceptance root, and accepts only candidates whose observed
letter is `A` or `B`. Under the real layout (§4) that assumption never holds:
both roles observe `B`, and the two roots are independent.

This is recorded as a **fact about the harness**, not repaired in this
checkpoint. The reason is that the contradicted function has no production
caller: the acceptance entry path is `run-attach.mjs` → `runAttachEntry` →
`collectAttachedInstances` → `attachPlan`, and that path is already correct for
the real layout. Changing a dead validator and its expectations would add
motion without changing any acceptance outcome, so the correction is proposed
rather than performed here.

`scripts/acceptance/run-attach.mjs:21` sets `instance: role` in each
descriptor. That is also harmless for the same reason: `collectAttachedInstances`
never reads `descriptor.instance`; it derives the instance from the observed
`--user-data-dir`.

## 10. Read-only attach plan and recipe for the tower

The CLI's plan mode reads the process and listener tables, the installed package
files and their containment; it does not operate either Desktop or contact the
remote collection. The following command was run without `--execute`:

```
node scripts/acceptance/run-attach.mjs \
  --a-root=/private/tmp/dshsync-acc-lIuPl5 --a-pid=37587 --a-host-pid=37598 --a-port=64148 \
  --b-root=/private/tmp/dshsync-acc-ZHWdfb --b-pid=37837 --b-host-pid=37871 --b-port=65028 \
  --expected-digest=sha256:db2de200ceb35d88afe251ad546410e0d13a7c81a52365a749cea216bc295d10 \
  --cases=P1,P2,P3,P4,P5,P6,P9,P10,P11,P12,P13,P14,P16,P17,P18,P19,P21,P22,P23,P24,P25
```

It exited 0 and reported `status=ready`, `problems=[]`, 21 supported case IDs,
`blocked=[]`, and `lifecycle=none`. For these observed processes, this confirms
that the entry resolved both Host profile paths, checked package containment and the
approved content digest, and found distinct declared homes and owner ports.
Those process IDs and ports are point-in-time observations and must be checked
again before any later use.

This is **planning only**: none of the 21 cases was executed by this command,
and the planner's `supported` label does not establish that a scenario passes
or that an execution driver is available. In particular, this result is not a
dual-Desktop acceptance pass.

`--cases` takes a comma-separated list. The planner reports `P7`, `P8`, `N0`,
`P15` and `P20` as blocked in attach mode because their declared requirements
need lifecycle or interactive actions (`scripts/acceptance/lib/attach-run.mjs:65-71`).
The CLI supplies no execution dispatcher, so passing `--execute` after a
successful preflight reports "no execution dispatcher is available in attach
mode" and stops.

## 11. What is explicitly not claimed

- **No dual-Desktop scenario is marked as formally passed.** The two-desktops
  WebDAV acceptance is still open.
- The role B preview in §6 is single-role and does not satisfy the two-desktop
  requirement.
- Any candidate or simulation result observed earlier in this mission is
  excluded from the acceptance count.
- The harness unit suite passing (§3) is a harness-health statement, not a
  product acceptance statement.

## 12. Open items and blockers

1. **Role A pending legacy request** (§7): no evidence exists to clear or
   re-authorise it. Needs a product decision or an explicit reset path.
2. **Native backup directory picker unavailable on the rc.5 host** (§8): the
   local-backup-directory item cannot be completed through the native UI.
   Needs a dedicated fix mission to establish whether the gap is host-side or
   package-side.
3. **The complete final-package two-desktop acceptance**: not run and not passed.
4. **Harness correction proposal** (§9): `validateAttachedPair` encodes a
   single-root `A`+`B` assumption that the real layout contradicts. It has no
   production caller, so it is proposed as a follow-up rather than changed
   here; if it is changed later, the three call sites in
   `test/e2e/attach.unit.test.mjs` and the 22-test harness suite must be
   updated together.
