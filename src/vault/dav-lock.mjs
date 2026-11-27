import { createHash, randomUUID } from 'node:crypto';

const AMBIGUOUS_STATUSES = new Set([408, 429, 500, 502, 503, 504, 522, 524]);
const DEFAULT_LOCK_TIMEOUT_SECONDS = 120;
const MAX_LOCK_TIMEOUT_SECONDS = 3600;
const DEFAULT_REFRESH_LEAD_MS = 30_000;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9._:/-]{1,512}$/;
const PROBE_PREFIX_DEFAULT = '/_probe/';
const PROBE_A = Buffer.from('probe-l1');
const PROBE_B = Buffer.from('probe-l2');
const PROBE_C = Buffer.from('probe-l3');
const PROBE_D = Buffer.from('probe-l4');
const PROBE_E = Buffer.from('probe-l5');
const PROBE_DUPLICATE = Buffer.from('probe-l9');

export class DavLockError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DavLockError';
    this.code = code;
    Object.assign(this, details);
  }
}

const LOCK_STATE = new WeakMap();

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isAmbiguousStatus(status) {
  return AMBIGUOUS_STATUSES.has(status);
}

function isSuccess(status) {
  return status >= 200 && status < 300;
}

function headerValue(response, name) {
  const headers = response?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const direct = headers[name] ?? headers[name.toLowerCase()];
  return typeof direct === 'string' ? direct : direct?.[0] ?? null;
}

function normalizeTimeout(value) {
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_LOCK_TIMEOUT_SECONDS) {
    throw new DavLockError(
      'INVALID_TIMEOUT',
      `lock timeout must be an integer between 1 and ${MAX_LOCK_TIMEOUT_SECONDS} seconds`,
    );
  }
  return timeout;
}

function validatePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || /[\s<>]/.test(path)) {
    throw new DavLockError('INVALID_PATH', 'lock path must be a DAV path without spaces, <> or control data');
  }
  return path;
}

function tokenText(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    throw new DavLockError('INVALID_TOKEN', 'lock token is not a valid opaque token');
  }
  return `<${token}>`;
}

function parseLockTokenValue(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*<([^<>]+)>\s*$/.exec(value);
  if (!match || !TOKEN_PATTERN.test(match[1])) return null;
  return match[1];
}

function decodeXml(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_match, decimal) => {
      try {
        return String.fromCodePoint(Number(decimal));
      } catch {
        return '';
      }
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function blockValue(xml, name) {
  const match = new RegExp(
    `<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`,
    'i',
  ).exec(xml);
  return match ? match[1] : null;
}

function hrefValue(block) {
  if (typeof block !== 'string') return null;
  const match = /<(?:[\w.-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?href>/i.exec(block);
  return match ? decodeXml(match[1].trim()) : null;
}

function parseLockDiscovery(xml) {
  if (typeof xml !== 'string' || xml.length === 0) return [];
  const discovery = blockValue(xml, 'lockdiscovery');
  if (discovery === null) return [];
  const locks = [];
  for (const entry of discovery.matchAll(
    /<(?:[\w.-]+:)?activelock\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?activelock>/gi,
  )) {
    const body = entry[1];
    const token = hrefValue(blockValue(body, 'locktoken'));
    const root = hrefValue(blockValue(body, 'lockroot'));
    const scopeBlock = blockValue(body, 'lockscope');
    const scope = scopeBlock === null
      ? null
      : (/<(?:[\w.-]+:)?exclusive\b/i.test(scopeBlock) ? 'exclusive' : 'shared');
    const depthBlock = blockValue(body, 'depth');
    const timeoutBlock = blockValue(body, 'timeout');
    locks.push({
      token: token === null ? null : parseLockTokenValue(`<${token}>`),
      root,
      scope,
      depth: depthBlock === null ? null : decodeXml(depthBlock.trim()),
      timeout: timeoutBlock === null ? null : decodeXml(timeoutBlock.trim()),
    });
  }
  if (locks.length > 0) return locks;
  for (const match of xml.matchAll(
    /<(?:[\w.-]+:)?locktoken\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?locktoken>/gi,
  )) {
    const href = hrefValue(match[1]);
    if (href !== null) {
      locks.push({ token: parseLockTokenValue(`<${href}>`), root: null, scope: null, depth: null, timeout: null });
    }
  }
  return locks;
}

function canonicalUrlPath(pathname) {
  return pathname.split('/').map((segment) => {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return segment;
    }
    return encodeURIComponent(decoded);
  }).join('/');
}

function canonicalResourceUrl(value, base) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value, base ?? 'http://dav.invalid');
    return {
      origin: url.origin.toLowerCase(),
      path: canonicalUrlPath(url.pathname).replace(/\/$/, '') || '/',
    };
  } catch {
    return null;
  }
}

