# M2 vault TDD evidence

Node 22.22.3 on macOS. No repository root manifest and no third-party dependencies
were used; everything runs on `node:` standard modules.

## Test command

```
node --test 'test/vault/*.test.mjs'
```

`node --test test/vault` is not accepted by this Node version: it treats the
directory argument as a module path (`Cannot find module .../test/vault`). The
quoted glob is Node's own test-file glob expansion and is equivalent in scope.

## RED evidence (tests written before implementation, each slice failed first)

The first run of each slice failed at import because the production module did
not exist; a signature-only stub that threw `NOT_IMPLEMENTED` was then added so
the real assertion failures were observable. Counts below are from that second
run.

| Slice | Tests | Result | First failing test |
| --- | --- | --- | --- |
| ZIP | 11 | 0 pass / 11 fail | `roundtrips real ZIP bytes with UTF-8 paths, empty files and executable mode` |
| Seal | 9 | 0 pass / 9 fail | `seals with PBKDF2-SHA256 600000 and AES-256-GCM and roundtrips the payload` |
| WebDAV transport + store | 27 | 0 pass / 27 fail | `publishes an immutable revision and a conditional head without leaking content into metadata` |
| Peer + snapshot | 16 | 0 pass / 16 fail | `registers an authenticated peer record and keeps it out of snapshot metadata` |

TDD corrections made while watching failures, without weakening assertions:

- Writer directories now require explicit `type: 'directory'`; a bare trailing
  slash is rejected as an ambiguous path.
- The ambiguity retry test expects HTTP 204 because the head object already
  existed before the dropped write; 201 only applies to first creation.
- `repairHead` creates the namespace before quarantine, which is required when
  repair is the first operation on a fresh server.

## GREEN evidence

Current scoped suite (round 1 complete):

```
# tests 103
# pass 103
# fail 0
# skipped 0
# duration_ms ~2.1s
```

All slices, the loopback WebDAV service, and the review-regression suite pass together.

Real ZIP interoperability is exercised against macOS binaries:

- `unzip -t` reports `No errors detected` for a vault-created ZIP.
- `unzip -p` extracts exact bytes.
- `unzip -Z -1` lists the expected entry names.
- A ZIP produced by `/usr/bin/zip` is read back with contents and executable
  bits intact (skipped automatically when the binary is absent).

## Covered behaviors

ZIP (`src/vault/zip.mjs`)
- Real ZIP bytes (local headers, deflate/store, CRC-32, central directory, EOCD).
- UTF-8 paths, empty files, executable mode, directory records.
- Rejection of absolute paths, `..`, `.` segments, backslashes, drive letters,
  NUL/control characters, trailing-dot/space ambiguity, and duplicates.
- Entry count, path byte, per-entry, total-size and compression-ratio bounds on
  both write and read; reader allowlists by prefix or exact path.
- CRC corruption, truncation, unsupported compression, encrypted entries and
  data descriptors are rejected.

Seal (`src/vault/seal.mjs`)
- PBKDF2-SHA256, 600000 iterations, 16-byte salt; AES-256-GCM with 12-byte IV
  and 16-byte tag; the header (including length) is authenticated as GCM AAD.
- Fresh salt/IV per seal; empty payload supported.
- Wrong passphrase and any header/ciphertext/tag tampering fail as
  `AUTH_FAILED` (indistinguishable by design) without exposing payload or
  passphrase.
- Iteration downgrade, wrong version/KDF/cipher, truncation and plaintext
  bounds are rejected.

WebDAV (`src/vault/webdav.mjs`)
- One isolated namespace per vault: `dshsync/v1/<vaultId>/`.
  Layout: `snapshots/head.json`, `snapshots/revisions/<sha256>.seal`,
  `snapshots/history/<sha256>.json`, `peers/<deviceId>.json`,
  `quarantine/heads/<sha256>.json`, `_probe/*`.
- Conditional writes are mandatory. The capability probe proves
  `If-None-Match: *`, `If-Match`, stale-ETag rejection and ETag refresh before
  publish; it writes only under `_probe/` and cleans up.
- Immutable revisions are created with `If-None-Match: *`; an existing equal
  object is idempotent, different bytes are a collision.
- Head updates use `If-Match: <etag>` or `If-None-Match: *`, with stale ETags
  reported as conflicts and no clobbering.
- Ambiguous write outcomes (network/timeout/5xx/408/429) are resolved by
  re-reading: applied writes are not retried, verified-not-landed writes are
  retried once with the same condition, unverifiable outcomes return `unknown`
  without a blind retry.
- Old revisions and history records are never deleted.
- Auth failures, 403/404/409/412/423/507/5xx are mapped to stable codes without
  exposing credentials.
- Invalid heads return exact bytes and ETag (`readHead().invalid`); publish
  refuses them. `repairHead` is explicit only, re-reads the head, requires the
  same invalid bytes/ETag, writes the bad original to the immutable quarantine
  path, then CASes the new head with the original ETag. It refuses a head that
  parses normally, so auth/integrity/version failures cannot be overwritten.
- Preview/diagnostic calls (`readHead`, `listRevisions`, `listHistory`,
  `readRevision`, `peer list`, `getStatus`, `verifyConnection`) make no
  content writes and mutate nothing.

Peers (`src/vault/peer.mjs`)
- Records are never trusted because they carry an Ed25519-style self-signature.
- Authentication is HMAC-SHA256 under a key derived from the vault passphrase
  with domain separation:
  `PBKDF2-SHA256(passphrase, SHA-256("dshsync.peer-auth.v1\0" + vaultId), 600000, 32)`.
  MAC input binds `format, vaultId, deviceId, version, dshVersion, updatedAt, displayName`.
- Registration requires a locally paired device ID. Records from another vault
  directory, a wrong passphrase, or a forged MAC are rejected.
- `getVersionFloor()` considers only MAC-valid, vault-bound, paired records;
  unpaired/foreign/forged records cannot raise it.
- Updates are conditional (`If-Match`) and stale writes conflict.
- Peer records live under `peers/`, separate from snapshot metadata.

Snapshot (`src/vault/snapshot.mjs`)
- `packSnapshot` = ZIP then seal; `publishSnapshot` stores the sealed bytes as an
  immutable revision and CASes the head; `readSnapshot` verifies the remote
  content hash, unseals, then applies ZIP path/allowlist validation.
