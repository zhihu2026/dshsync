import { createHash } from 'node:crypto';
import { lstat, opendir, readFile, readlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { SnapshotError } from './canonical.mjs';

export const PACKAGE_TREE_ALGORITHM = 'dshsync-package-tree@1';

function modeLabel(mode) {
  return (mode & 0o111) === 0 ? '644' : '755';
}

function encodeRecord(hash, kind, relativePath, payload) {
  const pathBytes = Buffer.from(relativePath, 'utf8');
  const payloadBytes = Buffer.from(payload);
  hash.update(`${kind}${pathBytes.length}:`);
  hash.update(pathBytes);
  hash.update(`:${payloadBytes.length}:`);
  hash.update(payloadBytes);
  hash.update('\n');
}

/**
 * Versioned, length-framed package-tree fingerprint. File bytes cannot forge
 * record boundaries, symlinks are included by target text, and the algorithm
 * name is part of the hash so old ambiguous digests are never reused.
 */
export async function stagedPackageFingerprint(root) {
  if (typeof root !== 'string' || root.length === 0) {
    throw new SnapshotError('INVALID_PACKAGE', 'package root is required');
  }
  const realRoot = await realpath(root);
  const hash = createHash('sha256');
  hash.update(`${PACKAGE_TREE_ALGORITHM}\n`);

  const walk = async (directory, prefix) => {
    const dir = await opendir(directory);
    const entries = [];
    try {
      for await (const entry of dir) entries.push(entry);
    } finally {
      try {
        await dir.close();
      } catch (error) {
        if (error?.code !== 'ERR_DIR_CLOSED') throw error;
      }
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const absolutePath = join(directory, entry.name);
      const relativePath = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink()) {
        encodeRecord(hash, 'L', relativePath, Buffer.from(await readlink(absolutePath), 'utf8'));
      } else if (info.isDirectory()) {
        await walk(absolutePath, relativePath);
      } else if (info.isFile()) {
        const bytes = await readFile(absolutePath);
        encodeRecord(hash, 'F', relativePath, Buffer.concat([
          Buffer.from(`${modeLabel(info.mode)}:${bytes.length}:`, 'utf8'),
          bytes,
        ]));
      } else {
        throw new SnapshotError('INVALID_PACKAGE', `unsupported package entry: ${relativePath}`);
      }
    }
  };

  await walk(realRoot, '');
  return `sha256:${hash.digest('hex')}`;
}
