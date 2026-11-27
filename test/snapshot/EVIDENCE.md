# M4 evidence — portable snapshot and privacy boundary

Environment: Node v22.22.3 on macOS, no package manifest and no third-party
dependencies. Module sources are `src/snapshot/*.mjs`; behavior tests are
`test/snapshot/*.test.mjs`.

Scoped command (also the one Tower requested):

```sh
cd .tower/worktrees/wt-4
node --test 'test/snapshot/*.test.mjs'
```

## RED

1. Before any implementation, all three behavior files failed at import with
   `ERR_MODULE_NOT_FOUND` for `src/snapshot/index.mjs` (`/tmp/m4-red-capture.log`,
   `/tmp/m4-red-files.log`, `/tmp/m4-red-restore.log`).
2. With only the pure utilities (`canonical.mjs`, `policy.mjs`) implemented and
   capture/archive/restore stubbed, the behavior tests failed individually:
   capture 0/5, files 1/7 (only the `logicalPathKey` utility test), restore 0/7
   (`/tmp/m4-red2-*.log`).
3. After the tower review added per-row identity, blocked-source and mode-binding
   requirements, the new tests failed against the earlier by-name/bare-URL
   implementation: capture 2 failures (`/tmp/m4-rowcap.log`), restore 2 failures
   (`/tmp/m4-restore-new2.log`). They went green after the row-keyed capture and
   blocked-local source rules.
4. The chmod-only test (`file fingerprint binds executable mode and the roundtrip
   keeps it`) pins the previous bytes-only fingerprint behavior; the current
   fingerprint hashes `kind + value` where the file value contains `mode` and
   `contentDigest`. Raw bytes are keyed separately by `contentDigest` and
   `ref: blob:<contentDigest>`.

## GREEN

Final run: **28 tests, 28 pass, 0 fail** (`/tmp/m4-full-green8.log`).

| File | Tests | What they pin |
| --- | --- | --- |
| `capture.test.mjs` | 7 | exact installed versions, registry/pinned-git sources, npm alias, enabled row order, portable fields, all secret/device/unknown omissions, canary absence, local mapping mismatch, mutable/auth-bearing/tarball source rules, two instances of one plugin, deterministic output, trusted full version |
| `files.test.mjs` | 12 | two AGENTS roots separately, directory + flat skills, binary resources, 755/644 modes, max bytes/files/total/depth, credential and excluded-directory omissions, outside/loop/duplicate symlink handling, collision keys, archive roundtrip with digest/mode/fingerprint checks, chmod-only fingerprint change |
| `restore.test.mjs` | 9 | per-row config merge retaining unrelated fields/rows, two instances independent, `disabled` per row, refusal of non-portable/dynamic/secret fields, row creation, local mapping match/mismatch, staged content verification for tarball/registry/git, symlink-refusing safe file writes, unrelated target files retained |
| `helpers.mjs` | 0 | fixture/canary helpers only |

Notable assertions:

- Canary values (API key, Cookie header, login state, device path, inventory
  fiber phase/diagnostic, credential-file body, outside-symlink body, tarball
  auth) are searched in the serialized manifest and every archive entry; all
  searches are empty.
- No fixture absolute path (`/Users/...` or temp home) appears in items,
  omissions or projection results.
- `snapshotFromEntries` verifies item fingerprints, raw content digests, modes,
  missing/extra entries, and rejects a manifest whose file value no longer
  matches its fingerprint.
- `writeSnapshotFiles` opens final files with `O_NOFOLLOW`, refuses symlink
  destination components, and leaves unrelated target files untouched.

RED/GREEN logs are under `/tmp/m4-*.log`; they are deliberately not committed.

## Final public contract

`src/snapshot/index.mjs` exports:

- `captureSnapshot({profileDir, dshHome, agentsHome, dshVersion, os, profile,
  policy, inventory, pluginConfigs, limits})`
  → `{schema:'dshsync/snapshot@1', source:{kind, dshVersion, os, profile},
  items, omissions, blobs:Map<contentDigest, Buffer>, stats}`.
  - `inventory` is the trusted Desktop plugin inventory (`entryId`,
    `moduleName`, `enabled`, `fiberPhase`, `diagnostic`); runtime state is never
    serialized.
  - `pluginConfigs` is caller-parsed effective row state:
    `[{id, name, config, disabled?}]`. `id` is the stable Loader row id.
- Items remain M3-compatible `{key, kind, category?, value?, fingerprint?, ref?}`
  with categories `plugin`, `instruction`, `skill`:
  - `plugin:<dependencyName>` kind `plugin` →
    `{name, version, source, contentFingerprint, alias?}`.
    `source`: `{kind:'registry', name, version}`, `{kind:'git', url, commit}`
    (full 40–64 hex commit only), `{kind:'tarball', url,
    requiresContentVerification:true}`, `{kind:'local'}`, or `null`.
  - `plugin-row:<encoded rowId>#<plugin>` kind `setting` →
    `{name, disabled}`.
  - `plugin-config:<encoded rowId>#<plugin>#<dotted.field>` kind `setting` →
    the portable leaf value.
  - `order:enabled-plugins` kind `order` → ordered enabled stable row ids.
  - `file:instruction/<root>/AGENTS.md` and
    `file:skill/<root>/<relativePath>` kind `file` →
    `{root, path, mode, contentDigest}`; `fingerprint` includes mode + content
    digest; `ref` is `blob:<contentDigest>`.
- Omissions are `{category, scope, path?, reason}` and never carry values.
- `snapshotEntries(snapshot)` → ZIP-ready `[{path, data, mode}]` with
  `snapshot.json` and `files/<category>/<root>/<rel>`.
- `snapshotFromEntries(entries)` verifies fingerprints, digests, modes and
  references and returns the snapshot with blobs.
- `projectPluginRows({items, policy, target:{rows}})` →
  `{rows, changes:[{id, changed, patch:'keep'|'update'|'create'}], applied,
  refused, blocked}`. Rows keep every private/unrelated field; row ids
  disambiguate multiple instances; `disabled` is portable per row.
- `projectPluginPackages({items, target:{installed, localMappings}})` →
  `{actions:[{name, action:'install'|'keep'|'keep-local'|'blocked', version,
  source?, verifyStagedContent?, contentFingerprint?, reason?}], blocked}`.
- `planSnapshotFiles({snapshot, roots})` → pure writes/omissions;
  `writeSnapshotFiles(...)` applies them safely.
- `createPortablePolicy({pluginSchemas})`, `DEFAULT_PLUGIN_SCHEMAS`,
  `collectPortableConfig`, `parsePackageSource`, `itemFingerprint`,
  `sha256Digest`, `SnapshotError`.

Source rules:

- Registry keeps the actual installed exact version (range specs are resolved).
- Git must name an immutable full commit on an HTTPS URL without credentials.
- Userinfo, SSH/SCP, any query, any tarball fragment, unrecognized protocols and
  mutable git refs become `{kind:'local'}` with an omission reason and no raw
  URL. The target can only keep a matching local package.
- A plain tarball URL stays portable only with
  `requiresContentVerification:true`; installation is blocked unless M5 verifies
  the staged package against `contentFingerprint` before activation.