function sameResourceUrl(left, right) {
  const a = canonicalResourceUrl(left, right);
  const b = canonicalResourceUrl(right, right);
  return a !== null && b !== null && a.origin === b.origin && a.path === b.path;
}

function parseTimeoutValue(value) {
  if (typeof value !== 'string') return null;
  const match = /^Second-(\d{1,4})$/.exec(value.trim());
  if (match === null) return null;
  return Number(match[1]);
}

function lockBody(owner) {
  return Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:lockinfo xmlns:D="DAV:">'
    + '<D:lockscope><D:exclusive/></D:lockscope>'
    + '<D:locktype><D:write/></D:locktype>'
    + `<D:owner><D:href>${escapeXml(owner)}</D:href></D:owner>`
    + '</D:lockinfo>',
    'utf8',
  );
}

function lockFromResponse(path, response, options) {
  const requestUrl = options.requestUrl ?? null;
  const headerToken = parseLockTokenValue(headerValue(response, 'lock-token'));
  const xml = Buffer.isBuffer(response.bytes) ? response.bytes.toString('utf8') : '';
  const locks = parseLockDiscovery(xml);
  const bodyTokens = [...new Set(locks.map((lock) => lock.token).filter((token) => token !== null))];

  if (headerToken !== null && bodyTokens.some((token) => token !== headerToken)) {
    return { status: 'ambiguous', reason: 'lock-token-disagreement' };
  }
  if (bodyTokens.length > 1) {
    return { status: 'ambiguous', reason: 'multiple-lock-tokens' };
  }
  const token = headerToken ?? bodyTokens[0] ?? null;
  if (token === null) {
    return { status: 'unknown', reason: 'missing-lock-token' };
  }
  if (options.expectedToken !== undefined && token !== options.expectedToken) {
    return { status: 'unknown', reason: 'lock-token-mismatch' };
  }

  if (locks.length !== 1) {
    return { status: 'ambiguous', reason: 'multiple-lock-proofs' };
  }
  const detail = locks[0];
  if (detail.token === null || detail.token !== token) {
    return { status: 'unknown', reason: 'missing-lock-metadata' };
  }
  if (detail.scope !== 'exclusive') {
    return { status: 'ambiguous', reason: 'missing-or-inclusive-lockscope' };
  }
  if (detail.root !== null) {
    if (requestUrl === null || !sameResourceUrl(detail.root, requestUrl)) {
      return { status: 'ambiguous', reason: 'lock-root-mismatch' };
    }
  } else if (headerToken === null && options.expectedToken === undefined) {
    return { status: 'unknown', reason: 'missing-lockroot' };
  }

  const serverTimeout = parseTimeoutValue(detail.timeout);
  if (serverTimeout === null) {
    return { status: 'ambiguous', reason: 'non-finite-lock-lease' };
  }
  if (serverTimeout < 1 || serverTimeout > MAX_LOCK_TIMEOUT_SECONDS) {
    return { status: 'ambiguous', reason: 'invalid-lock-lease' };
  }
  const requested = options.requestedTimeoutSeconds ?? serverTimeout;
  const granted = Math.min(serverTimeout, requested);
  return {
    status: 'held',
    token,
    timeoutSeconds: granted,
    serverTimeoutSeconds: serverTimeout,
    depth: detail.depth ?? null,
    lockNullCreated: response.status === 201,
  };
}

