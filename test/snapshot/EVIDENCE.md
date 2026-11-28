# M4 evidence — portable snapshot and privacy boundary (review round 28)

Environment: Node v22.22.3 on macOS. No package manifest, no third-party
dependencies. Sources: `src/snapshot/*.mjs`; tests: `test/snapshot/*.test.mjs`.

Scoped command (also Tower’s requested form):

```sh
cd .tower/worktrees/wt-4
node --test 'test/snapshot/*.test.mjs'
```

## RED

1. Before implementation, behavior files failed at import
   (`ERR_MODULE_NOT_FOUND`; `/tmp/m4-red-*.log`); with utility-only stubs,
   capture 0/5, files 1/7, restore 0/7 (`/tmp/m4-red2-*.log`).
2. After review round 1, `test/snapshot/review.test.mjs` was added with 17
   assertion-level tests against the then-current implementation. All 17 failed
   (`/tmp/m4-review-red.log`) before the code changes: typed default rc.5 leaves,
   unsafe provider URL values, object subtree replacement, inventory/patch-id
   ordering, DSHSYNC self-exclusion, approved Magpie roots, read-only plan only,
   root/ancestor link reporting, archive layout, work/omission budgets, refused
   row creation, shared source validation and the versioned staged fingerprint.
3. After reviewer-b, `test/snapshot/review-b.test.mjs` added 10 more
   assertion-level tests; all 10 failed on tip 1997670 (`/tmp/m4-reviewb-red.log`) before
   the round-3 fixes.
4. After reviewer-c, `test/snapshot/review-c.test.mjs` added 12 protective tests;
   all 12 failed on tip d38d851 (`/tmp/m4-reviewc-red.log`) before round-4 fixes:
   protected marker/flat/home reads and M2 ZIP leakage, raw row conditions,
   managed disabled rows, self/protected projection, exact source agreement,
   decoded provider/dictionary semantics, and archive directory prefix/manifest mode.
5. After reviewer-d, `test/snapshot/review-d.test.mjs` added 12 protective tests;
   all 12 failed on tip d424762 (`/tmp/m4-reviewd-red.log`) before round-5 fixes:
   whole-home trust and `.SSH` case paths, slot-aware negative membership,
   conditional omissions/target conditions, protected/unverified target occupants,
   canonical source syntax and incomplete target provenance, category escape,
   rejected-marker omissions and prototype-named provider routes.
6. After reviewer-e, `test/snapshot/review-e.test.mjs` added 10 tests on tip
   ed6c520 (`/tmp/m4-reviewe-red.log`): **9 assertion-level failures and 1
   compatibility test** (`/tmp` known macOS alias) that already passed. The prior
   review-d arbitrary ancestor fixture was corrected to require approval.
7. After reviewer-f, `test/snapshot/review-f.test.mjs` added 6 tests; all 6 failed
   on tip 3459010 (`/tmp/m4-reviewf-red.log`) before round-7 fixes: private Profile
   control roots under a broad approval, self alias in bundle order, order
   shape/identity/duplicate validation, target-aware projected order, unlistable
   directories, and M5 single-segment/whitespace source parity.
8. After reviewer-g, `test/snapshot/review-g.test.mjs` added 6 tests. The exact
   reviewer-g baseline **6894cf7** was checked with a reconstructed overlay: the
   tests (authored after the review) were copied into a Git-archive checkout and
   run there. All 6 failed with ordinary `ERR_ASSERTION` behavior failures — no
   missing exports/API stubs — in `/tmp/m4-reviewg-6894-red.log`:
   linked Profile control backing files; target-installed self aliases/conditions
   in projected order; absent-vs-empty order (`present`); rc.5/M5 single-segment
   Git + alias descriptors + WHATWG rejection; refused dependency slots in bundle
   order; structured row identity/enablement and duplicate order keys. Reviewer-g's
   original findings were independently reproduced by the reviewer; this overlay
   is reconstructed for worker-side provenance, not contemporaneous with 6894cf7.
9. After reviewer-h, `test/snapshot/review-h.test.mjs` added 4 tests. They were run
   against an exact Git-archive checkout of **dc69e177** (reconstructed overlay,
   tests authored after review; no compatibility cases in this set). All 4 failed:
   3 ordinary behaviour assertions and 1 `TypeError` on `source:null`; no missing
   exports. Log `/tmp/m4-reviewh-dc69-red2.log`. Reviewer-h independently
   reproduced the same findings.
10. After reviewer-i, `test/snapshot/review-i.test.mjs` added 3 tests and was run
    at the exact reviewed tip **0e1b579** (contemporaneous, `/tmp/m4-reviewi-0e1b-red.log`):
    **1 compatibility test passed** (active Profile control hard link already refused
    by identity) and **2 assertion-level behaviour failures** — Profile backup,
    home `.env` and plugin-config credential-store hard links plus an unverified
    multiply linked resource entered blobs/entries/ZIP; and a slot-only exclusion
    was closed over the canonical name, so `sibling` was blocked and explicit-empty
    order removal depended on installed-record order. No missing exports.
    Reviewer-i independently reproduced the same findings.
11. After reviewer-j, `test/snapshot/review-j.test.mjs` added 4 tests and was run at the
   exact reviewed tip **35d23a2** (contemporaneous, `/tmp/m4-reviewj-35d23-red.log`):
   **all 4 failed with ordinary `AssertionError`** — the initial timestamped Profile
   backup and a relative credentials-local path resolved against the trusted Host cwd
   still entered blobs/M2 ZIP; ordinary `dshHome`/`agentsHome`/`customSkillDirs` config
   made authorized homes private; a canonical-derived slot string (`peer`) blocked the
   independent package whose real name is `peer` and changed explicit order results with
   installed-record order; and 64 recovery copies were probed despite `maxVisitedEntries`
   without a fail-closed result. A fifth post-RED guard covers a relative credential
   path with no trusted cwd.
12. After reviewer-k, `test/snapshot/review-k.test.mjs` added 4 tests and was run at the
   exact reviewed tip **04af7b7** (contemporaneous, `/tmp/m4-reviewk-04af-red.log`).
   All 4 failed with ordinary assertion/type failures, but this run is a
   **classification/fail-closed/reserved-slot/budget regression only**: the resolver
   fixtures put their stores outside the approved skill library, so the first resolver
   variant stopped at its omission assertion (`symlink-outside-approved` versus
   `private-profile`) before `assertPrivate` or the other variants ran. Raw/M2 ZIP
   inclusion for the three resolver variants is reviewer-k's **separate independent
   synthetic archive observation**, not something this checked-in RED established.
   The remaining checked-in cases cover redacted fail-closed for unknown forms,
   reserved-slot install admission and provider materialization over budget.
