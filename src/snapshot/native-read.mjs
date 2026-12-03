import { spawn } from 'node:child_process';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BINARY = join(dirname(fileURLToPath(import.meta.url)), 'native', 'anchor-read');
const MAX_REQUEST_BYTES = 65536;
const MAX_STDERR_BYTES = 4096;
const TIMEOUT_MS = 10_000;
const MAX_FIELDS = 9225;
const ID_PATTERN = /^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/;
const REASONS = new Set([
  'approved-directory-unavailable',
  'approved-directory-changed',
  'approved-object-mismatch',
  'not-regular-file',
  'hardlink-unverified',
  'private-profile',
  'file-too-large',
  'total-too-large',
  'work-limit',
  'name-bytes-limit',
  'read-failed',
]);

function validComponent(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255
    && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function encodeRequest({ anchor, anchorIdentity, directories, leaf, maxFileBytes, totalBytes, denyIdentities }) {
  if (typeof anchor !== 'string' || !isAbsolute(anchor) || anchor.includes('\0')) return undefined;
  if (!validId(anchorIdentity) || !Array.isArray(directories) || directories.length > 4096) return undefined;
  if (leaf === null || typeof leaf !== 'object' || !validComponent(leaf.name) || !validId(leaf.identity)) {
    return undefined;
  }
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0 || maxFileBytes > Number.MAX_SAFE_INTEGER) return undefined;
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > Number.MAX_SAFE_INTEGER) return undefined;
  if (!Array.isArray(denyIdentities) || denyIdentities.length > 1024
    || !denyIdentities.every(validId)) return undefined;

  const fields = ['read-mtime', anchor, anchorIdentity, String(directories.length)];
  for (const directory of directories) {
    if (directory === null || typeof directory !== 'object'
      || !validComponent(directory.name) || !validId(directory.identity)) return undefined;
    fields.push(directory.name, directory.identity);
  }
  fields.push(
    leaf.name,
    leaf.identity,
    String(maxFileBytes),
    String(totalBytes),
    String(denyIdentities.length),
    ...denyIdentities,
  );
  if (fields.length > MAX_FIELDS) return undefined;
  const request = Buffer.from(`${fields.join('\0')}\0`, 'utf8');
  return request.length <= MAX_REQUEST_BYTES ? request : undefined;
}

function parseOutcome(code, stdout, stderr, maxFileBytes, totalBytes) {
  if (code !== 0) {
    const match = /^\s*ERR reason=([a-z-]+)\s*$/.exec(stderr);
    if (match === null || !REASONS.has(match[1])) return { reason: 'anchored-read-unavailable' };
    return { reason: match[1] };
  }
  const match = /^\s*OK mode=([0-7]{1,4}) size=([0-9]+)(?: mtime_sec=(-?[0-9]+) mtime_nsec=([0-9]{1,9}))?\s*$/.exec(stderr);
  if (match === null) return { reason: 'read-failed' };
  const mode = Number.parseInt(match[1], 8);
  const size = Number(match[2]);
  if (!Number.isSafeInteger(size) || size !== stdout.length
    || size > maxFileBytes || size > totalBytes) return { reason: 'read-failed' };
  const mtimeMs = Number(match[3]) * 1000 + Math.floor(Number(match[4]) / 1000000);
  return {
    bytes: stdout, mode, size,
    ...(Number.isSafeInteger(mtimeMs) && mtimeMs > 0 ? { mtimeMs } : {}),
  };
}


function encodeListRequest({ anchor, anchorIdentity, directories, maxEntries, maxBytes }) {
  if (typeof anchor !== 'string' || !isAbsolute(anchor) || anchor.includes('\0')) return undefined;
  if (!validId(anchorIdentity) || !Array.isArray(directories) || directories.length > 4096) return undefined;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) return undefined;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_REQUEST_BYTES) return undefined;
  const fields = ['list', anchor, anchorIdentity, String(directories.length)];
  for (const directory of directories) {
    if (directory === null || typeof directory !== 'object'
      || !validComponent(directory.name) || !validId(directory.identity)) return undefined;
    fields.push(directory.name, directory.identity);
  }
  fields.push(String(maxEntries), String(maxBytes));
  if (fields.length > MAX_FIELDS) return undefined;
  const request = Buffer.from(`${fields.join('\0')}\0`, 'utf8');
  return request.length <= MAX_REQUEST_BYTES ? request : undefined;
}