- Older revisions remain readable after newer publications.
- Source paths/content and the passphrase do not appear in head, history or
  revision bytes; the plaintext ZIP is never uploaded.

## Public interface

`src/vault/index.mjs` exports:

- ZIP: `createZip`, `readZip`, `ZipError`, `ZIP_LIMITS`
- Seal: `seal`, `unseal`, `inspectSealHeader`, `SealError`, `SEAL_PARAMETERS`, `SEAL_LIMITS`
- WebDAV: `createWebDavTransport`, `createVaultStore`, `davStatusError`, `DavError`, `VaultError`
- Peers: `createDeviceIdentity`, `createPeerRegistry`, `derivePeerAuthKey`, `PEER_FORMAT`, `PeerError`
- Snapshot: `packSnapshot`, `unpackSnapshot`, `publishSnapshot`, `readSnapshot`, `SnapshotError`

Store methods: `ensureNamespace`, `probeConditionalWrites`, `verifyConnection`,
`getStatus`, `readHead`, `listRevisions`, `listHistory`, `listPeerIds`,
`readRevision`, `readPeer`, `putPeer`, `publish`, `repairHead`.
Store options: `transport`, `vaultId`, `deviceId`, `maxRevisionBytes` (clamped
to the transport read limit), `maxDiscoveryBytes` (independent DAV listing
budget, default 8 MiB), `now`.
`store.limits` exposes `maxRevisionBytes`, `maxMetadataBytes`,
`maxDiscoveryBytes`.
`publish` accepts only a valid sealed envelope; a head has
`format, generation, revision, parent, deviceId, createdAt`, where `generation`
is a fresh UUID per publication and is stable across write retries. Repair
always assigns a fresh generation. History object names are the SHA-256 of
head-generation bytes; repeating the current head revision returns
`{ status: "unchanged" }` with `historyRecorded` verified by reading the
corresponding history row. Unknown/retry outcomes carry `retryStatus` when a
terminal retry response was observed.

Peer registry methods: `register`, `list`, `getVersionFloor`, `getDshVersions`.
Records require `dshVersion` (exact SemVer 2.0.0, prerelease/build preserved);
the integer `version` is the record counter, not the DSH version. The HMAC
payload includes `dshVersion`, so changing it alone invalidates the record.
`getDshVersions()` returns exact versions only for MAC-valid, vault-bound,
paired, trusted records; `getVersionFloor()` remains the integer counter floor.
`register` requires the store's configured local `deviceId`, that identity to
be paired, and a verified conditional-write server; `list` is read-only. The
vault-wide HMAC proves vault membership (possession of the passphrase), while
the paired-ID and local-store binding decide who may write locally.

## Review round 1 evidence

A dedicated behavior suite (`test/vault/review-round1.test.mjs`, 38 tests) was
written before implementation changes and run against commit 5d70587:

```
# tests 38
# pass 1
# fail 37
```

RED examples observed:

- 1 MiB of repeated text was written deflated and failed to reopen with
  `ZIP_BOMB`.
- A 2 KiB snapshot published under a 1 KiB transport read limit returned
  `applied`.
- `repairHead` and peer registration wrote to a server that ignored conditional
  headers; weak ETags still passed capability probing.
- `readHead` combined GET bytes with a later HEAD ETag; a PUT without ETag was
  attributed to a superseding writer.
- Stalled and endless response bodies bypassed the timeout/limit; a cut-off PUT
  body escaped recovery.
- `{ executable: true }` came back as `false`; malformed central/local framing
  passed; a newer-format head was repairable.
- Default-namespace DAV multistatus returned zero revisions.
- Republishing the same envelope self-parented and returned `applied`;
  plaintext bytes were accepted by `store.publish`.

After the fixes, the full scoped suite is `103 pass / 0 fail`, including the
previous macOS ZIP interoperability and all round-1 regressions.

Round-1 behavior now enforced:

- ZIP writer stores entries when deflate would exceed the reader ratio limit,
  enforces `maxArchiveBytes`, and the store rejects envelopes larger than its
  readable revision limit (`REVISION_TOO_LARGE`) before any write.
- Every conditional mutation (`publish`, `putPeer`, `repairHead`) runs the
  capability probe; weak/invalid ETags fail; the probe verifies representation
  bytes and ETags through the production GET path.
- GET reads require the strong ETag on the same representation; PUT ETag
  fallback verifies the submitted bytes, and superseded outcomes are `unknown`.
- Response-body timeout/limit stays active through body streaming; bodies are
  read with a hard byte cap; PUT/DELETE bodies are not needed for status and are
  skipped; ambiguous superseded writes stay `unknown`.
- Logical `executable` is accepted and must agree with any explicit `mode`.
- ZIP central range, local CRC/sizes/flags, strict UTF-8 names, Unix file kinds,
  path tree conflicts and declared inflation size are validated.
- Seal envelope and ciphertext sizes are bounded before copying/PBKDF2;
  framing mismatches are `BAD_ENVELOPE`.
- DAV multistatus is parsed by namespace, not prefix; only successful propstat
  blocks are used; unusable XML is `DAV_DISCOVERY_INVALID`.
- Unsupported head formats are `unsupported-format` and are not repairable.
- Repeated publication of the current revision is `unchanged`; history uses
  head-generation digests so revert/republish creates distinct history rows.
- Peer register/list share one verifier requiring device-path, vault and MAC
  agreement.
- `store.publish` validates supported seal framing, so plaintext cannot enter
  the revision namespace.

## Review round 2 evidence

`test/vault/review-round2.test.mjs` (22 tests) was run against 57a8863 before
these fixes: **1 pass / 21 fail**. The pass was the valid absolute-authority
control.

Round-2 behavior now enforced:

- Explicit `maxRevisionBytes` is clamped to `transport.maxResponseBytes`, so a
  publication can never exceed the read path.
- Writer and reader share path-tree rejection, the ZIP entry-count sentinel is
  rejected, writer-side allowlist is applied, seal honors `maxEnvelopeBytes`,
  and leading U+FEFF names survive (TextDecoder `ignoreBOM`).
- After an ambiguous PUT, a retry 412 re-reads the attempted bytes; equal bytes
  are `applied` with `verified-applied-after-retry`, otherwise the result stays
  `unknown` / `retry-precondition`. A late original commit is no longer
  reported as a conflict.