13. After reviewer-l, `test/snapshot/review-l.test.mjs` added 1 resolver-level parity
   test using inert strings only. It was run against `4377cbf` after the provider
   helpers were consolidated unchanged into `src/snapshot/providers.mjs`
   (`/tmp/m4-reviewl-4377-red.log`): an already-absolute `path` such as
   `/fixture/host/work/../provider.txt` was passed through as
   `/fixture/host/work/../provider.txt`, while tagged rc.5 `resolve` selects
   `/fixture/host/provider.txt`. This is an ordinary `AssertionError`; no filesystem
   entry, archive or credential content was read.
14. After reviewer-m, `test/snapshot/review-m.test.mjs` added 3 tests and was run at the
   exact reviewed tip **699cbde** (`/tmp/m4-reviewm-699-red.log`): **all 3 failed with
   ordinary `AssertionError`**. The **actual first failures** were: the resolver test
   stopped on the plain marker, where the parent returned `{paths:[]}` instead of
   `{incomplete:true}`; the extraction test stopped on the same plain marker, where the
   parent returned `{paths:[],complete:true}` instead of `complete:false`; and the
   capture test stopped at its first file-item assertion, because capture admitted
   ordinary skill files. Later assertions — the marker carrying a literal `path`, the
   array root, the literal empty resolver control, the extraction empty control and the
   capture omission assertion — were **not reached** in that RED run. Independent pure
   resolver/extraction calls separately confirmed that the parent returned
   `{paths:['/fixture/provider.txt']}` for the marker-plus-path, returned `{paths:[]}`
   for an array root at that parent (only the fix makes it `{incomplete:true}`), and
   returned the literal empty default `{paths:[]}` / `complete:true`; those
   are separately checked controls and branches, not first-RED evidence. No expression
   was evaluated and no credential content was used.
15. After reviewer-n, `test/snapshot/review-n.test.mjs` added 1 opened-handle binding test
   using inert stat-shaped objects only (no handle is opened and no bytes are read). It
   was run against the exact reviewed tip **24d6842** (`/tmp/m4-reviewn-24d-red.log`):
   the first assertion that failed was the identity disagreement expected to return
   `approved-object-mismatch`, which the parent seam returned as `undefined`; the
   matching-identity control assertion had passed, while the non-regular-file and
   missing-approved-observation assertions were not reached. Those controls and branches
   were separately verified on the fix. The unchanged test cannot run verbatim against
   the exact parent: its named `approvedHandleReason` export does not exist there, so a
   parent replay fails at import/export resolution, not at an assertion. The recorded
   assertion-level RED used a mechanical seam that exported the same helper returning
   `undefined` (the parent's behavior) and then failed at the mismatch assertion; the
   assertion is therefore baseline-adapted, distinct from a verbatim-parent replay.
16. After reviewer-o, `test/snapshot/review-o.test.mjs` added 1 approved-directory-chain
   binding test using inert chain/identity records only (no directory is opened, raced or
   read). It was run against the exact reviewed tip **0013837**
   (`/tmp/m4-reviewo-001-red.log`) through the same kind of mechanical seam: the chain
   comparison helper was exported returning `undefined` (the parent's lexical-only
   behavior). The first failing assertion was the replaced nested-directory case expected
   to return `approved-directory-changed`; the matching-chain control had passed, while
   the missing-chain and incomplete-observation assertions were not reached. Those
   branches and the successful normal capture path were separately verified on the fix.
   Platform capability check on this macOS/Node v22.22.3: `O_DIRECTORY`/`O_NOFOLLOW`
   opens work, but Node exposes no dirfd-relative `openat` and `/dev/fd/<dirfd>/<child>`
   does not traverse on macOS (ENOENT), so the supported model is held directory handles
   plus a post-open identity re-observation; unprovable hops fail closed.
17. After reviewer-p, `test/snapshot/review-p.test.mjs` added 4 tests and was run at the
   exact reviewed tip **fcddcd8** (`/tmp/m4-reviewp-fcd-red.log`): **0 pass, 4 fail**.
   The actual first failure of test 1 was the root-relative `..assets` skill marker key
   (omitted at that tip); its `..assets` resource and both AGENTS controls were not
   reached and are separately verified on the fix. Tests 2–4 failed because no native
   artifact/module existed at the parent (spawn/import failure), not as assertion-level
   replays; they cover the universal executable + ordinary anchored read, a FIFO leaf
   refused without waiting, and anchor-identity disagreement through the launcher.
18. After reviewer-q, `test/snapshot/review-q.test.mjs` added 5 tests and was run at the
   exact reviewed tip **9134e44** (`/tmp/m4-reviewq-913-red.log`): **2 pass, 3 fail**.
   The actual first failures were: for the anchor test the exit-code-2 assertion passed
   and the stderr match failed on `ERR reason=unavailable` — a parser refusal of the new
   frame in that run, not a read through the synthetic link (the old absolute-path anchor
   open is a separate source observation); the byte-budget test's first subcase (empty
   file at per-file limit zero) returned exit 2 instead of success, so its later
   file-vs-total cases were not reached; and the baseline empty-skill fixture stopped at
   its non-empty marker, so the committed zero-limit guard now uses an empty eligible
   AGENTS file. The two baseline passes are not first-RED evidence for their intended
   conditions: the synchronous-launch test passed because the old encoder rejected the
   new option shape before `spawn`, and the framing test passed because the old parser
   rejected the new field count. A separately checked baseline adapter replay with the
   legacy `maxBytes` option returned `approved-directory-unavailable` rather than the
   redacted launch omission, and the final-NUL plus short/extra-field-count assertions
   were exercised after the protocol update. The remaining byte-budget branches and the
   launcher agreement path were separately verified on the fix.
