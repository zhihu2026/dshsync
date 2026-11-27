# M7 RED → GREEN evidence

Scope: Desktop-only bundle mounting, owner-authenticated UI actions, device-local
settings and secrets, the native Plugins page, and the installable package.
Command for the whole suite:

```bash
cd .tower/worktrees/wt-7
node --test 'test/plugin/*.test.mjs'
```

## 1. RED before the plugin existed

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
# tests 43
# pass 43
# fail 0
# duration_ms ~450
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
  - `npm pack --dry-run --json --ignore-scripts` ships exactly 11 files:
    `README.md`, `cordis.patch.yml`, `package.json`,
    `src/client/client.js`,
    `src/plugin/{coordinator,desktop,index,secrets,service,settings,scheduler}.mjs`.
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
