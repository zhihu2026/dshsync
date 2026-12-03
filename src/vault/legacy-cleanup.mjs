import { createHash } from 'node:crypto';

const DIGEST = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const REVISION_MARKER = '/snapshots/revisions/';
const HISTORY_MARKER = '/snapshots/history/';
const FIXED_BACKUP_PATH = '/dshsync.seal';

export const LEGACY_CLEANUP_LIMITS = Object.freeze({
  maxEntries: DEFAULT_MAX_ENTRIES,
  maxBytes: DEFAULT_MAX_BYTES,
});

export class LegacyCleanupError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LegacyCleanupError';
    this.code = code;
    Object.assign(this, details);
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function isDigest(value) {
  return typeof value === 'string' && DIGEST.test(value);
}

function asBuffer(value) {
  return Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value) : null;
}

function asString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function canonical(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `bytes:${sha256(value)}`;
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  if (value === undefined) return null;
  return value;
}

function identityDigest(value) {
  return sha256(Buffer.from(JSON.stringify(canonical(value)), 'utf8'));
}

function errorCode(error, fallback = 'unavailable') {
  return typeof error?.code === 'string' && error.code.length > 0 ? error.code : fallback;
}

function publicError(error) {
  return {
    code: errorCode(error),
    ...(typeof error?.message === 'string' ? { message: error.message } : {}),
  };
}

function pathKind(path, namespace) {
  if (typeof path !== 'string' || path.length === 0) return { kind: 'invalid' };
  if (path.startsWith('/dshsync/v1/') && !path.startsWith(`${namespace}/`)) return { kind: 'foreign-space' };
  const revisionPrefix = `${namespace}${REVISION_MARKER}`;
  if (path.startsWith(revisionPrefix)) {
    const tail = path.slice(revisionPrefix.length);
    if (!tail.endsWith('.seal') || tail.includes('/') || !isDigest(tail.slice(0, -5))) {
      return { kind: 'revision', invalid: true };
    }
    return { kind: 'revision', id: tail.slice(0, -5) };
  }
  const historyPrefix = `${namespace}${HISTORY_MARKER}`;
  if (path.startsWith(historyPrefix)) {
    const tail = path.slice(historyPrefix.length);
    if (!tail.endsWith('.json') || tail.includes('/') || !isDigest(tail.slice(0, -5))) {
      return { kind: 'history', invalid: true };
    }
    return { kind: 'history', id: tail.slice(0, -5) };
  }
  if (path === namespace || path === `${namespace}/` || path.endsWith('/')) return { kind: 'collection' };
  return { kind: 'other' };
}

function normalizeEntry(entry, namespace) {
  if (!isRecord(entry)) return null;
  const path = entry.path ?? entry.href;
  if (typeof path !== 'string') return null;
  const classification = pathKind(path, namespace);
  const size = Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : null;
  const etag = typeof entry.etag === 'string' ? entry.etag : null;
  const digest = isDigest(entry.digest) ? entry.digest : null;
  return {
    path,
    collection: entry.collection === true || path.endsWith('/'),
    size,
    etag,
    digest,
    ...classification,
  };
}

function inventoryEntries(listed, namespace) {
  const raw = Array.isArray(listed)
    ? listed
    : Array.isArray(listed?.entries)
      ? listed.entries
      : [...(Array.isArray(listed?.revisions) ? listed.revisions : []), ...(Array.isArray(listed?.history) ? listed.history : [])];
  const entries = raw.map((entry) => normalizeEntry(entry, namespace)).filter(Boolean);
  const byPath = new Map();
  for (const entry of entries) {
    if (byPath.has(entry.path)) {
      return { ok: false, code: 'inventory-ambiguous', details: { path: entry.path } };
    }
    byPath.set(entry.path, entry);
  }
  return {
    ok: true,
    entries: [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path)),
    epoch: typeof listed?.epoch === 'string' ? listed.epoch : null,
    complete: listed?.complete === true || listed?.inventoryComplete === true,
  };
}

