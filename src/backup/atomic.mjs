import { randomBytes } from 'node:crypto';
import { link, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Positive durability evidence: the caller may prune only when this is true. */
export async function confirmDurability(directory, impl = syncDirectory) {
  try {
    await impl(directory);
    return { durable: true, reason: null };
  } catch (error) {
    return { durable: false, reason: error?.code ?? 'SYNC_FAILED' };
  }
}

async function writeTemp(directory, name, bytes, mode) {
  const tempPath = join(directory, `.${name}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(tempPath, 'wx', mode);
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Best-effort close before removing the failed temporary file.
      }
    }
    await unlink(tempPath).catch(() => {});
    throw error;
  }
  await handle.close();
  return tempPath;
}

/**
 * Publish a file without ever overwriting an existing directory entry: the
 * body is written and fsynced under a temporary name, then hard-linked into
 * place. Returns the directory-fsync durability evidence; EEXIST is surfaced
 * to the caller so it can pick another name.
 */
export async function publishFileExclusive(finalPath, bytes, options = {}) {
  const directory = dirname(finalPath);
  const mode = options.mode ?? 0o600;
  const tempPath = await writeTemp(directory, basename(finalPath), bytes, mode);
  try {
    await link(tempPath, finalPath);
  } finally {
    await unlink(tempPath).catch(() => {});
  }
  return confirmDurability(directory, options.syncDirectory);
}

/** Atomically replace a small state file (temp + rename + directory fsync). */
export async function replaceFileDurable(finalPath, bytes, options = {}) {
  const directory = dirname(finalPath);
  const mode = options.mode ?? 0o600;
  const impl = options.syncDirectory ?? syncDirectory;
  const tempPath = await writeTemp(directory, basename(finalPath), bytes, mode);
  try {
    await rename(tempPath, finalPath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
  await impl(directory);
}
