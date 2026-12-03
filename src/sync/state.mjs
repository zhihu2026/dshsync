import { AsyncLocalStorage } from 'node:async_hooks';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceFileDurable, syncDirectory } from '../backup/atomic.mjs';
import { normalizeSettings, DEFAULT_SETTINGS } from './settings.mjs';
import { boundedLimit, copyState, createStatePayloads, readSizedFile, sameFile } from './state-payloads.mjs';

export const STATE_VERSION = 1;
export const STATE_MAX_BYTES = 256 * 1024 * 1024;
const OPERATION_PHASES = new Set(['prepared', 'remote-pending', 'remote-committed', 'local-pending', 'local-unknown', 'completed']);
const OPERATION_KINDS = new Set(['apply', 'follow', 'undo', 'restore', 'restoreUndo', 'repairRemote']);
const REMOTE_PHASES = new Set(['remote-pending', 'remote-committed']);
const LOCAL_PHASES = new Set(['local-pending', 'local-unknown']);
const LOCAL_ONLY_KINDS = new Set(['undo', 'restoreUndo']);
const REPLICA_CATEGORIES = new Set(['instruction', 'plugin', 'skill']);
const holdingObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validRevision = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const optionalRevision = (value) => value === null || validRevision(value);
const validSeal = (value) => typeof value === 'string' && value.length > 0
  && value.length <= STATE_MAX_BYTES && value.length % 4 === 0;
const validSealRecord = (value) => holdingObject(value) && validRevision(value.revision) && validSeal(value.seal);

function validReplicaSync(sync) {
  return holdingObject(sync) && typeof sync.vaultId === 'string' && typeof sync.deviceId === 'string'
    && (sync.connectionId === null || typeof sync.connectionId === 'string')
    && holdingObject(sync.adopted) && holdingObject(sync.bases) && holdingObject(sync.pending)
    && Object.entries(sync.adopted).every(([category, revision]) => REPLICA_CATEGORIES.has(category)
      && validRevision(revision) && Object.hasOwn(sync.bases, revision))
    && Object.entries(sync.bases).every(([revision, replica]) => validRevision(revision) && holdingObject(replica))
    && Object.entries(sync.pending).every(([category, replica]) => Object.hasOwn(sync.adopted, category) && holdingObject(replica))
    && (sync.pendingBases === undefined || (holdingObject(sync.pendingBases)
      && Object.entries(sync.pendingBases).every(([category, revision]) => Object.hasOwn(sync.pending, category)
        && validRevision(revision) && Object.hasOwn(sync.bases, revision))))
    && optionalRevision(sync.appliedRevision) && optionalRevision(sync.remoteRevision) && optionalRevision(sync.legacyRevision)
    && optionalRevision(sync.publishedRevision ?? null)
    && (sync.lastVerifiedSeal == null || validSealRecord(sync.lastVerifiedSeal))
    && (sync.installFailure === null || typeof sync.installFailure === 'string');
}

function validSyncAttempt(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.planRevision === 'string' && value.planRevision.length > 0 && value.planRevision.length <= 512
    && typeof value.token === 'string' && /^[0-9a-f-]{36}$/.test(value.token);
}

export class StateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StateError';
    this.code = code;
  }
}
export const STATE_FILE = 'coordinator.json';
const INJECTED_LOCKS = Symbol.for('dshsync.coordinator.injected-locks.v1');
const injectedLocks = globalThis[INJECTED_LOCKS] ??= new WeakSet();

export async function withStateExclusive(store, work) {
  if (typeof store?.withExclusive === 'function') return store.withExclusive(work);
  if (injectedLocks.has(store)) throw new StateError('STATE_BUSY', 'coordinator state is in use');
  injectedLocks.add(store);
  try { return await work(); } finally { injectedLocks.delete(store); }
}

export function createInitialState({ deviceId = null } = {}) {
  return {
    version: STATE_VERSION,
    deviceId,
    vaultId: null,
    connectionId: null,
    pairedDeviceIds: [],
    settings: { ...DEFAULT_SETTINGS, categories: [...DEFAULT_SETTINGS.categories] },
    baseRevisionId: null,
    categoryBases: null,
    lastPreview: null,
    pending: null,
    operation: null,
    localTransaction: null,
    undo: null,
    restoreUndo: null,
    resumeFollow: null,
    lastResult: null,
    fieldOverrides: [],
    rejoinCategories: [],
    localQuarantine: [],
  };
}