19. After reviewer-r, `test/snapshot/review-r.test.mjs` added 1 inert binding test and
   was run at the exact reviewed tip **fd049de** through a mechanical seam exporting the
   then-current overwrite behavior (`/tmp/m4-reviewr-fd-red.log`): the first failing
   assertion expected a different later identity not to replace the approved one, but the
   seam returned `true` and overwrote it. The linked-descendant anchor assertion was not
   reached and is separately verified on the fix. Root-authority continuity is otherwise
   a static source property; metadata-failure conversion, field-count guards and the
   aligned field cap are guarded by static/unit/fixed-frame checks rather than a
   baseline attack replay.
20. After reviewer-s, `test/snapshot/review-s.test.mjs` added 1 inert admission-selection
   test and was run at the exact reviewed tip **67dd952** through a mechanical selector
   seam carrying the then-current behavior (`/tmp/m4-review-s-67-red.log`): the ordinary
   home assertion passed, then the linked-home assertion failed because the seam returned
   the later home identity instead of the explicit ancestor. The ordinary-skill,
   linked-skill and unapproved-target assertions were not reached and are separately
   verified on the fix. Production callers now use this single selector; the helper is
   not exercised by the inert test itself.
21. After reviewer-t, `test/snapshot/review-t.test.mjs` added 3 tests and was run at the
   exact reviewed tip **901fd61** after only a mechanical export of `homeLinkReason`
   (`/tmp/m4-review-t-901-red.log`): **0 pass, 3 fail**. Actual outcomes: the
   ordinary-skill containment test returned the home binding where
   `root-outside-approved` was required; the alias test's initial fixture used an
   external symlink and therefore returned `home-outside-approved` before the intended
   alias-only classification could be observed — the fixture was corrected to a real
   directory reached only through `/tmp` and separately verified on the fix; and the
   exact explicit `skills` directory capture omitted its marker
   (`approved-boundary-unavailable`). These are inert selector cases plus ordinary
   synthetic directories, not race/attack reproduction. The corrected alias and
   explicit-root controls were verified GREEN on the fix.
22. After reviewer-u, `test/snapshot/review-u.test.mjs` added 4 tests and was run at the
   exact reviewed tip **5257d74** (`/tmp/m4-review-u-525-red.log`): **0 pass, 4 fail**.
   The actual first failures were the parser refusals: the synthetic `list` frame was
   rejected as `unavailable`, and the budget case got the same refusal rather than
   `work-limit` with empty stdout. Test 3 stopped inside its fixture helper (`makeTemp`
   received null), and test 4 stopped at its first false assertion. Separate checks,
   not the recorded run, established that the unchanged wrapper import was absent on
   the parent and that the parent already captured the DSH skill marker while omitting
   only the agents `AGENTS.md`. All fixtures are inert/synthetic; no race, exploit or
   disclosure reproduction.
23. After reviewer-v, `test/snapshot/review-v.test.mjs` added 5 tests and was run at the
   exact reviewed tip **c77029b** (`/tmp/m4-review-v-c77-red.log`): **1 pass, 4 fail**.
   The zero-hop wrapper identity-disagreement control passed. The test imports
   `resolveScopedBinding`, which that parent declared without an export, so the
   assertion-level RED used a mechanical export-only seam with unchanged behavior
   before running; a verbatim-parent replay fails earlier at import. The actual first
   failures in that adapted run were: the narrower exact explicit binding lost to the
   broad scoped binding; the name-byte fixture returned the old shared `work-limit`
   instead of a distinct `name-bytes-limit`; the nested byte-limited capture stopped at
   its zeta sibling assertion before the second AGENTS check; and the locale assertion
   established missing `zeta` (the separate observation that `älias` won under the
   default locale). Ordinary synthetic files and inert maps only.
24. After reviewer-w, `test/snapshot/review-w.test.mjs` added 4 tests. The byte-count
   test was run against the exact **b578fa6** helper artifact with the current test
   (`/tmp/m4-review-w-b578-red.log`): expected `entries=3 bytes=12`, actual
   `entries=2 bytes=12` — the entry crossing the cap was inspected but uncharged. The
   directory-identity test imports a newly exported internal helper; an assertion-level
   baseline would require the same kind of export seam, so its identity disagreement is
   recorded as a post-fix guard rather than a baseline replay. The nested-chain and
   ordinary nested-capture tests are ordinary synthetic guards. No exploit/race/
   disclosure reproduction.
25. After reviewer-x, `test/snapshot/review-x.test.mjs` added 3 tests. This finding is
   static: the first-read gap is only observable if the canonical path changes between
   admission and read, so no baseline race/disclosure reproduction was attempted. The
   new checks are production ordinary fixtures (a top-level linked marker whose target
   is allowed under a different explicit grant, and an AGENTS read in a linked home
   under an explicit ancestor) plus an inert admission-map case. All 3 pass on the fix;
   they are post-fix guards, not a baseline RED replay.
26. After reviewer-y, `test/snapshot/review-y.test.mjs` added 1 ordinary fixture and was
   run at the exact reviewed tip **a8d8aa1** (`/tmp/m4-review-y-a8d-red.log`):
   **0 pass, 1 fail**. The actual first failure was the top-level `alpha/SKILL.md` item
   expected present but absent — the origin resource listing's name-byte cap dropped the
   otherwise valid marker and blamed the marker path. Sibling-skill, second-AGENTS and
   directory-scoped omission assertions were not reached. Ordinary synthetic names only,
   below the shared entry budget; no race or disclosure reproduction.
27. After reviewer-z, `test/snapshot/review-z.test.mjs` added 2 tests and was run at the
   exact reviewed tip **d3f8539** (`/tmp/m4-review-z-d3f-red.log`): **0 pass, 2 fail**.
   The two first failures were distinct: the default run stopped at
   `review-z.test.mjs:35` because `beta/SKILL.md` existed, while the 600-entry run
   passed that assertion and stopped at line 36 because the `beta`
   `duplicate-target` omission was absent. A separate capture confirmed the reduced
   case also emitted `beta work-limit` and dropped the following sibling and second
   AGENTS. No exploit or race reproduction.
28. After reviewer-aa, `test/snapshot/review-aa.test.mjs` added 3 tests and was run
   against the exact **fff7ba0** production file (`/tmp/m4-review-aa-fff-red2.log`):
   **0 pass, 3 fail**. Actual first failures: the short-name refused-marker case lacked
   the `beta duplicate-target` omission (its oversized marker was correctly absent); the
   long-name refused-marker case had the same first failure; the exact-cap case lost
   `alpha/SKILL.md` because the byte crossing exhausted the shared cap and set the
   work flag before the verified marker could complete. The over-budget and extra-room
   branches were not reached in RED and are separately verified on the fix. Ordinary
   synthetic fixtures only; no exploit or race reproduction.
