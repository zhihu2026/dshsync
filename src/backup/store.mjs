import { randomBytes } from 'node:crypto';
import { lstat, open, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { publishFileExclusive, syncDirectory } from './atomic.mjs';
import { classifyBackupArchive, MAX_BACKUP_ARCHIVE_BYTES } from './classify.mjs';
import { BackupError } from './errors.mjs';
import { digestPrefix, formatVersionTimestamp, parseVersionId, sha256Hex, versionFileName } from './versions.mjs';

const LOCK_NAME = '.dshsync-backup.lock';
const DEFAULT_CLASSIFICATION_LIMIT = 200;
const MAX_OBSERVATIONS = 4096;
const DEFAULT_LOCK_WAIT_MS = 1000;
const LOCK_POLL_MS = 25;
const MAX_SEQUENCE_ATTEMPTS = 256;

function delay(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

function validBytes(bytes) {
  return Buffer.isBuffer(bytes) || bytes instanceof Uint8Array;
}

function classificationFailure(status, details = {}) {
  if (status === 'locked') {
    return new BackupError('LOCKED_ARCHIVE', 'backup version requires a different passphrase', details);
  }
  if (status === 'foreign') {
    return new BackupError('FOREIGN_VERSION', 'backup version belongs to a different DSH build', details);
  }
  return new BackupError('CORRUPT_ARCHIVE', 'backup version failed authenticated classification', details);
}

/**
 * Internal device-local archive store. It is not exported from the public
 * module: only `createLocalBackupService` owns publication, capture policy and
 * the classifier. Every own-named file is authenticated before it can be read,
 * exported, counted for cadence or deleted; retention additionally verifies the
 * just-published replacement and keeps it protected against clock rollback.
 */
export function createBackupArchiveStore({
  directory,
  classify = classifyBackupArchive,
  lockWaitMs = DEFAULT_LOCK_WAIT_MS,
  classificationLimit = DEFAULT_CLASSIFICATION_LIMIT,
  syncDirectory: syncImpl = syncDirectory,
} = {}) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new BackupError('INVALID_DIRECTORY', 'backup directory is required');
  }
  if (typeof classify !== 'function') {
    throw new BackupError('INVALID_CLASSIFIER', 'backup archive classifier is required');
  }
  if (!Number.isSafeInteger(lockWaitMs) || lockWaitMs < 0) {
    throw new BackupError('INVALID_OPTION', 'lockWaitMs must be a non-negative integer');
  }
  if (!Number.isSafeInteger(classificationLimit) || classificationLimit < 1) {
    throw new BackupError('INVALID_OPTION', 'classificationLimit must be a positive integer');
  }

  const lockPath = join(directory, LOCK_NAME);
  const classificationCache = new Map();

  async function acquireCoordinator() {
    const token = randomBytes(16).toString('hex');
    const deadline = Date.now() + lockWaitMs;
    while (true) {
      let handle;
      try {
        handle = await open(lockPath, 'wx', 0o600);
        try {
          await handle.writeFile(`${token}\n`);
          await handle.sync();
        } finally {
          await handle.close();
        }
        return {
          token,
          async release() {
            try {
              const text = await readFile(lockPath, 'utf8');
              if (text.trim() === token) await unlink(lockPath);
            } catch {
              // Never remove an entry we cannot prove is our own token; a
              // foreign or ambiguous lock is left for the owner to resolve.
            }
          },
        };
      } catch (error) {
        if (handle !== undefined) await handle.close().catch(() => {});
        if (error?.code !== 'EEXIST' && error?.code !== 'EISDIR') throw error;
        if (Date.now() >= deadline) return null;
        await delay(Math.min(LOCK_POLL_MS, Math.max(1, deadline - Date.now())));
      }
    }
  }

  function cacheKey(entry) {
    return `${entry.id}\u0000${entry.mtimeMs}\u0000${entry.sizeBytes}\u0000${entry.ino}\u0000${entry.dev}`;
  }

  function cachedClassification(candidate) {
    const entry = classificationCache.get(candidate.id);
    if (entry === undefined) return null;
    if (entry.key !== cacheKey(candidate)) {
      classificationCache.delete(candidate.id);
      return null;
    }
    return entry.value;
  }

  function forgetClassification(candidate) {
    classificationCache.delete(candidate.id);
  }

  function rememberClassification(candidate, value) {
    // An unresolved observation is a non-fact: never persist it over a prior
    // completed classification, and drop any stale fact it cannot confirm so
    // the next probe re-reads the file.
    if (value.status === 'unclassified') {
      forgetClassification(candidate);
      return;
    }
    if (classificationCache.has(candidate.id)) classificationCache.delete(candidate.id);
    if (classificationCache.size >= MAX_OBSERVATIONS) {
      const oldest = classificationCache.keys().next().value;
      classificationCache.delete(oldest);
    }
    classificationCache.set(candidate.id, { key: cacheKey(candidate), value });
  }

  function deterministicCorrupt(candidate) {
    return candidate.sizeBytes > MAX_BACKUP_ARCHIVE_BYTES
      ? { status: 'corrupt', reason: 'archive-too-large' }
      : null;
  }

  async function classifyCandidateWithSource(candidate, { cache = false } = {}) {
    const cached = cache ? cachedClassification(candidate) : null;
    if (cached !== null) return { value: cached, fresh: false };
    const deterministic = deterministicCorrupt(candidate);
    if (deterministic !== null) {
      if (cache) rememberClassification(candidate, deterministic);
      return { value: deterministic, fresh: false };
    }
    let bytes;
    try {
      bytes = await readFile(candidate.path);
    } catch {
      // A transient read failure (permissions, I/O) is not evidence that the
      // archive is bad: never cache it, invalidate any older cached fact at
      // the same shared boundary, and let cadence count the row as still
      // unresolved so a recovered file is retried later.
      forgetClassification(candidate);
      return { value: { status: 'unclassified', reason: 'temporarily-unreadable' }, fresh: false };
    }
    const classification = await classify({ bytes, name: candidate.id });
    const value = {
      status: classification.status,
      reason: classification.reason,
      ...classification.dshVersion === undefined ? {} : { dshVersion: classification.dshVersion },
    };
    if (cache) rememberClassification(candidate, value);
    return { value, fresh: true };
  }

  async function classifyCandidate(candidate, options = {}) {
    return (await classifyCandidateWithSource(candidate, options)).value;
  }

  async function collectCandidates() {
    const dirents = await readdir(directory, { withFileTypes: true });
    const candidates = [];
    const present = new Set();
    for (const dirent of dirents) {
      if (dirent.name === LOCK_NAME) continue;
      const parsed = parseVersionId(dirent.name);
      if (parsed === null) continue;
      if (dirent.isSymbolicLink() || !dirent.isFile()) {
        // A complete successful scan observes the entry is no longer a regular
        // own-named file: any cached fact for it is stale.
        forgetClassification({ id: dirent.name });
        continue;
      }
      const path = join(directory, dirent.name);
      const info = await lstatOrNull(path);
      if (info === null || !info.isFile()) {
        forgetClassification({ id: dirent.name });
        continue;
      }
      present.add(dirent.name);
      candidates.push({
        id: dirent.name,
        path,
        createdAt: parsed.createdAt,
        createdAtIso: parsed.createdAtIso,
        sequence: parsed.sequence,
        digest8: parsed.digest8,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
        ino: info.ino,
        dev: info.dev,
      });
    }
    candidates.sort((left, right) => (
      right.createdAt - left.createdAt || right.sequence - left.sequence
    ));
    // Reconcile the observation cache with this complete successful listing:
    // every still-cached row that is now absent was observed missing.
    for (const id of classificationCache.keys()) {
      if (!present.has(id)) classificationCache.delete(id);
    }
    return candidates;
  }

  async function list() {
    const candidates = await collectCandidates();
    const entries = [];
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (index >= classificationLimit) {
        const deterministic = deterministicCorrupt(candidate);
        if (deterministic !== null) {
          rememberClassification(candidate, deterministic);
          entries.push({ ...candidate, ...deterministic });
          continue;
        }
        const cached = cachedClassification(candidate);
        if (cached !== null) {
          entries.push({ ...candidate, ...cached, fromVerifiedCache: true });
        } else {
          entries.push({ ...candidate, status: 'unclassified', reason: 'classification-limit' });
        }
        continue;
      }
      const classification = await classifyCandidate(candidate, { cache: true });
      entries.push({ ...candidate, ...classification });
    }
    return entries;
  }

  async function inspectVersion(id, { allowOversize = false } = {}) {
    const parsed = parseVersionId(id);
    if (parsed === null) {
      throw new BackupError('INVALID_VERSION_ID', 'backup version id is not recognized', { id });
    }
    const path = join(directory, id);
    const info = await lstatOrNull(path);
    if (info === null || !info.isFile() || info.isSymbolicLink()) {
      // The archive was previously observed but is now absent or no longer a
      // regular file: invalidate any cached fact at the same shared boundary
      // before surfacing the existing public error.
      forgetClassification({ id });
      throw new BackupError('UNKNOWN_VERSION', 'backup version does not exist', { id });
    }
    const identity = {
      id,
      path,
      sizeBytes: info.size,
      mtimeMs: info.mtimeMs,
      ino: info.ino,
      dev: info.dev,
    };
    if (info.size > MAX_BACKUP_ARCHIVE_BYTES) {
      const classification = { status: 'corrupt', reason: 'archive-too-large' };
      rememberClassification(identity, classification);
      if (!allowOversize) {
        throw new BackupError('CORRUPT_ARCHIVE', 'backup version exceeds the sealed envelope bound', {
          id,
          reason: 'archive-too-large',
        });
      }
      return {
        ...parsed,
        path,
        bytes: null,
        sizeBytes: info.size,
        identity,
        classification,
      };
    }
    const bytes = await readFile(path).catch((error) => {
      // The archive was previously observed but cannot currently be read:
      // surface the real filesystem error while invalidating any older
      // cached observation at the same shared boundary, so cadence counts
      // the row as unresolved until a later probe re-reads it.
      forgetClassification(identity);
      throw error;
    });
    const classification = await classify({ bytes, name: id });
    identity.sizeBytes = bytes.length;
    rememberClassification(identity, {
      status: classification.status,
      reason: classification.reason,
      ...classification.dshVersion === undefined ? {} : { dshVersion: classification.dshVersion },
    });
    return {
      ...parsed,
      path,
      bytes,
      sizeBytes: bytes.length,
      identity,
      classification,
    };
  }

  async function classifyVersion(id) {
    const inspected = await inspectVersion(id, { allowOversize: true });
    return {
      id: inspected.id,
      status: inspected.classification.status,
      reason: inspected.classification.reason,
      sizeBytes: inspected.sizeBytes,
      ...inspected.classification.dshVersion === undefined
        ? {}
        : { dshVersion: inspected.classification.dshVersion },
    };
  }

  async function nextSequence(createdAt) {
    const stamp = formatVersionTimestamp(createdAt);
    const names = await readdir(directory);
    let sequence = 1;
    for (const name of names) {
      const parsed = parseVersionId(name);
      if (parsed === null) continue;
      if (formatVersionTimestamp(new Date(parsed.createdAt)) !== stamp) continue;
      sequence = Math.max(sequence, parsed.sequence + 1);
    }
    return sequence;
  }

  async function publish(bytes, { createdAt }) {
    if (!validBytes(bytes)) {
      throw new BackupError('INVALID_ARCHIVE', 'backup archive bytes must be a Buffer or Uint8Array');
    }
    const body = Buffer.from(bytes);
    if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) {
      throw new BackupError('INVALID_TIME', 'backup creation time must be a valid Date');
    }
    // One durable timestamp representation: whole UTC seconds, matching the
    // filename and therefore list/reopen/cadence reconstruction.
    const canonical = new Date(Math.floor(createdAt.getTime() / 1000) * 1000);
    const digest8 = digestPrefix(body);
    const digest = sha256Hex(body);
    let sequence = await nextSequence(canonical);
    for (let attempt = 0; attempt < MAX_SEQUENCE_ATTEMPTS; attempt += 1) {
      const id = versionFileName({ createdAt: canonical, sequence, digest8 });
      const path = join(directory, id);
      try {
        const durability = await publishFileExclusive(path, body, {
          mode: 0o600,
          syncDirectory: syncImpl,
        });
        return {
          id,
          path,
          createdAt: canonical.getTime(),
          createdAtIso: canonical.toISOString(),
          sequence,
          digest8,
          envelopeSha256: digest,
          sizeBytes: body.length,
          durability,
        };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        sequence += 1;
      }
    }
    throw new BackupError('BACKUP_NAME_EXHAUSTED', 'could not find a free backup version name');
  }

  function sameIdentity(left, right) {
    const rightSize = right.sizeBytes === undefined ? right.size : right.sizeBytes;
    return left.ino === right.ino
      && left.dev === right.dev
      && left.sizeBytes === rightSize
      && left.mtimeMs === right.mtimeMs;
  }

  function classificationMeta(classification) {
    return {
      status: classification.status,
      reason: classification.reason,
      ...classification.dshVersion === undefined ? {} : { dshVersion: classification.dshVersion },
    };
  }

  async function pruneOwned(retain, protect) {
    if (!Number.isSafeInteger(retain) || retain < 1) {
      throw new BackupError('INVALID_RETENTION', 'backup retention must be a positive integer');
    }
    const candidates = await collectCandidates();
    if (candidates.length > classificationLimit) {
      return { pruned: [], retained: 0, failures: [], skipped: 'classification-limit' };
    }

    const entries = [];
    for (const candidate of candidates) {
      let classification;
      if (protect !== undefined
        && candidate.id === protect.id
        && protect.classification.status === 'ok'
        && sameIdentity(candidate, protect.identity)) {
        classification = classificationMeta(protect.classification);
      } else {
        classification = await classifyCandidate(candidate, { cache: false });
      }
      rememberClassification(candidate, classification);
      entries.push({ ...candidate, ...classification });
    }

    const identified = entries.filter((entry) => entry.status === 'ok');
    const protectedEntry = protect === undefined
      ? undefined
      : identified.find((entry) => entry.id === protect.id);
    let kept;
    if (protectedEntry !== undefined) {
      const others = identified.filter((entry) => entry.id !== protect.id);
      kept = [protectedEntry, ...others.slice(0, Math.max(0, retain - 1))];
    } else {
      kept = identified.slice(0, retain);
    }
    const keptIds = new Set(kept.map((entry) => entry.id));
    const removed = identified.filter((entry) => !keptIds.has(entry.id));
    const pruned = [];
    const failures = [];
    for (const entry of removed) {
      const current = await lstatOrNull(entry.path);
      if (current === null || !current.isFile() || !sameIdentity(entry, current)) {
        failures.push({ id: entry.id, reason: 'identity-changed' });
        continue;
      }
      try {
        await unlink(entry.path);
        pruned.push(entry.id);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        failures.push({ id: entry.id, code: error?.code ?? 'UNKNOWN' });
      }
    }
    if (pruned.length > 0) {
      for (const id of pruned) classificationCache.delete(id);
      try {
        await syncImpl(directory);
      } catch {
        // The commit is already durable; a failed deletion fsync is reported
        // as a bounded failure instead of rolling back the new version.
      }
    }
    return {
      pruned,
      retained: kept.length,
      failures,
      skipped: null,
      ...protectedEntry === undefined ? {} : { protected: protectedEntry.id },
    };
  }

  async function commit(bytes, {
    createdAt,
    retain,
    settingsProvider,
    requireEnabled = false,
  } = {}) {
    const guard = await acquireCoordinator();
    if (guard === null) {
      throw new BackupError('BACKUP_BUSY', 'another backup writer holds the folder coordinator');
    }
    try {
      let activeSettings = null;
      let activeRetain = retain;
      if (settingsProvider !== undefined) {
        activeSettings = await settingsProvider();
        if (requireEnabled && (!activeSettings.enabled || activeSettings.frequency === 'off')) {
          return {
            record: null,
            durability: null,
            prune: { pruned: [], retained: 0, failures: [], skipped: null },
            skipped: 'scheduling-disabled',
            activeSettings,
          };
        }
        if (Number.isSafeInteger(activeSettings.retain) && activeSettings.retain >= 1) {
          activeRetain = activeSettings.retain;
        }
      }

      const record = await publish(bytes, { createdAt });
      let prune = { pruned: [], retained: 0, failures: [], skipped: null };
      let skipped = null;
      if (!record.durability.durable) {
        skipped = 'durability-unconfirmed';
      } else {
        const replacement = await inspectVersion(record.id);
        if (replacement.classification.status !== 'ok') {
          skipped = 'replacement-unverified';
        } else {
          prune = await pruneOwned(activeRetain, {
            id: record.id,
            identity: replacement.identity,
            classification: replacement.classification,
          });
          skipped = prune.skipped;
        }
      }
      return { record, durability: record.durability, prune, skipped, activeSettings };
    } finally {
      await guard.release();
    }
  }

  async function readEnvelope(id) {
    const inspected = await inspectVersion(id);
    const classification = inspected.classification;
    if (classification.status !== 'ok') {
      throw classificationFailure(classification.status, {
        id,
        reason: classification.reason,
        ...classification.dshVersion === undefined ? {} : { actualDshVersion: classification.dshVersion },
      });
    }
    return {
      ...inspected,
      classification: undefined,
      envelopeSha256: classification.envelopeSha256,
      snapshot: classification.snapshot,
      entries: classification.entries,
      derived: classification.derived,
    };
  }

  async function exportVersion(id) {
    const record = await readEnvelope(id);
    return {
      id: record.id,
      filename: record.id,
      bytes: record.bytes,
      createdAtIso: record.createdAtIso,
      envelopeSha256: record.envelopeSha256,
      sizeBytes: record.sizeBytes,
    };
  }

  async function withCoordinator(fn) {
    const guard = await acquireCoordinator();
    if (guard === null) {
      throw new BackupError('BACKUP_BUSY', 'another backup writer holds the folder coordinator');
    }
    try {
      return await fn();
    } finally {
      await guard.release();
    }
  }

  async function latestValidVersion() {
    const candidates = await collectCandidates();
    let freshScans = 0;
    let unresolved = 0;
    for (const candidate of candidates) {
      let classification = cachedClassification(candidate);
      if (classification === null) {
        const deterministic = deterministicCorrupt(candidate);
        if (deterministic !== null) {
          classification = deterministic;
          rememberClassification(candidate, classification);
        } else if (freshScans < classificationLimit) {
          const result = await classifyCandidateWithSource(candidate, { cache: true });
          classification = result.value;
          if (result.fresh) freshScans += 1;
        } else {
          unresolved += 1;
          continue;
        }
      }
      if (classification.status === 'unclassified') {
        unresolved += 1;
        continue;
      }
      if (classification.status === 'ok') {
        if (unresolved > 0) continue;
        return {
          status: 'ok',
          createdAt: candidate.createdAt,
          id: candidate.id,
          scanned: freshScans,
          total: candidates.length,
          limit: classificationLimit,
          unresolved: 0,
        };
      }
    }
    if (unresolved > 0) {
      return {
        status: 'inconclusive',
        createdAt: null,
        scanned: freshScans,
        total: candidates.length,
        limit: classificationLimit,
        unresolved,
      };
    }
    return {
      status: 'empty',
      createdAt: null,
      scanned: freshScans,
      total: candidates.length,
      limit: classificationLimit,
      unresolved: 0,
    };
  }

  async function latestCreatedAt() {
    const result = await latestValidVersion();
    return result.status === 'ok' ? result.createdAt : null;
  }

  return Object.freeze({
    directory,
    list,
    commit,
    classifyVersion,
    readEnvelope,
    exportVersion,
    latestCreatedAt,
    latestValidVersion,
    withCoordinator,
  });
}
