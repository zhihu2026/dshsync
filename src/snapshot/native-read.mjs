import { spawn } from 'node:child_process';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BINARY = join(dirname(fileURLToPath(import.meta.url)), 'native', 'anchor-read');
const MAX_REQUEST_BYTES = 65536;
const MAX_STDERR_BYTES = 4096;
const TIMEOUT_MS = 10_000;
const ID_PATTERN = /^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/;
const REASONS = new Set([
  'approved-directory-unavailable',
  'approved-directory-changed',
  'approved-object-mismatch',
  'not-regular-file',
  'hardlink-unverified',
  'private-profile',
  'file-too-large',
  'read-failed',
]);

function validComponent(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255
    && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function encodeRequest({ anchor, anchorIdentity, directories, leaf, maxBytes, denyIdentities }) {
  if (typeof anchor !== 'string' || !isAbsolute(anchor) || anchor.includes('\0')) return undefined;
  if (!validId(anchorIdentity) || !Array.isArray(directories) || directories.length > 4096) return undefined;
  if (leaf === null || typeof leaf !== 'object' || !validComponent(leaf.name) || !validId(leaf.identity)) {
    return undefined;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return undefined;
  if (!Array.isArray(denyIdentities) || denyIdentities.length > 1024
    || !denyIdentities.every(validId)) return undefined;

  const fields = [anchor, anchorIdentity, String(directories.length)];
  for (const directory of directories) {
    if (directory === null || typeof directory !== 'object'
      || !validComponent(directory.name) || !validId(directory.identity)) return undefined;
    fields.push(directory.name, directory.identity);
  }
  fields.push(leaf.name, leaf.identity, String(maxBytes), String(denyIdentities.length), ...denyIdentities);
  const request = Buffer.from(`${fields.join('\0')}\0`, 'utf8');
  return request.length <= MAX_REQUEST_BYTES ? request : undefined;
}

function parseOutcome(code, stdout, stderr, maxBytes) {
  if (code !== 0) {
    const match = /^\s*ERR reason=([a-z-]+)\s*$/.exec(stderr);
    if (match === null || !REASONS.has(match[1])) return { reason: 'anchored-read-unavailable' };
    return { reason: match[1] };
  }
  const match = /^\s*OK mode=([0-7]{1,4}) size=([0-9]+)\s*$/.exec(stderr);
  if (match === null) return { reason: 'read-failed' };
  const mode = Number.parseInt(match[1], 8);
  const size = Number(match[2]);
  if (!Number.isSafeInteger(size) || size !== stdout.length || size > maxBytes) return { reason: 'read-failed' };
  return { bytes: stdout, mode, size };
}

/**
 * Descriptor-relative read through the committed macOS helper: the anchor and
 * every directory identity are re-verified by the kernel, the leaf is opened
 * relative to the held parent descriptor with O_NOFOLLOW|O_NONBLOCK, and the
 * bounded bytes are returned only after the helper's regular/identity/size
 * checks. Request data travels on stdin so no path is exposed on argv.
 */
export function readAnchoredFile(options) {
  const request = encodeRequest(options);
  if (request === undefined) return Promise.resolve({ reason: 'anchored-read-unavailable' });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(BINARY, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      finish({ reason: 'anchored-read-unavailable' });
      return;
    }
    const timer = setTimeout(() => {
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
        finish({ reason: 'read-failed' });
        return;
      }
      finish(parseOutcome(code, stdout, stderr, options.maxBytes));
    });
    child.stdin.on('error', () => finish({ reason: 'anchored-read-unavailable' }));
    child.stdin.end(request);
  });
}
