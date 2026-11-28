import { createHash, randomBytes } from 'node:crypto';
import { lstat, open, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { publishFileExclusive, syncDirectory } from './atomic.mjs';
import { classifyBackupArchive, MAX_BACKUP_ARCHIVE_BYTES } from './classify.mjs';
import { BackupError } from './errors.mjs';
import { digestPrefix, formatVersionTimestamp, parseVersionId, sha256Hex, versionFileName } from './versions.mjs';

const LOCK_NAME = '.dshsync-backup.lock';
const CLASSIFICATION_LIMIT = 200;
const STALE_LOCK_MS = 120000;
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
 * Device-local archive directory. Every own-named file is classified once
 * through the shared bounded authenticated check before list/read/export/
 * cadence/retention decisions. Publications and retention are serialized by a
 * same-directory lock; retention additionally requires confirmed directory
 * fsync durability.
 */
export function createBackupArchiveStore({
  directory,
  classify = classifyBackupArchive,
  lockWaitMs = DEFAULT_LOCK_WAIT_MS,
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

  const lockPath = join(directory, LOCK_NAME);

  async function acquireCoordinator() {
    const token = randomBytes(16).toString('hex');
    const deadline = Date.now() + lockWaitMs;
    let recovered = false;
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
          recovered,
          async release() {
            try {
              const text = await readFile(lockPath, 'utf8');
              if (text.trim() === token) await unlink(lockPath);
            } catch {
              // A missing or replaced lock cannot be removed safely; a later
              // stale-lock pass will recover it.
            }
          },
        };
      } catch (error) {
        if (handle !== undefined) await handle.close().catch(() => {});
        if (error?.code !== 'EEXIST') throw error;
        const info = await lstatOrNull(lockPath);
        if (info !== null && Date.now() - info.mtimeMs > STALE_LOCK_MS) {
          await unlink(lockPath).catch(() => {});
          recovered = true;
          continue;
        }
        if (Date.now() >= deadline) return null;
        await delay(LOCK_POLL_MS);
      }
    }
  }

  async function list() {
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
      });
    }
    candidates.sort((left, right) => (
      right.createdAt - left.createdAt || right.sequence - left.sequence
    ));

    const entries = [];
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (index >= CLASSIFICATION_LIMIT) {
        entries.push({ ...candidate, status: 'unclassified', reason: 'classification-limit' });
        continue;
      }
      if (candidate.sizeBytes > MAX_BACKUP_ARCHIVE_BYTES) {
        entries.push({ ...candidate, status: 'corrupt', reason: 'archive-too-large' });
        continue;
      }
      let bytes;
      try {
        bytes = await readFile(candidate.path);
      } catch {
        entries.push({ ...candidate, status: 'corrupt', reason: 'unreadable' });
        continue;
      }
      const classification = await classify({ bytes, name: candidate.id });
      entries.push({
        ...candidate,
        sizeBytes: bytes.length,
        status: classification.status,
        reason: classification.reason,
        ...classification.dshVersion === undefined ? {} : { dshVersion: classification.dshVersion },
      });
    }
    return entries;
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
    const digest8 = digestPrefix(body);
    const digest = sha256Hex(body);
    let sequence = await nextSequence(createdAt);
    for (let attempt = 0; attempt < MAX_SEQUENCE_ATTEMPTS; attempt += 1) {
      const id = versionFileName({ createdAt, sequence, digest8 });
      const path = join(directory, id);
      try {
        const durability = await publishFileExclusive(path, body, {
          mode: 0o600,
          syncDirectory: syncImpl,
        });
        return {
          id,
          path,
          createdAtIso: createdAt.toISOString(),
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

  async function pruneOwned(retain) {
    if (!Number.isSafeInteger(retain) || retain < 1) {
      throw new BackupError('INVALID_RETENTION', 'backup retention must be a positive integer');
    }
    const entries = await list();
    if (entries.some((entry) => entry.status === 'unclassified')) {
      return { pruned: [], retained: 0, failures: [], skipped: 'classification-limit' };
    }
    const identified = entries.filter((entry) => entry.status === 'ok');
    const kept = identified.slice(0, retain);
    const removed = identified.slice(retain);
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
      try {
        await syncImpl(directory);
      } catch {
        // The commit is already durable; a failed deletion fsync is reported
        // as a bounded failure instead of rolling back the new version.
      }
    }
    return { pruned, retained: kept.length, failures, skipped: null };
  }

  async function commit(bytes, { createdAt, retain }) {
    const guard = await acquireCoordinator();
    if (guard === null) {
      throw new BackupError('BACKUP_BUSY', 'another backup writer holds the folder coordinator');
    }
    try {
      const record = await publish(bytes, { createdAt });
      let prune = { pruned: [], retained: 0, failures: [] };
      let skipped = null;
      if (!record.durability.durable) {
        skipped = 'durability-unconfirmed';
      } else if (guard.recovered) {
        skipped = 'coordinator-recovered';
      } else {
        prune = await pruneOwned(retain);
        skipped = prune.skipped;
      }
      return { record, durability: record.durability, prune, skipped };
    } finally {
      await guard.release();
    }
  }

  async function readEnvelope(id) {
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
    if (classification.status !== 'ok') {
      throw classificationFailure(classification.status, {
        id,
        reason: classification.reason,
        ...classification.dshVersion === undefined ? {} : { actualDshVersion: classification.dshVersion },
      });
    }
    return {
      ...parsed,
      path,
      bytes,
      sizeBytes: bytes.length,
      envelopeSha256: classification.envelopeSha256,
      snapshot: classification.snapshot,
      entries: classification.entries,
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
    const entries = await list();
    const valid = entries.find((entry) => entry.status === 'ok');
    return valid === undefined ? null : valid.createdAt;
  }

  return Object.freeze({
    directory,
    list,
    commit,
    readEnvelope,
    exportVersion,
    latestCreatedAt,
  });
}
