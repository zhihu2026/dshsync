# Desktop transaction (M5)

`createDesktopTransaction` owns exact package installs and profile writes for the
DSHSYNC Desktop target. It never captures snapshots (M4) or talks to a remote
vault (M6).

```js
import { createDesktopTransaction, PINNED_RELEASE } from './src/desktop/index.mjs'

const tx = createDesktopTransaction({
  profileDir,                // <DSH_HOME>/profiles/desktop
  roots: { 'dsh-home': dshHome, 'agents-home': agentsHome },
  release: { cliPath, pnpmPath, descriptorPath, expected: PINNED_RELEASE },
  stageRoot,                  // isolated package staging
  runner,                     // ({command,args,cwd,env}) -> {exitCode,stdout,stderr}
  readInventory,              // trusted Host inventory (M4 shape), never PATH dsh
  fingerprintPackage,         // M4 stagedPackageFingerprint (or identical default)
  host,                       // optional in-Host adapter: { inventory, hmr, pluginManager, configEditor }
})
```

Methods:

- `preflight(request)` — read-only; `{ok, code, refusals, evidence}`.
- `apply(request)` — `{ok, status: 'committed'|'rejected'|'restart-pending'|'activation-deferred'|'failed', code?, verification?, rollback?}`.
  `rejected`/stage failures are `targetUntouched: true`; a rolled-back failure
  carries `rollback.previousUsable`.
- `recover()` — call after relaunch; verifies inventory + control files and
  commits or rolls back the durable journal.
- `undo({ expectedTransaction } = {})` restores the last committed local
  transaction. Pass the original `id` and `planRevision` to bind the inverse.
  A verified undo reports `undoOf` in `status().lastUndo`.
- `status()` — read-only pending identity (`id`, `direction`, `state`,
  `planRevision`, `mode`, `reason`, `approvedSnapshotDigest`,
  `approvedLocalDigest`, `expectedAfterSnapshotDigest`, `envelopeDigest`,
  `startedAt`, plus raw `rawBeforeDigest`/`rawAfterDigest`), `invalidJournal`,
  `undoAvailable`, last commit/undo. Callers supply `semanticIdentity` on
  `apply`; those three caller digests are persisted separately from the raw
  profile digest. `recover()` accepts `expectedTransaction` with the same
  fields, including `mode`, `reason`, `approvedLocalDigest`, `state`,
  `startedAt`, `rawBeforeDigest` and `rawAfterDigest`; every supplied field is
  compared with strict equality before and inside the writer lock
  (`desktop-transaction-mismatch` / `desktop-transaction-unverified`,
  `targetUntouched:true`).

For a verified ordinary apply, internal `status().lastCommitted` retains
`state`, `transactionId` and `committedAt` and adds a read-only proof when the
persisted before/after images and verification are complete:

```js
proof: {
  identityVersion: 1,
  id, direction: 'apply', planRevision, dshVersion,
  approvedSnapshotDigest, approvedLocalDigest, expectedAfterSnapshotDigest,
  rawBeforeDigest, rawAfterDigest, verificationState: 'verified',
}
```

`rawBeforeDigest` and `rawAfterDigest` are derived only from the committed
record's persisted images. The status adapter does not relabel current disk
bytes as proof; callers must compare `rawAfterDigest` with a fresh
`localDigest()` and bind the other identity fields to their own attempt. The
proof is issued only when the persisted target preserves complete package,
source, enablement, row, order and DSH identity evidence and the committed
verification used the activation strength required by that route. Ordinary
journals written by this protocol carry an internal `ordinaryProofProtocol`
marker and a continuity binding refreshed at each recoverable checkpoint; a
marked journal whose approved evidence changed is rejected before recovery
acts. Pre-protocol journals, including ones with `semanticIdentity`, recover
under the legacy contract and never mint ordinary proof. Immediate disk-only
commits may verify selected bytes and versions without loaded-Host
origin; guarded activation recovery requires the real loaded origin and
version for the active target. Portable file effects and final control
bytes/modes are rechecked on every immediate completion path before proof.
Deferred traces, including any receipt binding or unfinished deferred plan, are excluded from the ordinary
branch. Legacy records without the complete proof inputs retain the legacy
commit summary; records with partial or inconsistent proof-bearing fields
expose `proof: { verificationState: 'unverified' }`. This proof is internal
status data and is not included in user-facing status projections.