function parseListOutcome(code, stdout, stderr, maxBytes) {
  if (code !== 0) {
    const counted = /^\s*ERR reason=name-bytes-limit entries=([0-9]+) bytes=([0-9]+)\s*$/.exec(stderr);
    if (counted !== null) {
      return { reason: 'name-bytes-limit', scannedEntries: Number(counted[1]), scannedBytes: Number(counted[2]) };
    }
    const match = /^\s*ERR reason=([a-z-]+)\s*$/.exec(stderr);
    if (match === null || !REASONS.has(match[1])) return { reason: 'anchored-read-unavailable' };
    return { reason: match[1] };
  }
  const match = /^\s*OK entries=([0-9]+) bytes=([0-9]+)\s*$/.exec(stderr);
  if (match === null) return { reason: 'read-failed' };
  const count = Number(match[1]);
  const bytes = Number(match[2]);
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(bytes)
    || bytes !== stdout.length || bytes > maxBytes) return { reason: 'read-failed' };
  const names = stdout.toString('utf8').split('\0');
  if (names.length > 0 && names[names.length - 1] === '') names.pop();
  if (names.length !== count) return { reason: 'read-failed' };
  return { entries: names, count, bytes };
}

/**
 * Bounded descriptor-relative directory listing. Entries are returned only
 * after the helper validates the anchor/ancestry and completes within the
 * entry/byte budgets; a failure yields no names to the caller.
 */
export function listAnchoredDirectory(options, deps = {}) {
  const request = encodeListRequest(options);
  if (request === undefined) return Promise.resolve({ reason: 'anchored-read-unavailable' });
  const spawnImpl = typeof deps.spawn === 'function' ? deps.spawn : spawn;
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawnImpl(BINARY, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      finish({ reason: 'anchored-read-unavailable' });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ reason: 'anchored-read-unavailable' });
    }, TIMEOUT_MS);
    let stdout = Buffer.alloc(0);
    let stderr = '';
    let overflow = false;
    child.stdout.on('data', (chunk) => {
      if (overflow) return;
      stdout = Buffer.concat([stdout, Buffer.from(chunk)]);
      if (stdout.length > options.maxBytes) {
        overflow = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length >= MAX_STDERR_BYTES) return;
      stderr += Buffer.from(chunk).toString('utf8').slice(0, MAX_STDERR_BYTES - stderr.length);
    });
    child.on('error', () => finish({ reason: 'anchored-read-unavailable' }));
    child.on('close', (code) => {
      if (overflow) {
        finish({ reason: 'work-limit' });
        return;
      }
      finish(parseListOutcome(code, stdout, stderr, options.maxBytes));
    });
    child.stdin.on('error', () => finish({ reason: 'anchored-read-unavailable' }));
    try {
      child.stdin.end(request);
    } catch {
      finish({ reason: 'anchored-read-unavailable' });
    }
  });
}

/**
 * Descriptor-relative read through the committed macOS helper: the anchor and
 * every directory identity are re-verified by the kernel, the leaf is opened
 * relative to the held parent descriptor with O_NOFOLLOW|O_NONBLOCK, and the
 * bounded bytes are returned only after the helper's regular/identity/size
 * checks. Request data travels on stdin so no path is exposed on argv.
 */
export function readAnchoredFile(options, deps = {}) {
  const request = encodeRequest(options);
  if (request === undefined) return Promise.resolve({ reason: 'anchored-read-unavailable' });
  const spawnImpl = typeof deps.spawn === 'function' ? deps.spawn : spawn;
  const maxOutput = Math.min(options.maxFileBytes, options.totalBytes);
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawnImpl(BINARY, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      finish({ reason: 'anchored-read-unavailable' });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ reason: 'anchored-read-unavailable' });
    }, TIMEOUT_MS);
    let stdout = Buffer.alloc(0);
    let stderr = '';
    let overflow = false;
    child.stdout.on('data', (chunk) => {
      if (overflow) return;
      stdout = Buffer.concat([stdout, Buffer.from(chunk)]);
      if (stdout.length > maxOutput) {
        overflow = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length >= MAX_STDERR_BYTES) return;
      stderr += Buffer.from(chunk).toString('utf8').slice(0, MAX_STDERR_BYTES - stderr.length);
    });
    child.on('error', () => finish({ reason: 'anchored-read-unavailable' }));
    child.on('close', (code) => {
      if (overflow) {
        finish({ reason: 'read-failed' });
        return;
      }
      finish(parseOutcome(code, stdout, stderr, options.maxFileBytes, options.totalBytes));
    });
    child.stdin.on('error', () => finish({ reason: 'anchored-read-unavailable' }));
    try {
      child.stdin.end(request);
    } catch {
      finish({ reason: 'anchored-read-unavailable' });
    }
  });
}
