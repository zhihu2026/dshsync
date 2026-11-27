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
- `undo()` — local-only inverse of the last committed transaction.
- `status()` — pending transaction state, `undoAvailable`, last commit/undo.

`request` (M6 builds it from M4 projections):

```
{ planRevision, expectedLocalDigest|localDigest, dshVersion,
  packages: { actions:[{ slot, name, action:'install'|'keep'|'keep-local'|'remove',
                         version, source, contentFingerprint, ... }], blocked },
  rows: { rows:[{ id, name, config, disabled? }], changes:[{ id, changed, patch }],
          applied:[{ rowId, field, value, changed }],
          unset:[{ rowId, field }] },
  order: { bundles:[package names], rows:[stable patchIds], managedSlots?:[slots] } | null,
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
  hmr: ctx.get('hmr') !== undefined,
  bootId,                                                    // M7 boot generation for restart verification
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
Package records carry `loadedVersion`, `loadedPackageName` and
`loadedOriginVerified`: verification fails closed unless `pluginPackages.packageOf`
resolved the actual Loader fiber origin to the inventory slot, name and version.

Writes are either offline (app fully quit; bundled pnpm staged, frozen install,
journal and rollback) or live (rc.5 `installBundle`/`removeBundle`/
`setBundleEnabled`/`setPluginEnabled` and `configEditor.edit`, HMR-lived). Packaged
rc.5 has no restart RPC, so a successful offline/restart-requiring change is
`restart-pending` until `recover()` after quit + relaunch.

Build approvals in the live path are limited support: a transaction may proceed
only when the Host workspace already holds the exact undecided pending build keys
(`build-approval-not-pending` refuses before mutation otherwise). Recording a new
pending approval through an installation failure is an M7 integration follow-up;
the offline staged path parses and requires the exact pending keys instead.