export function normalizeState(value) {
  const initial = createInitialState();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new StateError('STATE_CORRUPTED', 'coordinator state must be an object');
  }
  if (value.version !== STATE_VERSION) throw new StateError('STATE_VERSION_UNSUPPORTED', 'coordinator state version is not supported');
  if (value.replicaSync != null && !validReplicaSync(value.replicaSync)) {
    throw new StateError('STATE_CORRUPTED', 'durable replica state is corrupted');
  }
  if (value.operation !== null && value.operation !== undefined) {
    const operation = value.operation;
    if (typeof operation !== 'object' || Array.isArray(operation)
      || typeof operation.vaultId !== 'string' || operation.vaultId.length === 0
      || typeof operation.deviceId !== 'string' || operation.deviceId.length === 0
      || typeof operation.phase !== 'string' || !OPERATION_PHASES.has(operation.phase)
      || typeof operation.id !== 'string' || operation.id.length === 0
      || typeof operation.kind !== 'string' || !OPERATION_KINDS.has(operation.kind)) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable operation record is corrupted');
    }
    if (LOCAL_ONLY_KINDS.has(operation.kind) && !['prepared', 'local-pending', 'local-unknown'].includes(operation.phase)) {
      throw new StateError('OPERATION_WAL_INVALID', 'local-only operation has a remote phase');
    }
    if (operation.kind === 'repairRemote' && !REMOTE_PHASES.has(operation.phase)) {
      throw new StateError('OPERATION_WAL_INVALID', 'repair operation has an unsupported phase');
    }
    if (operation.localActions !== undefined && !Array.isArray(operation.localActions)) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable operation localActions is corrupted');
    }
    if (operation.desktopDispatch !== undefined
      && (!['not-started', 'started'].includes(operation.desktopDispatch)
        || (operation.desktopDispatch === 'not-started'
          && (operation.desktopSyncAttempt !== undefined || typeof operation.desktopTransactionId === 'string')))) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable Desktop dispatch state is corrupted');
    }
    if (operation.desktopSyncAttempt !== undefined
      && (!validSyncAttempt(operation.desktopSyncAttempt) || typeof operation.planRevision !== 'string'
        || typeof operation.desktopAttemptId !== 'string'
        || operation.desktopSyncAttempt.planRevision !== `${operation.planRevision}#${operation.desktopAttemptId}`)) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable Desktop attempt identity is corrupted');
    }
    if (operation.phase === 'prepared' && (typeof operation.approvedSnapshotDigest !== 'string'
      || typeof operation.approvedLocalDigest !== 'string'
      || typeof operation.expectedAfterSnapshotDigest !== 'string'
      || !Array.isArray(operation.localActions)
      || !operation.remoteBefore || typeof operation.remoteBefore !== 'object' || Array.isArray(operation.remoteBefore)
      || (operation.target !== null && operation.target !== undefined
        && (typeof operation.target !== 'object' || Array.isArray(operation.target)
          || typeof operation.target.revisionId !== 'string' || operation.target.revisionId.length === 0)))) {
      throw new StateError('OPERATION_WAL_INVALID', 'prepared operation lacks required proofs');
    }
    if (operation.phase === 'local-pending' || operation.phase === 'local-unknown') {
      if (typeof operation.approvedSnapshotDigest !== 'string'
        || typeof operation.expectedAfterSnapshotDigest !== 'string'
        || !Array.isArray(operation.localActions)) {
        throw new StateError('OPERATION_WAL_INVALID', 'durable local operation lacks required proofs');
      }
    }
    if (REMOTE_PHASES.has(operation.phase)
      && (!operation.target || typeof operation.target !== 'object' || Array.isArray(operation.target)
        || typeof operation.target.revisionId !== 'string' || operation.target.revisionId.length === 0)) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable remote operation lacks its candidate');
    }
    if (REMOTE_PHASES.has(operation.phase) && operation.kind !== 'repairRemote'
      && (!operation.remoteBefore || typeof operation.remoteBefore !== 'object' || Array.isArray(operation.remoteBefore))) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable remote operation lacks its observed head');
    }
    if ((operation.target?.seal !== undefined && (!validRevision(operation.target.revisionId) || !validSeal(operation.target.seal)))
      || (operation.replicaSeal !== undefined && (!operation.replicaAdoption || !validSealRecord(operation.replicaSeal)))
      || (operation.replicaPublishedEvents !== undefined && typeof operation.replicaPublishedEvents !== 'boolean')) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable replica publication record is corrupted');
    }
    if (operation.phase === 'remote-committed'
      && (!operation.committed || typeof operation.committed.revision !== 'string'
        || operation.committed.revision !== operation.target.revisionId
        || (operation.committed.generation !== null && operation.committed.generation !== undefined
          && typeof operation.committed.generation !== 'string')
        || (operation.committed.validator !== null && operation.committed.validator !== undefined
          && typeof operation.committed.validator !== 'string')
        || (operation.committed.rawDigest !== null && operation.committed.rawDigest !== undefined
          && typeof operation.committed.rawDigest !== 'string'))) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable committed operation lacks its observer');
    }
    if (operation.categories !== undefined && operation.categories !== null
      && (!Array.isArray(operation.categories)
        || operation.categories.some((category) => typeof category !== 'string' || category.length === 0))) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable operation categories are corrupted');
    }
    if (operation.excludedKeys !== undefined
      && (!Array.isArray(operation.excludedKeys)
        || operation.excludedKeys.some((key) => typeof key !== 'string' || key.length === 0))) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable operation excludedKeys are corrupted');
    }
    if (operation.replicaAdoption !== undefined) {
      const adoption = operation.replicaAdoption;
      if (!holdingObject(adoption) || !holdingObject(adoption.replica)
        || !Array.isArray(adoption.categories) || !adoption.categories.every((category) => REPLICA_CATEGORIES.has(category))
        || typeof adoption.legacy !== 'boolean'
        || !['pending', 'dispatched'].includes(operation.replicaDispatch)
        || !Array.isArray(operation.requestedCategories)
        || !operation.requestedCategories.every((category) => REPLICA_CATEGORIES.has(category))) {
        throw new StateError('OPERATION_WAL_INVALID', 'durable replica adoption is corrupted');
      }
    }
  }
  if (value.desktopAttemptRelease !== undefined && value.desktopAttemptRelease !== null
    && !validSyncAttempt(value.desktopAttemptRelease)) {
    throw new StateError('STATE_CORRUPTED', 'pending Desktop attempt release is corrupted');
  }
  const state = {
    ...initial,
    ...value,
    settings: normalizeSettings(value.settings),
    pairedDeviceIds: Array.isArray(value.pairedDeviceIds)
      ? [...new Set(value.pairedDeviceIds.filter((id) => typeof id === 'string' && id.length > 0))]
      : [],
  };
  state.fieldOverrides = Array.isArray(value.fieldOverrides)
    ? value.fieldOverrides.filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry)).map((entry) => ({ ...entry }))
    : [];
  state.rejoinCategories = Array.isArray(value.rejoinCategories)
    ? value.rejoinCategories.filter((category) => typeof category === 'string' && category.length > 0)
    : [];
  state.categoryBases = value.categoryBases && typeof value.categoryBases === 'object' && !Array.isArray(value.categoryBases)
    ? Object.fromEntries(Object.entries(value.categoryBases).filter(([, revision]) => typeof revision === 'string' && revision.length > 0))
    : null;
  state.localQuarantine = Array.isArray(value.localQuarantine)
    ? value.localQuarantine.filter((entry) => entry && typeof entry === 'object'
      && typeof entry.digest === 'string' && typeof entry.bytes === 'string').slice(0, 8)
    : [];
  for (const key of ['lastPreview', 'pending', 'localTransaction', 'undo', 'restoreUndo', 'lastResult', 'resumeFollow', 'operation']) {
    const entry = state[key];
    if (entry !== null && (typeof entry !== 'object' || Array.isArray(entry))) state[key] = null;
  }
  return state;
}