29. Existing tests were updated only for intentional API/reason shifts; failures
   were reviewed as API-delta assertions.

## GREEN

Final run: **162 tests, 162 pass, 0 fail** (`/tmp/m4-review-aa-scoped.log`).
Combined vault/plan/snapshot suite: **402 tests, 402 pass, 0 fail**
(`/tmp/m4-review-aa-combined.log`).

| File | Tests | Coverage |
| --- | --- | --- |
| `capture.test.mjs` | 7 | trusted exact versions/sources, pinned Git, npm alias, split bundle/row order, portable typed fields, multiple instances, trusted source rejection, deterministic output |
| `files.test.mjs` | 12 | two AGENTS roots, directory/flat skills, binary resources, modes, bounds, credential/excluded files, outside/loop/duplicate links, roundtrip, chmod-only fingerprint, mode/fingerprint tampering |
| `restore.test.mjs` | 9 | per-row merge, two instances, disabled, refusal without row creation, local mapping match/mismatch, staged verification, read-only file plan, missing blob, structural rejection |
| `review.test.mjs` | 18 | round-1 P1/P2: typed default rc.5 schemas, bundle/row separation, Magpie approvals, archive layout, budgets, source validator, staged fingerprint |
| `review-h.test.mjs` | 4 | round-8 reviewer: hard-link control identity (BigInt dev/ino, anchored read), source:null fail-closed siblings, installed alias protection across order/row/package, raw HTTPS whitespace/control rejection |
| `review-i.test.mjs` | 3 | round-9 reviewer: bounded private sources (Profile recovery backup, home `.env`, configured credential-store path) and unverified multiply linked files stay out of raw/M2 ZIP, with logical path-only omissions; canonical-name and slot-only membership stay distinct and order-independent through the M2 ZIP pipeline |
| `review-j.test.mjs` | 5 | round-10 reviewer: both initial and ordinal Profile backup names and a trusted-cwd-relative credentials-local path stay out of raw/M2 ZIP; ordinary skill-filesystem home/dir config keeps authorized homes and skills; canonical and slot facts survive a canonical/slot name collision with permutation independence and real M2 ZIP; bounded private discovery fails closed (`private-boundary-unavailable`) without naming paths, including a relative credential path lacking a trusted cwd |
| `review-k.test.mjs` | 4 | round-11 reviewer: tagged rc.5 provider resolver semantics (trailing-space explicit path, explicit empty dshHome, trusted-account-home tilde) keep every supported store out of raw/M2 ZIP; unknown/disallowed forms fail closed redacted; a DSHSYNC-reserved slot is refused across package/config projection and real M2 ZIP; provider candidate materialization is budget-bounded and skipped after Profile discovery failure |
| `review-l.test.mjs` | 1 | round-12 reviewer: provider resolver parity with Node `resolve` before any filesystem discovery, for already-absolute `path` and `dshHome` values and a trusted-cwd-relative value, using inert strings only |
| `review-m.test.mjs` | 3 | round-13 reviewer: a whole-config Loader marker (inert, never evaluated), an array root and a marker carrying a literal path are unresolved and fail closed redacted, while the literal empty config stays the accepted default; resolver, extraction and capture-level coverage |
| `review-n.test.mjs` | 1 | round-14 reviewer: unit-level comparator only (not the production containment proof) for regular-file identity disagreement, non-regular object and a missing approved observation, using inert stat-shaped objects |
| `review-o.test.mjs` | 1 | round-15 reviewer: unit-level comparator only (not the production containment proof) for a replaced nested directory, a missing chain and an incomplete observation, using inert chain/identity records |
| `review-p.test.mjs` | 4 | round-16 reviewer: root-level AGENTS plus a valid `..assets` skill directory capture; shipped universal helper reads ordinary anchored bytes; FIFO leaf refused without blocking; launcher refuses anchor identity disagreement; synthetic dirs/ids only |
| `review-q.test.mjs` | 5 | round-17 reviewer: native anchor is a no-follow canonical-component walk; distinct per-file/total outcomes incl. empty file at limit zero; synchronous launch failure returns the redacted omission; exact final-NUL and short/extra-field-count framing; empty eligible AGENTS file with `maxFileBytes:0`; contained synthetic inputs only |
| `review-r.test.mjs` | 1 | round-18 reviewer: approved root bindings are immutable and linked descendants keep their authorization-base anchor; inert strings/maps only |
| `review-s.test.mjs` | 1 | round-19 reviewer: one production admission selector keeps the explicit ancestor for linked homes, the own home for ordinary homes/skills, the explicit grant for linked skills, and rejects unapproved canonical targets; inert strings/maps only |
| `review-t.test.mjs` | 3 | round-20 reviewer: ordinary-skill containment in admitted canonical home + anchor, trusted-alias-only home retains own binding under broad approval, exact explicit `skills` directory stays usable; inert selector values plus ordinary synthetic paths |
| `review-u.test.mjs` | 4 | round-21 reviewer: native descriptor-relative bounded directory listing (successful entries, entry-budget failure with no names, anchor mismatch with no names), wrapper buffering after success, and ordinary overlapping home/skill logical scopes retained independently |
| `review-v.test.mjs` | 5 | round-22 reviewer: narrower explicit grant priority, zero-hop anchor identity refusal with no names, per-directory `name-bytes-limit` distinct from shared `work-limit`, byte-limited nested directory leaves sibling skill and second AGENTS root, locale-independent alias order; ordinary synthetic files/inert maps |
| `review-w.test.mjs` | 4 | round-23 reviewer: the byte-cap crossing entry is counted as inspected, a wrong nested chain emits no names, admitted parent identity is immutable in the capture map, and ordinary nested marker/resource/dual-AGENTS capture stays deterministic |
| `review-x.test.mjs` | 3 | round-24 reviewer: top-level skill origin is admitted/list-verified before a cross-grant linked marker, linked-home AGENTS uses the admitted canonical home identity under its explicit ancestor, and inert admission ids keep a parent while recording a child |
| `review-y.test.mjs` | 1 | round-25 reviewer: a valid top-level marker survives a resource-only name-byte overflow, the omission is scoped to the directory, sibling skill and both AGENTS roots continue; ordinary synthetic names only |
| `review-z.test.mjs` | 2 | round-26 reviewer: after the verified overflow marker is accepted, the canonical directory is registered for alias dedup at default and 600-entry limits; alias `duplicate-target`, one marker, later sibling and both AGENTS; ordinary synthetic alias only |
| `review-aa.test.mjs` | 3 | round-27 reviewer: refused oversized markers still cache the verified listing for alias dedup (short-name success and long-name byte overflow) without registering a valid skill; at the exact shared-cap crossing the in-budget marker survives, the crossing entry is charged, and only an actual over-budget scan emits `work-limit`; ordinary synthetic only |
| `review-g.test.mjs` | 6 | round-7 reviewer: known Profile control backing files and private-before-approved precedence, ordered installed self aliases/conditional rows, absent-vs-explicit-empty order, single-segment Git + alias + WHATWG source parity, refused dependency order, structured row identity/enablement and duplicate direct order keys |
| `review-f.test.mjs` | 6 | round-6 reviewer: private Profile/home-overlay boundary under broad approval, self-alias bundle exclusion, order payload/identity/duplicate validation and target-aware projected order, unlistable-directory omissions, M5 single-segment/whitespace source parity |
| `review-e.test.mjs` | 10 | round-5 reviewer: exact home ancestor alias/approval, slot-fact conflict and separate slot/global exclusions, local/device target rows and built-in occupants, string/object/list conditions, rc.5/M5 source grammar and own-property source kinds, unreadable-marker omission, whole-item direct projection validation |
| `review-d.test.mjs` | 13 | round-4 reviewer: both-home approval and canonical volume aliases, case-insensitive protected dirs and M2 ZIP, slot-aware negative membership, conditional omissions/target raw conditions, protected/unverified occupants, canonical source/target provenance, category ownership + M3 filter, rejected-marker omissions, prototype-named provider route |
| `review-c.test.mjs` | 12 | round-3 reviewer: one canonical admission for marker/flat/homes and protected M2 ZIP markers, raw conditional rows/config-root expressions, managed disabled rows, self/protected projection, exact source agreement/semver/commit, decoded provider dictionary routes, archive directory spellings and manifest mode |
| `review-b.test.mjs` | 11 | round-2 reviewer: endpoint/API device-local, expression-safe leaf merge, marker-first admission, canonical flat containment + root-credential boundary, exact semver/tarball-first/custom-forge sources, slot identity, adapter row omissions, alias-keyed records, unified membership, rc.5 defaults/field encoding, `.system`/case eligibility |
| `helpers.mjs` | 0 | synthetic fixtures/canaries only |

