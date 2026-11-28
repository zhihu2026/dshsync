import { randomBytes } from 'node:crypto';
import { lstat, open, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { publishFileExclusive, syncDirectory } from './atomic.mjs';
import { classifyBackupArchive, MAX_BACKUP_ARCHIVE_BYTES } from './classify.mjs';
import { BackupError } from './errors.mjs';
import { digestPrefix, formatVersionTimestamp, parseVersionId, sha256Hex, versionFileName } from './versions.mjs';

const LOCK_NAME = '.dshsync-backup.lock';
const DEFAULT_CLASSIFICATION_LIMIT = 200;
const MAX_CLASSIFICATION_CACHE = 512;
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
    return `${entry.id}\u0000${entry.mtimeMs}\u0000${entry.sizeBytes}`;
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

  function rememberClassification(candidate, value) {
    if (classificationCache.size >= MAX_CLASSIFICATION_CACHE) classificationCache.clear();
    classificationCache.set(candidate.id, { key: cacheKey(candidate), value });
  }

  async function classifyCandidate(candidate, { cache = false } = {}) {
    const cached = cache ? cachedClassification(candidate) : null;
    if (cached !== null) return cached;
    if (candidate.sizeBytes > MAX_BACKUP_ARCHIVE_BYTES) {
      return { status: 'corrupt', reason: 'archive-too-large' };
    }
    let bytes;
    try {
      bytes = await readFile(candidate.path);
    } catch {
      return { status: 'corrupt', reason: 'unreadable' };
    }
    const classification = await classify({ bytes, name: candidate.id });
    const value = {
      status: classification.status,
      reason: classification.reason,
      ...classification.dshVersion === undefined ? {} : { dshVersion: classification.dshVersion },
    };
    if (cache) rememberClassification(candidate, value);
    return value;
  }

  async function collectCandidates() {
    const dirents = await readdir(directory, { withFileTypes: true });
    const candidates = [];
    for (const dirent of dirents) {
      if (dirent.name === LOCK_NAME) continue;
      const parsed = parseVersionId(dirent.name);
      if (parsed === null) continue;
      if (dirent.isSymbolicLink() || !dirent.isFile()) continue;
      const path = join(directory, dirent.name);
      const info = await lstatOrNull(path);
      if (info === null || !info.isFile()) continue;
      candidates.push({
        id: dirent.name,
        path,
        createdAt: parsed.createdAt,
        createdAtIso: parsed.createdAtIso,
        sequence: parsed.sequence,
        digest8: parsed.digest8,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
      });
    }
    candidates.sort((left, right) => (
      right.createdAt - left.createdAt || right.sequence - left.sequence
    ));
    return candidates;
  }

  async function list() {
    const candidates = await collectCandidates();
    const entries = [];
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (index >= classificationLimit) {
        entries.push({ ...candidate, status: 'unclassified', reason: 'classification-limit' });
        continue;
      }
      const classification = await classifyCandidate(candidate, { cache: true });
      entries.push({ ...candidate, ...classification });
    }
    return entries;
  }

  async function inspectVersion(id) {
    const parsed = parseVersionId(id);
    if (parsed === null) {
      throw new BackupError('INVALID_VERSION_ID', 'backup version id is not recognized', { id });
    }
    const path = join(directory, id);
    const info = await lstatOrNull(path);
    if (info === null || !info.isFile() || info.isSymbolicLink()) {
      throw new BackupError('UNKNOWN_VERSION', 'backup version does not exist', { id });
    }
    if (info.size > MAX_BACKUP_ARCHIVE_BYTES) {
      throw new BackupError('CORRUPT_ARCHIVE', 'backup version exceeds the sealed envelope bound', {
        id,
        reason: 'archive-too-large',
      });
    }
    const bytes = await readFile(path);
    const classification = await classify({ bytes, name: id });
    return {
      ...parsed,
      path,
      bytes,
      sizeBytes: bytes.length,
      classification,
    };
  }

  async function classifyVersion(id) {
    const inspected = await inspectVersion(id);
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

  async function pruneOwned(retain, protectId) {
    if (!Number.isSafeInteger(retain) || retain < 1) {
      throw new BackupError('INVALID_RETENTION', 'backup retention must be a positive integer');
    }
    const entries = await list();
    if (entries.some((entry) => entry.status === 'unclassified')) {
      return { pruned: [], retained: 0, failures: [], skipped: 'classification-limit' };
    }
    const identified = entries.filter((entry) => entry.status === 'ok');
    const protectedEntry = protectId === undefined
      ? undefined
      : identified.find((entry) => entry.id === protectId);
    let kept;
    if (protectedEntry !== undefined) {
      const others = identified.filter((entry) => entry.id !== protectId);
      kept = [protectedEntry, ...others.slice(0, Math.max(0, retain - 1))];
    } else {
      kept = identified.slice(0, retain);
    }
    const keptIds = new Set(kept.map((entry) => entry.id));
    const removed = identified.filter((entry) => !keptIds.has(entry.id));
    const pruned = [];
    const failures = [];
    for (const entry of removed) {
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

  async function commit(bytes, { createdAt, retain }) {
    const guard = await acquireCoordinator();
    if (guard === null) {
      throw new BackupError('BACKUP_BUSY', 'another backup writer holds the folder coordinator');
    }
    try {
      const record = await publish(bytes, { createdAt });
      let prune = { pruned: [], retained: 0, failures: [], skipped: null };
      let skipped = null;
      if (!record.durability.durable) {
        skipped = 'durability-unconfirmed';
      } else {
        const replacement = await classifyVersion(record.id);
        if (replacement.status !== 'ok') {
          skipped = 'replacement-unverified';
        } else {
          prune = await pruneOwned(retain, record.id);
          skipped = prune.skipped;
        }
      }
      return { record, durability: record.durability, prune, skipped };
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

  async function latestCreatedAt() {
    const candidates = await collectCandidates();
    const bound = Math.min(candidates.length, classificationLimit);
    for (let index = 0; index < bound; index += 1) {
      const classification = await classifyCandidate(candidates[index], { cache: true });
      if (classification.status === 'ok') return candidates[index].createdAt;
    }
    return null;
  }

  return Object.freeze({
    directory,
    list,
    commit,
    classifyVersion,
    readEnvelope,
    exportVersion,
    latestCreatedAt,
  });
}
