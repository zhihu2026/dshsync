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

```
# tests 64
# pass 64
# fail 0
# skipped 0
# todo 0
# duration_ms ~1.2s
```

All four slices, including the loopback WebDAV service, pass together.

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
  MAC input binds `format, vaultId, deviceId, version, updatedAt, displayName`.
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

Peer registry methods: `register`, `list`, `getVersionFloor`.

## Known limits / follow-ups

- ZIP64 and data-descriptor archives are deliberately unsupported.
- A crash after the head CAS but before the history record leaves the revision
  and head correct but no history record for that generation; diagnostics can
  show the count gap. Revisions are still retained.
- Ambiguity resolution depends on the server exposing strong ETags; a server
  without ETag readback is refused during capability probing.
- Peer records authenticate pairings; they are not a substitute for the M6
  coordination/version policy, which consumes `getVersionFloor()`.