- A 2xx PUT is completed only for 200/201/204; 202/207 require verified
  readback, otherwise `unknown` / `not-completed`. GET/PROPFIND error statuses
  are classified before body size, so a 401 is `AUTH` even with an oversized
  body.
- Head generations are UUIDs stable across retries; `unchanged` verifies the
  history row; `listHistory` rejects filename/content digest mismatches.
- Repair refuses over-limit heads (`HEAD_NOT_REPAIRABLE`) and repair targets
  without supported seal framing (`INVALID_SEALED_BYTES`).
- DAV multistatus supports numeric character references and validates href
  authority, requested collection, depth and canonical duplicates.
- Peer registration is bound to the store's local `deviceId`; the paired-ID
  test uses separate stores for the two identities.

Full scoped suite after round 2: **125 pass / 0 fail**.

## Review round 3 evidence

`test/vault/review-round3.test.mjs` (12 tests: 3 P1 + 3 P2 cases, some
parameterized) and `test/vault/peer-dsh-version.test.mjs` (5 tests for Tower's
DSH-version requirement) were run before implementation. The exact-parent
replay was **1 pass / 16 fail**; the only pass was the well-formed astral-name
control. The earlier intermediate count of 3 pass / 14 fail included changes
made while the shared metadata limit was landing and is not the exact-parent
replay.

Round-3 behavior now enforced:

- `maxMetadataBytes = min(transport.maxResponseBytes, 64 KiB)`. Publish
  validates head bytes before the revision write; repair validates replacement
  head bytes before quarantine/CAS; peer writes validate record bytes before
  the capability probe. Over-limit => `METADATA_TOO_LARGE` with no content
  mutation.
- Every terminal retry failure after an ambiguous first PUT (401/412/507/etc.)
  is reconciled with exact attempted bytes: equal => `applied` with
  `verified-applied-after-retry` and `retryStatus`; otherwise `unknown` with
  `reason: retry-terminal`. The more specific recovery is preserved through the
  outer retry branch.
- The capability probe verifies bytes and strong ETag after each rejected
  conditional write. A server that mutates on a stale 412 fails qualification
  (`stale-if-match-mutated`).
- Escaped DAV base paths are compared as canonical encoded path segments, so
  spaces and non-ASCII prefixes no longer break discovery.
- ZIP writer rejects ill-formed Unicode (unpaired surrogates) before path,
  allowlist and duplicate checks; valid astral names roundtrip.
- ZIP reader requires EOCD per-disk and total entry counts to agree.
- Peer records require exact `dshVersion` SemVer, bind it in the HMAC, and
  expose `getDshVersions()` for M6. Missing/invalid values are rejected and
  never ordered as DSH versions.

Full scoped suite after round 3: **142 pass / 0 fail**.

## Review round 4 evidence

`test/vault/review-round4.test.mjs` (12 tests) was run against 1e5ef0d before
implementation: **0 pass / 12 fail**. The exact-parent replay was 0/12 because
all round-four cases were new behavior.

Round-4 behavior now enforced:

- Repair snapshots and freezes one candidate (`{...input, generation: fresh
  UUID}`), revalidates its serialized bytes, copies the invalid head bytes and
  ETag before the first await, and uses that candidate for target validation,
  quarantine, CAS, history and the returned head. A caller mutating the
  original object cannot change what is validated or written.
- Repair always assigns a fresh generation, even when replaying a previously
  valid head; history gets a new generation row and a new ETag.
- `readRaw` (the foundation for head/revision/peer/history reads, CAS recovery
  and repair) requires a complete `200` response and rejects any Content-Range,
  including a 206 with a strong ETag. A partial response can no longer make
  repair replace a valid head.
- `retryStatus` is preserved in public publish unknown/applied outcomes and
  propagated through peer registration and repair wrappers, alongside
  `verified-applied-after-retry` where exact readback proves application.
- Discovery has an independent `maxDiscoveryBytes` budget (default 8 MiB),
  exposed in `store.limits`. A small transport cap no longer breaks listing,
  and aggregate overflow is `DAV_DISCOVERY_TOO_LARGE`.
- Peer schema rejects non-string vault/device IDs before regex coercion, so a
  malformed object-valued ID cannot abort enumeration or hide valid peers.
- DAV depth scope rejects noncanonical slash aliases (for example an extra
  slash before a revision basename), rejects `.`/`..` segments, and refuses
  duplicate IDs after basename extraction.
- ZIP central entries must declare disk 0 in a supported single-disk archive.

Full scoped suite after round 4: **154 pass / 0 fail**.

## Review round 5 evidence

`test/vault/review-round5.test.mjs` (4 tests) was run against 9bed77e before
implementation: **0 pass / 4 fail**.

Round-5 behavior now enforced:

- Public writes own their CAS inputs before the first await. `publish` captures
  `expectedEtag`, `putPeer` captures conditional headers, and
  `putWithConditions` snapshots/freezes conditions for qualification, retries
  and readback. Mutating the caller's options after invocation cannot turn a
  stale conflict into an applied write.
- Absolute DAV hrefs validate raw path segments before `new URL` normalization;
  `./`, `../`, encoded dot segments and interior empty segments are rejected
  consistently for path-only and absolute forms.
- The ZIP reader omits `executable` on directory entries, matching the writer's
  logical input shape; unpack→pack with a directory and executable child
  succeeds.
- General input ownership covers head/peer writes rather than only the tested
  probes; repair already snapshots its candidate and invalid bytes.

Full scoped suite after round 5: **158 pass / 0 fail**.

## Known limits / follow-ups

- ZIP64 and data-descriptor archives are deliberately unsupported.
- Metadata read/write limits are shared: a transport cap too small for a head
  or peer record makes those mutations fail `METADATA_TOO_LARGE` rather than
  writing unreadable metadata.
- `getVersionFloor()` is the integer peer-record counter floor, not a DSH
  version ordering. M6 must consume exact `getDshVersions()`/record values and
  apply its own SemVer policy.
- A crash after the head CAS but before the history record leaves the revision
  and head correct but no history record for that generation; diagnostics can
  show the count gap. Revisions are still retained.
- Strong same-response ETags are required. Stock Apache `mod_dav` exposes only
  weak ETags on GET/PROPFIND and is refused by this transport; Tower keeps a
  separately qualified LOCK/If-token path out of scope for M2. The current
  capability probe intentionally uses same-sized bodies and no sleeps, per
  Tower.
