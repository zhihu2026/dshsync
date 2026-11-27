# M5 evidence — exact install and Desktop transactions

Node ESM `.mjs`, no dependencies. Run:

```
node --test test/desktop/*.test.mjs
```

All fixtures are isolated `mkdtemp` roots with a fake release descriptor and an
in-memory package-manager runner. No test touches `~/.dsh`, the installed app
profile, the PATH `dsh`, or a network registry.

## RED → GREEN

RED baseline (tests written first, `src/desktop/index.mjs` absent):

```
node --test test/desktop/*.test.mjs
# tests 41
# pass 2
# fail 39   (ERR_MODULE_NOT_FOUND: src/desktop/index.mjs)
```

The two passing tests were the read-only rc5 integration checks already valid
without application code. Behavioural RED iterations while wiring the
implementations (same command) went through `20 pass / 21 fail`,
`26 pass / 15 fail` and later adapter RED (`4 pass / 4 fail`), each fixing one
predicate (staging spec parsing, plan row effects, rollback mode/digest
preservation, linked skill-root prior state, journal `after` shape, adapter
entry-id alignment).

Final GREEN:

```
node --test test/desktop/*.test.mjs
# tests 58
# pass 58
# fail 0
```

## What the green tests prove (mission task mapping)

1. **Exact reinstall and enable order**
   - `exact install saves an exact version…`: dependency saved as `2.0.0`
     (never a range), frozen install activates the exact package, managed
     `dsh.profile.bundles` order follows the plan while packaged bundles keep
     their slots.
   - `exact replacement reinstalls…`: two installs plus a requested order
     produce `base, web-app, other, new, old`; the trusted inventory's
     out-of-tree loader order matches.
   - A range spec is rejected by the fixture package manager, proving the
     transaction never asks pnpm for a mutable version.

2. **Preflight rejections leave the target byte-identical**
   - toolchain (`toolchain-mismatch`: rc.1 PATH-style CLI, wrong bundled pnpm,
     descriptor mismatch), version gate (`version-mismatch` for plan/inventory),
     `target-busy` (live boot lock), `operation-active` /
     `operation-record-invalid` (run record), `unsupported-source` (short Git
     commit, unverified tarball), `missing-content-fingerprint`,
     `local-mapping-mismatch`, `built-in-mismatch`, `plan-mismatch`
     (preview digest moved), `privacy-violation`, `projection-blocked`,
     `order-not-expressible`, `invalid-path`, `credential-path`.
   - Each compares a full profile snapshot before/after (excluding the
     transaction directory) and finds no change.