Evidence highlights:

- Canary scans cover API keys, Cookie headers, login state, device paths,
  inventory runtime diagnostics, credential files, outside-link bytes and
  tarball auth; ZIP-ready manifest and bytes contain none. No absolute fixture
  path appears in items, omissions, plan or projection results.
- `stagedPackageFingerprint` is length framed and versioned; a file containing
  the old NUL/mode/path text cannot collide with two separate files, and adding
  a symlink changes the fingerprint.
- `planSnapshotFiles` checks the root and every ancestor for symlinks before
  considering a destination; M4 exports no mutator. M5 owns anchored writes.
- An entirely refused set of settings returns no rows and no `create` patch.
- Work and omission budgets stop traversal/read growth; capture reports unsafe
  file names instead of deferring them to archive time.
- One category validator binds recognized kinds/keys to plugin, instruction or skill
  at archive creation/decoding and the combined direct projection boundary, so the
  whole item set including `order:*` is validated before any effect; M6 must consume
  validated order items.
- Archive creation, archive reading and direct planning share one layout
  validator: instruction only `AGENTS.md`, skills flat `<name>.md` or
  `<dir>/...` with `<dir>/SKILL.md`, exact 644/755 modes, required semantic
  fingerprints for every item, key/ref consistency, credential/excluded
  components, collision-free paths, exact top-level entries.

## Final public API

`src/snapshot/index.mjs`:

- `captureSnapshot({profileDir,dshHome,agentsHome,dshVersion?,inventory,
  pluginConfigs,policy,approvedSourceRoots,excludePackages,privatePaths,hostCwd,
  hostHome,limits})` →
  `{schema:'dshsync/snapshot@1', source:{kind:'dsh-desktop',dshVersion,os,
  profile}, items, omissions, blobs:Map<contentDigest,Buffer>, stats}`.
- `inventory` (trusted Desktop metadata):
  `{dshVersion, plugins:[{name,version,source,enabled,entryId,patchId,
  contentFingerprint?}], bundleOrder, rowOrder, rows:[{id,entryId,name,disabled}]}`.
  Row identity is persisted `patchId`; `entryId` is never serialized.
- Items (M3-compatible `{key,kind,category?,value?,fingerprint?,ref?}`, categories
  `plugin|instruction|skill`):
  - `plugin:<slot>` → `{name,version,slot,source,contentFingerprint,alias?}` where
    `name` is the canonical package and `slot` is the dependency identity.
    `source` is `{kind:'registry',name,version,alias?}`,
    `{kind:'git',url,commit,subdirectory?,alias?}`, `{kind:'tarball',url,
    requiresContentVerification:true,alias?}` or `{kind:'local',alias?}`; extra
    trusted fields are never serialized. Built-in sources and DSHSYNC itself are
    excluded.
  - `plugin-row:<enc patchId>#<name>` → `{name,disabled}`.
  - `plugin-config:<enc patchId>#<name>#<field>` → validated typed leaf.
  - `order:bundles` → filtered `bundleOrder`; `order:rows` → filtered enabled
    `rowOrder`; bundle order is never derived from rows.
  - `file:instruction/<root>/AGENTS.md`, `file:skill/<root>/<relative>` →
    `{root,path,mode,contentDigest}`; fingerprint includes mode + content,
    `ref` is `blob:<contentDigest>`.
- Every home path component is resolved before traversal: only exact known macOS
  system aliases (`/tmp`→`/private/tmp`, `/var`→`/private/var`, `/etc`→`/private/etc`)
  or an explicitly approved canonical boundary admit a linked ancestor; arbitrary
  links emit `home-outside-approved`/`home-credential` for both homes. Protected
  components on both lexical and canonical paths are refused.