function inventoryFingerprint(entries) {
  return entries.map((entry) => ({
    path: entry.path,
    collection: entry.collection,
    size: entry.size,
    etag: entry.etag,
    digest: entry.digest,
  }));
}

function inventoryMap(entries) {
  return new Map(entries.map((entry) => [entry.path, entry]));
}

function sameEntry(left, right) {
  return left !== undefined && right !== undefined
    && left.path === right.path
    && left.collection === right.collection
    && left.size === right.size
    && left.etag === right.etag
    && left.digest === right.digest;
}

function sameInventory(actual, expected) {
  if (actual.length !== expected.size) return false;
  const seen = new Set();
  for (const entry of actual) {
    const expectedEntry = expected.get(entry.path);
    if (!expectedEntry || !sameEntry(entry, expectedEntry)) return false;
    seen.add(entry.path);
  }
  return seen.size === expected.size;
}

function localIds(local, names) {
  const ids = new Set();
  for (const name of names) {
    const values = local?.[name];
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      const id = typeof value === 'string' ? value : value?.id ?? value?.revisionId ?? value?.historyId;
      if (isDigest(id)) ids.add(id);
    }
  }
  return ids;
}

function validateLimits(input) {
  const maxEntries = input.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new LegacyCleanupError('INVALID_OPTION', 'maxEntries must be a positive integer');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new LegacyCleanupError('INVALID_OPTION', 'maxBytes must be a positive integer');
  }
  return { maxEntries, maxBytes };
}

function requirePort(port, name, methods) {
  if (!isRecord(port)) throw new LegacyCleanupError('INVALID_OPTION', `${name} is required`);
  for (const method of methods) {
    if (typeof port[method] !== 'function') {
      throw new LegacyCleanupError('INVALID_OPTION', `${name}.${method}() is required`);
    }
  }
}

function localIdentity(local) {
  if (!isRecord(local)) return { ok: false, code: 'local-proof-invalid' };
  if (typeof local.vaultId !== 'string' || typeof local.namespace !== 'string') {
    return { ok: false, code: 'local-proof-invalid' };
  }
  const revisions = localIds(local, ['revisionIds', 'recordedRevisionIds', 'revisions']);
  const histories = localIds(local, ['historyIds', 'recordedHistoryIds', 'history']);
  if (revisions.size === 0) return { ok: false, code: 'local-revisions-unrecorded' };
  return { ok: true, vaultId: local.vaultId, namespace: local.namespace, revisions, histories };
}

function proofView(proof, keys) {
  const result = {};
  for (const key of keys) {
    if (proof?.[key] !== undefined) result[key] = proof[key];
  }
  return result;
}

function validateSourceProof(proof, identity, expectedNamespace) {
  if (!isRecord(proof) || proof.status !== 'verified') return { ok: false, code: 'source-proof-unavailable' };
  if (proof.formatVersion !== 1 || proof.vaultId !== identity.vaultId || proof.namespace !== expectedNamespace) {
    return { ok: false, code: 'source-not-adopted' };
  }
  if (proof.selected !== true || proof.adopted !== true) return { ok: false, code: 'source-not-adopted' };
  if (proof.readback !== true) return { ok: false, code: 'source-readback-unverified' };
  if (proof.writersQuiescent !== true) return { ok: false, code: 'legacy-writers-active' };
  if (!asString(proof.epoch)) return { ok: false, code: 'source-epoch-unavailable' };
  return { ok: true, proof };
}

function validateCapability(capability) {
  if (!isRecord(capability) || capability.reliable !== true) {
    return { ok: false, code: 'conditional-delete-unsupported' };
  }
  const strategy = capability.strategy;
  if (strategy !== 'etag' && strategy !== 'lock') return { ok: false, code: 'conditional-delete-unsupported' };
  if (capability.validator !== 'etag' && capability.validator !== 'digest') {
    return { ok: false, code: 'conditional-delete-unsupported' };
  }
  if (capability.conditionalDelete === false) return { ok: false, code: 'conditional-delete-unsupported' };
  if (strategy === 'etag' && capability.validator !== undefined && capability.validator !== 'etag') {
    return { ok: false, code: 'conditional-delete-unsupported' };
  }
  if (strategy === 'lock' && capability.validator !== undefined && capability.validator !== 'digest') {
    return { ok: false, code: 'conditional-delete-unsupported' };
  }
  return { ok: true, capability };
}

