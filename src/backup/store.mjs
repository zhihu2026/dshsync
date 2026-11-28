import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { publishFileExclusive, syncDirectory } from './atomic.mjs';
import { BackupError } from './errors.mjs';
import {
  digestPrefix,
  formatVersionTimestamp,
  parseVersionId,
  sha256Hex,
  versionFileName,
} from './versions.mjs';

const SEAL_MAGIC = Buffer.from('DSHSEAL1', 'ascii');
const MAX_SEQUENCE_ATTEMPTS = 256;

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function readsSealMagic(path) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(SEAL_MAGIC.length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead === buffer.length && buffer.equals(SEAL_MAGIC);
  } finally {
    await handle.close();
  }
}

function fileDigestPrefix(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').slice(0, 8)));
  });
}

function validBytes(bytes) {
  return Buffer.isBuffer(bytes) || bytes instanceof Uint8Array;
}

/**
 * Device-local archive directory. Versions are positively identified by their
 * exact file name, regular-file kind and the DSHSEAL1 envelope magic; anything
 * else in the folder is left alone.
 */
export function createBackupArchiveStore({ directory }) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new BackupError('INVALID_DIRECTORY', 'backup directory is required');
  }

  async function list() {
    const dirents = await readdir(directory, { withFileTypes: true });
    const entries = [];
    for (const dirent of dirents) {
      const parsed = parseVersionId(dirent.name);
      if (parsed === null) continue;
      if (dirent.isSymbolicLink() || !dirent.isFile()) continue;
      const path = join(directory, dirent.name);
      const info = await lstatOrNull(path);
      if (info === null || !info.isFile()) continue;
      let status = 'corrupt';
      try {
        status = (await readsSealMagic(path)) ? 'ok' : 'corrupt';
      } catch {
        status = 'corrupt';
      }
      entries.push({
        id: dirent.name,
        path,
        createdAt: parsed.createdAt,
        createdAtIso: parsed.createdAtIso,
        sequence: parsed.sequence,
        digest8: parsed.digest8,
        sizeBytes: info.size,
        status,
      });
    }
    entries.sort((left, right) => (
      right.createdAt - left.createdAt || right.sequence - left.sequence
    ));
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

  async function write(bytes, { createdAt } = {}) {
    if (!validBytes(bytes)) {
      throw new BackupError('INVALID_ARCHIVE', 'backup archive bytes must be a Buffer or Uint8Array');
    }
    const body = Buffer.from(bytes);
    if (body.length < SEAL_MAGIC.length || !body.subarray(0, SEAL_MAGIC.length).equals(SEAL_MAGIC)) {
      throw new BackupError('INVALID_ARCHIVE', 'backup archive must be a DSHSEAL1 sealed envelope');
    }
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
        await publishFileExclusive(path, body, { mode: 0o600 });
        return {
          id,
          path,
          createdAtIso: createdAt.toISOString(),
          sequence,
          digest8,
          envelopeSha256: digest,
          sizeBytes: body.length,
        };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        sequence += 1;
      }
    }
    throw new BackupError('BACKUP_NAME_EXHAUSTED', 'could not find a free backup version name');
  }

  async function readEnvelope(id) {
    const parsed = parseVersionId(id);
    if (parsed === null) {
      throw new BackupError('INVALID_VERSION_ID', 'backup version id is not recognized', { id });
    }
    const path = join(directory, id);
    const info = await lstatOrNull(path);
    if (info === null || !info.isFile()) {
      throw new BackupError('UNKNOWN_VERSION', 'backup version does not exist', { id });
    }
    if (info.isSymbolicLink()) {
      throw new BackupError('UNKNOWN_VERSION', 'backup version must be a regular file', { id });
    }
    const bytes = await readFile(path);
    if (bytes.length < SEAL_MAGIC.length || !bytes.subarray(0, SEAL_MAGIC.length).equals(SEAL_MAGIC)) {
      throw new BackupError('CORRUPT_ARCHIVE', 'backup version is not a sealed DSHSEAL1 archive', { id });
    }
    return {
      ...parsed,
      path,
      bytes,
      envelopeSha256: sha256Hex(bytes),
      sizeBytes: bytes.length,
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

  async function prune(retain) {
    if (!Number.isSafeInteger(retain) || retain < 1) {
      throw new BackupError('INVALID_RETENTION', 'backup retention must be a positive integer');
    }
    const entries = await list();
    const identified = [];
    for (const entry of entries) {
      if (entry.status !== 'ok') continue;
      let actualDigest;
      try {
        actualDigest = await fileDigestPrefix(entry.path);
      } catch {
        continue;
      }
      if (actualDigest !== entry.digest8) continue;
      identified.push(entry);
    }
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
    if (pruned.length > 0) await syncDirectory(directory);
    return { pruned, retained: kept.length, failures };
  }

  async function latestCreatedAt() {
    const entries = await list();
    const valid = entries.find((entry) => entry.status === 'ok');
    return valid === undefined ? null : valid.createdAt;
  }

  return Object.freeze({
    directory,
    list,
    write,
    readEnvelope,
    exportVersion,
    prune,
    latestCreatedAt,
  });
}