3. **Failure rollback including prior plugin loadability**
   - Target frozen-install failure and post-install version drift both restore
     `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
     `cordis.patch.yml`, modes, node_modules and portable files; rollback then
     reads the trusted inventory and proves the old plugin still loads
     (`previousUsable: true`).
   - Stage-only failures (`source-unavailable`, `build-approval-required`) occur
     before any profile write (`targetUntouched: true`, no journal).

4. **Restart/recovery**
   - A successful packaged write without an in-app verifier is
     `restart-pending` with a durable `applying/applied/restart-pending` journal.
   - `recover()` verifies exact versions + bundle order + control-file digest
     and commits after relaunch; a drifted inventory rolls back to the previous
     usable profile; a crash (`state: applying`) rolls back and reports the
     restored state.
   - Journal file is `0600`, directory `0700`, written via temp+fsync+rename,
     no `.tmp` residue.

5. **Local undo**
   - Undo restores the old plugin/version, patch row and lockfile while
     preserving an unrelated dependency and patch row added after commit.
   - Affected-key local edits after commit block with `newer-local-edits` and
     write nothing.
   - Without an in-app verifier undo is `undo-pending`; `recover()` commits it.

6. **Config writer details**
   - Per-row stable-id merge, same plugin in multiple rows, duplicate `config:`
     refused as `patch-ambiguous`, nested map field merge (`providers.zai.
     reasoning`) keeps sibling keys, new row creation, disabled row key.
   - When M4 supplies `applied` leaf entries only those fields are rewritten;
     a private `deviceWidget` echoed in a projected config is preserved as the
     original value.
   - Credentials file content/changes are checked around every install and
     config test and never read by the transaction.

7. **Portable files / linked skill roots**
   - A skill-root symlink is backed up as the link itself under
     `<root>/.dshsync-backups/<tx>/…`, then a real directory + regular file are
     materialized inside the controlled root; the link target (Magpie source)
     is never written to.
   - Parent linked components are handled the same way; rollback removes the
     written file, removes the materialized directory and restores the link.
   - Escapes (`../`), root links, credential paths, non-644/755 modes and
     content-digest mismatches are refused.
   - M4 `planSnapshotFiles` style `{contentDigest, blobs}` writes verify the
     digest before landing.

8. **Production Host adapter and lower-device facts**
   - `createDesktopHostAdapter` assembles the trusted inventory from real rc.4/rc.5
     service shapes (`pluginInventory.list`, `pluginManager.listPlugins/listBundles`,
     `configEditor.entries`): exact versions, registry/git/tarball/local source
     descriptors (no guessing from unverified specs), full content fingerprints,
     bundle order and patchId rows.
   - DSHSYNC self is excluded from packages, bundle order and rows. `rowOrder`
     contains enabled rows only; `rows` and `pluginConfigs` also carry resolvable
     disabled rows with `disabled: true`, so turning a row off captures that
     state. Rows whose patchId cannot be resolved are explicit
     `rowOmissions` (`row-id-unresolved`), never silent deletion.
   - npm-aliased dependencies (`name@npm:real@version`) map their real module
     back to the profile dependency key for rows, order and configs.
   - Fact validation refuses a non-exact `dshVersion`, a non-4 host protocol or a
     missing service. A lower rc.4 Host is reported truthfully; the transaction
     preflight returns `version-mismatch` with zero profile writes.
   - rc.4 and rc.5 both use host protocol 4; the transaction/manager method
     signatures and `ChangeResult` are identical. rc.5 adds
     `setVersionExemption` and `listBundles().update`, both unused here. The
     packaged descriptor names `release.pnpmVersion`/`nodeVersion`; the offline
     verifier accepts both those and the `pnpm`/`node` spelling.

9. **Live in-Host path (rc.5)**
   - Preflight reports `mode:'live'` and `pluginManager`/`configEditor`; the
     offline CLI is never run (runner log empty).
   - Apply uses `pluginManager.installBundle` with `saveExact`, `expected` and
     explicit `approvedBuilds`; config is written through
     `configEditor.edit(entry, current => merge(current, portable))`, so private
     fields survive; verified inventory commits.
   - Failure of the Host manager leaves the target untouched; post-install
     verification failure rolls back through `removeBundle` and proves the prior
     state; `restart-required` becomes `restart-pending`; absence of HMR refuses
     config/row changes (`live-hmr-required`).
   - Live undo removes a committed install through the Host services and clears
     `undoAvailable`, with no remote interaction.
   - Managed bundle order reorder uses rc.5's `setBundleEnabled` toggle sequence
     when the adapter exposes it; otherwise the result is a durable
     `activation-deferred` (`bundle-order-requires-restart`), never success.
   - All package-manager staging runs in the isolated stage root, not the live
     profile.

## Release-pinned Desktop API evidence

- Test `release-pinned integration: the app CLI reports the verified rc.5 release`
  runs only when `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/
  cli/bin/dsh` exists; it executes only `--version` and `plutil` on Info.plist,
  expecting `0.2.2-rc.5`. It never launches the app or reads a credential.
- `PINNED_RELEASE` is `dsh-v0.2.2-rc.5` commit `9c2670d3`, host protocol 4,
  bundled pnpm `11.28.5`. `createDesktopTransaction` refuses any other pin;
  the PATH rc.1 CLI is never executed.
- Trusted inventory shape matches M4 final: `{dshVersion, plugins:[{name,
  version, source, enabled, entryId, patchId, contentFingerprint?}], bundleOrder,
  rowOrder, rows}`; row identity is `patchId`.

## Staged fingerprint parity with M4

M5 uses the injected `fingerprintPackage`; the default in
`src/desktop/fingerprint.mjs` implements `dshsync-package-tree@1`. Direct
comparison against M4's export (`wt-4/src/snapshot/package.mjs`) on a fixture
package tree with a nested directory, a file with a space in its name, a symlink
and an ignored `node_modules` returned the same digest:

```
sha256:9692133ee12c57475662715cb608e07473076267742b7b79feabb0adef2b17a3
sha256:9692133ee12c57475662715cb608e07473076267742b7b79feabb0adef2b17a3
equal true
```

## Known limits

- Offline writes require the packaged app to be fully quit; the live adapter is
  the supported path for automatic follow inside Desktop.
- `configEditor.edit` addresses only live composable rows. A projected config for
  a row that is not addressable returns durable `activation-deferred`
  (`live-row-unavailable`) and stays pending rather than claiming success.
- Bundle-layer order reorder is live only through rc.5 `setBundleEnabled`
  toggling; hosts that do not expose it report `activation-deferred` with the
  quit/reopen instruction.
- `expectedLocalDigest` covers the profile control files (package.json,
  lockfile, workspace, patch). Concurrent edits outside those files are guarded
  at undo time per affected key; unrelated edits are preserved.