function currentDigest(proof) {
  const values = [proof?.digest, proof?.revisionId, proof?.readbackDigest].filter((value) => value !== undefined);
  if (values.length === 0 || values.some((value) => !isDigest(value)) || new Set(values).size !== 1) return null;
  return values[0];
}

function currentParent(proof) {
  return proof?.parentRevision
    ?? proof?.migratedFromRevision
    ?? proof?.head?.parent
    ?? proof?.publication?.parentRevision
    ?? null;
}

function validateCurrentProof(proof, identity, expectedParentIds) {
  if (!isRecord(proof) || proof.status !== 'verified') return { ok: false, code: 'current-publication-unverified' };
  if (proof.formatVersion !== 2 || proof.vaultId !== identity.vaultId || proof.path !== FIXED_BACKUP_PATH) {
    return { ok: false, code: 'current-publication-unverified' };
  }
  if (proof.published !== true && proof.publicationStatus !== 'applied') {
    return { ok: false, code: 'current-publication-unverified' };
  }
  if (proof.readback !== true || proof.passphraseVerified !== true) {
    return { ok: false, code: 'current-publication-unverified' };
  }
  if (proof.writersQuiescent !== true) return { ok: false, code: 'legacy-writers-active' };
  const digest = currentDigest(proof);
  if (digest === null) return { ok: false, code: 'current-readback-unverified' };
  const parent = currentParent(proof);
  if (!isDigest(parent) || !expectedParentIds.has(parent)) return { ok: false, code: 'current-parent-unproven' };
  return { ok: true, proof, digest, parent };
}

function candidateView(candidate) {
  return {
    path: candidate.path,
    kind: candidate.kind,
    id: candidate.id,
    status: candidate.status ?? 'eligible',
    digest: candidate.digest,
    etag: candidate.etag,
    size: candidate.size,
    ...(candidate.code ? { code: candidate.code } : {}),
  };
}

function retainedView(entry, code, details = {}) {
  return {
    path: entry?.path ?? details.path ?? null,
    kind: entry?.kind ?? details.kind ?? 'unknown',
    ...(entry?.id ? { id: entry.id } : details.id ? { id: details.id } : {}),
    status: 'retained',
    code,
    ...(details.message ? { message: details.message } : {}),
  };
}

function safeVerificationResult(result, expectedVaultId) {
  if (!isRecord(result) || result.verified !== true) return { verified: false };
  if (result.vaultId !== expectedVaultId) return { verified: false, foreign: result.vaultId !== undefined };
  return { verified: true };
}

function parseHistory(bytes, id, revisionIds) {
  if (sha256(bytes) !== id) return { ok: false, code: 'history-integrity-unverified' };
  let head;
  try {
    head = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { ok: false, code: 'history-unreadable' };
  }
  if (!isRecord(head) || head.format !== 'dshsync.head/1' || !isDigest(head.revision)
    || (head.parent !== null && !isDigest(head.parent)) || typeof head.deviceId !== 'string'
    || typeof head.createdAt !== 'string') {
    return { ok: false, code: 'history-unverified' };
  }
  if (!revisionIds.has(head.revision)) return { ok: false, code: 'unrecorded-history', revisionId: head.revision };
  if (head.parent !== null && !revisionIds.has(head.parent)) {
    return { ok: false, code: 'unrecorded-history-parent', revisionId: head.parent };
  }
  return { ok: true, head, revisionId: head.revision };
}