- Protected directory names are matched case-insensitively (`.SSH` etc.), before
  any read and through approvals.
- Row membership resolves positive and negative facts together by patchId + slot/name.
  Conflicting row/plugin/config slots emit `slot-conflict` before capture; an
  excluded slot removes its row/config/order while a valid canonical-name sibling
  keeps its package and bundle entry; `managed:false`/local rows cannot be reseeded.
- Conditional enablement from package, row or config emits `conditional-enablement`
  independently of shape; target rows with `disabled` plus raw/string/object
  conditions are immutable, and a target expression inside a portable list field
  refuses the update (`target-expression`).
- Projection preserves explicitly local/device-local target rows and refuses
  protected, built-in, or unverified-local target slot occupants; matching local
  mappings still produce `keep-local`.
- One `canonicalAdmissionReason` check is applied to every read: exact marker,
  bundle resources, flat skill files, both instruction homes and approved roots.
  It scans the full canonical target path and the path between the broadest
  containing approved root and the target, so nested approvals cannot hide a
  protected ancestor; protected root boundaries emit `root-credential`/`home-credential`.
- Inventory `rows` admit managed disabled rows independently of `rowOrder`
  (`managed:true`, matching managed package name, or ordered id); projection rejects
  DSHSYNC/self and trusted target-protected rows/packages.
- `createPortablePolicy`, `collectPortableConfig`, `validatePortableValue`:
  typed leaf descriptors; default `providers.*` allows only nonempty typed `displayName`
  on an existing or target-recognized route;
  `baseURL`/`api` are device-local (an endpoint or route selector cannot change
  the credential destination), API-key fields and headers are secret, `apiKeyEnv`
  is device-local, and `compat`/`models`/retry objects are not portable.
  `projectPluginRows` refuses updates through target `!!js` expressions or
  incompatible target containers and preserves the original.
- `captureSnapshot` passes canonical `profileDir`, DSH `profiles`, home package/patch
  overlays, home credential overlays, `$DSH_HOME/.env`/`.env.local`, the agents-home
  `.env` pair, every existing `cordis.patch.yml.bak-<milliseconds>` and
  `cordis.patch.yml.bak-<milliseconds>-<ordinal>` recovery copy (names streamed
  without reading content), positively identified `@deepseek-ai/dsh-credentials-local`
  provider facts, and an explicit `privatePaths` array as private roots to the same
  admission gate; they are refused (`private-profile`) even under a broad approved
  ancestor, while unrelated authorized skill resources still capture. Ordinary
  `dshHome`/`agentsHome`/`customSkillDirs` and other plugin keys stay authorized content.
  A provider store is resolved with tagged rc.5 semantics in
  `src/snapshot/providers.mjs`: an explicit `path` keeps every byte (including
  surrounding whitespace) and an explicitly empty `dshHome` stays explicit; only
  `~`, `~/` and `~\\` are expanded, and only against the trusted absolute `hostHome`
  account fact. Every selected location then passes through Node `resolve` — including
  already-absolute values — before any filesystem discovery, so path spelling parity and
  normalization match Desktop. Values resolve against the trusted absolute `hostCwd`.
  Missing `hostCwd`/`hostHome`, non-string `path`/`dshHome`, relative values without a
  trusted cwd, or any other unsupported form fail closed. The config root itself must be
  a literal object: a whole-config Loader marker (`__jsExpr`, extra fields included), an
  array, a primitive or another non-literal root is unresolved and goes through the
  same redacted `private-boundary-unavailable` path before file capture; the literal
  empty object stays the supported default. Omissions carry only the logical path and
  reason, never a private canonical path.
- Private discovery is bounded by the `maxVisitedEntries` budget while enumerating
  Profile recovery names and provider candidates, before any `realpath`/`stat` of
  discovered roots. Provider candidates are materialized only for the remaining
  budget; the scan stops before reading the overflowing candidate's config. If
  Profile discovery already failed (unreadable directory or budget reached), provider
  discovery is skipped entirely. Exhausting the budget, an unreadable Profile
  directory, an unresolvable provider store, or too many discovered roots yields one
  redacted `{category:'global',scope:'$',reason:'private-boundary-unavailable'}` omission
  and no file bytes instead of an unbounded probe of possible private data.
- A file whose opened inode is multiply linked (`nlink > 1`) and whose private identity
  cannot be ruled out is refused as `hardlink-unverified` before any byte is read; known
  private identities are refused first as `private-profile`. The identity, `nlink`, size
  probe and read all use the same opened handle. Read and close failures become a logical
  `read-failed` omission (no partial bytes, no raw error or absolute path) while other
  valid siblings continue; only an unrecoverable identity probe emits
  `file-identity-unavailable`.
- Production admission uses one selector and one record per admitted directory.
  Immutable explicit registrations live in `state.explicitBindings`; per-capture scoped
  home/skill admissions live in a separate `state.rootBindings`. The same canonical path
  may therefore carry its exact explicit grant and an ordinary-home admission without
  colliding, while repeat explicit registration with a different identity still fails
  closed. Explicit root stat failures are value-free `INVALID_APPROVED_ROOT`.
- Each home is resolved once to a `{canonicalPath, binding}` record. A home reached
  through a genuine external symlink keeps the explicit ancestor binding; a home reached
  only through a trusted macOS canonical alias keeps its own admitted identity even when
  a broader explicit root contains it; an ordinary home keeps its own identity.
  `captureInstruction` and `captureSkillRoot` receive that record unchanged.
- Ordinary skill admission requires the canonical root to be inside both the admitted
  canonical home and its bound anchor before any registration or listing; disagreement
  is one root-level redacted `root-outside-approved` omission with no child discovery.
  An ordinary skill root maps to its home record's binding (never a broader explicit
  approval). A linked skill root maps to the explicit ancestor when one authorizes the
  target, otherwise to the home binding only if the canonical target is inside it,
  otherwise it is rejected. When the canonical root exactly matches an explicit root,
  the earlier explicit `{anchor, identity}` is reused instead of creating a conflicting
  admission.
