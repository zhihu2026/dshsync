import { inspectSealHeader, SealError } from './seal.mjs';
import { sha256Hex } from './dav-lock.mjs';

export const BACKUP_PATH = 'dshsync.seal';

export function createLatestStore({ vaultId, deviceId, paths, limits, inspectPublication }, {
  VaultError, validateRevisionId, validateDeviceId, checkedSealedBytes, readRaw, putMutable,
  digestFromToken, expectedTokenMatches, ensureNamespace, verifyConnection, probeConditionalWrites,
  qualifyWriteStrategy, ensureCapabilities, cleanupProbeResidue, writeStrategy,
}) {
  if (typeof inspectPublication !== 'function') {
    throw new VaultError('INVALID_OPTION', 'v2 requires an authenticated inspectPublication callback');
  }
  const path = paths.backup;
  let observedRevision = null;

  async function publicationHead(bytes, digest, documentRead) {
    const publication = await inspectPublication(Buffer.from(bytes), documentRead);
    if (publication === null || typeof publication !== 'object' || Array.isArray(publication)) {
      throw new VaultError('INVALID_PUBLICATION', 'sealed backup has no authenticated publication metadata');
    }
    if (publication.vaultId !== vaultId) {
      throw new VaultError('VAULT_MISMATCH', 'the selected folder contains a backup from another vault');
    }
    try {
      validateDeviceId(publication.deviceId);
      if (publication.parentRevision !== null) validateRevisionId(publication.parentRevision);
    } catch {
      throw new VaultError('INVALID_PUBLICATION', 'authenticated publication metadata has an invalid device or parent');
    }
    return {
      format: 'dshsync.head/2', formatVersion: 2,
      revision: digest, generation: digest,
      parent: publication.parentRevision, deviceId: publication.deviceId,
    };
  }

  async function readHead(options) {
    observedRevision = null;
    const raw = await readRaw(path, { allowMissingEtag: true, allowWeakForRead: true, maxResponseBytes: limits.maxRevisionBytes });
    if (raw === null) {
      return { spaceState: 'empty', empty: true, head: null, etag: null, token: null, revisionToken: null, raw: null, invalid: null };
    }
    const representation = {
      empty: false,
      etag: raw.etag, token: raw.token, revisionToken: raw.token, digest: raw.digest, raw: Buffer.from(raw.bytes),
    };
    try {
      const header = inspectSealHeader(raw.bytes);
      if (header.ciphertextLength !== header.plaintextLength) throw new SealError('BAD_ENVELOPE', 'incomplete seal framing');
    } catch (error) {
      if (!(error instanceof SealError) || error.code !== 'BAD_ENVELOPE') throw error;
      return {
        ...representation, spaceState: 'invalid', head: null,
        invalid: {
          reason: 'invalid-envelope', repairable: true, bytes: representation.raw,
          digest: raw.digest, etag: raw.etag, token: raw.token, revisionToken: raw.token,
        },
      };
    }
    const documentRead = options?.retainDocument === true ? {} : undefined;
    const head = await publicationHead(raw.bytes, raw.digest, documentRead);
    const documentHandle = documentRead === undefined ? {} : { documentRead };
    observedRevision = { id: raw.digest, bytes: raw.bytes, etag: raw.etag, digest: raw.digest, revisionToken: raw.token, ...documentHandle };
    return { ...representation, spaceState: 'ready', head, invalid: null, ...documentHandle };
  }

  async function readRevision(revisionId) {
    validateRevisionId(revisionId);
    if (observedRevision?.id !== revisionId) await readHead();
    const revision = observedRevision;
    observedRevision = null;
    if (revision?.id !== revisionId) {
      throw new VaultError('REVISION_NOT_FOUND', 'the requested revision is no longer the current backup');
    }
    return { ...revision, bytes: Buffer.from(revision.bytes) };
  }

  async function readRevisionStatus(revisionId) {
    try {
      const revision = await readRevision(revisionId);
      return { status: 'ok', ...revision };
    } catch (error) {
      const statuses = {
        INVALID_REVISION_ID: 'malformed', REVISION_NOT_FOUND: 'missing', AUTH: 'auth', FORBIDDEN: 'forbidden',
        RESPONSE_TOO_LARGE: 'too-large', INCOMPLETE_READ: 'incomplete',
      };
      return { status: statuses[error?.code] ?? 'unavailable' };
    }
  }

  async function checkedCandidate(input, requestedDeviceId = deviceId) {
    const bytes = checkedSealedBytes(input);
    const head = await publicationHead(bytes, sha256Hex(bytes));
    validateDeviceId(requestedDeviceId);
    if ((deviceId !== null && requestedDeviceId !== deviceId) || head.deviceId !== requestedDeviceId) {
      throw new VaultError('INVALID_PUBLICATION', 'publication must use the configured local deviceId');
    }
    return { bytes, head };
  }

  function response(status, current, extra = {}) {
    return {
      ...extra,
      status,
      head: current?.head ?? null,
      etag: current?.etag ?? null,
      digest: current?.digest ?? null,
      revisionToken: current?.token ?? null,
    };
  }

  async function putCandidate(candidate, current) {
    const { bytes, head } = candidate;
    observedRevision = null;
    const put = await putMutable(path, bytes, current.raw === null ? { create: true } : { current });
    if (put.status === 'applied') {
      return { ...put, head, revisionId: head.revision };
    }
    let observed;
    try { observed = await readHead(); } catch { observed = null; }
    if (observed?.head?.revision === head.revision) {
      return response('applied', observed, { revisionId: head.revision, recovery: 'verified-representation' });
    }
    const status = put.status === 'precondition-failed' ? 'conflict' : 'unknown';
    return response(status, observed, {
      ...put, revisionId: head.revision,
      ...(observed?.invalid ? { invalidHead: observed.invalid } : {}),
    });
  }

  async function publish({ sealedBytes, deviceId: publisher = deviceId, expectedEtag = null } = {}) {
    if (expectedEtag !== null && typeof expectedEtag !== 'string') {
      throw new VaultError('INVALID_OPTION', 'expectedEtag must be a revision token or null');
    }
    const candidate = await checkedCandidate(sealedBytes, publisher);
    const current = await readHead();
    if (current.invalid) throw new VaultError('INVALID_HEAD', 'the current backup is malformed; explicit repair is required', { invalid: current.invalid });
    if (current.head?.revision === candidate.head.revision) {
      return response('unchanged', current, { revisionId: candidate.head.revision });
    }
    if (expectedEtag === null ? current.head !== null : current.head === null) {
      return response('conflict', current, { reason: 'expected-revision-token-mismatch' });
    }
    await ensureCapabilities();
    if (!expectedTokenMatches(expectedEtag, current)) {
      return response('conflict', current, { reason: 'expected-revision-token-mismatch' });
    }
    if (candidate.head.parent !== (current.head?.revision ?? null)) {
      throw new VaultError('INVALID_PUBLICATION', 'the sealed backup parent does not match the current backup');
    }
    return putCandidate(candidate, current);
  }

  async function repairHead({ sealedBytes, expectedRevisionToken } = {}) {
    const damagedDigest = digestFromToken(expectedRevisionToken);
    if (damagedDigest === null) {
      throw new VaultError('INVALID_OPTION', 'repair requires the observed malformed backup digest token');
    }
    const candidate = await checkedCandidate(sealedBytes);
    if (candidate.head.parent !== damagedDigest) {
      throw new VaultError('INVALID_PUBLICATION', 'the repair archive must name the malformed representation it replaces');
    }
    const current = await readHead();
    if (current.head?.revision === candidate.head.revision) {
      return response('unchanged', current, { revisionId: candidate.head.revision });
    }
    if (current.invalid?.repairable !== true || current.digest !== damagedDigest) {
      return response('conflict', current, { reason: 'invalid-backup-changed' });
    }
    await ensureCapabilities();
    return putCandidate(candidate, current);
  }

  async function getStatus() {
    const connection = await verifyConnection();
    const status = { ...connection, writeStrategy: writeStrategy() };
    if (!connection.ok) return status;
    try {
      const current = await readHead();
      return { ...status, spaceState: current.spaceState, empty: current.empty, head: current.head,
        invalidBackup: current.invalid ? { reason: current.invalid.reason, revisionToken: current.token } : null };
    } catch (error) {
      return { ...status, ok: false, error: { code: error?.code ?? 'UNEXPECTED' } };
    }
  }

  return {
    vaultId, deviceId, formatVersion: 2, singleFile: true, backupPath: BACKUP_PATH, namespace: BACKUP_PATH, paths, limits,
    get writeStrategy() { return writeStrategy(); },
    ensureNamespace, verifyConnection, probeConditionalWrites, qualifyWriteStrategy, getStatus, cleanupProbeResidue,
    readHead, readRevision, readRevisionStatus, publish, repairHead,
  };
}