function listErrorPlan({ planId, code, details = {}, identity, limits, retentionMode }) {
  return {
    status: 'blocked',
    code,
    planId,
    candidates: [],
    retained: [],
    cleaned: [],
    confirmation: { required: retentionMode !== 'local-copy', accepted: false },
    limits,
    ...(identity?.ok ? { vaultId: identity.vaultId, namespace: identity.namespace } : {}),
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

function statusForFailure(cleaned, code, retained, plan) {
  return {
    status: cleaned.length > 0 ? 'partial' : 'partial',
    code,
    planId: plan.planId,
    cleaned,
    retained,
    confirmation: plan.confirmation,
    vaultId: plan.vaultId,
    namespace: plan.namespace,
  };
}

/**
 * Creates a read/proof/conditional-delete boundary for retiring a v1 archive.
 *
 * `source` is an explicitly selected v1 adapter. It must expose `verify`,
 * `list`, `read`, `verifyRevision`, and `deleteIfUnchanged`; `current.verify`
 * proves the v2 `dshsync.seal` publication, read-back and passphrase check.
 * The module never writes a remote file and never deletes a collection.
 */
export function createLegacyCleanup(options = {}) {
  if (!isRecord(options)) throw new LegacyCleanupError('INVALID_OPTION', 'options must be an object');
  const source = options.source;
  const current = options.current;
  const local = options.local;
  requirePort(source, 'source', ['verify', 'list', 'read', 'verifyRevision', 'deleteIfUnchanged']);
  requirePort(current, 'current', ['verify']);
  const limits = validateLimits(options.limits ?? options);
  const identity = localIdentity(local);
  if (!identity.ok) throw new LegacyCleanupError(identity.code, 'local migration proof is required');
  const expectedNamespace = `/dshsync/v1/${identity.vaultId}`;
  if (identity.namespace !== expectedNamespace || source.vaultId !== identity.vaultId || source.namespace !== expectedNamespace) {
    throw new LegacyCleanupError('local-proof-invalid', 'local, source and namespace identities do not agree');
  }

  const retention = options.retention ?? { mode: 'confirmed-migration' };
  if (!isRecord(retention) || !['local-copy', 'confirmed-migration'].includes(retention.mode)) {
    throw new LegacyCleanupError('INVALID_OPTION', 'retention.mode must be local-copy or confirmed-migration');
  }
  if (retention.mode === 'local-copy' && typeof retention.save !== 'function') {
    throw new LegacyCleanupError('INVALID_OPTION', 'local-copy retention requires save()');
  }

  const plans = new Map();
  let sequence = Promise.resolve();

  async function resolvePassphrase() {
    let passphrase = options.passphrase;
    if (passphrase === undefined && typeof options.passphraseProvider === 'function') {
      try {
        passphrase = await options.passphraseProvider();
      } catch (error) {
        return { ok: false, code: 'passphrase-unavailable', details: { error: publicError(error) } };
      }
    }
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      return { ok: false, code: 'passphrase-unavailable' };
    }
    return { ok: true, passphrase };
  }

  async function sourceCapability() {
    let capability;
    try {
      capability = typeof source.verifyDeleteCapability === 'function'
        ? await source.verifyDeleteCapability({ purpose: 'legacy-cleanup', vaultId: identity.vaultId, namespace: expectedNamespace })
        : source.capability;
    } catch (error) {
      return { ok: false, code: 'conditional-delete-unsupported', details: { error: publicError(error) } };
    }
    return validateCapability(capability);
  }

  async function verifyGuards() {
    const passphraseResult = await resolvePassphrase();
    if (!passphraseResult.ok) return passphraseResult;
    const { passphrase } = passphraseResult;
    let sourceProof;
    let currentProof;
    try {
      sourceProof = await source.verify({
        purpose: 'legacy-cleanup',
        vaultId: identity.vaultId,
        namespace: expectedNamespace,
        passphrase,
      });
    } catch (error) {
      return { ok: false, code: 'source-proof-unavailable', details: { error: publicError(error) } };
    }
    const sourceResult = validateSourceProof(sourceProof, identity, expectedNamespace);
    if (!sourceResult.ok) return sourceResult;
    try {
      currentProof = await current.verify({
        purpose: 'legacy-cleanup',
        vaultId: identity.vaultId,
        path: FIXED_BACKUP_PATH,
        passphrase,
        parentRevisionIds: identity.revisions,
      });
    } catch (error) {
      return { ok: false, code: 'current-publication-unverified', details: { error: publicError(error) } };
    }
    const currentResult = validateCurrentProof(currentProof, identity, identity.revisions);
    if (!currentResult.ok) return currentResult;
    const capabilityResult = await sourceCapability();
    if (!capabilityResult.ok) return capabilityResult;
    return {
      ok: true,
      passphrase,
      source: sourceResult.proof,
      current: currentResult.proof,
      currentDigest: currentResult.digest,
      currentParent: currentResult.parent,
      capability: capabilityResult.capability,
    };
  }

  async function readInventory() {
    let listed;
    try {
      listed = await source.list({
        purpose: 'legacy-cleanup',
        vaultId: identity.vaultId,
        namespace: expectedNamespace,
        maxEntries: limits.maxEntries,
        maxBytes: limits.maxBytes,
      });
    } catch (error) {
      return { ok: false, code: 'remote-inventory-unavailable', details: { error: publicError(error) } };
    }
    const inventory = inventoryEntries(listed, expectedNamespace);
    if (!inventory.ok) return inventory;
    if (!inventory.complete) return { ok: false, code: 'remote-inventory-incomplete' };
    if (inventory.entries.length > limits.maxEntries) {
      return { ok: false, code: 'cleanup-limit-exceeded', details: { maxEntries: limits.maxEntries } };
    }
    const bytes = inventory.entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
    if (bytes > limits.maxBytes) {
      return { ok: false, code: 'cleanup-limit-exceeded', details: { maxBytes: limits.maxBytes } };
    }
    return inventory;
  }

  async function inspectCandidate(entry, guards, revisionIds) {
    const base = { ...entry, kind: entry.kind, id: entry.id };
    let read;
    try {
      read = await source.read(entry);
    } catch (error) {
      return { retained: retainedView(base, 'revision-read-unavailable', { message: errorCode(error) }) };
    }
    if (!isRecord(read) || read.status === 'missing') return { retained: retainedView(base, 'remote-entry-missing') };
    if (read.status !== 'read') return { retained: retainedView(base, 'revision-read-unverified') };
    const bytes = asBuffer(read.bytes);
    if (bytes === null) return { retained: retainedView(base, 'revision-read-unverified') };
    const digest = sha256(bytes);
    if (digest !== entry.id || (entry.digest !== null && entry.digest !== digest)) {
      return { retained: retainedView(base, 'revision-integrity-unverified') };
    }
    if (entry.etag === null && guards.capability.validator === 'etag') {
      return { retained: retainedView(base, 'delete-validator-unavailable') };
    }
    if (entry.kind === 'history') {
      const history = parseHistory(bytes, entry.id, revisionIds);
      if (!history.ok) return { retained: retainedView(base, history.code, history.revisionId ? { id: history.revisionId } : {}) };
      if (typeof source.verifyHistory === 'function') {
        let proof;
        try {
          proof = await source.verifyHistory({ id: entry.id, bytes, head: history.head, vaultId: identity.vaultId, namespace: expectedNamespace });
        } catch (error) {
          return { retained: retainedView(base, 'history-proof-unavailable', { message: errorCode(error) }) };
        }
        const checked = safeVerificationResult(proof, identity.vaultId);
        if (!checked.verified) return { retained: retainedView(base, checked.foreign ? 'foreign-history' : 'history-unverified') };
      }
      return {
        candidate: {
          ...base,
          status: 'eligible',
          digest,
          bytes,
          etag: read.etag ?? entry.etag,
          size: bytes.length,
          revisionId: history.revisionId,
        },
      };
    }
    let proof;
    try {
      proof = await source.verifyRevision({
        id: entry.id,
        bytes,
        digest,
        etag: read.etag ?? entry.etag,
        vaultId: identity.vaultId,
        namespace: expectedNamespace,
        passphrase: guards.passphrase,
      });
    } catch (error) {
      return { retained: retainedView(base, 'revision-proof-unavailable', { message: errorCode(error) }) };
    }
    const checked = safeVerificationResult(proof, identity.vaultId);
    if (!checked.verified) return { retained: retainedView(base, checked.foreign ? 'foreign-revision' : 'revision-unverified') };
    return {
      candidate: {
        ...base,
        status: 'eligible',
        digest,
        bytes,
        etag: read.etag ?? entry.etag,
        size: bytes.length,
      },
    };
  }

  async function buildPlan() {
    const planSeed = identityDigest({
      vaultId: identity.vaultId,
      namespace: expectedNamespace,
      localRevisions: [...identity.revisions].sort(),
      localHistory: [...identity.histories].sort(),
    });
    const basePlan = {
      planId: `legacy-cleanup:${planSeed}`,
      candidates: [],
      retained: [],
      cleaned: [],
      confirmation: { required: retention.mode !== 'local-copy', accepted: false },
      limits,
      vaultId: identity.vaultId,
      namespace: expectedNamespace,
    };
    const guards = await verifyGuards();
    if (!guards.ok) return { ...basePlan, status: 'blocked', code: guards.code, ...(guards.details ? { details: guards.details } : {}) };
    const inventory = await readInventory();
    if (!inventory.ok) return { ...basePlan, status: 'blocked', code: inventory.code, ...(inventory.details ? { details: inventory.details } : {}) };
    if (inventory.epoch !== null && inventory.epoch !== guards.source.epoch) {
      return { ...basePlan, status: 'blocked', code: 'remote-inventory-changed' };
    }

    let bytesSeen = 0;
    const candidates = [];
    const retained = [];
    for (const listed of inventory.entries) {
      const classification = pathKind(listed.path, expectedNamespace);
      const entry = { ...listed, ...classification };
      if (entry.kind === 'revision' || entry.kind === 'history') {
        if (entry.invalid) {
          retained.push(retainedView(entry, `${entry.kind}-path-unverified`));
          continue;
        }
        if (!identity.revisions.has(entry.id) && !(entry.kind === 'history' && identity.histories.has(entry.id))) {
          retained.push(retainedView(entry, entry.kind === 'revision' ? 'unrecorded-revision' : 'unrecorded-history'));
          continue;
        }
        const inspected = await inspectCandidate(entry, guards, identity.revisions);
        if (inspected.retained) {
          retained.push(inspected.retained);
          continue;
        }
        bytesSeen += inspected.candidate.size;
        if (bytesSeen > limits.maxBytes) {
          retained.push(retainedView(entry, 'cleanup-limit-exceeded'));
          continue;
        }
        candidates.push(inspected.candidate);
        continue;
      }
      if (entry.kind === 'foreign-space') retained.push(retainedView(entry, 'foreign-space'));
      else if (entry.kind === 'collection') retained.push(retainedView(entry, 'collection-preserved'));
      else retained.push(retainedView(entry, 'unrelated-entry'));
    }

    const inventorySnapshot = inventoryFingerprint(inventory.entries);
    const planId = `legacy-cleanup:${identityDigest({
      sourceEpoch: guards.source.epoch,
      currentDigest: guards.currentDigest,
      currentParent: guards.currentParent,
      inventory: inventorySnapshot,
      candidates: candidates.map(({ path, kind, id, digest, etag, size }) => ({ path, kind, id, digest, etag, size })),
      retained,
      retention: retention.mode,
    })}`;
    const plan = {
      ...basePlan,
      planId,
      status: candidates.length > 0 ? 'ready' : 'noop',
      sourceProof: proofView(guards.source, ['status', 'formatVersion', 'vaultId', 'namespace', 'selected', 'adopted', 'readback', 'writersQuiescent', 'epoch']),
      currentProof: proofView(guards.current, ['status', 'formatVersion', 'vaultId', 'path', 'published', 'publicationStatus', 'readback', 'passphraseVerified', 'writersQuiescent', 'digest', 'revisionId', 'readbackDigest', 'parentRevision', 'migratedFromRevision']),
      capability: proofView(guards.capability, ['reliable', 'strategy', 'validator', 'conditionalDelete']),
      sourceEpoch: guards.source.epoch,
      currentDigest: guards.currentDigest,
      currentParent: guards.currentParent,
      inventorySnapshot,
      candidates,
      retained,
    };
    return plan;
  }

  function publicPlan(plan) {
    return {
      status: plan.status,
      ...(plan.code ? { code: plan.code } : {}),
      planId: plan.planId,
      candidates: plan.candidates.map(candidateView),
      retained: plan.retained.map((entry) => ({ ...entry })),
      cleaned: plan.cleaned ?? [],
      confirmation: plan.confirmation,
      limits: plan.limits,
      vaultId: plan.vaultId,
      namespace: plan.namespace,
      ...(plan.sourceProof ? { sourceProof: plan.sourceProof } : {}),
      ...(plan.currentProof ? { currentProof: plan.currentProof } : {}),
      ...(plan.capability ? { capability: plan.capability } : {}),
      ...(plan.details ? { details: plan.details } : {}),
    };
  }

  async function preview() {
    const plan = await buildPlan();
    plans.set(plan.planId, plan);
    while (plans.size > 8) plans.delete(plans.keys().next().value);
    return publicPlan(plan);
  }

  function failureEntry(candidate, code, details = {}) {
    return retainedView(candidate, code, details);
  }

  async function verifyPlanState(plan, processed) {
    const guards = await verifyGuards();
    if (!guards.ok) return { ok: false, code: guards.code, guards };
    if (guards.source.epoch !== plan.sourceEpoch) return { ok: false, code: 'remote-inventory-changed', guards };
    if (guards.currentDigest !== plan.currentDigest || guards.currentParent !== plan.currentParent) {
      return { ok: false, code: 'current-publication-changed', guards };
    }
    const inventory = await readInventory();
    if (!inventory.ok) return { ok: false, code: inventory.code, inventory, guards };
    const expected = new Map(plan.inventorySnapshot.map((entry) => [entry.path, entry]));
    for (const path of processed) expected.delete(path);
    if (!sameInventory(inventory.entries, expected)) return { ok: false, code: 'remote-inventory-changed', inventory, guards };
    return { ok: true, inventory, guards };
  }

  async function saveForRetention(candidate, plan) {
    if (retention.mode !== 'local-copy') return { ok: true };
    try {
      const result = await retention.save({
        planId: plan.planId,
        vaultId: identity.vaultId,
        namespace: expectedNamespace,
        path: candidate.path,
        kind: candidate.kind,
        id: candidate.id,
        bytes: Buffer.from(candidate.bytes),
        digest: candidate.digest,
        etag: candidate.etag,
      });
      if (!isRecord(result) || !['saved', 'already-saved', 'retained', 'ok'].includes(result.status)
        || result.digest !== candidate.digest) {
        return { ok: false, code: 'retention-unverified' };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, code: 'retention-failed', details: { error: publicError(error) } };
    }
  }

  async function runCleanup(input = {}) {
    if (!isRecord(input)) return { status: 'blocked', code: 'invalid-request' };
    const plan = plans.get(input.planId);
    if (!plan) return { status: 'blocked', code: 'plan-not-found', planId: input.planId ?? null };
    if (plan.status === 'blocked') return publicPlan(plan);
    if (plan.candidates.length === 0) return publicPlan(plan);
    if (plan.confirmation.required) {
      if (input.confirmation?.accepted !== true || input.confirmation.planId !== plan.planId) {
        return {
          status: 'blocked',
          code: 'confirmation-required',
          planId: plan.planId,
          cleaned: [],
          retained: plan.retained.map((entry) => ({ ...entry })),
          candidates: plan.candidates.map(candidateView),
          confirmation: { ...plan.confirmation, accepted: false },
          vaultId: plan.vaultId,
          namespace: plan.namespace,
        };
      }
    }

    const cleaned = [];
    const retained = plan.retained.map((entry) => ({ ...entry }));
    const processed = new Set();
    for (const candidate of plan.candidates) {
      const state = await verifyPlanState(plan, processed);
      if (!state.ok) {
        retained.push(failureEntry(candidate, state.code));
        for (const remaining of plan.candidates) {
          if (!processed.has(remaining.path) && remaining.path !== candidate.path) {
            retained.push(failureEntry(remaining, 'not-attempted-after-stop'));
          }
        }
        return statusForFailure(cleaned, state.code, retained, plan);
      }
      const latest = state.inventory.entries.find((entry) => entry.path === candidate.path);
      if (!latest || latest.collection) {
        retained.push(failureEntry(candidate, 'remote-entry-missing'));
        for (const remaining of plan.candidates) {
          if (!processed.has(remaining.path) && remaining.path !== candidate.path) retained.push(failureEntry(remaining, 'not-attempted-after-stop'));
        }
        return statusForFailure(cleaned, 'remote-entry-missing', retained, plan);
      }
      let read;
      try {
        read = await source.read(candidate);
      } catch (error) {
        retained.push(failureEntry(candidate, 'revision-read-unavailable', { message: errorCode(error) }));
        return statusForFailure(cleaned, 'revision-read-unavailable', retained, plan);
      }
      const bytes = asBuffer(read?.bytes);
      if (read?.status !== 'read' || bytes === null || sha256(bytes) !== candidate.digest || (read.etag ?? latest.etag) !== candidate.etag) {
        retained.push(failureEntry(candidate, 'entry-changed'));
        return statusForFailure(cleaned, 'entry-changed', retained, plan);
      }
      const retentionResult = await saveForRetention({ ...candidate, bytes }, plan);
      if (!retentionResult.ok) {
        retained.push(failureEntry(candidate, retentionResult.code));
        return statusForFailure(cleaned, retentionResult.code, retained, plan);
      }
      let deletion;
      try {
        deletion = await source.deleteIfUnchanged({
          planId: plan.planId,
          vaultId: identity.vaultId,
          namespace: expectedNamespace,
          path: candidate.path,
          kind: candidate.kind,
          id: candidate.id,
          etag: candidate.etag,
          digest: candidate.digest,
          validator: plan.capability?.validator ?? null,
        });
      } catch (error) {
        deletion = { status: 'unknown', reason: errorCode(error) };
      }
      const validator = deletion?.validator;
      const expectedValidator = plan.capability?.validator === 'digest' ? candidate.digest : candidate.etag;
      const validatorMatches = isRecord(validator)
        && validator.kind === plan.capability?.validator
        && validator.value === expectedValidator;
      if (!isRecord(deletion) || deletion.status !== 'deleted' || deletion.conditional !== true || !validatorMatches) {
        const code = deletion?.status === 'conflict' ? 'delete-conflict'
          : deletion?.status === 'missing' ? 'delete-missing'
            : deletion?.status === 'unsupported' ? 'conditional-delete-unsupported'
              : 'delete-outcome-unverified';
        retained.push(failureEntry(candidate, code));
        return statusForFailure(cleaned, code, retained, plan);
      }
      let after;
      try {
        after = await source.read(candidate);
      } catch (error) {
        retained.push(failureEntry(candidate, 'delete-readback-unverified', { message: errorCode(error) }));
        return statusForFailure(cleaned, 'delete-readback-unverified', retained, plan);
      }
      if (after?.status !== 'missing') {
        retained.push(failureEntry(candidate, 'delete-readback-unverified'));
        return statusForFailure(cleaned, 'delete-readback-unverified', retained, plan);
      }
      cleaned.push({ path: candidate.path, kind: candidate.kind, id: candidate.id, digest: candidate.digest });
      processed.add(candidate.path);
    }

    const finalState = await verifyPlanState(plan, processed);
    if (!finalState.ok) {
      retained.push(retainedView(null, finalState.code, { path: null, kind: 'state' }));
      return statusForFailure(cleaned, finalState.code, retained, plan);
    }
    return {
      status: 'applied',
      planId: plan.planId,
      cleaned,
      retained,
      confirmation: { ...plan.confirmation, accepted: plan.confirmation.required ? true : false },
      vaultId: plan.vaultId,
      namespace: plan.namespace,
    };
  }

  async function cleanup(input = {}) {
    const run = sequence.then(() => runCleanup(input), () => runCleanup(input));
    sequence = run.then(() => undefined, () => undefined);
    return run;
  }

  return Object.freeze({ preview, cleanup });
}