For a verified deferred live apply, internal `status().lastCommitted` retains
`state`, `transactionId` and `committedAt` and adds:

```js
receipt: {
  identityVersion: 1,
  id, direction: 'apply', planRevision, dshVersion,
  approvedSnapshotDigest, approvedLocalDigest, expectedAfterSnapshotDigest,
  rawAfterDigest, verificationState: 'verified',
}
```

The receipt is available only after a `row-not-yet-addressable` replay commits
with no remaining deferred plan, successful inventory verification and a
persisted control-file after-image matching its recorded SHA-256 digest. The
after-image must include exactly one integer permission mode (0 through
`0o777`) for each present profile control file, with no modes for absent or
unknown files; an empty file remains present. The stored target proof must
contain both bundle-order fields as `null` or arrays of strings and retain its
required package, row and order structures.
`status()` rechecks the stored inventory projection against that target using
loaded-Host verification. Each installed package must retain the exact source
normalized from its recorded request, matching the recorded dependency effect,
version and fingerprint. Keep and keep-local target proofs may omit their
source. The projection retains the source kind but not the full source
descriptor, so the original successful verification remains the proof that the
full descriptor matched. At the initial deferral, a versioned, unkeyed local
consistency digest binds the stable transaction identity, request summary,
complete target proof and immutable deferred replay plan. The plan covers row
changes, unsets, enablement, order and normalized portable file expectations,
including destinations, operations, content digests and modes. Replay must
retain the same plan on each attempt, and the completed file effects and applied
row and unset identities must match the approved expectations. Progress,
backup bookkeeping and the completed control-file after-image may change
without changing the approval. A second consistency digest in the verified
committed record binds that approval, the committed identity, target proof,
verification, after digest and modes, request summary and effects. `status()`
checks both bindings before issuing a receipt. Recovery can still commit when
continuity evidence is missing or differs, but the receipt is withheld. Older
pending or committed records without the current evidence retain their existing
commit summary and undo behavior but omit `receipt`. A coordinator must keep
such a recovery unverified and pending. The transaction ID, plan revision and
DSH version must be non-empty strings, and all four receipt digests must be
`sha256:` followed by 64 lowercase hexadecimal digits.
Incomplete, unverified or malformed records omit `receipt`. The semantic
digests are the caller's persisted identity, not a semantic snapshot verified
by M5. The raw digest describes the verified committed image and is not updated
when local controls subsequently change. A caller confirming a lost recovery
response must bind every identity field to its operation, compare a fresh
`localDigest()` with `rawAfterDigest`, and separately compare a fresh semantic
snapshot with `expectedAfterSnapshotDigest`. No control contents or renderer
fields are included in this receipt.

`request` (M6 builds it from M4 projections):

```
{ planRevision, expectedLocalDigest|localDigest, dshVersion,
  packages: { actions:[{ slot, name, action:'install'|'keep'|'keep-local'|'remove',
                         version, source, contentFingerprint, ... }], blocked },
  rows: { rows:[{ id, name, config, disabled? }], changes:[{ id, changed, patch }],
          applied:[{ rowId, field, value, changed }],
          unset:[{ rowId, field }], deletes?:[{ id, name, slot }] },
  order: { bundles:[package names], rows:[stable patchIds], managedSlots?:[slots],
           effectiveRows?:[stable patchIds] } | null,
  approvals: { builds:[exact allowBuilds keys] },
  files: { writes:[{ root, path, data|contentDigest, mode }],
           deletes:[{ key, category, root, path, expectedContentDigest? }],
           blobs?: Map },
  target: { installed:[], localMappings:[], protectedPackages?:[], rows? },
  affected: [{ key, kind, action, before:{ digest?, mode?, absent? }, after:{...} }] }
```

Production mount (M7) uses `createDesktopHostAdapter`, which consumes the real
`ctx` services and validated facts:

```js
import { createDesktopHostAdapter } from './src/desktop/index.mjs'

const adapter = createDesktopHostAdapter({
  services: { pluginManager, configEditor, pluginInventory, loader, pluginPackages }, // actual ctx services
  profileContext,                                            // ctx.profileContext
  dshVersion,                                                // exact validated runtime fact
  hostProtocolVersion,                                       // validated descriptor (4)
  hmr: () => ctx.get('hmr'),                                  // resolves the active provider when needed
  bootId,                                                    // required validated boot generation for restart proof
  hostCwd, hostHome,                                         // trusted absolute facts for M4 credentials-local
  roots: { 'dsh-home': dshHome, 'agents-home': agentsHome },
  fingerprintPackage: stagedPackageFingerprint,              // M4 export
})

adapter.readInventory()   // trusted M4 inventory shape + rowOmissions
await adapter.pluginConfigs() // [{id: patchId, name, config, disabled?}]
const tx = createDesktopTransaction(adapter.transactionOptions({ stageRoot }))
```

`readInventory().bundleOrder` filters the sync plugin itself; `rowOrder` is
enabled rows only while `rows`/`pluginConfigs` include resolvable disabled rows.
`rowOmissions` lists entries whose `patchId` could not be resolved. Rows carry
`disabledRaw`/other raw Cordis condition fields when the loader exposes them;
projected enablement is refused rather than flattening a conditional row.
Package records carry `loadedVersion`, `loadedPackageName`,
`loadedOriginVerified` and `loadedEvidence`: verification fails closed unless
the Loader entry exposes a real `moduleNamespace` and its loaded module URL
matches the directory reported by `pluginPackages.packageOf`. A bundle may
contribute a row from another package when the Host reports a unique bundle
owner and the declared module matches both the inventory and Loader entry.
The contributing bundle's version is checked against its installed manifest.
Resolver publication alone is not activation: if the package
version moves while the observed module-namespace identity stays unchanged, the
record is reported unverified (`stale-module-namespace`) and keeps the older
bound version across repeated reads; a same-version reinstall must additionally
show `loadedGeneration:'advanced'` before it can verify. Verification compares
per-row activation tokens against the transaction-start baseline, so one stale
row or a partial reload cannot pass, and later policy inventories keep the same
baseline.

Every config row effect is a presence-aware typed leaf list (`segments`,
`before`, `after`) used by apply, undo, rollback and recovery, so nested
siblings and keys containing dots are preserved. A leaf whose ancestor is an
existing scalar is refused as `invalid-config` before any write, and post-
rollback verification checks only transaction-owned leaves. Package effects journal the
slot's manifest spec (`before`/`after`) separately from its physical installed
identity (`beforeVersion`/`afterVersion` with fingerprint and source); undo,
rollback and interrupted-undo recovery compare the current slot identity against
the physical fields, while offline affected-state checks compare the manifest
spec. A slot whose fingerprint is unknown is recorded as present (never as
`beforeAbsent`), so a later clean-install proof cannot remove newer bytes. Successful live replacement/removal keeps a symlink-preserving
(`verbatimSymlinks`) byte backup of the previous slot through the committed
record, so local undo can restore exact prior bytes after a reinstall that the
source would not reproduce; offline frozen-install failures use the same backup
route. The backup resolves the slot's real payload, preserves its internal relative
symlink text, and refuses payloads outside the profile. Offline install/undo
use the same direction-specific byte images. The backup is cleared only when
undo completes or a newer commit supersedes it. Order toggles are journaled in-flight and the full prior order is recorded
before the first package mutator, including package-only replacements with no
explicit order input. A non-last replacement is allowed when the Host can
restore the managed subsequence, and the transaction recomposes the expected
order before verification; otherwise it refuses `bundle-order-unrecoverable`
before mutation. The inverse order is concrete even when the request carried no
explicit bundle list (the planned expected order is journaled), so a failed
local undo restores the whole committed managed order instead of leaving every
slot deselected. Portable file effects record their expected after digest/mode before the
write, so in-flight recovery distinguishes an unwritten before state from a
newer third state. Portable inverses refuse current bytes/modes/links that match
neither the recorded before nor after state.

An `activation-deferred` created row does not journal only that row: the
remaining plan (every row change, unsets, enablement, portable file effects,
expected order and per-unit progress) is persisted in
`effects.deferredPlan`. After the Host restart, recovery applies the units in
order, persists progress after each one, and stays `restart-pending` with
`row-not-yet-addressable` while any row is still missing instead of rolling the
verified install back.

The staged profile lives at a different depth than the final profile, so relative
`file:` tarball references in the staged lockfile are rebased to absolute paths
before the lockfile is moved — both the resolution values and the mapping keys
that embed a `file:` reference, each serialized with the quoting pnpm's YAML
reader requires; the frozen install then reads the same archive the staged
install verified.