function clone(value) {
  return value === null || value === undefined ? null : structuredClone(value);
}

export function createMemoryStateStore(initial = null) {
  let state = normalizeState(initial ?? createInitialState());
  return {
    async read() {
      return clone(state);
    },
    async write(next) {
      state = normalizeState(next);
      return clone(state);
    },
    async clear() {
      state = createInitialState({ deviceId: state.deviceId, vaultId: state.vaultId });
    },
    snapshot() {
      return clone(state);
    },
  };
}

export async function createFileStateStore({ directory, limits = {} }) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new TypeError('a state directory is required');
  }
  const file = join(directory, STATE_FILE);
  const lockFile = join(directory, '.coordinator.lock');
  const maxManifestBytes = boundedLimit(limits.maxManifestBytes, STATE_MAX_BYTES, 'maxManifestBytes');
  const payloads = createStatePayloads({ directory, limits, fail(code, message) { throw new StateError(code, message); } });
  const ownership = new AsyncLocalStorage();

  async function withExclusive(work) {
    if (process.platform !== 'darwin' || typeof fsConstants.O_NOFOLLOW !== 'number') {
      throw new StateError('STATE_LOCK_UNSUPPORTED', 'safe coordinator locking requires macOS');
    }
    let handle;
    try {
      await mkdir(directory, { recursive: true });
      const darwinExclusive = 0x20;
      handle = await open(lockFile, fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW | darwinExclusive, 0o600);
    } catch (error) {
      if (error?.code === 'EAGAIN' || error?.code === 'EWOULDBLOCK') {
        throw new StateError('STATE_BUSY', 'coordinator state is in use');
      }
      throw new StateError('STATE_LOCK_INVALID', 'coordinator lock is unavailable');
    }
    const token = { active: true, writes: Promise.resolve() };
    try {
      const info = await handle.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0
        || (typeof process.getuid === 'function' && info.uid !== process.getuid())) {
        throw new StateError('STATE_LOCK_INVALID', 'coordinator lock must be a private regular file');
      }
      return await ownership.run(token, work);
    } finally {
      token.active = false;
      await token.writes;
      await handle.close();
    }
  }

  async function readManifest() {
    let handle;
    try {
      handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'ELOOP') throw new StateError('STATE_CORRUPTED', 'coordinator state is a symbolic link');
      throw error;
    }
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) throw new StateError('STATE_CORRUPTED', 'coordinator state is not a regular file');
      if (info.size > BigInt(maxManifestBytes)) throw new StateError('STATE_TOO_LARGE', 'coordinator state exceeds the retention limit');
      const bytes = await readSizedFile(handle, info.size);
      const ended = await handle.stat({ bigint: true });
      // A concurrent rename unlinks the open inode and changes its ctime without changing its bytes.
      const replaced = ended.nlink === 0n && info.size === ended.size && info.mtimeNs === ended.mtimeNs;
      if (bytes === null || (!sameFile(info, ended) && !replaced)) {
        throw new StateError('STATE_CORRUPTED', 'coordinator state changed while it was read');
      }
      const value = JSON.parse(bytes.toString('utf8'));
      return { info, value };
    } catch (error) {
      if (error instanceof SyntaxError) throw new StateError('STATE_CORRUPTED', 'coordinator state is not valid JSON');
      throw error;
    } finally {
      await handle.close();
    }
  }

  async function read() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const manifest = await readManifest();
      if (manifest === null) return createInitialState();
      try {
        return normalizeState((await payloads.openState(manifest.value)).value);
      } catch (error) {
        if (!['STATE_PAYLOAD_MISSING', 'STATE_PAYLOAD_INVALID'].includes(error.code)) throw error;
        const current = await lstat(file, { bigint: true }).catch((failure) => {
          if (failure.code === 'ENOENT') return null;
          throw failure;
        });
        if (current === null || current.dev === manifest.info.dev && current.ino === manifest.info.ino) throw error;
      }
    }
    throw new StateError('STATE_BUSY', 'coordinator state changed during payload recovery');
  }

  async function writeLocked(next) {
    const normalized = normalizeState(next);
    const previous = await readManifest();
    const retained = (await payloads.openState(previous?.value, false)).references;
    // A previous writer might have renamed the index before its directory fsync failed.
    if (await payloads.exists()) {
      await syncDirectory(directory);
      await payloads.sweep(retained);
    }
    const outgoing = payloads.session();
    let replacing = false;
    try {
      const detached = await outgoing.detach(normalized);
      const serialized = `${JSON.stringify(detached, null, 2)}\n`;
      if (Buffer.byteLength(serialized, 'utf8') > maxManifestBytes) {
        throw new StateError('STATE_TOO_LARGE', 'coordinator state exceeds the retention limit');
      }
      await outgoing.flush();
      replacing = true;
      await replaceFileDurable(file, serialized);
    } catch (error) {
      // A directory fsync can fail after rename. Keep both reference sets when the index may have switched.
      if (!replacing) await payloads.sweep(retained).catch(() => {});
      throw error;
    }
    outgoing.commit();
    await payloads.sweep(outgoing.references).catch(() => {});
    return copyState(normalized);
  }

  function queueWrite(work) {
    const token = ownership.getStore();
    if (!token?.active) return withExclusive(() => queueWrite(work));
    const write = token.writes.then(work);
    token.writes = write.then(() => undefined, () => undefined);
    return write;
  }

  function write(next) {
    return queueWrite(() => writeLocked(next));
  }

  function clear() {
    return queueWrite(async () => {
      const current = await read();
      return writeLocked(createInitialState({ deviceId: current.deviceId, vaultId: current.vaultId }));
    });
  }

  return { file, read, write, clear, withExclusive };
}