- Stock WsgiDAV's ETag is inode+mtime-seconds+size, so a same-second,
  same-size probe update can reuse the ETag; that server is refused rather than
  weakening CAS. A stock WsgiDAV core with a content-hash ETag passes.
- WsgiDAV PROPFIND `getetag` is unquoted while GET is quoted; listing ETags are
  not compared to GET ETags, and callers that need CAS read via GET.
- `repairHead` refuses newer head schema versions and over-limit heads rather
  than migrating them.
- Peer `list()` and head CAS are independent reads: M6 must compare complete
  paired-device versions and revalidate immediately before application. Making
  that view atomic across both version writers is outside M2; no unrelated lock
  system is added here.
- Peer records authenticate vault membership; they are not a substitute for the
  M6 coordination/version policy, which consumes exact `dshVersion` values from
  `getDshVersions()`/`list()` and applies its own SemVer policy.

## M10 — standard WebDAV lock write compatibility

Runs on Node 22.22.3 with the same `node --test 'test/vault/*.test.mjs'` command.
No new dependency: lock transport reuses the existing fetch transport, and all
lock state is memory inside the store instance.

### RED evidence

Two independent slices were recorded before the integration was accepted:

| Slice | Command | Result |
| --- | --- | --- |
| Lock protocol module | `dav-lock.test.mjs` against a `NOT_IMPLEMENTED` stub exporting the public names | 0 pass / 24 fail |
| Store integration | `dav-lock-store.test.mjs` against the unchanged M2 r5 `webdav.mjs` (no `qualifyWriteStrategy`, weak ETag refused) | 0 pass / 12 fail |

The stub was then removed and the real module restored; no assertion was
weakened while watching the failures. The integration RED run used a temporary
copy of the merged M2 tree, so the production files were not modified.

### GREEN evidence

```
# tests 285
# pass 282
# fail 0
# skipped 3
```

The three skipped cases are `dav-lock-apache.test.mjs`; they run when
`DSHSYNC_APACHE_DAV_URL`, `DSHSYNC_APACHE_DAV_USER` and
`DSHSYNC_APACHE_DAV_PASSWORD` point at a disposable loopback Apache. With the
qualification container below, all pass (285 pass / 0 fail). The M2 suite is
unchanged and still green, including the strong-ETag path, peer records, repair,
retry reconciliation and partial-read refusal.

### Stock Apache mod_dav qualification

- Disposable `local/webdav:2.4.69` containers on `127.0.0.1:18117` and
  `127.0.0.1:18118` (root and `/dav-test/` base path), temporary
  config/data/lock/htpasswd under `/tmp`, generated Basic-auth user, synthetic
  bytes only. No production or user DAV was contacted.
- `mod_dav` + `mod_dav_fs` + `mod_dav_lock`, `DavLockDB`, `Dav On`,
  `Require valid-user`; GET/PROPFIND only expose `W/"..."`.
- `qualifyWriteStrategy()` returns `strategy: "lock"` with reasons `[]`. The probe
  proved a second exclusive LOCK receives 423, an untokened PUT receives 423
  with bytes unchanged, a `If: (<token>)` PUT (tagged with the resource URL)
  changes the same-size representation, `If-None-Match: *` rejects a duplicate
  with 412 and preserves bytes, UNLOCK restores an untokened write, and a PUT
  carrying the now-inactive token receives 412 with bytes unchanged.
- `probeConditionalWrites()` on the same server reports `conditionalWrites:
  false` with `weak-etags`; weak validators are never sent as HTTP `If-Match`.
- End-to-end through the store: two publications, stale `revisionToken` conflict
  after a head change (the weak ETag cannot distinguish it), external lock
  contention reported as `locked-by-other` with no head change, peer create /
  update / stale conflict, invalid-head repair with quarantine, a same-token
  refresh with a finite grant, and read-only diagnostics before qualification.
  Both root and `/dav-test/` base paths pass. The containers were removed after
  the run.

### Adapter contract for M6/M7/M8

- `createWebDavTransport` gained `urlFor(path)`, `lock()`, `unlock()`, and now
  reads LOCK response bodies. Existing signatures are unchanged.
- Previews are always read-only: `readHead`, `readPeer`, `readRevision` and
  `getStatus` issue GET/PROPFIND only and work on strong, weak and (via
  `readHead({allowMissingEtag:true})` / `readPeer`) no-ETag records without a
  write probe.
- `store.qualifyWriteStrategy()` returns `{ strategy: "etag" | "lock" |
  "unsupported", capability, reasons }`. Run it before the first *write* (or
  before a mutating preview-confirmation flow) only when the server may offer
  weak or non-refreshing ETags; qualification may create namespace/probe objects
  and caches a successful strategy for the store instance.
- `store.writeStrategy` is `null` before qualification, then `"etag"` or `"lock"`.
  A strategy is never switched inside or after an operation.
- `revisionToken` is always a content credential `digest:<sha256>` of the same
  complete GET representation, before and after qualification; it is the only
  portable token. The `etag`/`contentDigest` fields remain the raw opaque server
  values and arbitrary quoted ETags (including text of the form
  `"sha256-<64hex>"`) are never reinterpreted as digests. A raw strong ETag is
  accepted as HTTP `If-Match` only on the strong path; lock mode requires the
  digest token and refuses raw validators (`legacy-validator-not-content-bound`
  for `expectedEtag`, `INVALID_OPTION` for peer conditions).
- `putPeer` strong path preserves `If-Match` wildcard/lists and
  `If-None-Match`; the lock path accepts a digest `revisionToken`, `If-Match: *`
  (existence), or `If-None-Match: *` (create) and refuses combinations it cannot
  express. `peer.mjs` now uses `existing.revisionToken` and exposes it in its
  records.
- `publish`/`repairHead` results add `revisionToken`; `etag` is the raw server
  ETag (strong in ETag mode, weak/absent in lock mode). Conflicts add
  `revisionToken`, `expectedEtag` and a `reason`. `getStatus()` adds
  `writeStrategy`, `capabilities` (after qualification) and a tolerant
  read-only head snapshot. `limits` now also reports `lockTimeoutSeconds` and
  `refreshLeadMs`.
- Store options: `writeStrategy: "auto" | "etag" | "lock"` (default `auto`),
  `lockTimeoutSeconds` (default 120, finite), `refreshLeadMs` (default 30000).