Writes are either offline (app fully quit; bundled pnpm staged, frozen install,
journal and rollback) or live (rc.5 `installBundle`/`removeBundle`/
`setBundleEnabled`/`setPluginEnabled` and `configEditor.edit`, HMR-lived). Packaged
rc.5 has no restart RPC, so a successful offline/restart-requiring change is
`restart-pending` until a trusted running-Host observation — supplied as a
`runningHost` DTO (the M6 port argument) or a `runningHostProvider` function on
the transaction or the recover call — observes
the real running Host for this profile: alive pid, matching profileDir, pinned
version, loaded inventory (every slot the after-proof expects active must report
`loadedOriginVerified`; a disk-only inventory is refused) and a different boot. That observation is re-taken inside the writer
lock and the observed inventory must differ in boot identity from the
transaction, so a stale pre-lock proof cannot commit. Arbitrary labels,
caller/disk facts alone or a live/offline writer-mode mismatch stay
`restart-not-observed`/`host-mode-mismatch`. An observation is required even for config- and file-only changes: the
after-proof has no plugin entries there, so the pinned `dshVersion` and boot
difference carry the proof. A pending undo re-verifies its committed record's
typed undo proof at commit time, including whole-row absence for created rows.

`recover({rollbackAfterQuit:true})`
performs a disk-restoration rollback without a loaded origin: before any
package inverse it re-reads the actual slot on disk (beyond the inventory) and
refuses `package-third-state` unless the slot matches the recorded after or
before physical identity (version, fingerprint, source, or recorded absence).
The same guard runs on every offline inverse entry — apply failure, undo
failure and recovery — including slots a committed transaction removed, and a
refusal happens before the journal flips, so retrying keeps the preserved
bytes. A historical byte backup is never accepted as evidence of current
ownership; only a mid-apply rollback may clear the transaction's own install
residue.

`facts` exposes the trusted absolute `hostCwd`/`hostHome` for M4's
credentials-local resolution when supplied (otherwise the real Host cwd and HOME
are used when absolute). A live adapter requires a non-empty `bootId` and
`pluginPackages.packageOf`; a Host that cannot prove both refuses at construction
before any mutation.

Build approvals are bound to exactly one planned install
(`build-approval-ambiguous` otherwise). Each install receives only its own keys,
a key is never resent to a later install, and the consumed keys are journaled
with the exact prior pending/absent workspace line so rollback restores that
value (not blanket `true`) and verifies it. A quoted or commented
`allowBuilds` header is detected for insertion instead of appending a duplicate
header, flow maps keep trailing comments, and scoped keys are emitted as
quoted YAML. The approval parser treats a
zero-indent comment inside `allowBuilds` as a YAML comment, removes duplicate
lines, and refuses to overwrite a newer explicit value. Live undo restores those consumed approval lines from the recorded prior
policy image after the inventory proof passes, so a refused undo keeps the
committed policy. The live path still requires the target workspace to already
hold those exact undecided pending keys (`build-approval-not-pending`);
recording a brand-new pending approval through a failure remains an M7
integration follow-up.

Live and offline unsets share the same shape/secret/target-row
protection/device-local checks against the trusted inventory after each read,
before any staging; live also requires the row to be addressable and re-checks
policy from the post-staging inventory; `target.protectedRowIds` and inventory
`protectedRowIds` are enforced as well. A rejection after any effect runs the
recorded rollback and is never reported as targetUntouched. Undo verifies approved typed leaves (nested siblings preserved),
and its in-lock transform refuses a value that is newer than the committed
after-image.

On rc.5 with Host HMR, `rows.deletes` removes a unique Profile insertion whose
stable ID, plugin and installed slot agree with the Host's inventory. It refuses
rows with local-only, unknown or conditioned content. `order.effectiveRows`
sets the full enabled-row sequence for supported Profile reorders. The
transaction records the patch text and mode before the write, then verifies the
loaded order and absence. Rollback and undo check the saved patch and its
higher-priority overlays before restoring it.

A bundle's declarations remain under that bundle's control. rc.5 supports
changing their enablement and approved fields. Removing the bundle unloads
its contributed rows. Independent deletion and moves within a bundle layer
return a refusal during preflight.