- Canonical directory identities are cumulative and immutable for the capture.
  Explicit roots are seeded at approval. Initial admission is the sole place that
  records each canonical home's **own** observed identity separately from the selected
  grant, and each top-level skill root's own observed identity; top-level skill directory
  entries record their own identity on acceptance before any marker read. A later
  observation with a different admitted identity fails closed instead of replacing the
  stored parent. Top-level, nested listing and marker/resource read requests build their
  chain from this map (the final directory uses the identity observed at entry
  acceptance), so the same logical skill's listing, marker, bytes and omissions cannot
  come from different directory objects. The zero-hop case also verifies the admitted
  identity equals the anchor binding.
- A directory-skill marker is resolved (metadata only), the originating directory is
  listed and verified under its logical grant, and only then is the marker read
  accepted. If the marker target is a stable link allowed under a different explicit
  grant, the origin proof completes first; no item or blob is accepted from that skill
  scope before that proof. Top-level listing then reuses the verified entries instead
  of listing the directory a second time.
- Admission proof, resource enumeration accounting and accepted-skill registration are
  separate facts. A verified resource listing (success or `name-bytes-limit`) records
  the canonical directory in `enumeratedDirectories` before marker acceptance, even
  when the marker is later refused as too large. A later stable alias therefore omits
  `duplicate-target` without rescanning the canonical directory; it is not registered
  in `traversedDirectories` unless a marker was actually accepted. Successful marker
  traversal continues to register `traversedDirectories` through `captureSkillTree`.
- A per-directory `name-bytes-limit` is a resource-listing outcome, not a marker
  outcome: the crossing entry is charged, but it does not itself set the shared
  `workExhausted` flag. An already verified, individually in-budget marker therefore
  completes even when that crossing lands exactly on the shared entry cap; only a
  subsequent attempted scan beyond the remaining budget returns `work-limit`. The
  redacted omission is reported against the directory logical path, no resource names
  are consumed, and later sibling skills and the other AGENTS root continue while
  budget remains. Other listing failures (identity/unreadable/actual work limit) omit
  the directory scope before marker capture. The listing remains all-or-nothing; no
  bound is widened.
- Listings call the same native helper's bounded `list` operation. The anchor is
  resolved through the no-follow canonical component walk; every intermediate and final
  chain identity is verified before `fdopendir` returns names. Entry count exhaustion
  (`work-limit`) is the shared traversal budget and stops later work; a per-directory
  name-byte overflow (`name-bytes-limit`) reports the entry actually inspected when the
  cap was crossed, charges only that bounded scan, and lets unrelated sibling skills and
  the second AGENTS root continue. Both failures emit one root/prefix-scoped redacted
  omission with no child names consumed; successful entries are buffered until
  `OK entries=… bytes=…` is parsed. The launcher caps stdout and kills
  over-budget/timed-out children.
- Entry ordering uses the locale-independent codepoint comparator, not `localeCompare`,
  so alias ties select the same logical skill regardless of locale. When a narrower
  exact explicit root exists inside a broader scoped anchor, its immutable binding is
  chosen for admission and listing instead of being replaced by the broad grant.
- Scoped home/skill admissions are keyed by their logical context
  (`instruction:<rootId>` / `skill:<rootId>`), not by canonical pathname, so ordinary
  overlapping directories (for example an agents home that is the same canonical
  directory as the DSH skills root) retain both logical grants. Both file and directory
  observation use `resolveScopedBinding` with one consistent precedence: an exact
  explicit binding for the selected allowed root wins when it contains the target; only
  then is the logical-context binding used if it contains the target; otherwise the
  read fails closed. Ordinary skill admission checks canonical containment in both the
  admitted home and its binding anchor before any listing and before exact-grant reuse;
  a conflicting registration or missing/inconsistent base yields a redacted
  `approved-boundary-unavailable`.
- Missing or unverifiable capture-time metadata is converted to value-free per-scope
  omissions while siblings continue: explicit-root stat failure is an
  `INVALID_APPROVED_ROOT` without a raw path, skill/entry/instruction `lstat`/`realpath`/
  `stat` failures emit `root-unreadable`/`skill-root-unusable`/`unreadable-entry`, and
  home resolution failures emit `home-unreadable`. No raw filesystem error message or
  path escapes the capture.
- File bytes are read only through the committed macOS helper
  `src/snapshot/native/anchor-read`, launched by `src/snapshot/native-read.mjs`. The
  helper resolves the approved canonical root through a component-by-component
  `O_NOFOLLOW` directory walk from `/`, then requires the final descriptor identity to
  equal the binding captured at root approval. From that verified anchor it walks every
  validated component with `openat(parent, name, O_DIRECTORY|O_NOFOLLOW)`, opens the leaf
  `openat(parent, leaf, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)`, and fstats the **same
  descriptor** for regular type, expected identity, known-private identity, `nlink`
  and both byte budgets before a bounded read. A changed/unverifiable root or nested
  directory emits `approved-directory-changed`/`approved-directory-unavailable`; a
  mismatch `approved-object-mismatch`; a non-regular object `not-regular-file`; known
  private identity `private-profile`; links `hardlink-unverified`. Stable approved links,
  both AGENTS roots, root-level files, valid `..assets` names and modes still capture.
- Per-file and remaining-total limits are distinct end to end: the helper classifies
  `file-too-large` separately from `total-too-large`, supports a per-file limit of zero
  for empty files, and the capture layer only exhausts output on the total outcome.
- The helper request is NUL-separated on bounded stdin (at most 65536 bytes including
  the final NUL), never argv; both sides validate exact final-NUL framing, the complete
  fixed field count before any field is indexed, per-directory field counts, a shared
  `MAX_FIELDS=9224` cap and canonical decimal numbers, and reject
  unterminated/short/extra/overflowing frames.
  stdout is capped at `min(per-file, remaining-total)` and the launcher kills an
  over-budget or timed-out child. A synchronous `spawn` failure is caught before the
  timer exists and becomes the same redacted `anchored-read-unavailable` omission;
  missing/not-executable helper maps there too, so there is no path-based fallback. The
  pure `approvedHandleReason`/`approvedDirectoryReason` comparators and their inert tests
  are unit-level contracts only; they are not claimed as the production ancestry proof.