### R1 review fixes (reviewer-a on d0510a2)

Behavior-level RED was recorded before product fixes with
`test/vault/dav-lock-regressions.test.mjs` against the exact d0510a2 product
modules (new tests, old `src/vault`): **0 pass / 16 fail**. GREEN after the
fixes: **16 pass / 0 fail**. Current totals including the reviewer-b
regressions: **282 pass / 3 skipped** without the Apache env, **285 pass /
0 fail** with it.

- Lease: acquisition now requires an explicit finite server grant
  (`Timeout: Second-N` in the LOCK response body, 1..3600), caps the client
  lease at `min(server grant, requested)`, and starts the expiry at the request
  send time, not at response receipt. `Infinite`, missing, malformed, or
  out-of-bounds grants are `ambiguous`/`unknown`, never `held`.
- Refresh re-proves the same token: a 2xx refresh must carry one exclusive
  activelock for our token with a finite grant (lockroot optional, but if
  present it must match the request URL); a token mismatch or missing lease
  returns `unknown` without extending the expiry.
- Qualification now proves the fence after release: a PUT carrying the inactive
  token must be rejected (412/423) and leave bytes unchanged. The loopback
  server rejects inactive tokens by default (a permissive simulation is used in
  the RED test), and Apache returns 412 with unchanged bytes.
- Every under-lock read (pre-write, post-write, create verification, probe
  baseline) requires HTTP 200 with no `Content-Range`; 206 or partial evidence
  is `incomplete`/`unknown` and blocks the update or the applied claim.
- Ambiguous PUT/POST outcomes are never retried. One complete readback decides:
  exact new bytes -> `applied` with a verification recovery; anything else ->
  `unknown` (`ambiguous-write-unresolved`). A later 507/412/423 or refresh
  failure cannot downgrade the first unknown to `failed`/`conflict`. Immutable
  create follows the same rule and no longer maps a dropped response followed
  by different bytes to `collision`.
- `writeStrategy: "lock"` now initializes the namespace before qualification;
  previews/status remain read-only.
- Public contract: `readHead`/`readPeer` expose `revisionToken`; weak-ETag heads
  and peer records preview read-only before any write qualification (digest
  token, raw ETag kept opaque, no GET/HEAD mix). A fully no-ETag head preview is
  available read-only via `readHead({ allowMissingEtag: true })` or
  `getStatus()`; `readPeer` is always tolerant so the pre-write peer version gate
  works on such a vault. Default `readHead` still refuses a missing ETag, which
  preserves the M2 same-representation invariant and keeps CAS writes safe.
- Lock-mode results (`publish`, `repairHead`, `putPeer`, immutable create)
  return the raw server ETag as `etag` plus the `digest:<sha256>`
  `revisionToken`; callers must reuse the token, never the weak ETag. The strong
  path rejects weak `ifMatch` values before sending them
  (`INVALID_VALIDATOR`), while accepting `If-Match: *` and strong lists.
- Lockroot is compared to the actual canonical request URL including origin and
  base path; body-only tokens require lockroot metadata. Apache LOCK/refresh
  bodies omit lockroot, so a header token (or the refresh token) with one
  exclusive, finite-timeout activelock is accepted without a root, and a body
  root when present must match.
- Probe cleanup failures are reported (`probe-cleanup-<status>` /
  `probe-cleanup-failed`) and clear `supported`; observation is still
  best-effort but no longer silent.

### R1 reviewer-b fixes (b55faca)

Behavior-level RED: `test/vault/dav-lock-review-b.test.mjs` against the exact
b55faca product modules (new tests, old `src/vault`) produced **1 pass / 9
fail**. GREEN after the fixes: **10 pass / 0 fail**.

- Strong peer conditions are preserved: `putPeer` sends both caller
  `If-Match` and `If-None-Match` on the strong path, so an ETag paired with a
  matching `If-None-Match` still receives 412 and leaves the record unchanged.
  Lock mode cannot express that combination and refuses it explicitly
  (`INVALID_OPTION`) instead of silently dropping a condition; lock mode also
  only accepts `If-None-Match: *` for creation.
- Prequalification reads are content-bound and portable: before strategy
  selection `readHead` keeps the raw server ETag in `etag` and exposes a
  `digest:<sha256>` `revisionToken`; `readPeer` does the same so the signed-peer
  update path can reuse the prequalification read through
  `existing.revisionToken`. The same token works after selecting either
  strategy: the ETag path resolves it through a complete same-response GET and
  sends the current strong ETag; the lock path uses the digest under the held
  lock. No ETag-only check is used in lock mode, and no synthetic ETag is
  created or parsed. First-use publish/peer updates no longer require a write
  probe before the read.
- Lock proof requires exactly one exclusive write lock: one activelock entry,
  the operation token, explicit `exclusive` scope, a finite grant, and, when a
  lockroot is present, the canonical request URL including authority and base.
  Missing scope, duplicate token entries, or multiple proofs are ambiguous.
  Header-token Apache responses without lockroot remain accepted; body-only
  tokens still require lockroot.
- Lease exhaustion is refused at use: an acquisition whose conservative lease
  is already spent is released and reported `unknown`; a refresh whose new
  lease expires before the response is `lost`; immediately before every lock
  PUT the remaining lease must still be positive, otherwise no request is sent.
- Ambiguous lock proofs keep their cause: an ambiguous LOCK during publish is
  `unknown`/`lock-proof-ambiguous` (not a precondition conflict); 522/524
  gateway/timeout statuses are ambiguous; an accepted but incomplete 202 create
  with different readback is `unknown`, not `collision`.
- Preview paths remain read-only: the new prequalification reads issue GET only
  (no LOCK/PUT/HEAD mix), and the existing regression verifies it.

### R1 reviewer-c fixes (58e2c4e)

Behavior-level RED: `test/vault/dav-lock-review-c.test.mjs` against the exact
58e2c4e product modules (new tests, old `src/vault`) produced **0 pass / 7
fail**. GREEN after the fixes: **7 pass / 0 fail**.

- Entity-tags are opaque. `revisionToken` is always `digest:<sha256>` of the
  complete same GET; `etag`/`contentDigest` stay the raw server value. A quoted
  ETag shaped like `"sha256-<64hex>"` is never converted to a digest: a stale
  prequalification ETag now conflicts instead of overwriting the later
  representation, and the same shaped ETag still works as its own `If-Match`.