function makeLock(dav, path, token, detail, options) {
  const now = options.now;
  const startedAt = options.startedAt ?? now();
  let expiresAt = startedAt + detail.timeoutSeconds * 1000;
  const lock = {
    path,
    scope: 'exclusive',
    depth: detail.depth ?? '0',
    timeoutSeconds: detail.timeoutSeconds,
    lockNullCreated: detail.lockNullCreated === true,
    get expiresAt() {
      return expiresAt;
    },
    get remainingMs() {
      return expiresAt - now();
    },
    get closed() {
      return LOCK_STATE.get(lock)?.closed === true;
    },
    refresh(refreshOptions = {}) {
      return refreshLock(lock, refreshOptions);
    },
    release() {
      return releaseLock(lock);
    },
    setExpiry(value) {
      expiresAt = value;
    },
  };
  LOCK_STATE.set(lock, { token, dav, closed: false, now, requestUrl: options.requestUrl ?? null });
  return lock;
}

export async function acquireExclusiveLock(dav, path, options = {}) {
  const target = validatePath(path);
  const timeoutSeconds = normalizeTimeout(options.timeoutSeconds ?? DEFAULT_LOCK_TIMEOUT_SECONDS);
  const now = options.now ?? Date.now;
  const owner = options.owner ?? 'dshsync-vault-lock';
  const body = lockBody(owner);
  const startedAt = now();
  const requestUrl = options.requestUrl
    ?? (typeof dav.urlFor === 'function' ? dav.urlFor(target) : null)
    ?? (typeof dav.origin === 'string' ? `${dav.origin}${target}` : null);

  let response;
  try {
    response = await dav.request('LOCK', target, {
      headers: {
        Depth: '0',
        Timeout: `Second-${timeoutSeconds}`,
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body,
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    if (error instanceof DavLockError) throw error;
    return { status: 'unknown', reason: 'lock-transport', cause: error?.code ?? 'network' };
  }

  const status = response.status;
  if (status === 200 || status === 201) {
    const parsed = lockFromResponse(target, response, {
      requestUrl,
      requestedTimeoutSeconds: timeoutSeconds,
    });
    if (parsed.status !== 'held') return parsed;
    const lock = makeLock(dav, target, parsed.token, parsed, { now, startedAt, requestUrl });
    if (lock.remainingMs <= 0) {
      await releaseLock(lock);
      return { status: 'unknown', reason: 'lease-exhausted-before-use' };
    }
    return { status: 'held', lock };
  }
  if (status === 423) return { status: 'locked', httpStatus: status };
  if (status === 412) return { status: 'precondition-failed', httpStatus: status };
  if (status === 405 || status === 501) return { status: 'unsupported', httpStatus: status };
  if (status === 401 || status === 403) return { status: 'denied', httpStatus: status };
  if (AMBIGUOUS_STATUSES.has(status)) {
    return { status: 'unknown', reason: 'lock-outcome-unknown', httpStatus: status };
  }
  return { status: 'failed', httpStatus: status };
}

export async function refreshLock(lock, options = {}) {
  const state = LOCK_STATE.get(lock);
  if (!state || state.closed) return { status: 'lost', reason: 'closed' };
  const timeoutSeconds = normalizeTimeout(options.timeoutSeconds ?? lock.timeoutSeconds ?? DEFAULT_LOCK_TIMEOUT_SECONDS);
  const startedAt = state.now();
  let response;
  try {
    response = await state.dav.request('LOCK', lock.path, {
      headers: {
        If: `(${tokenText(state.token)})`,
        Depth: '0',
        Timeout: `Second-${timeoutSeconds}`,
      },
      timeoutMs: options.timeoutMs,
    });
  } catch {
    return { status: 'unknown', reason: 'refresh-transport' };
  }
  if (isSuccess(response.status)) {
    const parsed = lockFromResponse(lock.path, response, {
      requestUrl: state.requestUrl,
      requestedTimeoutSeconds: timeoutSeconds,
      expectedToken: state.token,
    });
    if (parsed.status !== 'held') {
      return { status: 'unknown', reason: parsed.reason ?? 'refresh-metadata-untrusted' };
    }
    const expiresAt = startedAt + parsed.timeoutSeconds * 1000;
    if (expiresAt <= state.now()) {
      state.closed = true;
      return { status: 'lost', reason: 'refresh-lease-exhausted' };
    }
    lock.setExpiry(expiresAt);
    lock.timeoutSeconds = parsed.timeoutSeconds;
    return { status: 'refreshed', timeoutSeconds: parsed.timeoutSeconds, expiresAt };
  }
  if (response.status === 412) {
    state.closed = true;
    return { status: 'lost', reason: 'refresh-rejected', httpStatus: 412 };
  }
  if (response.status === 423) return { status: 'locked', httpStatus: 423 };
  if (response.status === 405 || response.status === 501) {
    return { status: 'unsupported', httpStatus: response.status };
  }
  if (AMBIGUOUS_STATUSES.has(response.status)) {
    return { status: 'unknown', reason: 'refresh-outcome-unknown', httpStatus: response.status };
  }
  return { status: 'failed', httpStatus: response.status };
}

export async function ensureLockFresh(lock, options = {}) {
  const state = LOCK_STATE.get(lock);
  if (!state || state.closed) return { status: 'lost', reason: 'closed' };
  const leadMs = Number.isSafeInteger(options.refreshLeadMs) && options.refreshLeadMs >= 0
    ? options.refreshLeadMs
    : DEFAULT_REFRESH_LEAD_MS;
  if (lock.remainingMs > leadMs) {
    return { status: 'held', expiresAt: lock.expiresAt };
  }
  return refreshLock(lock, options);
}

export async function releaseLock(lock) {
  const state = LOCK_STATE.get(lock);
  if (!state || state.closed) return { status: 'not-held', reason: 'closed' };
  state.closed = true;
  let response;
  try {
    response = await state.dav.request('UNLOCK', lock.path, {
      headers: { 'Lock-Token': tokenText(state.token) },
    });
  } catch {
    return { status: 'unknown', reason: 'unlock-transport' };
  }
  if (isSuccess(response.status)) return { status: 'released', httpStatus: response.status };
  if (response.status === 400 || response.status === 404 || response.status === 409) {
    return { status: 'not-held', httpStatus: response.status };
  }
  if (response.status === 423) return { status: 'locked', httpStatus: 423 };
  if (AMBIGUOUS_STATUSES.has(response.status)) {
    return { status: 'unknown', reason: 'unlock-outcome-unknown', httpStatus: response.status };
  }
  return { status: 'failed', httpStatus: response.status };
}

export function davConditionalHeader(lock, resourceUrl) {
  const state = LOCK_STATE.get(lock);
  if (!state || state.closed) {
    throw new DavLockError('LOCK_NOT_HELD', 'cannot build a conditional header for a released lock');
  }
  const value = tokenText(state.token);
  if (resourceUrl === undefined || resourceUrl === null) return `(${value})`;
  if (typeof resourceUrl !== 'string' || !/^https?:\/\/[^\s<>]+$/.test(resourceUrl)) {
    throw new DavLockError('INVALID_RESOURCE_URL', 'a tagged If header requires an absolute http(s) resource URL');
  }
  return `<${resourceUrl}> (${value})`;
}

export async function readUnderLock(dav, path, options = {}) {
  const target = validatePath(path);
  if (options.expectedDigest !== undefined
    && (typeof options.expectedDigest !== 'string' || !DIGEST_PATTERN.test(options.expectedDigest))) {
    throw new DavLockError('INVALID_DIGEST', 'expectedDigest must be a lowercase SHA-256 hex digest');
  }
  let response;
  try {
    response = await dav.request('GET', target, {});
  } catch {
    return { status: 'unknown', reason: 'read-transport' };
  }
  if (response.status === 404) return { status: 'missing' };
  if (!isSuccess(response.status)) return { status: 'failed', httpStatus: response.status };
  if (response.status !== 200) return { status: 'incomplete', httpStatus: response.status };
  const contentRange = headerValue(response, 'content-range');
  if (contentRange !== null) {
    return { status: 'incomplete', httpStatus: 200, contentRange };
  }
  if (!Buffer.isBuffer(response.bytes)) return { status: 'unknown', reason: 'read-body-unavailable' };
  const digest = sha256Hex(response.bytes);
  if (options.expectedDigest !== undefined && digest !== options.expectedDigest) {
    return { status: 'stale', digest, etag: response.etag ?? null, bytes: response.bytes };
  }
  return { status: 'read', digest, etag: response.etag ?? null, bytes: response.bytes };
}

function resourceUrlFor(dav, path, options) {
  if (typeof options.resourceUrl === 'string') return options.resourceUrl;
  if (dav && typeof dav.urlFor === 'function') return dav.urlFor(path);
  return null;
}

async function verifyAfterWrite(dav, path, expectedDigest, newDigest) {
  const after = await readUnderLock(dav, path);
  if (after.status === 'read') {
    if (after.digest === newDigest) return { outcome: 'applied', after };
    if (after.digest === expectedDigest) return { outcome: 'not-applied', after };
    return { outcome: 'superseded', after };
  }
  if (after.status === 'missing') return { outcome: 'missing', after };
  return { outcome: 'unverifiable', after };
}

export async function writeUnderLock(dav, path, bytes, options = {}) {
  const target = validatePath(path);
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new DavLockError('INVALID_BODY', 'writeUnderLock requires a Buffer or Uint8Array');
  }
  const body = Buffer.from(bytes);
  const expected = options.expectedDigest ?? null;
  if (expected !== null && (typeof expected !== 'string' || !DIGEST_PATTERN.test(expected))) {
    throw new DavLockError('INVALID_DIGEST', 'expectedDigest must be a lowercase SHA-256 hex digest');
  }
  const state = LOCK_STATE.get(options.lock);
  if (!state || state.closed) return { status: 'lock-lost', reason: 'no-lock' };

  const before = await readUnderLock(dav, target, expected === null ? {} : { expectedDigest: expected });
  if (before.status === 'missing') return { status: 'missing' };
  if (before.status === 'stale') {
    return { status: 'stale', digest: before.digest, expectedDigest: expected, etag: before.etag };
  }
  if (before.status !== 'read') return before;
  const baseline = before.digest;
  const newDigest = sha256Hex(body);
  const resourceUrl = resourceUrlFor(dav, target, options);

  const freshness = await ensureLockFresh(options.lock, options);
  if (freshness.status !== 'held' && freshness.status !== 'refreshed') {
    if (freshness.status === 'lost') return { status: 'lock-lost', reason: freshness.reason ?? 'lock-lost' };
    return {
      status: 'lock-unknown',
      reason: freshness.reason ?? 'lock-not-proven',
      httpStatus: freshness.httpStatus ?? null,
    };
  }
  const current = LOCK_STATE.get(options.lock);
  if (!current || current.closed) return { status: 'lock-lost', reason: 'no-lock' };
  if (options.lock.remainingMs <= 0) {
    return { status: 'lock-lost', reason: 'lease-exhausted-before-put' };
  }

  const headers = { 'Content-Type': 'application/octet-stream' };
  headers.If = davConditionalHeader(options.lock, resourceUrl);

  let response;
  let transportFailure = false;
  try {
    response = await dav.request('PUT', target, { headers, body, timeoutMs: options.timeoutMs });
  } catch {
    transportFailure = true;
  }

  const httpStatus = transportFailure ? null : response.status;
  const ambiguous = transportFailure || AMBIGUOUS_STATUSES.has(httpStatus);

  if (!ambiguous && isSuccess(httpStatus)) {
    const verified = await verifyAfterWrite(dav, target, baseline, newDigest);
    if (verified.outcome === 'applied') {
      return {
        status: 'applied',
        digest: newDigest,
        etag: verified.after.etag ?? null,
        recovery: 'verified',
      };
    }
    return { status: 'unknown', reason: `verification-${verified.outcome}`, httpStatus };
  }

  if (ambiguous) {
    const verified = await verifyAfterWrite(dav, target, baseline, newDigest);
    if (verified.outcome === 'applied') {
      return {
        status: 'applied',
        digest: newDigest,
        etag: verified.after.etag ?? null,
        recovery: 'verified-after-ambiguous-put',
      };
    }
    const reason = verified.outcome === 'unverifiable'
      ? 'verification-unverifiable'
      : (verified.outcome === 'missing' ? 'verification-missing' : 'ambiguous-write-unresolved');
    return {
      status: 'unknown',
      reason,
      httpStatus,
      ...(verified.after?.digest ? { digest: verified.after.digest } : {}),
    };
  }

  if (httpStatus === 412) {
    const verified = await verifyAfterWrite(dav, target, baseline, newDigest);
    if (verified.outcome === 'applied') {
      return { status: 'applied', digest: newDigest, etag: verified.after.etag ?? null, recovery: 'verified-after-rejection' };
    }
    if (verified.outcome === 'not-applied') {
      return { status: 'lock-lost', reason: 'conditional-token-rejected', httpStatus };
    }
    return { status: 'unknown', reason: `verification-${verified.outcome}`, httpStatus };
  }

  if (httpStatus === 423) {
    const verified = await verifyAfterWrite(dav, target, baseline, newDigest);
    if (verified.outcome === 'applied') {
      return { status: 'applied', digest: newDigest, etag: verified.after.etag ?? null, recovery: 'verified-after-rejection' };
    }
    if (verified.outcome === 'not-applied') {
      return { status: 'locked', reason: 'resource-locked', httpStatus };
    }
    return { status: 'unknown', reason: `verification-${verified.outcome}`, httpStatus };
  }

  const verified = await verifyAfterWrite(dav, target, baseline, newDigest);
  if (verified.outcome === 'applied') {
    return { status: 'applied', digest: newDigest, etag: verified.after.etag ?? null, recovery: 'verified-after-terminal' };
  }
  if (verified.outcome === 'not-applied') {
    return { status: 'failed', httpStatus, reason: 'put-rejected' };
  }
  return { status: 'unknown', reason: `verification-${verified.outcome}`, httpStatus };
}

export async function createIfAbsent(dav, path, bytes, options = {}) {
  const target = validatePath(path);
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new DavLockError('INVALID_BODY', 'createIfAbsent requires a Buffer or Uint8Array');
  }
  const body = Buffer.from(bytes);
  const newDigest = sha256Hex(body);
  let response;
  let transportFailure = false;
  try {
    response = await dav.request('PUT', target, {
      headers: { 'If-None-Match': '*', 'Content-Type': 'application/octet-stream' },
      body,
      timeoutMs: options.timeoutMs,
    });
  } catch {
    transportFailure = true;
  }

  const verify = async (ambiguous) => {
    const current = await readUnderLock(dav, target);
    if (current.status === 'read' && current.digest === newDigest) {
      return {
        status: 'created',
        digest: newDigest,
        etag: current.etag ?? null,
        ...(ambiguous ? { recovery: 'verified-after-ambiguous-create' } : {}),
      };
    }
    if (ambiguous) {
      return { status: 'unknown', reason: 'ambiguous-create-unresolved' };
    }
    if (current.status === 'missing') {
      return { status: 'unknown', reason: 'create-not-observable' };
    }
    if (current.status === 'read') {
      return { status: 'collision', digest: current.digest, etag: current.etag ?? null };
    }
    return { status: 'unknown', reason: 'create-verification-unavailable' };
  };

  if (!transportFailure && isSuccess(response.status)) {
    if (response.status !== 200 && response.status !== 201 && response.status !== 204) {
      return { status: 'unknown', reason: `create-not-completed-${response.status}`, httpStatus: response.status };
    }
    return verify(false);
  }
  if (transportFailure) return verify(true);
  if (response.status === 412) {
    const current = await readUnderLock(dav, target);
    if (current.status === 'read') {
      if (current.digest === newDigest) return { status: 'exists', digest: newDigest, etag: current.etag ?? null };
      return { status: 'collision', digest: current.digest, etag: current.etag ?? null };
    }
    return { status: 'unknown', reason: 'rejected-create-not-observable', httpStatus: 412 };
  }
  if (AMBIGUOUS_STATUSES.has(response.status) || response.status >= 500) {
    return verify(true);
  }
  if (response.status === 401 || response.status === 403) {
    return { status: 'denied', httpStatus: response.status };
  }
  return { status: 'failed', httpStatus: response.status };
}

export async function probeLockWrites(dav, options = {}) {
  const prefix = options.probePrefix ?? PROBE_PREFIX_DEFAULT;
  if (typeof prefix !== 'string' || !prefix.startsWith('/') || !prefix.endsWith('/')) {
    throw new DavLockError('INVALID_PROBE_PREFIX', 'probePrefix must be an absolute DAV collection path ending with /');
  }
  const timeoutSeconds = normalizeTimeout(options.timeoutSeconds ?? DEFAULT_LOCK_TIMEOUT_SECONDS);
  const now = options.now ?? Date.now;
  const suffix = randomUUID().slice(0, 12);
  const lockPath = `${prefix}${suffix}-lock.dav`;
  const createPath = `${prefix}${suffix}-create.dav`;
  const detail = {
    strategy: 'lock',
    supported: false,
    exclusiveLock: false,
    rejectsUntokenedWrites: false,
    rejectionPreservesBytes: false,
    tokenWrite: false,
    stalePreviewRejection: false,
    inactiveTokenRejected: false,
    inactiveTokenPreservesBytes: false,
    releaseWorks: false,
    immutableCreate: false,
    lockNullCreated: false,
    timeoutSeconds,
    reasons: [],
  };
  let lock = null;

  try {
    const created = await createIfAbsent(dav, lockPath, PROBE_A);
    if (created.status !== 'created') {
      detail.reasons.push(`probe-create-${created.status}`);
      return detail;
    }

    const acquired = await acquireExclusiveLock(dav, lockPath, { timeoutSeconds, now, origin: options.origin });
    if (acquired.status !== 'held') {
      detail.reasons.push(`lock-${acquired.status}${acquired.reason ? `-${acquired.reason}` : ''}`);
      return detail;
    }
    lock = acquired.lock;
    detail.exclusiveLock = true;
    detail.lockNullCreated = acquired.lock.lockNullCreated === true;
    if (detail.lockNullCreated) detail.reasons.push('lock-null-response');

    const competing = await acquireExclusiveLock(dav, lockPath, { timeoutSeconds, now, origin: options.origin });
    if (competing.status === 'held') {
      detail.exclusiveLock = false;
      detail.reasons.push('lock-not-exclusive');
      await releaseLock(competing.lock);
    } else if (competing.status !== 'locked') {
      detail.exclusiveLock = false;
      detail.reasons.push(`second-lock-${competing.status}${competing.reason ? `-${competing.reason}` : ''}`);
    }

    const baseline = await readUnderLock(dav, lockPath);
    if (baseline.status !== 'read') {
      detail.reasons.push(`baseline-read-${baseline.status}`);
      return detail;
    }

    let untokened = null;
    try {
      untokened = await dav.request('PUT', lockPath, {
        headers: { 'Content-Type': 'application/octet-stream' },
        body: PROBE_B,
      });
    } catch {
      untokened = null;
    }
    if (untokened === null) {
      detail.reasons.push('untokened-write-ambiguous');
    } else if (untokened.status !== 423 && untokened.status !== 412) {
      detail.reasons.push(`untokened-write-${untokened.status}`);
    } else {
      const after = await readUnderLock(dav, lockPath);
      if (after.status === 'read') {
        if (after.digest === baseline.digest) {
          detail.rejectsUntokenedWrites = true;
          detail.rejectionPreservesBytes = true;
        } else {
          detail.reasons.push('rejected-write-mutated');
        }
      } else {
        detail.reasons.push('rejected-write-unverifiable');
      }
    }

    const tokenWrite = await writeUnderLock(dav, lockPath, PROBE_C, {
      lock,
      expectedDigest: baseline.digest,
      retryOnce: false,
      refreshLeadMs: 0,
    });
    if (tokenWrite.status === 'applied') {
      detail.tokenWrite = true;
    } else {
      detail.reasons.push(`token-write-${tokenWrite.status}${tokenWrite.reason ? `-${tokenWrite.reason}` : ''}`);
    }

    if (detail.tokenWrite) {
      const stale = await writeUnderLock(dav, lockPath, PROBE_D, {
        lock,
        expectedDigest: baseline.digest,
        refreshLeadMs: 0,
      });
      if (stale.status === 'stale') {
        detail.stalePreviewRejection = true;
      } else {
        detail.reasons.push(`stale-preview-${stale.status}`);
      }
    }

    let inactiveHeader = null;
    try {
      inactiveHeader = davConditionalHeader(lock, resourceUrlFor(dav, lockPath, options));
    } catch {
      inactiveHeader = null;
    }
    const released = await releaseLock(lock);
    lock = null;
    if (released.status === 'released' || released.status === 'not-held') {
      if (inactiveHeader !== null) {
        let inactive = null;
        try {
          inactive = await dav.request('PUT', lockPath, {
            headers: { If: inactiveHeader, 'Content-Type': 'application/octet-stream' },
            body: PROBE_E,
          });
        } catch {
          inactive = null;
        }
        if (inactive === null) {
          detail.reasons.push('inactive-token-write-ambiguous');
        } else if (inactive.status !== 412 && inactive.status !== 423) {
          detail.reasons.push(`inactive-token-accepted-${inactive.status}`);
        } else {
          const unchanged = await readUnderLock(dav, lockPath, { expectedDigest: sha256Hex(PROBE_C) });
          if (unchanged.status === 'read') {
            detail.inactiveTokenRejected = true;
            detail.inactiveTokenPreservesBytes = true;
          } else {
            detail.reasons.push('inactive-token-mutated');
          }
        }
      } else {
        detail.reasons.push('inactive-token-unavailable');
      }

      let afterRelease = null;
      try {
        afterRelease = await dav.request('PUT', lockPath, {
          headers: { 'Content-Type': 'application/octet-stream' },
          body: PROBE_E,
        });
      } catch {
        afterRelease = null;
      }
      if (afterRelease !== null && isSuccess(afterRelease.status)) {
        const observed = await readUnderLock(dav, lockPath, { expectedDigest: sha256Hex(PROBE_E) });
        detail.releaseWorks = observed.status === 'read';
        if (!detail.releaseWorks) detail.reasons.push('post-release-write-not-observable');
      } else {
        detail.reasons.push(afterRelease === null ? 'post-release-write-ambiguous' : `post-release-write-${afterRelease.status}`);
      }
    } else {
      detail.reasons.push(`unlock-${released.status}${released.reason ? `-${released.reason}` : ''}`);
    }

    const create = await createIfAbsent(dav, createPath, PROBE_A);
    if (create.status !== 'created') {
      detail.reasons.push(`immutable-create-${create.status}`);
    } else {
      let duplicate = null;
      try {
        duplicate = await dav.request('PUT', createPath, {
          headers: { 'If-None-Match': '*', 'Content-Type': 'application/octet-stream' },
          body: PROBE_DUPLICATE,
        });
      } catch {
        duplicate = null;
      }
      if (duplicate === null) {
        detail.reasons.push('immutable-create-ambiguous');
      } else if (duplicate.status !== 412) {
        detail.reasons.push(`immutable-create-not-enforced-${duplicate.status}`);
      } else {
        const unchanged = await readUnderLock(dav, createPath, { expectedDigest: sha256Hex(PROBE_A) });
        if (unchanged.status === 'read') {
          detail.immutableCreate = true;
        } else {
          detail.reasons.push('immutable-create-mutated');
        }
      }
    }

    return detail;
  } finally {
    if (lock !== null) await releaseLock(lock);
    for (const path of [lockPath, createPath]) {
      try {
        const cleanup = await dav.request('DELETE', path, {});
        if (cleanup !== null && cleanup.status !== undefined
          && !isSuccess(cleanup.status) && cleanup.status !== 404) {
          detail.reasons.push(`probe-cleanup-${cleanup.status}`);
        }
      } catch {
        detail.reasons.push('probe-cleanup-failed');
      }
    }
    detail.supported = detail.reasons.length === 0
      && detail.exclusiveLock
      && detail.rejectsUntokenedWrites
      && detail.rejectionPreservesBytes
      && detail.tokenWrite
      && detail.stalePreviewRejection
      && detail.inactiveTokenRejected
      && detail.inactiveTokenPreservesBytes
      && detail.releaseWorks
      && detail.immutableCreate
      && detail.lockNullCreated === false;
  }
}