- Native artifact/build record: `src/snapshot/native/BUILD.txt`, `BUILD.sha256`,
  `build-native.sh` (build-time only), `verify-native.sh`. Built with Apple clang
  21.0.0 against the macOS SDK, universal `arm64`+`x86_64`, minimum macOS 12.0, file
  mode 0755, reproducible source-to-artifact SHA-256 check; a clean copied-source rebuild
  reproduced the exact source/artifact hashes. Runtime requires no
  compiler, install script or new npm dependency. M7 has been sent the packaging/path/
  mode/codesign contract.
- Target membership keeps three structurally separate set families: declared/installed
  canonical names, explicitly declared slots, and canonically-derived alias slots. A
  trusted canonical exclusion/protection covers only its own installed alias slots and
  never becomes a canonical fact for another package whose real name collides with one
  of those aliases; package, config, row and order consumers consult the matching
  family (`canonical` name for canonical membership, slot identity for slot
  membership). The reserved DSHSYNC lexical predicate is applied independently to the
  canonical name and to the slot identity in package, row and order projection, so a
  portable canonical name cannot install into a reserved slot and a reserved canonical
  name cannot hide behind an ordinary slot. Result is independent of installed-record
  order, including explicit-empty and explicit-request bundle/row orders; canonical-name
  exclusions still suppress every corresponding slot.
- `projectOrders` validates order arrays/categories/identities/duplicates and merges
  requested orders with target protected/built-in/local bundle and row order,
  returning `requested/preserved/before/effective/removed`; M6 must apply the
  `effective` shape rather than raw arrays.
- Unlistable directories become logical `directory-unreadable` omissions while the
  marker and other authorized content stay captured.
- Profile-control admission also compares **BigInt `dev`/`ino` identity** of the
  opened resource (anchored on the same file handle used for reading) against the
  bounded identity set of known private controls. Hard links to a control backing
  file are refused as `private-profile`; identity-unavailable reads fail closed.
- Source validation fails closed on `source:null`/missing descriptors (`unsupported-source`)
  without aborting capture: the refused slot leaves bundle order while valid
  siblings survive. Raw HTTPS descriptors reject whitespace/control characters
  before URL parsing.
- Known Profile control files (`package.json`, `cordis.patch.yml`, lock/workspace/
  compatibility files, `.plugin-manager`) are resolved to their canonical backing
  targets and added as private roots; private precedence runs before approved
  containment, through symlink chains, so linked control files emit `private-profile`.
- Order projection preserves target-installed DSHSYNC aliases and condition-bearing
  rows, filters self/protected from requested selections, validates structured row
  identity/enablement and duplicate order items, and returns `present`,
  `managedSlots`/`managedIds` plus `effective`/`removed`. An absent order means no
  effect; explicit empty is deliberate managed clearing. M6 applies `effective`.
- Order bundle requests drop slots whose package descriptor was refused, so no
  unsupported installation is requested by order alone.
- Source grammar accepts single- and multi-segment pinned HTTPS Git (matching
  tagged rc.5/M5) with `alias` fields and safe subdirectories, while rejecting
  WHATWG `https:host/...` spellings, whitespace/control characters and raw delimiters.
- Registry validation requires exact source name, a valid ≤214-character alias when
  the slot differs, canonical semver (no leading-zero/prerelease/build-empty forms),
  and a 40-digit Git commit. Git accepts pinned single- or multi-segment HTTPS
  origins with safe subdirectories (no `.`, `..`, `&`, `#`); tarballs must end `.tgz`/`.tar.gz`
  and carry no empty/raw URL delimiters. Source-kind tables use own-property lookups;
  target provenance is validated before comparison and unknown/incomplete descriptors
  become a controlled non-match. Portable-source keep requires exact target source
  agreement; local-only sources require a verified local mapping.
- Capture uses dependency-slot identity: `plugin:<slot>` with
  `{name: canonical package, slot, version, source, contentFingerprint}`; projection
  actions carry both `slot` and canonical `name`, and an unaliased target package
  does not satisfy an aliased dependency slot. Registry descriptors require exact
  semver; HTTPS tarballs are classified before hosted repositories, and single- or
  multi-segment pinned HTTPS Git origins (tagged rc.5/M4 parity) are Git.
- Membership is resolved once: built-in, self and unmanaged rows cannot reappear
  through `pluginConfigs`; config, enablement, both orders and package items
  use the same eligible row set. Self install aliases are filtered from bundle
  order.
- Skill capture admits the exact `SKILL.md` marker before any resource, so a
  marker over a budget removes the whole bundle; dsh-home `.system` is omitted,
  `.md`/`SKILL.md` case is exact, and approvals canonicalize flat files and
  reject credential components at and above the approved root boundary.
- `parsePackageSource`, `validatePackageSource`, `sanitizePackageSource`:
  exact registry version/name/alias agreement; HTTPS-only Git with full commit
  and at most one safe `path:` subdirectory; HTTPS tarball with required staged
  verification; absolute local paths become path-free local sources; SSH/SCP,
  HTTP, userinfo, query/fragment, mutable refs, unrecognized URLs become
  blocked local mappings with no raw URL.
- `encodeConfigFieldPath` / `decodeConfigFieldPath`: exact key segments survive
  dotted provider route names (`providers.team%2Ecloud.displayName`); projection
  decodes them before classification.
- `stagedPackageFingerprint` / `PACKAGE_TREE_ALGORITHM`:
  `sha256('dshsync-package-tree@1\n' + records)` with sorted, length-framed
  `F`/`L` records; file payload carries mode + content length + content bytes;
  symlink target is length framed; `node_modules`/`.git` excluded.
- `snapshotEntries` / `snapshotFromEntries`: validate layout, require
  fingerprints, match refs/digests/modes, reject duplicate/colliding paths,
  missing/extra entries and any top-level entry other than `snapshot.json`.
- `projectPluginRows` → `{rows, changes, applied, refused, blocked}`: validates
  leaves before any row creation, creates a row only from successful operations,
  and retains every unrelated row/field.
- `projectPluginPackages` → `{actions, blocked}`: revalidates each descriptor,
  keeps matching target local mappings, blocks mismatches, and emits installs
  with `verifyStagedContent:true` + `contentFingerprint`.
- `planSnapshotFiles` → `{writes, omissions}` only. It validates the full
  snapshot layout first and reports linked roots/ancestors and destination
  links; M4 has no writer.

RED/GREEN logs stay in `/tmp/m4-*.log` and are not committed.