- The strong peer path preserves `If-Match: *` and comma lists of strong ETags
  (plus `If-None-Match`); weak values are refused. The lock path accepts a
  digest token, `If-Match: *`, or `If-None-Match: *`, and explicitly refuses
  combinations/raw ETags it cannot verify.
- Lock proof is namespace-aware and structural: exactly one `DAV:lockdiscovery`
  with one `DAV:activelock`, `DAV:write` locktype, exactly one
  `DAV:exclusive|shared` scope (exclusive required), one token, a finite
  timeout, optional depth/lockroot; foreign namespaces, comments, duplicate or
  missing fields, and multiple discoveries are ambiguous. Apache header-token
  responses without lockroot remain accepted.
- A refresh whose client lease is exhausted while the server grant is still
  valid now attempts `UNLOCK` on the proven token and reports the cleanup
  status; acquisition exhaustion does the same. The PUT remains blocked.
- 520, 522 and 524 upstream/gateway statuses are ambiguous; a single PUT plus
  complete readback yields `unknown` rather than a thrown `SERVER` failure.
- Documentation now states the read-only preview lifecycle separately from
  write qualification: previews need no qualification; qualification may create
  namespace/probe objects and is only for writes. `revisionToken` is stable
  across qualification, while `etag` stays the raw server value.

### R1 reviewer-d fixes (f22180f)

Behavior-level RED: `test/vault/dav-lock-review-d.test.mjs` against the exact
f22180f product modules (new tests, old `src/vault`) produced **1 pass / 9
fail**. GREEN after the fixes: **10 pass / 0 fail**.

- Lock XML is parsed strictly: exactly one root element, no text outside it,
  well-formed quoted attributes with no duplicates or valueless attributes,
  declared namespace prefixes, either a `DAV:lockdiscovery` root or a `DAV:prop`
  root with exactly one `DAV:lockdiscovery` child, exactly one `DAV:activelock`
  in the whole document, an empty `DAV:write` locktype, one explicit
  exclusive/shared scope (exclusive required), one token, one finite timeout,
  optional root. Comments, multiple roots, duplicate `xmlns`, undeclared
  prefixes, owner-nested proofs and write elements with children are ambiguous;
  no PUT follows. Apache's rootless header-token response still qualifies.
- Existing-resource updates are guarded: the client first reads the target
  completely, refuses a missing target, then sends `LOCK` with `If-Match: *`.
  Stock Apache returns 200 for an existing target and 412 for a missing one
  without creating anything. Qualification probes a unique missing probe object
  with the same guard and records `guardedLock`/`guardMode`; a server that still
  creates an empty lock-null resource is rejected (`lock-creates-missing-resource`)
  after a guarded DELETE of the proven empty resource. A 201 lock-null during a
  read→delete race is cleaned only with the operation token and after proving
  empty bytes; no unguarded cleanup DELETE is used.
- Entity-tag validation is quote-aware: a legal opaque value such as
  `"with,comma"` is one validator, while comma lists and `If-Match: *` remain
  supported; weak values are still refused.
- Lock-mode `repairHead` accepts a no-ETag invalid-head preview (bytes + digest
  token) and still compares the bytes/digest under the held lock; the strong
  path continues to require the raw ETag.
- Successful strong-path writes now return the same `digest:<sha256>`
  `revisionToken` as a subsequent read, so tokens are interchangeable across
  strategies; `etag` remains the raw server value.
- A 202 LOCK response is an ambiguous `unknown` (`lock-not-completed`) with no
  PUT, not a thrown unexpected-status failure.
- A refresh whose proven token cannot be released (e.g. UNLOCK 520) keeps
  `cleanup: unknown` on the write result; the PUT is still never sent.

### R1 reviewer-e fixes (8e3a1bd)

Timestamped RED: on 2026-11-27T21:41:11Z the new
`test/vault/dav-lock-review-e.test.mjs` was run against the exact 8e3a1bd
product modules with the new tests: **1 pass / 6 fail**. GREEN after the fixes:
**7 pass / 0 fail**. The RED run predates every fix below.

- XML lexing no longer pre-strips comments or processing instructions:
  comments are skipped only between tags, a declaration inside an element is an
  error, attributes must be separated by whitespace, duplicate/valueless
  attributes are errors, undeclared element and attribute prefixes are errors,
  and exactly one root element is required. Element names containing comments
  therefore fail instead of being repaired into a valid name.
- Lockroot proof now compares the exact canonical URL including query and
  fragment, not only origin/path; a root with `?x=1` or `#frag` no longer
  matches the request.
- Refresh accepts only a completed HTTP 200. 202/204/207 responses are
  `unknown` and close the handle, so a subsequent write cannot send a PUT on an
  unconfirmed refresh.
- Qualification now proves isolation while a new lock is active: it creates a
  guard object, locks it, records the old token, releases, re-locks it, then
  sends a PUT with the old token. The server must reject it 412/423 and preserve
  bytes (`staleTokenRejected`/`staleTokenPreservesBytes`). A synthetic server
  that accepts any provided token while a lock is active fails qualification.
- Compensation DELETE for managed records is removed. If a guarded update LOCK
  unexpectedly returns a created lock-null resource, the store reports
  `unknown` with `reason: lock-null-created`, `targetDisposition:
  created-by-lock-empty|nonempty|unverified`, `targetMutatedByClient: false`,
  and only UNLOCKs the proven token; no DELETE is sent for the managed path. The
  qualification missing-object probe likewise never falls back to an
  unconditioned DELETE and is excluded from the probe cleanup list.
- Strong peer conditionals preserve a legal weak `If-None-Match` (weak
  comparison) together with a strong `If-Match`; weak `If-Match` remains
  refused.
- An acquisition whose conservative lease is exhausted now carries the
  UNLOCK cleanup outcome (`cleanup: unknown|released|...`) through the store's
  unknown write result, alongside the refresh-exhaustion cleanup already
  reported.

### R1 reviewer-g fixes (0cd5295)

Timestamped RED: on 2026-11-27T21:57:07Z the new
`test/vault/dav-lock-review-g.test.mjs` was run against the exact 0cd5295
product modules with the new tests: **0 pass / 5 fail**. GREEN after the fixes:
**5 pass / 0 fail**.

- Qualification's stale-token proof is now a live bracket using the same new
  lock: positive PUT with the new token, negative PUT with the old token
  (412/423 plus exact re-read of the positive bytes), positive PUT with the new
  token again. The conservative lease must remain positive before each step
  and after the bracket; a lock that expires mid-probe fails qualification
  (`guard-positive-*`, `guard-positive-after-negative-*`,
  `guard-lease-exhausted*`). A server that accepts provided tokens only while
  active can no longer be qualified when that active lock lapses.
- XML parsing is a fail-closed bounded subset: one optional legal `<?xml ...?>`
  declaration at document start, no other processing instructions, comments
  only between tags and without internal `--`, no DOCTYPE/other declarations,
  attribute values reject literal `<` and control characters, attributes must
  be separated/declared, and exactly one root. Lockroot comparison uses the
  exact normalized path including a trailing slash on a non-collection
  resource (plus query/fragment). Apache's rootless header-token form remains
  accepted.
- Refresh outcomes that are not a completed 200 attempt exactly one safe UNLOCK
  of the original proven token. Only completed 200/204 count as `released`;
  202/207 and other 2xx are `unknown` (`unlock-not-completed`), ambiguous
  statuses stay unknown, and the cleanup result is propagated. Handles are
  retired for writes separately, so no later PUT is sent.
- A managed peer write whose UNLOCK is accepted asynchronously now reports
  `lockRelease: unknown` instead of omitting cleanup; a direct `releaseLock`
  with 202 returns `unknown/httpStatus:202`, not `released`.

### R1 reviewer-h fixes (036a2cc)

Timestamped RED: on 2026-11-27T22:11:16Z the new
`test/vault/dav-lock-review-h.test.mjs` was run against the exact 036a2cc
product modules with the new tests: **0 pass / 6 fail**. GREEN after the fixes:
**6 pass / 0 fail**.

- XML proof is stricter: the optional document declaration must include
  `version="1.0"` (no bare `<?xml?>`), no whitespace is allowed between `<`/`</`
  and an element name, entity references in attribute values and text must be
  predefined or numeric (`&unknown;` is invalid), and all prior bounded-subset
  rules remain. Store-level peer LOCK overrides with the real token for a
  versionless declaration, leading whitespace and an undeclared entity now
  produce zero target PUT and unchanged bytes.
- `Lock-Token` header parsing distinguishes absent from present-invalid:
  repeated, conflicting, empty or malformed headers are ambiguous and never
  fall back to the body token; only a single valid `<token>` may agree with the
  body/refresh proof. A store-level repeated-header response sends zero PUT.
- Qualification freezes `freshLock.expiresAt` at acquisition and uses a
  client-clock deadline; the two positive steps call `writeUnderLock` with
  `refresh: false`, so they cannot renew the lease. The bracket fails if the
  original lease expires before/after any step, even when the backend would
  accept a refresh. Regression advances the client clock on the first guard
  GET; 036a2cc qualified via refresh, fixed tip does not.
- Refresh transport loss and an invalid HTTP 200 proof now retire the known
  token and attempt exactly one safe UNLOCK, propagating cleanup; no PUT follows.
- Public outcomes propagate cleanup: peer conflicts carry `lockRelease`, and
  repair `WRITE_OUTCOME_UNKNOWN`/`HEAD_CONFLICT` errors carry
  `lockRelease`/`lockCleanup`; an asynchronous UNLOCK remains `unknown`.

### R1 reviewer-i fixes (1e5532c)

Timestamped RED: on 2026-11-27T22:22:16Z the new
`test/vault/dav-lock-review-i.test.mjs` was run against the exact 1e5532c
product modules with the new tests: **0 pass / 7 fail**. GREEN after the fixes:
**7 pass / 0 fail**.

- The XML declaration is a complete grammar, not a permissive tail: only
  `version="1.0"`, then optional legal `encoding`, then optional
  `standalone="yes|no"`, in that order, then `?>`. Extra pseudo-attributes are
  rejected.
- XML 1.0 character ranges are enforced for raw text and attribute values,
  including lone surrogates; numeric character references must decode to a
  valid XML 1.0 code point, otherwise the proof is malformed. Malformed token
  hrefs can no longer normalize to the header token.
- Parsing and traversal are bounded: 64 KiB XML, 64 element depth and 2048
  nodes; the DAV collection walk is iterative. A 6000-level owner tree now
  fails as malformed instead of escaping with `RangeError`.
- An unexpected success-class LOCK response without a proof (e.g. HTTP 204) is
  `unknown` (`lock-not-completed`), not a thrown terminal failure; no target
  PUT and no release of an unproven token.
- Cleanup propagation now covers: direct `writeUnderLock` lock-unknown results
  (`cleanup`), terminal HTTP failures thrown by store writes (`lockRelease`,
  while preserving the original `FORBIDDEN`/status), repair errors
  (`lockRelease`/`lockCleanup`), and the signed peer registry's applied/conflict
  results. An asynchronous UNLOCK remains `unknown` and exactly one UNLOCK is
  attempted.
- Acquisition and refresh malformed-proof regressions assert zero target PUT,
  unchanged bytes, and one safe UNLOCK for the proven refresh token; Apache's
  legal rootless proof still qualifies.

### M6 review-c repair-candidate seam

Behavior-level RED (contemporaneous run before the implementation; recorded
2026-11-27T22:33:29Z): `test/vault/dav-repair-candidate.test.mjs` failed
**0 pass / 9 fail** because the methods did not exist. GREEN: **9 pass / 0
fail**. The Apache-gated suite additionally exercises the seam on real
stock mod_dav at both bases.

- `store.prepareHeadRepair({kind, invalid|observedHead, damage, newHead})` is
  pure (no remote I/O), issues the generation exactly once and returns the
  frozen durable candidate `{kind, generation, head, bytes, digest,
  revisionToken, original, damage}`. It validates the head schema, metadata
  size, original digest, damage type and revision identity, and only accepts
  `damage.status` `missing|hash-mismatch`; 403/timeout/range/unsupported/AEAD
  are not damage.
- `store.repairHead({attempt})` validates every reconstructed candidate field
  (canonical serialized bytes, generation/head fields, digest/token, original
  identity, damage revision) before use, so a persisted candidate is executed
  exactly. It returns `applied`, `exact-landed`, `unchanged-original`
  (only for a known rejected/precondition-failed write), `superseded`,
  `refused` (`not-damaged`, `revision-status-*`, changed damage) or `unknown`
  for ambiguous effects. A readback equal to the original after a
  transport-unknown/202/ambiguous write remains `unknown`; it is not treated as
  proven non-execution.
- Just before the conditional pointer update the repair rechecks the original
  head bytes/digest and the referenced revision status. Only a still-missing or
  still-hash-mismatched revision proceeds. The exact original head bytes are
  quarantined content-addressed before the pointer changes; the damaged
  revision object is never rewritten or deleted. Readable hash-mismatch bytes
  are copied to `quarantine/revisions/<sha256(bytes)>.json` and returned as
  `retainedRevision: {revisionId, digest, quarantineId}`.
- `store.readRevisionStatus(id)` returns `ok`, `missing`, `hash-mismatch`,
  `forbidden`, `auth`, `unavailable`, `incomplete`, `too-large` or `malformed`
  without throwing for those conditions; only missing/hash-mismatch qualify as
  damage.
- Legacy `repairHead({invalid,newHead})` behavior is unchanged and still green.
  Apache proves a missing referenced revision repair and a hash-mismatch
  retention + repair under both root and `/dav-test/` bases.

### Prepared repair contract corrections (review of b7c13ae)

Contemporaneous RED (recorded 2026-11-27T22:54:03Z) on the five new
repair-contract cases: **9 pass / 5 fail**; after the fixes the whole repair
file is **14 pass / 0 fail**.

- Prepared invalid-head strong CAS is bound to one strong ETag from the final
  complete read: both the persisted and final validators must be single strong
  ETags and equal, otherwise `refused/validator-not-bound` before any PUT. Raw
  wildcard/list/weak validators are not usable for prepared invalid-head repair.
- The final hash-mismatch recheck must match the bytes positively retained
  earlier; a hash-mismatch first seen at the final recheck, or different bytes,
  refuses for a fresh preview (`damage-changed`). Missing revision at the final
  check still proceeds (nothing to retain).
- Prepared strong-ETag repair is single-dispatch: one PUT, then complete
  readback. If the readback still shows the original head after an ambiguous
  effect, the result stays `unknown`; it never retries a second PUT. Legacy
  `repairHead({invalid,newHead})` keeps its strong retry contract.
- Exact-landed reconciliation is read-only and runs before any write
  qualification: a fresh store returns `exact-landed` with only GET/HEAD
  requests and `writeStrategy` stays null. Non-exact paths then qualify and
  recheck the head.
- `readRevisionStatus` separates `unavailable` (network, 408, 429, 5xx) from
  `incomplete` (206/Content-Range, 202/204/207); both still refuse the damaged
  path, and only missing/hash-mismatch are damage.
- Apache root and `/dav-test/` reruns remain green, including the prepared
  missing/hash-mismatch repair fixture.

### Prepared repair compatibility corrections (review of ac351da)

Contemporaneous RED (recorded 2026-11-27T23:02:19Z): the repair file was
**14 pass / 4 fail** on ac351da;
after the fixes it is **18 pass / 0 fail**.

- Complete byte observation can omit the ETag before qualification: repaired
  `readHead({allowMissingEtag:true})` at the pre-qualification reconciliation
  step. `exact-landed` therefore works read-only on a no-ETag server with
  only GET/HEAD and `writeStrategy` still null. Non-exact prepared repair then
  qualifies to the lock strategy and applies the damaged-revision repair on the
  same no-ETag server; strong strategy still requires its strong validator.
- A prepared strong-ETag head PUT is still despatched once, but a failed
  post-dispatch readback (403, partial response, missing strong ETag, network)
  now returns `unknown` with `candidateDigest`, `generation`,
  `reason:'prepared-write-readback-<code>'` and `readbackCode`. It no longer
  escapes as a plain read error, so M6 keeps the dispatch fence.
- An explicit 401/403 head PUT rejection is now a definitive
  AUTH/FORBIDDEN error with its HTTP status preserved, not `unknown`. Other
  single-dispatch ambiguity behavior is unchanged.
- The single-PUT contract remains for prepared strong repair; legacy
  `repairHead({invalid,newHead})` keeps its previous retry behavior.
- Apache root and `/dav-test/` reruns remain green, including prepared
  missing/hash-mismatch repair fixtures.

### Prepared repair public-contract corrections (review of a04e979)

Contemporaneous RED (recorded 2026-11-27T23:10:00Z) on the new public-contract
assertions: 24 pass / 3 fail across the repair and signed-peer tests; after the
fixes 27/27. Timestamp: 2026-11-27T23:10:00Z.

- `repairHead({attempt})` now forwards `readbackCode` on a prepared-write
  unknown result, matching `reason:'prepared-write-readback-<code>'`; the
  existing 403 readback regression asserts `readbackCode:'FORBIDDEN'`.
- A lock-protected PUT that returns an explicit 401/403 is decided without a
  confirmation GET: `writeUnderLock` returns a definitive auth failure, the
  store throws AUTH/FORBIDDEN with its status, and the lock is released once
  with `lockRelease` attached even when the later read is also denied.
  Ordinary completion/unknown semantics remain for genuinely ambiguous writes.
- The signed peer registry now copies `lockRelease`/`lockCleanup` on both its
  `conflict` and `unknown` branches, not only `applied`, while retaining one
  UNLOCK.
- Apache root and `/dav-test/` full suites remain green.

### Limits / follow-ups

- Qualification is write-verified, so it mutates only the isolated probe area;
  a server whose LOCK returns 500 is reported as unknown, not as a conflict, and
  no discovered `lockdiscovery` token is ever adopted.
- If a LOCK response omits both the `Lock-Token` header and a body token, or its
  header and body disagree, the operation is `unknown` and no write follows.
  The finite lease expires on the server; no token recovery is attempted.
- A create on a server that answers LOCK for unmapped URLs with 201 lock-null is
  refused (`lock-null-created`); creation always uses `If-None-Match: *`.
- File-level exclusive locks are used; collection locks, shared locks and
  DELETE/MOVE tagged-If integration are out of this mission.
- `_probe/` objects are deleted best-effort; a failed cleanup leaves only
  synthetic probe bytes and is reported through the capability reasons.
- `src/vault/index.mjs` intentionally is not modified (M2 scope). M6/M7 import
  the new store methods from the store object; re-exporting `dav-lock.mjs` from
  `index.mjs` is a follow-up for the vault owner.
