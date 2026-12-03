import { createHash, randomInt, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { replaceFileDurable } from '../backup/atomic.mjs';
import { inspectSealHeader, SealError } from './seal.mjs';
import { createLatestStore, BACKUP_PATH } from './latest-store.mjs';
import {
  DavLockError,
  acquireExclusiveLock,
  createIfAbsent,
  davConditionalHeader,
  probeLockWrites,
  readUnderLock,
  releaseLock,
  writeUnderLock,
} from './dav-lock.mjs';

const VAULT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const REVISION_ID_PATTERN = /^[a-f0-9]{64}$/;
const HEAD_KEYS = Object.freeze(['format', 'generation', 'revision', 'parent', 'deviceId', 'createdAt']);
const GENERATION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_HEAD_BYTES = 64 * 1024;
const AMBIGUOUS_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524]);
const WRITE_STRATEGIES = Object.freeze(['auto', 'etag', 'lock']);
const REVISION_TOKEN_PATTERN = /^(?:etag|digest):/;
const DEFAULT_LOCK_TIMEOUT_SECONDS = 120;
const DEFAULT_REFRESH_LEAD_MS = 30000;
const MAX_PROBE_RECORDS = 32;
const MAX_PROBE_STATE_BYTES = 32 * 1024;
const PROBE_PATH = /^\/\.dshsync-probe-[a-f0-9-]{36}(?:\.(?:probe|create)|-(?:[a-f0-9]{8}-[a-f0-9]{3}-(?:lock|create|missing|guard)|seed-lock)\.dav)$/u;
const PROPFIND_BODY = Buffer.from(
  '<?xml version="1.0" encoding="utf-8"?>'
  + '<D:propfind xmlns:D="DAV:"><D:prop>'
  + '<D:resourcetype/><D:getetag/><D:getcontentlength/>'
  + '</D:prop></D:propfind>',
  'utf8',
);

export class DavError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DavError';
    this.code = code;
    Object.assign(this, details);
  }
}

export class VaultError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
    Object.assign(this, details);
  }
}

function isLoopbackHost(hostname) {
  return hostname === 'localhost'
    || hostname === '::1'
    || hostname === '[::1]'
    || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

function encodePathSegments(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new DavError('INVALID_PATH', 'WebDAV path must be a string starting with /');
  }
  if (path === '/') return '/';
  const trailingSlash = path.length > 1 && path.endsWith('/');
  const segments = path.split('/').slice(1);
  if (trailingSlash && segments.at(-1) === '') segments.pop();
  const encoded = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new DavError('INVALID_PATH', `WebDAV path contains an unsafe segment: ${path}`);
    }
    if (/[\\\u0000-\u001f\u007f]/.test(segment)) {
      throw new DavError('INVALID_PATH', `WebDAV path contains an unsafe character: ${path}`);
    }
    encoded.push(encodeURIComponent(segment));
  }
  return `/${encoded.join('/')}${trailingSlash ? '/' : ''}`;
}

/**
 * Verify that one requested WebDAV path really is a collection.
 *
 * This is a narrow, read-only proof for a single resource. It reuses the
 * discovery parser, so the response is understood exactly as the rest of the
 * vault understands it, and it is deliberately strict:
 *
 * - the response must contain **exactly one** usable entry, for exactly the
 *   requested path, so a response about a descendant or a sibling proves
 *   nothing;
 * - that entry must be a collection, proven by a `DAV:collection` child of
 *   `DAV:resourcetype`;
 * - the requested path and the response href are compared in their canonical
 *   form, so a server that writes the trailing slash still matches and a
 *   percent-encoded name still compares equal to its decoded form.
 *
 * A path that exists but is an ordinary file is reported as `file`, not as a
 * collection, and a response for another resource is reported as `unknown`.
 *
 * @param {string} xml - the PROPFIND response body.
 * @param {{ origin?: string, basePath?: string, requestedPath?: string }} [context]
 *   - `origin`: the server origin, used to resolve a relative href.
 *   - `basePath`: the canonical path of the transport base, which is the
 *     parent of the requested resource.
 *   - `requestedPath`: the requested path, relative to the base path.
 * @returns {{ status: 'collection' | 'file' | 'unknown', collection: boolean }}
 */
export function verifyRequestedCollection(xml, context = {}) {
  const origin = context.origin;
  const basePath = typeof context.basePath === 'string' && context.basePath.length > 0 ? context.basePath : '/';
  // The response must stay within the base path; a descendant of the
  // requested resource is not a proof of it.
  const expectedPath = canonicalPathname(basePath.endsWith('/') ? basePath : `${basePath}/`);
  const requestedPath = typeof context.requestedPath === 'string' ? context.requestedPath : undefined;
  const absoluteRequested = requestedPath === undefined
    ? undefined
    : canonicalPathname(`${expectedPath}${requestedPath.replace(/^\/+/, '')}`);

  const entries = parseMultiStatus(xml, { origin, expectedPath });
  if (entries.length !== 1) return { status: 'unknown', collection: false };
  const entry = entries[0];
  if (absoluteRequested !== undefined && withoutTrailingSlash(entry.href) !== withoutTrailingSlash(absoluteRequested)) {
    return { status: 'unknown', collection: false };
  }
  return entry.collection
    ? { status: 'collection', collection: true }
    : { status: 'file', collection: false };
}

/** One path without its trailing slash, so a collection href compares equal. */
function withoutTrailingSlash(path) {
  if (typeof path !== 'string' || path.length === 0) return path;
  const trimmed = path.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

export function davStatusError(response, method, path) {
  const status = response?.status ?? 0;
  const mapping = {
    400: 'BAD_REQUEST',
    401: 'AUTH',
    403: 'FORBIDDEN',
    404: 'NOT_FOUND',
    405: 'METHOD_NOT_ALLOWED',
    408: 'TIMEOUT',
    409: 'CONFLICT',
    410: 'GONE',
    412: 'PRECONDITION_FAILED',
    413: 'PAYLOAD_TOO_LARGE',
    423: 'LOCKED',
    429: 'RATE_LIMITED',
    507: 'INSUFFICIENT_STORAGE',
  };
  const code = mapping[status] ?? (status >= 500 ? 'SERVER' : 'UNEXPECTED_STATUS');
  return new DavError(code, `${method} ${path} failed with HTTP ${status}`, {
    status,
    method,
    path,
    retryable: AMBIGUOUS_STATUSES.has(status),
  });
}

function isSuccess(status) {
  return status >= 200 && status < 300;
}

function isCompletedPutStatus(status) {
  return status === 200 || status === 201 || status === 204;
}

function isStrongEtag(value) {
  return typeof value === 'string' && /^"[^"]*"$/.test(value);
}

function isValidIfNoneMatchValue(value) {
  if (typeof value !== 'string') return false;
  let index = 0;
  while (index < value.length && /\s/.test(value[index])) index += 1;
  if (index < value.length && value[index] === '*') {
    index += 1;
    while (index < value.length && /\s/.test(value[index])) index += 1;
    return index === value.length;
  }
  for (;;) {
    while (index < value.length && /\s/.test(value[index])) index += 1;
    if (value.startsWith('W/', index)) index += 2;
    if (index >= value.length || value[index] !== '"') return false;
    const close = value.indexOf('"', index + 1);
    if (close === -1) return false;
    index = close + 1;
    while (index < value.length && /\s/.test(value[index])) index += 1;
    if (index >= value.length) return true;
    if (value[index] !== ',') return false;
    index += 1;
  }
}

function isStrongIfMatchValue(value) {
  if (typeof value !== 'string') return false;
  let index = 0;
  while (index < value.length && /\s/.test(value[index])) index += 1;
  if (index < value.length && value[index] === '*') {
    index += 1;
    while (index < value.length && /\s/.test(value[index])) index += 1;
    return index === value.length;
  }
  for (;;) {
    while (index < value.length && /\s/.test(value[index])) index += 1;
    if (index >= value.length || value[index] !== '"') return false;
    const close = value.indexOf('"', index + 1);
    if (close === -1) return false;
    index = close + 1;
    while (index < value.length && /\s/.test(value[index])) index += 1;
    if (index >= value.length) return true;
    if (value[index] !== ',') return false;
    index += 1;
  }
}

async function readLimitedBody(response, limit) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // Cancellation is best effort; the limit error below is the result.
        }
        throw new DavError('RESPONSE_TOO_LARGE', `response exceeds ${limit} bytes`, { limit });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function isAmbiguousError(error) {
  return error instanceof DavError && (error.code === 'NETWORK' || error.code === 'TIMEOUT');
}

function isAmbiguousStatus(status) {
  return AMBIGUOUS_STATUSES.has(status);
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function bytesEqual(left, right) {
  return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.equals(right);
}

function validateVaultId(vaultId) {
  if (typeof vaultId !== 'string' || !VAULT_ID_PATTERN.test(vaultId)) {
    throw new VaultError('INVALID_VAULT_ID', 'vaultId must match [A-Za-z0-9][A-Za-z0-9._-]{2,63}');
  }
  return vaultId;
}

function validateDeviceId(deviceId) {
  if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) {
    throw new VaultError('INVALID_DEVICE_ID', 'deviceId must match [A-Za-z0-9][A-Za-z0-9._-]{2,63}');
  }
  return deviceId;
}

function validateRevisionId(revisionId) {
  if (typeof revisionId !== 'string' || !REVISION_ID_PATTERN.test(revisionId)) {
    throw new VaultError('INVALID_REVISION_ID', 'revisionId must be a lowercase SHA-256 hex digest');
  }
  return revisionId;
}

function decodeXml(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      } catch {
        throw malformedDiscovery('invalid XML hexadecimal character reference');
      }
    })
    .replace(/&#(\d+);/g, (_match, decimal) => {
      try {
        return String.fromCodePoint(Number(decimal));
      } catch {
        throw malformedDiscovery('invalid XML decimal character reference');
      }
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function malformedDiscovery(message) {
  return new VaultError('DAV_DISCOVERY_INVALID', message);
}

function parseAttributes(text) {
  const attributes = {};
  const regex = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let consumed = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (text.slice(consumed, match.index).trim() !== '') {
      throw malformedDiscovery('malformed XML attributes');
    }
    attributes[match[1]] = decodeXml(match[3] ?? match[4] ?? '');
    consumed = regex.lastIndex;
  }
  if (text.slice(consumed).trim() !== '') {
    throw malformedDiscovery('malformed XML attributes');
  }
  return attributes;
}

function parseXmlTree(xml) {
  if (/<!DOCTYPE/i.test(xml)) throw malformedDiscovery('XML DTDs are not supported');
  const root = { qname: '#document', local: '#document', ns: '', children: [], text: '' };
  const stack = [{ node: root, namespaces: {} }];
  let nodeCount = 0;
  let cursor = 0;
  const tagPattern = /<(?:"[^"]*"|'[^']*'|[^>"'])*>/g;
  let match;
  while ((match = tagPattern.exec(xml)) !== null) {
    const text = xml.slice(cursor, match.index);
    if (text.length > 0) stack.at(-1).node.text += decodeXml(text);
    cursor = tagPattern.lastIndex;
    const raw = match[0].slice(1, -1);
    if (raw.startsWith('?') || (raw.startsWith('!') && !/^!DOCTYPE/i.test(raw))) {
      if (raw.startsWith('![CDATA[')) throw malformedDiscovery('XML CDATA is not supported');
      continue;
    }
    if (raw.startsWith('/')) {
      const qname = raw.slice(1).trim();
      if (stack.length === 1) throw malformedDiscovery('unexpected XML closing tag');
      const current = stack.pop();
      if (current.qname !== qname) throw malformedDiscovery('mismatched XML closing tag');
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const content = selfClosing ? raw.slice(0, -1) : raw;
    const space = content.search(/\s/);
    const qname = (space === -1 ? content : content.slice(0, space)).trim();
    if (qname === '') throw malformedDiscovery('empty XML element name');
    const attributes = parseAttributes(space === -1 ? '' : content.slice(space + 1));
    const parent = stack.at(-1);
    const namespaces = { ...parent.namespaces };
    for (const [name, value] of Object.entries(attributes)) {
      if (name === 'xmlns') namespaces[''] = value;
      else if (name.startsWith('xmlns:')) namespaces[name.slice(6)] = value;
    }
    const colon = qname.indexOf(':');
    const prefix = colon === -1 ? '' : qname.slice(0, colon);
    const local = colon === -1 ? qname : qname.slice(colon + 1);
    const ns = prefix === '' ? (namespaces[''] ?? '') : namespaces[prefix];
    if (ns === undefined) throw malformedDiscovery(`unknown XML namespace prefix: ${prefix}`);
    const node = { qname, prefix, local, ns, attributes, children: [], text: '' };
    nodeCount += 1;
    if (nodeCount > 100000 || stack.length > 64) {
      throw malformedDiscovery('XML document is too large or too deeply nested');
    }
    parent.node.children.push(node);
    if (!selfClosing) stack.push({ node, qname, namespaces });
  }
  if (cursor < xml.length) stack.at(-1).node.text += decodeXml(xml.slice(cursor));
  if (stack.length !== 1) throw malformedDiscovery('unclosed XML element');
  return root;
}

function davChildren(node, local) {
  return node.children.filter((child) => child.local === local && child.ns === 'DAV:');
}

function canonicalPathname(pathname) {
  return pathname.split('/').map((segment) => {
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw malformedDiscovery('invalid DAV href encoding');
    }
    if (decoded === '.' || decoded === '..') {
      throw malformedDiscovery('non-canonical DAV href');
    }
    return encodeURIComponent(decoded);
  }).join('/');
}

function validateRawDavPath(rawPath) {
  const segments = rawPath.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw malformedDiscovery('invalid DAV href encoding');
    }
    if (decoded === '.' || decoded === '..') {
      throw malformedDiscovery('non-canonical DAV href');
    }
    if (decoded === '' && index > 0 && index < segments.length - 1) {
      throw malformedDiscovery('non-canonical DAV href');
    }
  }
}

function absoluteRawPath(rawHref) {
  const match = rawHref.match(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i);
  return match?.[1] ?? '/';
}

function canonicalHref(rawHref, context = {}) {
  let urlPath;
  if (/^https?:\/\//i.test(rawHref)) {
    validateRawDavPath(absoluteRawPath(rawHref));
    let parsed;
    try {
      parsed = new URL(rawHref);
    } catch {
      throw malformedDiscovery('invalid absolute DAV href');
    }
    if (context.origin && parsed.origin !== context.origin) {
      throw malformedDiscovery('DAV href authority does not match the requested server');
    }
    urlPath = parsed.pathname;
  } else if (rawHref.startsWith('/')) {
    validateRawDavPath(rawHref.split(/[?#]/)[0]);
    urlPath = rawHref;
  } else {
    validateRawDavPath(rawHref.split(/[?#]/)[0]);
    if (!context.origin || !context.expectedPath) {
      throw malformedDiscovery('relative DAV href cannot be resolved');
    }
    try {
      urlPath = new URL(rawHref, `${context.origin}${context.expectedPath}`).pathname;
    } catch {
      throw malformedDiscovery('invalid relative DAV href');
    }
  }

  const canonical = canonicalPathname(urlPath);
  if (context.expectedPath !== undefined) {
    if (!canonical.startsWith(context.expectedPath)) {
      throw malformedDiscovery('DAV href lies outside the requested collection');
    }
    const remainder = canonical.slice(context.expectedPath.length);
    if (remainder !== '') {
      const withoutTrailing = remainder.endsWith('/') ? remainder.slice(0, -1) : remainder;
      if (withoutTrailing === '' || withoutTrailing.includes('/') || withoutTrailing.startsWith('/')) {
        throw malformedDiscovery('DAV href lies outside the requested depth');
      }
    }
  }
  return canonical;
}

export function parseMultiStatus(xml, context = {}) {
  const document = parseXmlTree(xml);
  const root = document.children.find((node) => node.local === 'multistatus' && node.ns === 'DAV:');
  if (!root) throw malformedDiscovery('DAV multistatus root was not found');

  const entries = [];
  const unusable = [];
  const seenHrefs = new Set();
  for (const response of davChildren(root, 'response')) {
    const hrefNode = davChildren(response, 'href')[0];
    if (!hrefNode) {
      unusable.push('missing-href');
      continue;
    }
    const href = canonicalHref(hrefNode.text.trim(), context);
    if (seenHrefs.has(href)) continue;
    seenHrefs.add(href);

    const properties = new Map();
    let successful = false;
    for (const propstat of davChildren(response, 'propstat')) {
      const statusNode = davChildren(propstat, 'status')[0];
      const statusText = statusNode?.text.trim() ?? '';
      const statusMatch = statusText.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      if (!statusMatch) continue;
      const status = Number(statusMatch[1]);
      if (status < 200 || status >= 300) continue;
      const propNode = davChildren(propstat, 'prop')[0];
      if (!propNode) continue;
      successful = true;
      for (const property of propNode.children) {
        if (property.ns === 'DAV:') properties.set(property.local, property);
      }
    }
    if (!successful) {
      unusable.push(href);
      continue;
    }

    const resourceType = properties.get('resourcetype');
    const collection = resourceType !== undefined
      && resourceType.children.some((child) => child.local === 'collection' && child.ns === 'DAV:');
    const etagText = properties.get('getetag')?.text.trim();
    const sizeText = properties.get('getcontentlength')?.text.trim();
    const size = sizeText !== undefined && /^\d+$/.test(sizeText) ? Number(sizeText) : null;
    entries.push({
      href,
      collection,
      etag: etagText === undefined ? null : etagText,
      size,
    });
  }

  if (unusable.length > 0) {
    throw new VaultError('DAV_DISCOVERY_INVALID', 'DAV multistatus contains unusable responses', { unusable });
  }
  return entries;
}

function publicError(error) {
  if (error instanceof DavError) {
    return {
      code: error.code,
      status: error.status,
      message: error.message,
      retryable: error.retryable === true,
    };
  }
  if (error instanceof VaultError) {
    return { code: error.code, message: error.message };
  }
  return { code: 'UNEXPECTED', message: 'unexpected vault error' };
}

export function createWebDavTransport(options = {}) {
  if (!options.baseUrl) {
    throw new DavError('INVALID_URL', 'baseUrl is required');
  }
  let base;
  try {
    base = new URL(options.baseUrl);
  } catch {
    throw new DavError('INVALID_URL', 'baseUrl must be a valid URL');
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new DavError('INVALID_URL', 'WebDAV baseUrl must use http or https');
  }
  if (base.protocol === 'http:' && !isLoopbackHost(base.hostname) && options.allowInsecureHttp !== true) {
    throw new DavError(
      'INSECURE_TRANSPORT',
      'plain http WebDAV is only allowed for loopback hosts or with allowInsecureHttp',
    );
  }

  let authorization = null;
  if (options.username !== undefined || options.password !== undefined) {
    const username = options.username;
    const password = options.password;
    if (typeof username !== 'string' || typeof password !== 'string'
      || username.length === 0 || /[\r\n]/.test(username) || /[\r\n]/.test(password)) {
      throw new DavError('BAD_CREDENTIALS', 'WebDAV username and password must be safe non-empty strings');
    }
    authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new DavError('INVALID_OPTION', 'a fetch implementation is required');
  }
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = Number.isSafeInteger(options.maxResponseBytes) && options.maxResponseBytes > 0
    ? options.maxResponseBytes
    : DEFAULT_MAX_RESPONSE_BYTES;
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  const origin = base.origin;

  async function perform(method, path, url, requestOptions) {
    const headers = { 'User-Agent': 'dshsync-vault/1' };
    for (const [key, value] of Object.entries(requestOptions.headers ?? {})) {
      headers[key] = value;
    }
    if (authorization !== null) headers.Authorization = authorization;
    const body = requestOptions.body;
    if (body !== undefined && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
      throw new DavError('INVALID_OPTION', 'WebDAV request body must be a Buffer or Uint8Array');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestOptions.timeoutMs ?? timeoutMs);
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : Buffer.from(body),
        signal: controller.signal,
        redirect: 'manual',
      });

      const limit = requestOptions.maxResponseBytes ?? maxResponseBytes;
      const declaredLength = Number(response.headers.get('content-length'));
      const needsBody = method === 'GET' || method === 'PROPFIND' || method === 'LOCK';
      const definitiveStatusError = response.status < 200 || response.status >= 300;
      let bytes = Buffer.alloc(0);
      if (needsBody && !definitiveStatusError) {
        if (Number.isFinite(declaredLength) && declaredLength > limit) {
          try {
            await response.body?.cancel();
          } catch {
            // The size error below is authoritative.
          }
          throw new DavError('RESPONSE_TOO_LARGE', `${method} ${path} response exceeds ${limit} bytes`, {
            method,
            path,
            status: response.status,
          });
        }
        bytes = await readLimitedBody(response, limit);
        if (bytes.length > limit) {
          throw new DavError('RESPONSE_TOO_LARGE', `${method} ${path} response exceeds ${limit} bytes`, {
            method,
            path,
            status: response.status,
          });
        }
      } else {
        try {
          await response.body?.cancel();
        } catch {
          // Error/empty bodies are not needed for status classification.
        }
      }
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        etag: response.headers.get('etag'),
        bytes,
      };
    } catch (error) {
      if (error instanceof DavError) throw error;
      if (controller.signal.aborted) {
        throw new DavError('TIMEOUT', `${method} ${path} timed out`, { method, path });
      }
      if (response !== undefined) {
        throw new DavError('BODY_READ_FAILED', `${method} ${path} response body could not be read`, {
          method,
          path,
          status: response.status,
        });
      }
      throw new DavError('NETWORK', `${method} ${path} failed at the network layer`, {
        method,
        path,
        cause: error?.message,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  function urlFor(path) {
    const encoded = encodePathSegments(path);
    return `${origin}${basePath === '/' ? '' : basePath.slice(0, -1)}${encoded}`;
  }

  function request(method, path, requestOptions = {}) {
    return perform(method.toUpperCase(), path, urlFor(path), requestOptions);
  }

  return {
    maxResponseBytes,
    timeoutMs,
    origin,
    basePath,
    request,
    urlFor,
    lock(path, headers = {}, requestOptions = {}) {
      return request('LOCK', path, { ...requestOptions, headers });
    },
    unlock(path, token, requestOptions = {}) {
      return request('UNLOCK', path, {
        ...requestOptions,
        headers: { 'Lock-Token': `<${token}>`, ...(requestOptions.headers ?? {}) },
      });
    },
    get(path, requestOptions) {
      return request('GET', path, requestOptions);
    },
    head(path, requestOptions) {
      return request('HEAD', path, requestOptions);
    },
    put(path, bytes, headers = {}, requestOptions = {}) {
      return request('PUT', path, { ...requestOptions, headers, body: bytes });
    },
    delete(path, headers = {}, requestOptions = {}) {
      return request('DELETE', path, { ...requestOptions, headers });
    },
    options(path, requestOptions) {
      return request('OPTIONS', path, requestOptions);
    },
    mkcol(path, requestOptions) {
      return request('MKCOL', path, requestOptions);
    },
    propfind(path, depth = '1', requestOptions = {}) {
      return request('PROPFIND', path, {
        ...requestOptions,
        headers: {
          Depth: depth,
          'Content-Type': 'application/xml; charset=utf-8',
          ...(requestOptions.headers ?? {}),
        },
        body: PROPFIND_BODY,
      });
    },
  };
}

export function validateHeadValue(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return 'not-an-object';
  }
  if (value.format !== 'dshsync.head/1') {
    return 'unsupported-format';
  }
  const keys = Object.keys(value);
  if (keys.length !== HEAD_KEYS.length || keys.some((key) => !HEAD_KEYS.includes(key))) {
    return 'unexpected-fields';
  }
  if (typeof value.generation !== 'string' || !GENERATION_PATTERN.test(value.generation)) {
    return 'invalid-generation';
  }
  if (typeof value.revision !== 'string' || !REVISION_ID_PATTERN.test(value.revision)) {
    return 'invalid-revision';
  }
  if (value.parent !== null && (typeof value.parent !== 'string' || !REVISION_ID_PATTERN.test(value.parent))) {
    return 'invalid-parent';
  }
  if (typeof value.deviceId !== 'string' || !DEVICE_ID_PATTERN.test(value.deviceId)) {
    return 'invalid-device-id';
  }
  if (typeof value.createdAt !== 'string') return 'invalid-created-at';
  const timestamp = new Date(value.createdAt);
  if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== value.createdAt) {
    return 'invalid-created-at';
  }
  return null;
}

function conditionsHold(current, conditions) {
  if (conditions.ifMatch !== undefined) {
    if (conditions.ifMatch === '*') return current !== null;
    return current !== null && current.etag === conditions.ifMatch;
  }
  if (conditions.ifNoneMatch !== undefined) {
    if (conditions.ifNoneMatch === '*') return current === null;
    return current === null || current.etag !== conditions.ifNoneMatch;
  }
  return false;
}

function conditionHeaders(conditions) {
  const headers = {};
  if (conditions.ifMatch !== undefined) headers['If-Match'] = conditions.ifMatch;
  if (conditions.ifNoneMatch !== undefined) headers['If-None-Match'] = conditions.ifNoneMatch;
  return headers;
}

function captureConditions(conditions) {
  if (conditions === null || typeof conditions !== 'object' || Array.isArray(conditions)) {
    throw new VaultError('INVALID_OPTION', 'conditional writes require a conditions object');
  }
  const captured = {};
  if (conditions.ifMatch !== undefined) {
    if (typeof conditions.ifMatch !== 'string') {
      throw new VaultError('INVALID_OPTION', 'If-Match must be a string');
    }
    captured.ifMatch = conditions.ifMatch;
  }
  if (conditions.ifNoneMatch !== undefined) {
    if (typeof conditions.ifNoneMatch !== 'string') {
      throw new VaultError('INVALID_OPTION', 'If-None-Match must be a string');
    }
    captured.ifNoneMatch = conditions.ifNoneMatch;
  }
  if (captured.ifMatch === undefined && captured.ifNoneMatch === undefined) {
    throw new VaultError('INVALID_OPTION', 'conditional writes require If-Match or If-None-Match');
  }
  return Object.freeze(captured);
}

export function createVaultStore(options = {}) {
  const { transport } = options;
  if (!transport || typeof transport.request !== 'function') {
    throw new VaultError('INVALID_OPTION', 'a WebDAV transport is required');
  }
  const formatVersion = options.formatVersion === undefined ? 1 : options.formatVersion;
  if (formatVersion !== 1 && formatVersion !== 2) {
    throw new VaultError('INVALID_OPTION', 'formatVersion must be 1 or 2');
  }
  const vaultId = validateVaultId(options.vaultId);
  const deviceId = options.deviceId === undefined || options.deviceId === null
    ? null
    : validateDeviceId(options.deviceId);
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const transportLimit = Number.isSafeInteger(transport.maxResponseBytes) && transport.maxResponseBytes > 0
    ? transport.maxResponseBytes
    : DEFAULT_MAX_RESPONSE_BYTES;
  const maxRevisionBytes = options.maxRevisionBytes === undefined
    ? transportLimit
    : Math.min(transportLimit, options.maxRevisionBytes);
  if (!Number.isSafeInteger(maxRevisionBytes) || maxRevisionBytes <= 0) {
    throw new VaultError('INVALID_OPTION', 'maxRevisionBytes must be a positive integer');
  }
  const maxMetadataBytes = Math.min(transportLimit, MAX_HEAD_BYTES);
  const maxDiscoveryBytes = options.maxDiscoveryBytes === undefined
    ? 8 * 1024 * 1024
    : options.maxDiscoveryBytes;
  if (!Number.isSafeInteger(maxDiscoveryBytes) || maxDiscoveryBytes <= 0) {
    throw new VaultError('INVALID_OPTION', 'maxDiscoveryBytes must be a positive integer');
  }
  const requestedStrategy = options.writeStrategy ?? 'auto';
  if (!WRITE_STRATEGIES.includes(requestedStrategy)) {
    throw new VaultError('INVALID_OPTION', 'writeStrategy must be auto, etag or lock');
  }
  const lockTimeoutSeconds = options.lockTimeoutSeconds === undefined
    ? DEFAULT_LOCK_TIMEOUT_SECONDS
    : options.lockTimeoutSeconds;
  if (!Number.isSafeInteger(lockTimeoutSeconds) || lockTimeoutSeconds < 1 || lockTimeoutSeconds > 3600) {
    throw new VaultError('INVALID_OPTION', 'lockTimeoutSeconds must be an integer between 1 and 3600');
  }
  const refreshLeadMs = options.refreshLeadMs === undefined ? DEFAULT_REFRESH_LEAD_MS : options.refreshLeadMs;
  if (!Number.isSafeInteger(refreshLeadMs) || refreshLeadMs < 0) {
    throw new VaultError('INVALID_OPTION', 'refreshLeadMs must be a non-negative integer');
  }
  let writeState = null;
  let writeSelection = null;

  function assertMetadataSize(kind, bytes) {
    if (bytes.length > maxMetadataBytes) {
      throw new VaultError(
        'METADATA_TOO_LARGE',
        `${kind} representation exceeds the readable metadata limit of ${maxMetadataBytes} bytes`,
        { kind, bytes: bytes.length, limit: maxMetadataBytes },
      );
    }
  }

  const singleFile = formatVersion === 2;
  const namespace = singleFile ? BACKUP_PATH : `dshsync/v1/${vaultId}`;
  const base = `/${namespace}`;
  const paths = Object.freeze(singleFile ? { root: '/', backup: base, head: base } : {
    root: `${base}/`,
    head: `${base}/snapshots/head.json`,
    snapshots: `${base}/snapshots/`,
    revisions: `${base}/snapshots/revisions/`,
    history: `${base}/snapshots/history/`,
    peers: `${base}/peers/`,
    quarantine: `${base}/quarantine/heads/`,
    quarantineRevisions: `${base}/quarantine/revisions/`,
    probe: `${base}/_probe/`,
  });
  const namespaceDirectories = singleFile ? [] : [
    '/dshsync/',
    '/dshsync/v1/',
    paths.root,
    paths.snapshots,
    paths.revisions,
    paths.history,
    paths.peers,
    `${base}/quarantine/`,
    paths.quarantine,
    paths.quarantineRevisions,
    paths.probe,
  ];

  async function requireSuccess(response, method, path) {
    if (!isSuccess(response.status)) {
      throw davStatusError(response, method, path);
    }
    return response;
  }

  async function ensureNamespace() {
    if (singleFile) {
      const connection = await verifyConnection();
      if (!connection.ok || !connection.namespaceReady) {
        throw new DavError(connection.error?.code ?? 'NOT_FOUND', 'the configured WebDAV backup collection is unavailable');
      }
      return;
    }
    for (const directory of namespaceDirectories) {
      const response = await transport.mkcol(directory);
      if (isSuccess(response.status) || response.status === 405) continue;
      throw davStatusError(response, 'MKCOL', directory);
    }
  }

  async function readRaw(path, readOptions = {}) {
    const response = await transport.get(path, readOptions.maxResponseBytes === undefined
      ? undefined : { maxResponseBytes: readOptions.maxResponseBytes });
    if (response.status === 404) return null;
    await requireSuccess(response, 'GET', path);
    if (response.status !== 200 || response.headers.get('content-range') !== null) {
      throw new DavError('INCOMPLETE_READ', `GET ${path} did not return a complete representation`, {
        path,
        status: response.status,
        contentRange: response.headers.get('content-range'),
      });
    }
    const bytes = response.bytes;
    const digest = sha256Hex(bytes);
    const rawEtag = isStrongEtag(response.etag) || (typeof response.etag === 'string' && response.etag.startsWith('W/'))
      ? response.etag
      : null;
    const strong = isStrongEtag(rawEtag);
    const weak = typeof rawEtag === 'string' && rawEtag.startsWith('W/');
    if (!strong && writeState?.strategy === 'etag' && readOptions.allowWeakForRead !== true) {
      throw new DavError('MISSING_ETAG', `server did not expose a strong ETag on the same GET for ${path}`, {
        path,
        etag: rawEtag,
      });
    }
    if (!strong && writeState === null && !weak && readOptions.allowMissingEtag !== true) {
      throw new DavError('MISSING_ETAG', `server did not expose a strong ETag on the same GET for ${path}`, {
        path,
        etag: rawEtag,
      });
    }
    return {
      bytes,
      etag: rawEtag,
      rawEtag,
      serverEtag: rawEtag,
      digest,
      token: `digest:${digest}`,
      revisionToken: `digest:${digest}`,
      strongEtag: strong,
    };
  }

  async function resolveAmbiguous(path, bytes, conditions) {
    let current;
    try {
      current = await readRaw(path);
    } catch {
      return { status: 'unknown', reason: 'verification-failed' };
    }
    if (current !== null && bytesEqual(current.bytes, bytes)) {
      return { status: 'applied', etag: current.etag, recovery: 'verified-applied' };
    }
    if (current !== null) {
      if (conditionsHold(current, conditions)) {
        return { status: 'not-applied', etag: current.etag, recovery: 'verified-not-applied' };
      }
      return { status: 'unknown', etag: current.etag, reason: 'superseded' };
    }
    if (conditions.ifMatch !== undefined) {
      return { status: 'unknown', etag: null, reason: 'superseded' };
    }
    return { status: 'not-applied', etag: null, recovery: 'verified-not-applied' };
  }

  async function putWithConditions(path, bytes, conditions) {
    const capturedConditions = captureConditions(conditions);
    let retried = false;

    const verifyRepresentation = async (recoveryReason, nullReason = 'etag-verification-failed') => {
      let current;
      try {
        current = await readRaw(path);
      } catch {
        return { status: 'unknown', reason: 'etag-verification-failed' };
      }
      if (current === null) {
        return { status: 'unknown', reason: nullReason };
      }
      if (bytesEqual(current.bytes, bytes)) {
        return { status: 'applied', etag: current.etag, recovery: recoveryReason };
      }
      return { status: 'unknown', reason: 'superseded' };
    };

    const reconcileRetryFailure = async (retryStatus) => {
      let current;
      try {
        current = await readRaw(path);
      } catch {
        return { status: 'unknown', reason: 'retry-terminal', retryStatus };
      }
      if (current !== null && bytesEqual(current.bytes, bytes)) {
        return {
          status: 'applied',
          etag: current.etag,
          recovery: 'verified-applied-after-retry',
          retryStatus,
        };
      }
      return { status: 'unknown', reason: 'retry-terminal', retryStatus };
    };

    const preserveRetryRecovery = (result) => {
      if (result.status !== 'applied') return result;
      return {
        ...result,
        recovery: result.recovery === 'verified-applied-after-retry'
          ? result.recovery
          : 'verified-not-applied-retried',
      };
    };

    const attempt = async () => {
      let response;
      try {
        response = await transport.put(path, bytes, conditionHeaders(capturedConditions));
      } catch (error) {
        if (!isAmbiguousError(error)) {
          if (retried && error instanceof DavError && error.status !== undefined) {
            return reconcileRetryFailure(error.status);
          }
          throw error;
        }
        const resolved = await resolveAmbiguous(path, bytes, capturedConditions);
        if (resolved.status === 'not-applied') {
          if (retried) return { status: 'unknown', reason: 'retry-outcome-unknown' };
          retried = true;
          return preserveRetryRecovery(await attempt());
        }
        return resolved;
      }

      if (isSuccess(response.status)) {
        if (isCompletedPutStatus(response.status) && isStrongEtag(response.etag)) {
          return { status: 'applied', etag: response.etag };
        }
        const nullReason = isCompletedPutStatus(response.status)
          ? 'etag-verification-failed'
          : 'not-completed';
        return verifyRepresentation('verified-representation', nullReason);
      }
      if (response.status === 412) {
        if (retried) return reconcileRetryFailure(412);
        return { status: 'precondition-failed', etag: response.etag ?? null };
      }
      if (isAmbiguousStatus(response.status)) {
        const resolved = await resolveAmbiguous(path, bytes, capturedConditions);
        if (resolved.status === 'not-applied') {
          if (retried) return { status: 'unknown', reason: 'retry-outcome-unknown' };
          retried = true;
          return preserveRetryRecovery(await attempt());
        }
        return resolved;
      }
      if (retried) return reconcileRetryFailure(response.status);
      throw davStatusError(response, 'PUT', path);
    };

    return attempt();
  }

  async function selectWriteStrategy() {
    if (writeState !== null) {
      if (singleFile) await cleanupProbeResidue();
      return { strategy: writeState.strategy, capability: writeState.capability, reasons: [] };
    }
    if (writeSelection === null) {
      writeSelection = (async () => {
        await ensureNamespace();
        let etagCapability = null;
        if (requestedStrategy === 'auto' || requestedStrategy === 'etag') {
          etagCapability = await probeConditionalWrites();
        }
        if (requestedStrategy === 'etag') {
          if (etagCapability.conditionalWrites) {
            return { strategy: 'etag', capability: etagCapability, reasons: [] };
          }
          return {
            strategy: 'unsupported',
            capability: {
              strategy: 'unsupported',
              etag: etagCapability,
              lock: null,
              reasons: [...etagCapability.reasons],
            },
            reasons: etagCapability.reasons,
          };
        }
        if (requestedStrategy === 'auto' && etagCapability.conditionalWrites) {
          return { strategy: 'etag', capability: etagCapability, reasons: [] };
        }
        let lockCapability = singleFile
          ? await withLatestProbe(probeLatestLockWrites)
          : await probeLockWrites(transport, { probePrefix: paths.probe, origin: transport.origin });
        if (singleFile && !lockCapability.supported && lockCapability.interrupted) {
          lockCapability = await withLatestProbe(probeLatestLockWrites);
        }
        if (lockCapability.supported) {
          return { strategy: 'lock', capability: lockCapability, reasons: [] };
        }
        const reasons = [...(etagCapability?.reasons ?? []), ...lockCapability.reasons];
        return {
          strategy: 'unsupported',
          capability: {
            strategy: 'unsupported',
            etag: etagCapability,
            lock: lockCapability,
            reasons,
          },
          reasons,
        };
      })().finally(() => {
        writeSelection = null;
      });
    }
    const selected = await writeSelection;
    if (selected.strategy !== 'unsupported' && writeState === null) {
      writeState = { strategy: selected.strategy, capability: selected.capability };
    }
    return selected;
  }

  async function ensureCapabilities() {
    const selected = await selectWriteStrategy();
    if (selected.strategy === 'unsupported') {
      throw new VaultError(
        'UNSUPPORTED_CONDITIONAL_WRITES',
        'the WebDAV server enforces neither strong-ETag conditional writes nor exclusive write locks; '
        + 'refusing to write without a verified write protection',
        { capability: selected.capability },
      );
    }
    return selected.capability;
  }

  async function qualifyWriteStrategy() {
    return selectWriteStrategy();
  }

  function digestFromToken(token) {
    if (typeof token !== 'string' || !token.startsWith('digest:')) return null;
    const digest = token.slice('digest:'.length);
    if (!/^[a-f0-9]{64}$/.test(digest)) {
      throw new VaultError('INVALID_OPTION', 'revisionToken carries an invalid digest');
    }
    return digest;
  }

  function expectedTokenMatches(expected, current) {
    if (expected === null) return current.token === null;
    if (typeof expected !== 'string') {
      throw new VaultError('INVALID_OPTION', 'expectedEtag must be a string or null');
    }
    const expectedDigest = digestFromToken(expected);
    if (expectedDigest !== null) return current.digest === expectedDigest;
    if (expected.startsWith('etag:')) {
      return writeState?.strategy === 'etag' && current.etag === expected.slice('etag:'.length);
    }
    if (writeState?.strategy === 'lock') return false;
    return current.etag === expected;
  }

  function lockResult(result, path, body) {
    if (result.status === 'created' || result.status === 'exists') {
      const digest = sha256Hex(body);
      return {
        status: 'applied',
        etag: result.etag ?? null,
        digest,
        revisionToken: `digest:${digest}`,
        ...(result.recovery ? { recovery: result.recovery } : {}),
        ...(result.status === 'exists' ? { recovery: 'verified-exists' } : {}),
      };
    }
    if (result.status === 'collision') {
      return {
        status: 'precondition-failed',
        etag: result.etag ?? null,
        digest: result.digest,
        revisionToken: `digest:${result.digest}`,
        reason: 'representation-collision',
        ...(result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }),
      };
    }
    if (result.status === 'precondition-failed') return result;
    if (result.status === 'denied' || result.status === 'failed') {
      throw davStatusError({ status: result.httpStatus }, 'PUT', path);
    }
    return { status: 'unknown', reason: result.reason ?? 'write-outcome-unknown',
      ...(result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }) };
  }

  async function requestWithUnlockRetry(method, path, options) {
    if (method === 'UNLOCK') {
      for (const wait of [25, 75]) {
        try {
          const response = await transport.request(method, path, options);
          if (!isAmbiguousStatus(response.status)) return response;
        } catch (error) {
          if (!isAmbiguousError(error)) throw error;
        }
        await delay(wait);
      }
    }
    return transport.request(method, path, options);
  }

  const lockWriteTransport = singleFile ? {
    origin: transport.origin,
    urlFor: (path) => transport.urlFor(path),
    request: requestWithUnlockRetry,
  } : transport;

  function createUnderSeedLock(dav, path, body, lock) {
    const conditional = davConditionalHeader(lock, dav.urlFor(path));
    return createIfAbsent({
      request(method, target, options) {
        if (method !== 'PUT') return dav.request(method, target, options);
        if (lock.remainingMs <= 0) throw new DavError('LOCK_EXPIRED', 'the creation lock expired before PUT');
        return dav.request(method, target, { ...options, headers: { ...options.headers, If: conditional } });
      },
    }, path, body);
  }

  async function putLatestWithSeedLock(path, body) {
    const acquired = await acquireExclusiveLock(lockWriteTransport, path, { timeoutSeconds: lockTimeoutSeconds, origin: transport.origin });
    if (acquired.status === 'denied' || acquired.status === 'failed') {
      throw davStatusError({ status: acquired.httpStatus }, 'LOCK', path);
    }
    if (acquired.status !== 'held') {
      return { status: 'precondition-failed', reason: acquired.reason ?? `seed-lock-${acquired.status}` };
    }
    const { lock } = acquired;
    let result;
    try {
      if (lock.lockNullCreated) return { status: 'unknown', reason: 'lock-null-created' };
      const observed = await readUnderLock(transport, path);
      if (observed.status === 'read') return { status: 'precondition-failed', reason: 'already-present' };
      if (observed.status !== 'missing') return { status: 'unknown', reason: observed.reason ?? `seed-read-${observed.status}` };
      const created = await createUnderSeedLock(transport, path, body, lock);
      result = created.status === 'failed' && created.httpStatus === 423
        ? { status: 'precondition-failed', reason: 'locked-by-other' }
        : lockResult(created, path, body);
      return result;
    } finally {
      const released = await releaseLock(lock);
      if (result && released.status !== 'released' && released.status !== 'not-held') {
        result.lockRelease = released.status;
      }
    }
  }

  async function putWithLock(path, body, expectation = {}) {
    if (expectation.create === true) {
      if (singleFile && writeState.capability.seedLock) return putLatestWithSeedLock(path, body);
      const result = await createIfAbsent(transport, path, body);
      return lockResult(result, path, body);
    }
    const expectedDigest = expectation.current?.digest ?? digestFromToken(expectation.token);
    if (expectedDigest === null && expectation.exists !== true) {
      throw new VaultError(
        'INVALID_OPTION',
        'lock write protection requires a content-bound revisionToken (digest:...) or a same-representation read',
      );
    }
    const pre = await readUnderLock(transport, path);
    if (pre.status === 'missing') {
      return { status: 'precondition-failed', etag: null, reason: 'missing' };
    }
    if (pre.status !== 'read') {
      return { status: 'unknown', reason: pre.reason ?? `pre-read-${pre.status}` };
    }
    const acquired = await acquireExclusiveLock(lockWriteTransport, path, {
      timeoutSeconds: lockTimeoutSeconds,
      origin: transport.origin,
      ifMatchExists: true,
    });
    if (acquired.status !== 'held') {
      if (acquired.status === 'missing') {
        return { status: 'precondition-failed', etag: null, reason: 'missing' };
      }
      if (acquired.status === 'locked') {
        return { status: 'precondition-failed', etag: null, reason: 'locked-by-other' };
      }
      if (acquired.status === 'unknown') {
        return {
          status: singleFile ? 'precondition-failed' : 'unknown',
          reason: acquired.reason ?? 'lock-outcome-unknown',
          ...(acquired.httpStatus !== undefined ? { httpStatus: acquired.httpStatus } : {}),
          ...(acquired.cleanup !== undefined ? { lockCleanup: acquired.cleanup } : {}),
        };
      }
      if (acquired.status === 'ambiguous') {
        return {
          status: 'unknown',
          reason: acquired.reason ?? 'lock-proof-ambiguous',
          httpStatus: acquired.httpStatus ?? null,
        };
      }
      if (acquired.status === 'unsupported') {
        return { status: 'unknown', reason: 'lock-unsupported-after-qualification' };
      }
      if (acquired.status === 'denied' || acquired.status === 'failed') {
        throw davStatusError({ status: acquired.httpStatus }, 'LOCK', path);
      }
      return { status: 'precondition-failed', etag: null, reason: 'lock-precondition-failed' };
    }
    if (acquired.lock.lockNullCreated) {
      let targetDisposition = 'created-by-lock';
      try {
        const created = await readUnderLock(transport, path);
        if (created.status === 'read') {
          targetDisposition = created.bytes.length === 0
            ? 'created-by-lock-empty'
            : 'created-by-lock-nonempty';
        }
      } catch {
        targetDisposition = 'created-by-lock-unverified';
      }
      const cleanup = await releaseLock(acquired.lock);
      return {
        status: 'unknown',
        etag: null,
        reason: 'lock-null-created',
        targetDisposition,
        targetMutatedByClient: false,
        ...(cleanup.status !== 'released' && cleanup.status !== 'not-held'
          ? { lockCleanup: cleanup.status }
          : {}),
      };
    }

    let result;
    let thrown = null;
    try {
      const under = await readUnderLock(
        transport,
        path,
        expectedDigest === null ? {} : { expectedDigest },
      );
      if (under.status === 'missing') {
        result = { status: 'precondition-failed', etag: null, reason: 'missing' };
      } else if (under.status === 'stale') {
        result = {
          status: 'precondition-failed',
          etag: under.etag ?? null,
          digest: under.digest,
          revisionToken: `digest:${under.digest}`,
          reason: 'stale-preview',
        };
      } else if (under.status !== 'read') {
        result = { status: 'unknown', reason: under.reason ?? `read-${under.status}` };
      } else {
        const written = await writeUnderLock(transport, path, body, {
          lock: acquired.lock,
          expectedDigest: under.digest,
          refreshLeadMs,
          timeoutSeconds: lockTimeoutSeconds,
        });
        if (written.status === 'applied') {
          const digest = written.digest ?? sha256Hex(body);
          result = {
            status: 'applied',
            etag: written.etag ?? null,
            digest,
            revisionToken: `digest:${digest}`,
            ...(written.recovery ? { recovery: written.recovery } : {}),
          };
        } else if (written.status === 'stale') {
          result = {
            status: 'precondition-failed',
            etag: written.etag ?? null,
            reason: 'stale-preview',
            ...(written.digest ? { digest: written.digest, revisionToken: `digest:${written.digest}` } : {}),
          };
        } else if (written.status === 'locked') {
          result = { status: 'precondition-failed', etag: null, reason: 'locked-by-other' };
        } else if (written.status === 'lock-lost') {
          result = {
            status: 'precondition-failed',
            etag: null,
            reason: 'lock-lost',
            ...(written.cleanup !== undefined ? { lockCleanup: written.cleanup } : {}),
          };
        } else if (written.status === 'missing') {
          result = { status: 'precondition-failed', etag: null, reason: 'missing' };
        } else if (written.status === 'failed' || written.status === 'denied') {
          throw davStatusError({ status: written.httpStatus }, 'PUT', path);
        } else {
          result = { status: 'unknown', reason: written.reason ?? 'write-outcome-unknown' };
        }
      }
    } catch (error) {
      thrown = error;
    } finally {
      const released = await releaseLock(acquired.lock);
      if (result && released.status !== 'released' && released.status !== 'not-held') {
        result.lockRelease = released.status;
      }
      if (thrown !== null && released.status !== 'released' && released.status !== 'not-held') {
        thrown.lockRelease = released.status;
      }
    }
    if (thrown !== null) throw thrown;
    return result;
  }

  async function putMutable(path, bytes, expectation = {}) {
    const body = Buffer.from(bytes);
    if (writeState?.strategy === 'lock') return putWithLock(path, body, expectation);
    let conditions;
    if (expectation.create === true) {
      conditions = { ifNoneMatch: '*' };
    } else {
      let etag = expectation.current?.etag ?? null;
      let portableDigest = null;
      let rawIfMatch = null;
      if (typeof expectation.token === 'string') {
        if (expectation.token.startsWith('etag:')) rawIfMatch = expectation.token.slice('etag:'.length);
        else {
          portableDigest = digestFromToken(expectation.token);
          if (portableDigest === null) rawIfMatch = expectation.token;
        }
      }
      if (portableDigest !== null) {
        let current;
        try {
          current = await readRaw(path);
        } catch {
          return { status: 'unknown', reason: 'portable-validator-read-failed' };
        }
        if (current === null) return { status: 'precondition-failed', reason: 'missing' };
        if (current.digest !== portableDigest) {
          return {
            status: 'precondition-failed',
            reason: 'stale-preview',
            digest: current.digest,
            revisionToken: current.revisionToken,
            etag: current.etag,
          };
        }
        etag = current.etag;
      } else if (rawIfMatch !== null) {
        if (!isStrongIfMatchValue(rawIfMatch)) {
          throw new VaultError(
            'INVALID_VALIDATOR',
            'conditional writes require a strong If-Match wildcard or strong ETag list',
          );
        }
        etag = rawIfMatch;
      }
      if (!isStrongIfMatchValue(etag)) {
        throw new VaultError(
          'INVALID_VALIDATOR',
          'conditional writes require a strong If-Match wildcard or strong ETag list',
        );
      }
      conditions = { ifMatch: etag };
    }
    const result = await putWithConditions(path, body, conditions);
    if (result.status === 'applied') {
      const digest = sha256Hex(body);
      return {
        ...result,
        digest,
        revisionToken: `digest:${digest}`,
      };
    }
    return result;
  }

  async function putImmutable(path, bytes) {
    const body = Buffer.from(bytes);
    if (writeState?.strategy === 'lock') {
      const locked = await createIfAbsent(transport, path, body);
      if (locked.status === 'created') {
        const digest = sha256Hex(body);
        return {
          status: 'created',
          etag: locked.etag ?? null,
          digest,
          revisionToken: `digest:${digest}`,
          ...(locked.recovery ? { recovery: locked.recovery } : {}),
        };
      }
      if (locked.status === 'exists') {
        const digest = sha256Hex(body);
        return { status: 'exists', etag: locked.etag ?? null, digest };
      }
      if (locked.status === 'collision') {
        return {
          status: 'collision',
          etag: locked.etag ?? null,
          digest: locked.digest,
          revisionToken: `digest:${locked.digest}`,
        };
      }
      if (locked.status === 'denied' || locked.status === 'failed') {
        throw davStatusError({ status: locked.httpStatus }, 'PUT', path);
      }
      return { status: 'unknown', reason: locked.reason ?? 'immutable-outcome-unknown' };
    }
    const result = await putWithConditions(path, body, { ifNoneMatch: '*' });
    if (result.status === 'applied') {
      return {
        status: 'created',
        etag: result.etag,
        ...(result.recovery ? { recovery: result.recovery } : {}),
        ...(result.retryStatus !== undefined ? { retryStatus: result.retryStatus } : {}),
      };
    }
    if (result.status === 'precondition-failed') {
      let existing;
      try {
        existing = await readRaw(path);
      } catch {
        return { status: 'unknown', reason: 'immutable-read-failed' };
      }
      if (existing === null) return { status: 'unknown', reason: 'immutable-read-missing' };
      if (bytesEqual(existing.bytes, body)) return { status: 'exists', etag: existing.etag };
      return { status: 'collision', etag: existing.etag };
    }
    return result;
  }

  async function missingHeadState() {
    const [snapshots, history, revisions] = await Promise.all([
      listCollection(paths.snapshots, { requireCollection: true }),
      listCollection(paths.history, { requireCollection: true }),
      listCollection(paths.revisions, { requireCollection: true }),
    ]);
    if (history.length > 1 || snapshots.some(({ href }) => href.endsWith('/head.json'))) return 'missing-head';
    return revisions.length > 1 ? 'initializing' : 'empty';
  }

  async function readHead(readOptions = {}) {
    const inspectMissing = readOptions.inspectMissing === true;
    const options = inspectMissing ? { ...readOptions, allowMissingEtag: true } : readOptions;
    const describeSpace = (spaceState) => inspectMissing ? { spaceState, empty: spaceState === 'empty' } : {};
    let raw = await readRaw(paths.head, options);
    if (raw === null) {
      const spaceState = inspectMissing ? await missingHeadState() : 'empty';
      if (spaceState !== 'empty') raw = await readRaw(paths.head, options);
      if (raw === null) {
        return { head: null, etag: null, token: null, revisionToken: null, raw: null, invalid: null, ...describeSpace(spaceState) };
      }
    }
    if (raw.bytes.length > MAX_HEAD_BYTES) {
      return {
        ...describeSpace('invalid'),
        head: null,
        etag: raw.etag,
        token: raw.token,
        revisionToken: raw.revisionToken,
        raw: raw.bytes,
        invalid: {
          reason: 'head-too-large',
          bytes: raw.bytes,
          etag: raw.etag,
          digest: raw.digest,
          token: raw.token,
          revisionToken: raw.revisionToken,
        },
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.bytes.toString('utf8'));
    } catch {
      return {
        ...describeSpace('invalid'),
        head: null,
        etag: raw.etag,
        token: raw.token,
        revisionToken: raw.revisionToken,
        raw: raw.bytes,
        invalid: {
          reason: 'invalid-json',
          bytes: raw.bytes,
          etag: raw.etag,
          digest: raw.digest,
          token: raw.token,
          revisionToken: raw.revisionToken,
        },
      };
    }
    const reason = validateHeadValue(parsed);
    if (reason !== null) {
      return {
        ...describeSpace('invalid'),
        head: null,
        etag: raw.etag,
        token: raw.token,
        revisionToken: raw.revisionToken,
        raw: raw.bytes,
        invalid: {
          reason,
          bytes: raw.bytes,
          etag: raw.etag,
          digest: raw.digest,
          token: raw.token,
          revisionToken: raw.revisionToken,
        },
      };
    }
    return {
      ...describeSpace('ready'),
      head: parsed,
      etag: raw.etag,
      token: raw.token,
      revisionToken: raw.revisionToken,
      digest: raw.digest,
      raw: raw.bytes,
      invalid: null,
    };
  }

  async function listCollection(path, { requireCollection = false } = {}) {
    let response;
    try {
      response = await transport.propfind(path, '1', { maxResponseBytes: maxDiscoveryBytes });
    } catch (error) {
      if (error instanceof DavError && error.code === 'RESPONSE_TOO_LARGE') {
        throw new VaultError(
          'DAV_DISCOVERY_TOO_LARGE',
          'DAV discovery response exceeds the configured discovery budget',
          { limit: maxDiscoveryBytes, path },
        );
      }
      throw error;
    }
    if (response.status === 404) return [];
    await requireSuccess(response, 'PROPFIND', path);
    const basePrefix = transport.basePath === '/' ? '' : transport.basePath.replace(/\/$/, '');
    const expectedPath = canonicalPathname(`${basePrefix}${path}`);
    const entries = parseMultiStatus(response.bytes.toString('utf8'), {
      origin: transport.origin,
      expectedPath,
    });
    if (requireCollection && (response.status !== 207
      || !entries.some((entry) => entry.href === expectedPath && entry.collection))) {
      throw new VaultError('DAV_DISCOVERY_INVALID', 'DAV response does not prove the requested collection', { path });
    }
    return entries;
  }

  async function listRevisions() {
    const entries = await listCollection(paths.revisions);
    const revisions = [];
    const seenIds = new Set();
    for (const entry of entries) {
      if (entry.collection) continue;
      const name = entry.href.slice(entry.href.lastIndexOf('/') + 1);
      if (!name.endsWith('.seal')) continue;
      const id = name.slice(0, -5);
      if (!REVISION_ID_PATTERN.test(id)) continue;
      if (seenIds.has(id)) {
        throw new VaultError('DAV_DISCOVERY_INVALID', 'DAV listing aliases a revision identity', { id });
      }
      seenIds.add(id);
      revisions.push({ id, etag: entry.etag, size: entry.size });
    }
    return revisions.sort((left, right) => left.id.localeCompare(right.id));
  }

  async function listHistory() {
    const entries = await listCollection(paths.history);
    const records = [];
    const seenIds = new Set();
    for (const entry of entries) {
      if (entry.collection) continue;
      const name = entry.href.slice(entry.href.lastIndexOf('/') + 1);
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!REVISION_ID_PATTERN.test(id)) continue;
      if (seenIds.has(id)) {
        throw new VaultError('DAV_DISCOVERY_INVALID', 'DAV listing aliases a history identity', { id });
      }
      seenIds.add(id);
      const record = { id, etag: entry.etag, bytes: null, head: null, invalidReason: null };
      try {
        const raw = await readRaw(`${paths.history}${id}.json`);
        if (raw === null) {
          record.invalidReason = 'missing';
          records.push(record);
          continue;
        }
        record.bytes = raw.bytes;
        record.etag = raw.etag;
        if (sha256Hex(raw.bytes) !== id) {
          record.invalidReason = 'digest-mismatch';
          records.push(record);
          continue;
        }
        const parsed = JSON.parse(raw.bytes.toString('utf8'));
        const reason = validateHeadValue(parsed);
        if (reason === null) record.head = parsed;
        else record.invalidReason = reason;
      } catch (error) {
        if (error instanceof VaultError || error instanceof DavError) {
          record.invalidReason = error.code === 'AUTH' || error.code === 'FORBIDDEN' ? error.code : 'read-failed';
        } else {
          record.invalidReason = 'read-failed';
        }
      }
      records.push(record);
    }
    return records.sort((left, right) => left.id.localeCompare(right.id));
  }

  async function listPeerIds() {
    const entries = await listCollection(paths.peers);
    const ids = [];
    const seenIds = new Set();
    for (const entry of entries) {
      if (entry.collection) continue;
      const name = entry.href.slice(entry.href.lastIndexOf('/') + 1);
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!DEVICE_ID_PATTERN.test(id)) continue;
      if (seenIds.has(id)) {
        throw new VaultError('DAV_DISCOVERY_INVALID', 'DAV listing aliases a peer identity', { id });
      }
      seenIds.add(id);
      ids.push(id);
    }
    return ids.sort();
  }

  async function readRevision(revisionId) {
    validateRevisionId(revisionId);
    const raw = await readRaw(`${paths.revisions}${revisionId}.seal`, { allowMissingEtag: true });
    if (raw === null) {
      throw new VaultError('REVISION_NOT_FOUND', `remote revision ${revisionId} does not exist`);
    }
    if (sha256Hex(raw.bytes) !== revisionId) {
      throw new VaultError('REVISION_INTEGRITY', `remote revision ${revisionId} does not match its content hash`);
    }
    return {
      id: revisionId,
      bytes: raw.bytes,
      etag: raw.etag,
      digest: raw.digest,
      revisionToken: raw.token,
    };
  }

  async function readRevisionStatus(revisionId) {
    if (typeof revisionId !== 'string' || !REVISION_ID_PATTERN.test(revisionId)) {
      return { status: 'malformed' };
    }
    let response;
    try {
      response = await transport.get(`${paths.revisions}${revisionId}.seal`);
    } catch (error) {
      if (error instanceof DavError && error.code === 'RESPONSE_TOO_LARGE') {
        return { status: 'too-large' };
      }
      return { status: 'unavailable' };
    }
    if (response.status === 404) return { status: 'missing' };
    if (response.status === 401) return { status: 'auth' };
    if (response.status === 403) return { status: 'forbidden' };
    if (response.headers.get('content-range') !== null || response.status === 206
      || response.status === 202 || response.status === 204 || response.status === 207) {
      return { status: 'incomplete', httpStatus: response.status };
    }
    if (response.status !== 200) {
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        return { status: 'unavailable', httpStatus: response.status };
      }
      return { status: 'unavailable', httpStatus: response.status };
    }
    const bytes = Buffer.from(response.bytes ?? []);
    if (bytes.length > maxRevisionBytes) return { status: 'too-large', bytes: bytes.length };
    const digest = sha256Hex(bytes);
    const base = {
      bytes,
      digest,
      etag: response.etag ?? null,
      revisionToken: `digest:${digest}`,
    };
    return digest === revisionId
      ? { status: 'ok', ...base }
      : { status: 'hash-mismatch', ...base };
  }

  async function readPeer(deviceIdToRead) {
    validateDeviceId(deviceIdToRead);
    return readRaw(`${paths.peers}${deviceIdToRead}.json`, { allowMissingEtag: true });
  }

  async function prepareStrongPeerConditions(path, conditions) {
    const prepared = { ...conditions };
    if (prepared.ifMatch === undefined) return { conditions: prepared };
    let etag = prepared.ifMatch;
    if (etag.startsWith('etag:')) etag = etag.slice('etag:'.length);
    const portableDigest = digestFromToken(prepared.ifMatch);
    if (portableDigest !== null) {
      let current;
      try {
        current = await readRaw(path);
      } catch {
        return { result: { status: 'unknown', reason: 'portable-validator-read-failed' } };
      }
      if (current === null) return { result: { status: 'precondition-failed', reason: 'missing' } };
      if (current.digest !== portableDigest) {
        return {
          result: {
            status: 'precondition-failed',
            reason: 'stale-preview',
            digest: current.digest,
            revisionToken: current.revisionToken,
            etag: current.etag,
          },
        };
      }
      etag = current.etag;
    }
    if (!isStrongIfMatchValue(etag)) {
      throw new VaultError(
        'INVALID_VALIDATOR',
        'peer conditionals require a strong If-Match wildcard or strong ETag list',
      );
    }
    if (prepared.ifNoneMatch !== undefined && !isValidIfNoneMatchValue(prepared.ifNoneMatch)) {
      throw new VaultError(
        'INVALID_VALIDATOR',
        'peer conditionals require a strong If-None-Match wildcard or strong ETag list',
      );
    }
    prepared.ifMatch = etag;
    return { conditions: prepared };
  }

  async function putPeerWithLock(path, bytes, conditions) {
    if (conditions.ifMatch !== undefined && conditions.ifNoneMatch !== undefined) {
      throw new VaultError(
        'INVALID_OPTION',
        'lock strategy cannot enforce If-Match and If-None-Match on the same peer write',
      );
    }
    if (conditions.ifNoneMatch !== undefined && conditions.ifNoneMatch !== '*') {
      throw new VaultError('INVALID_OPTION', 'lock strategy only supports If-None-Match: * for peer creates');
    }
    if (conditions.ifNoneMatch === '*') return putMutable(path, bytes, { create: true });
    if (conditions.ifMatch === '*') return putMutable(path, bytes, { exists: true });
    if (digestFromToken(conditions.ifMatch) !== null) {
      return putMutable(path, bytes, { token: conditions.ifMatch });
    }
    throw new VaultError(
      'INVALID_OPTION',
      'lock strategy requires a digest revisionToken for peer updates; a raw ETag is not content-bound',
    );
  }

  async function putPeer(deviceIdToWrite, bytes, conditions = {}) {
    validateDeviceId(deviceIdToWrite);
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
      throw new VaultError('INVALID_OPTION', 'peer record must be a Buffer or Uint8Array');
    }
    const capturedConditions = captureConditions(conditions);
    const peerBytes = Buffer.from(bytes);
    assertMetadataSize('peer', peerBytes);
    await ensureCapabilities();
    const peerPath = `${paths.peers}${deviceIdToWrite}.json`;
    let result;
    if (writeState?.strategy === 'lock') {
      result = await putPeerWithLock(peerPath, peerBytes, capturedConditions);
    } else {
      const prepared = await prepareStrongPeerConditions(peerPath, capturedConditions);
      result = prepared.result ?? await putWithConditions(peerPath, peerBytes, prepared.conditions);
    }
    if (result.status === 'applied' && writeState?.strategy !== 'lock') {
      const digest = sha256Hex(peerBytes);
      result = {
        ...result,
        digest,
        revisionToken: `digest:${digest}`,
      };
    }
    if (result.status === 'applied') {
      return {
        status: 'applied',
        etag: result.etag,
        revisionToken: result.revisionToken,
        ...(result.recovery ? { recovery: result.recovery } : {}),
        ...(result.retryStatus !== undefined ? { retryStatus: result.retryStatus } : {}),
        ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
      };
    }
    if (result.status === 'precondition-failed') {
      return {
        status: 'conflict',
        etag: result.etag,
        revisionToken: result.revisionToken,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
        ...(result.lockCleanup !== undefined ? { lockCleanup: result.lockCleanup } : {}),
      };
    }
    return result;
  }

  const memoryProbes = new Map();
  let probeTail = Promise.resolve();

  async function withProbeJournal(work) {
    const directory = options.probeStateDir;
    if (directory === undefined) {
      const result = probeTail.then(() => work(memoryProbes, async () => {}));
      probeTail = result.catch(() => {});
      return result;
    }
    if (typeof directory !== 'string' || directory.length === 0
      || process.platform !== 'darwin' || typeof transport.urlFor !== 'function') {
      throw new VaultError('PROBE_STATE_UNAVAILABLE', 'durable probe cleanup requires local macOS state and a bound DAV collection');
    }
    const binding = sha256Hex(Buffer.from(transport.urlFor('/')));
    const base = resolve(directory, `dav-probes-${binding}`);
    const state = `${base}.json`;
    const privateFile = async (handle) => {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
        throw new VaultError('PROBE_STATE_INVALID', 'the probe cleanup journal must be a private regular file');
      }
      return info;
    };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let lock;
    try {
      const exclusiveLock = 0x20; // O_EXLOCK on Darwin.
      lock = await open(`${base}.lock`, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW
        | constants.O_NONBLOCK | exclusiveLock, 0o600);
    } catch (error) {
      if (error?.code === 'EAGAIN' || error?.code === 'EWOULDBLOCK') {
        throw new VaultError('PROBE_STATE_BUSY', 'probe qualification is already in progress');
      }
      throw error;
    }
    try {
      await privateFile(lock);
      let saved = [];
      const handle = await open(state, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch((error) => { if (error?.code !== 'ENOENT') throw error; });
      if (handle !== undefined) {
        try {
          if ((await privateFile(handle)).size > MAX_PROBE_STATE_BYTES) throw new Error('state exceeds the limit');
          const buffer = Buffer.alloc(MAX_PROBE_STATE_BYTES + 1);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          if (bytesRead > MAX_PROBE_STATE_BYTES) throw new Error('state exceeds the limit');
          saved = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
        } catch {
          throw new VaultError('PROBE_STATE_INVALID', 'the probe cleanup journal cannot be verified');
        } finally {
          await handle.close();
        }
      }
      if (!Array.isArray(saved) || saved.length > MAX_PROBE_RECORDS || saved.some(record => !record
        || typeof record.path !== 'string' || !PROBE_PATH.test(record.path)
        || !Array.isArray(record.digests) || record.digests.length > 8
        || !record.digests.every(digest => typeof digest === 'string' && REVISION_ID_PATTERN.test(digest)))) {
        throw new VaultError('PROBE_STATE_INVALID', 'the probe cleanup journal is malformed');
      }
      const records = new Map(saved.map(record => [record.path, record]));
      return await work(records, () => replaceFileDurable(state, Buffer.from(JSON.stringify([...records.values()]))));
    } finally {
      await lock.close();
    }
  }

  function isRetryableProbeStatus(status) {
    return status === undefined || isSuccess(status) || isAmbiguousStatus(status) || [404, 409, 412, 423].includes(status);
  }

  async function clearProbeFile({ path, digests }) {
    const readProbe = async () => {
      try {
        const value = await readRaw(path, { allowMissingEtag: true, allowWeakForRead: true, maxResponseBytes: 1024 });
        if (value === null || !digests.includes(value.digest)) return { status: 'gone' };
        return { status: 'owned', value };
      } catch (error) {
        if (error?.code === 'RESPONSE_TOO_LARGE') return { status: 'gone' };
        return { status: 'unknown', httpStatus: error?.status };
      }
    };
    const removeProbe = async (headers, lock) => {
      const veto = await transport.delete(path, { ...headers, 'If-Match': '"dshsync-probe-impossible-validator"' });
      if (veto.status !== 412) return veto.status;
      const verified = await readProbe();
      if (verified.status !== 'owned') return verified.httpStatus;
      if (lock ? lock.remainingMs <= 0 : verified.value.etag !== headers['If-Match']) return 412;
      return (await transport.delete(path, headers)).status;
    };

    const observed = await readProbe();
    if (observed.status !== 'owned') return observed;
    let httpStatus;
    try {
      if (observed.value.strongEtag) {
        httpStatus = await removeProbe({ 'If-Match': observed.value.etag });
      } else {
        const acquired = await acquireExclusiveLock(lockWriteTransport, path, {
          ifMatchExists: true, timeoutSeconds: lockTimeoutSeconds, origin: transport.origin,
        });
        if (acquired.status === 'held') {
          const { lock } = acquired;
          try {
            const current = await readProbe();
            httpStatus = current.httpStatus;
            if (!lock.lockNullCreated && current.status === 'owned' && lock.remainingMs > 0) {
              httpStatus = await removeProbe({ If: davConditionalHeader(lock, transport.urlFor(path)) }, lock);
            }
          } finally {
            await releaseLock(lock);
          }
        } else {
          httpStatus = acquired.httpStatus;
        }
      }
    } catch (error) {
      httpStatus = error?.status;
    }
    const verified = await readProbe();
    if (verified.status === 'gone') return verified;
    return {
      status: 'unknown',
      httpStatus: isRetryableProbeStatus(httpStatus) ? verified.httpStatus ?? httpStatus : httpStatus,
    };
  }

  async function clearPendingProbes(records, persist) {
    const pending = new Map(records);
    for (const backoff of [0, 100, 220, 480]) {
      if (pending.size === 0) break;
      if (backoff > 0) await delay(backoff + randomInt(backoff));
      for (const [path, evidence] of pending) {
        const result = await clearProbeFile(evidence);
        if (result.status === 'gone') {
          records.delete(path);
          await persist();
          pending.delete(path);
        } else if (!isRetryableProbeStatus(result.httpStatus)) {
          pending.delete(path);
        }
      }
    }
    if (records.size > 0) {
      throw new VaultError('PROBE_CLEANUP_FAILED', 'could not verify cleanup of WebDAV probe files', {
        path: records.keys().next().value, remaining: records.size,
      });
    }
  }

  function cleanupProbeResidue() {
    return withProbeJournal(clearPendingProbes);
  }

  function withLatestProbe(work) {
    return withProbeJournal(async (records, persist) => {
      await clearPendingProbes(records, persist);
      const target = async (path, bodies = []) => {
        const existing = await transport.get(path, { maxResponseBytes: 1024 });
        if (existing.status !== 404) throw davStatusError(existing, 'GET', path);
        const evidence = { path, digests: bodies.map(sha256Hex) };
        records.set(path, evidence);
        await persist();
        return evidence;
      };
      const remember = async (evidence, body) => {
        const digest = sha256Hex(body);
        if (!evidence.digests.includes(digest)) {
          evidence.digests.push(digest);
          await persist();
        }
      };
      try {
        return await work({ target, remember });
      } finally {
        await clearPendingProbes(records, persist);
      }
    });
  }

  async function probeConcurrentCreation(journal) {
    const path = `/.dshsync-probe-${randomUUID()}.probe`;
    const nonce = randomUUID();
    const bodies = [Buffer.from(`${nonce}:create-a`), Buffer.from(`${nonce}:create-b`)];
    await journal.target(path, bodies);
    const results = await Promise.allSettled(bodies.map((body) => transport.put(path, body, { 'If-None-Match': '*' })));
    const statuses = results.map((result) => result.status === 'fulfilled' ? result.value.status : null);
    const winner = statuses.findIndex(isCompletedPutStatus);
    if (winner === -1 || statuses[1 - winner] !== 412) return false;
    const stored = await readRaw(path, { allowMissingEtag: true, allowWeakForRead: true });
    return stored !== null && bytesEqual(stored.bytes, bodies[winner]);
  }

  async function probeSeedLock(dav) {
    const path = '/seed-lock.dav';
    const acquired = await acquireExclusiveLock(dav, path, { timeoutSeconds: lockTimeoutSeconds, origin: transport.origin });
    if (acquired.status !== 'held') return false;
    const { lock } = acquired;
    try {
      if (lock.lockNullCreated || (await readUnderLock(dav, path)).status !== 'missing') return false;
      const ownerToken = /\(<([^<>]+)>\)$/.exec(davConditionalHeader(lock))?.[1];
      let rejectedToken;
      const contender = { ...dav, async request(method, target, requestOptions) {
        const response = await dav.request(method, target, requestOptions);
        if (method === 'LOCK' && isSuccess(response.status)) rejectedToken = response.headers.get('lock-token');
        return response;
      } };
      const competing = await acquireExclusiveLock(contender, path, { timeoutSeconds: lockTimeoutSeconds, origin: transport.origin });
      if (competing.status === 'held') await releaseLock(competing.lock);
      else if (typeof rejectedToken === 'string' && /^<[A-Za-z0-9._:/-]{1,512}>$/.test(rejectedToken)
        && rejectedToken !== `<${ownerToken}>`) {
        await dav.request('UNLOCK', path, { headers: { 'Lock-Token': rejectedToken } });
      }
      if (competing.status !== 'locked') return false;
      const body = Buffer.from(`${randomUUID()}:seed-lock-probe`);
      const rejected = await dav.request('PUT', path, { headers: { 'If-None-Match': '*' }, body });
      if (![412, 423].includes(rejected.status) || (await readUnderLock(dav, path)).status !== 'missing') return false;
      return (await createUnderSeedLock(dav, path, body, lock)).status === 'created';
    } finally {
      await releaseLock(lock);
    }
  }

  async function probeLatestLockWrites(journal) {
    const prefix = `/.dshsync-probe-${randomUUID()}-`;
    const mapped = (path) => `${prefix}${path.slice(1)}`;
    const targets = new Map();
    const probeLocks = new Map();
    let interrupted = false;
    const probeTransport = {
      origin: transport.origin,
      urlFor: (path) => transport.urlFor(mapped(path)),
      async request(method, path, requestOptions) {
        const target = mapped(path);
        let evidence = targets.get(target);
        const firstMutation = (method === 'LOCK' || method === 'PUT') && evidence === undefined;
        if (firstMutation) {
          evidence = await journal.target(target, method === 'PUT' ? [requestOptions.body] : []);
          targets.set(target, evidence);
        } else if (method === 'PUT') {
          await journal.remember(evidence, requestOptions.body);
        }
        const response = await requestWithUnlockRetry(method, target, requestOptions);
        if (isAmbiguousStatus(response.status)) interrupted = true;
        if (method === 'LOCK' && (response.status === 200 || response.status === 201)) {
          const token = response.headers.get('lock-token');
          if (token !== null && /^<[a-z][a-z0-9+.-]*:[^<>\s]+>$/iu.test(token)) probeLocks.set(token, target);
          if (firstMutation && response.status === 201) await journal.remember(evidence, Buffer.alloc(0));
        }
        if (method === 'UNLOCK' && [200, 204, 400, 404, 409].includes(response.status)) {
          probeLocks.delete(requestOptions.headers['Lock-Token']);
        }
        return response;
      },
    };
    try {
      const capability = await probeLockWrites(probeTransport, {
        probePrefix: '/', origin: transport.origin, cleanup: false, probeNonce: randomUUID(),
      });
      const seedLock = capability.supported && await probeSeedLock(probeTransport);
      const supported = capability.supported && (seedLock || await probeConcurrentCreation(journal));
      const reasons = capability.supported && !supported
        ? [...capability.reasons, 'concurrent-create-not-enforced'] : capability.reasons;
      return { ...capability, supported, reasons, seedLock, interrupted };
    } finally {
      for (const [token, target] of probeLocks) {
        await requestWithUnlockRetry('UNLOCK', target, { headers: { 'Lock-Token': token } });
      }
    }
  }

  async function probeConditionalWrites() {
    await ensureNamespace();
    return singleFile ? withLatestProbe(runEtagProbe) : runEtagProbe();
  }

  async function runEtagProbe(journal) {
    const probePath = singleFile ? `/.dshsync-probe-${randomUUID()}.probe` : `${paths.probe}${randomUUID()}.probe`;
    const reasons = [];
    const wrongEtag = `"${'0'.repeat(64)}"`;
    let immutableCreate = false;
    let strongEtags = false;
    let etagSource = null;
    let create = null;

    const observe = async (expected) => {
      try {
        const current = await readRaw(probePath);
        if (current === null || !bytesEqual(current.bytes, expected)) {
          reasons.push('probe-content-mismatch');
          return null;
        }
        if (!isStrongEtag(current.rawEtag)) {
          reasons.push(typeof current.rawEtag === 'string' && current.rawEtag.startsWith('W/')
            ? 'weak-etags'
            : 'etag-unavailable');
          return null;
        }
        return current;
      } catch (error) {
        if (error instanceof DavError && error.code === 'MISSING_ETAG') {
          reasons.push(typeof error.etag === 'string' && error.etag.startsWith('W/') ? 'weak-etags' : 'etag-unavailable');
          return null;
        }
        throw error;
      }
    };

    const bodies = {
      create: Buffer.from('probe-1'),
      duplicate: Buffer.from('probe-2'),
      wrong: Buffer.from('probe-3'),
      update: Buffer.from('probe-4'),
      stale: Buffer.from('probe-5'),
    };
    if (journal !== undefined) {
      const nonce = Buffer.from(`${randomUUID()}:`);
      for (const name of Object.keys(bodies)) bodies[name] = Buffer.concat([nonce, bodies[name]]);
      await journal.target(probePath, Object.values(bodies));
    }

    const requireUnchanged = async (label, expectedBytes, expectedEtag) => {
      try {
        const current = await readRaw(probePath);
        if (current === null
          || !bytesEqual(current.bytes, expectedBytes)
          || current.rawEtag !== expectedEtag) {
          reasons.push(`${label}-mutated`);
        }
      } catch {
        reasons.push(`${label}-unreadable`);
      }
    };

    try {
      create = await transport.put(probePath, bodies.create, { 'If-None-Match': '*' });
      if (create.status === 401 || create.status === 403) {
        throw davStatusError(create, 'PUT', probePath);
      }
      if (!isSuccess(create.status)) {
        reasons.push(`probe-create-${create.status}`);
      } else {
        const first = await observe(bodies.create);
        const firstEtag = first?.rawEtag ?? null;
        if (firstEtag !== null) etagSource = 'get';
        if (firstEtag === null) {
          // observe() already recorded the reason.
        } else {
          const duplicate = await transport.put(probePath, bodies.duplicate, { 'If-None-Match': '*' });
          immutableCreate = duplicate.status === 412;
          if (!immutableCreate) reasons.push(`if-none-match-not-enforced-${duplicate.status}`);
          await requireUnchanged('if-none-match', bodies.create, firstEtag);

          const wrong = await transport.put(probePath, bodies.wrong, { 'If-Match': wrongEtag });
          if (wrong.status !== 412) reasons.push(`if-match-not-enforced-${wrong.status}`);
          await requireUnchanged('if-match', bodies.create, firstEtag);

          const update = await transport.put(probePath, bodies.update, { 'If-Match': firstEtag });
          if (!isSuccess(update.status)) {
            reasons.push(`if-match-update-${update.status}`);
          } else {
            const second = await observe(bodies.update);
            const secondEtag = second?.rawEtag ?? null;
            if (secondEtag === null) {
              // observe() already recorded the reason.
            } else if (secondEtag === firstEtag) {
              reasons.push('etag-not-refreshed');
            }

            const stale = await transport.put(probePath, bodies.stale, { 'If-Match': firstEtag });
            if (stale.status !== 412) reasons.push(`stale-if-match-not-enforced-${stale.status}`);
            if (secondEtag !== null) {
              await requireUnchanged('stale-if-match', bodies.update, secondEtag);
            }

            strongEtags = isStrongEtag(firstEtag) && isStrongEtag(secondEtag);
            if (!strongEtags) reasons.push('weak-etags');
          }
        }
      }
    } finally {
      if (!singleFile) {
        try {
          await transport.delete(probePath);
        } catch {
          // Best-effort cleanup; the probe is isolated and never carries snapshot data.
        }
      }
    }

    if (singleFile && reasons.length === 0 && strongEtags && !(await probeConcurrentCreation(journal))) {
      immutableCreate = false;
      reasons.push('concurrent-create-not-enforced');
    }
    return {
      conditionalWrites: reasons.length === 0
        && create !== null
        && isSuccess(create.status)
        && strongEtags,
      immutableCreate,
      strongEtags,
      etagSource,
      reasons,
    };
  }

  async function historyMatches(headBytes) {
    try {
      const raw = await readRaw(`${paths.history}${sha256Hex(headBytes)}.json`);
      return raw !== null && bytesEqual(raw.bytes, headBytes);
    } catch {
      return false;
    }
  }

  async function recordHistory(headBytes) {
    if (headBytes.length > maxMetadataBytes) return false;
    try {
      const result = await putImmutable(`${paths.history}${sha256Hex(headBytes)}.json`, headBytes);
      return result.status === 'created' || result.status === 'exists';
    } catch {
      return false;
    }
  }

  function checkedSealedBytes(input) {
    if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
      throw new VaultError('INVALID_SEALED_BYTES', 'sealedBytes must be a Buffer or Uint8Array');
    }
    const sealedBytes = Buffer.from(input);
    if (sealedBytes.length === 0) {
      throw new VaultError('INVALID_SEALED_BYTES', 'sealedBytes must not be empty');
    }
    if (sealedBytes.length > maxRevisionBytes) {
      throw new VaultError(
        'REVISION_TOO_LARGE',
        `sealed revision exceeds the readable limit of ${maxRevisionBytes} bytes`,
        { bytes: sealedBytes.length, limit: maxRevisionBytes },
      );
    }
    let header;
    try {
      header = inspectSealHeader(sealedBytes);
    } catch (error) {
      if (error instanceof SealError) {
        throw new VaultError('INVALID_SEALED_BYTES', 'sealedBytes is not a supported sealed envelope', {
          reason: error.code,
        });
      }
      throw error;
    }
    if (header.ciphertextLength !== header.plaintextLength) {
      throw new VaultError('INVALID_SEALED_BYTES', 'sealedBytes has inconsistent envelope framing');
    }
    return sealedBytes;
  }

  function makeHead(revision, parent, publisherDeviceId) {
    const head = {
      format: 'dshsync.head/1',
      generation: randomUUID(),
      revision,
      parent,
      deviceId: publisherDeviceId,
      createdAt: now().toISOString(),
    };
    const invalid = validateHeadValue(head);
    if (invalid !== null) throw new VaultError('INVALID_OPTION', `generated head is invalid: ${invalid}`);
    const bytes = Buffer.from(JSON.stringify(head), 'utf8');
    assertMetadataSize('head', bytes);
    return { head, bytes };
  }

  async function publish(publishOptions = {}) {
    const sealedBytes = checkedSealedBytes(publishOptions.sealedBytes);
    const publisherDeviceId = publishOptions.deviceId === undefined
      ? deviceId
      : publishOptions.deviceId;
    if (publisherDeviceId === null || publisherDeviceId === undefined) {
      throw new VaultError('DEVICE_ID_REQUIRED', 'a stable deviceId is required to publish');
    }
    validateDeviceId(publisherDeviceId);
    const expectedEtag = publishOptions.expectedEtag;
    if (expectedEtag !== undefined && expectedEtag !== null && typeof expectedEtag !== 'string') {
      throw new VaultError('INVALID_OPTION', 'expectedEtag must be a string or null');
    }

    await ensureNamespace();
    await ensureCapabilities();
    const current = await readHead();
    if (current.invalid !== null) {
      throw new VaultError('INVALID_HEAD', 'the remote head is invalid; explicit repair is required', { invalid: { ...current.invalid } });
    }
    const revisionId = sha256Hex(sealedBytes);
    if (expectedEtag !== undefined) {
      const expected = expectedEtag;
      if (!expectedTokenMatches(expected, current)) {
        return {
          status: 'conflict',
          revisionId: null,
          head: current.head,
          etag: current.etag,
          revisionToken: current.token,
          expectedEtag: expected,
          reason: writeState?.strategy === 'lock' && digestFromToken(String(expected)) === null
            ? 'legacy-validator-not-content-bound'
            : 'expected-revision-token-mismatch',
        };
      }
    }

    if (current.head !== null && current.head.revision === revisionId) {
      await readRevision(revisionId);
      const historyRecorded = await historyMatches(current.raw);
      return {
        status: 'unchanged',
        revisionId,
        revision: { status: 'exists' },
        head: current.head,
        etag: current.etag,
        revisionToken: current.token,
        historyRecorded,
      };
    }

    const { head, bytes: headBytes } = makeHead(revisionId, current.head?.revision ?? null, publisherDeviceId);

    const revision = await putImmutable(`${paths.revisions}${revisionId}.seal`, sealedBytes);
    if (revision.status === 'collision') {
      throw new VaultError('REVISION_COLLISION', `remote revision ${revisionId} contains different bytes`);
    }
    if (revision.status === 'unknown') {
      return {
        status: 'unknown',
        revisionId,
        revision,
        reason: revision.reason ?? 'revision-outcome-unknown',
        head: current.head,
        etag: current.etag,
        revisionToken: current.token,
        ...(revision.retryStatus !== undefined ? { retryStatus: revision.retryStatus } : {}),
      };
    }

    const headResult = current.raw === null
      ? await putMutable(paths.head, headBytes, { create: true })
      : await putMutable(paths.head, headBytes, { current });

    if (headResult.status === 'applied') {
      const historyRecorded = await recordHistory(headBytes);
      return {
        status: 'applied',
        revisionId,
        revision,
        head,
        etag: headResult.etag,
        revisionToken: headResult.revisionToken,
        historyRecorded,
        ...(headResult.recovery ? { recovery: headResult.recovery } : {}),
        ...(headResult.retryStatus !== undefined ? { retryStatus: headResult.retryStatus } : {}),
        ...(headResult.lockRelease !== undefined ? { lockRelease: headResult.lockRelease } : {}),
      };
    }
    if (headResult.status === 'precondition-failed') {
      const latest = await readHead();
      return {
        status: 'conflict',
        revisionId,
        revision,
        head: latest.head,
        etag: latest.etag,
        revisionToken: latest.token,
        expectedEtag: current.token,
        reason: headResult.reason ?? 'head-precondition-failed',
        ...(headResult.lockRelease !== undefined ? { lockRelease: headResult.lockRelease } : {}),
        ...(headResult.lockCleanup !== undefined ? { lockCleanup: headResult.lockCleanup } : {}),
        ...(latest.invalid ? { invalidHead: { ...latest.invalid } } : {}),
      };
    }
    return {
      status: 'unknown',
      revisionId,
      revision,
      reason: headResult.reason ?? 'head-outcome-unknown',
      head: current.head,
      etag: current.etag,
      revisionToken: current.token,
      ...(headResult.retryStatus !== undefined ? { retryStatus: headResult.retryStatus } : {}),
      ...(headResult.lockRelease !== undefined ? { lockRelease: headResult.lockRelease } : {}),
      ...(headResult.lockCleanup !== undefined ? { lockCleanup: headResult.lockCleanup } : {}),
    };
  }

  async function verifyConnection() {
    try {
      const optionsResponse = await transport.options(paths.root);
      if (!isSuccess(optionsResponse.status)) {
        throw davStatusError(optionsResponse, 'OPTIONS', paths.root);
      }
      const dav = optionsResponse.headers.get('dav');
      let namespaceReady = false;
      const propfind = await transport.propfind(paths.root, '0', {
        maxResponseBytes: maxDiscoveryBytes,
      });
      if (isSuccess(propfind.status)) {
        namespaceReady = !singleFile || (propfind.status === 207 && verifyRequestedCollection(propfind.bytes.toString('utf8'), {
          origin: transport.origin, basePath: transport.basePath, requestedPath: '/',
        }).collection);
      } else if (propfind.status === 404 || propfind.status === 405) namespaceReady = false;
      else throw davStatusError(propfind, 'PROPFIND', paths.root);

      return {
        ok: true,
        vaultId,
        namespace,
        dav: dav ?? null,
        davClasses: dav === null ? [] : [...dav.matchAll(/\b(\d)\b/g)].map((match) => Number(match[1])),
        namespaceReady,
      };
    } catch (error) {
      return { ok: false, vaultId, namespace, error: publicError(error) };
    }
  }

  async function getStatus() {
    const connection = await verifyConnection();
    const status = {
      ok: false,
      connected: connection.ok,
      vaultId,
      namespace,
      head: null,
      invalidHead: null,
      revisions: 0,
      history: 0,
      peers: 0,
      capabilities: writeState === null
        ? null
        : { strategy: writeState.strategy, ...writeState.capability },
      writeStrategy: writeState?.strategy ?? null,
      connection: connection.ok
        ? { dav: connection.dav, davClasses: connection.davClasses, namespaceReady: connection.namespaceReady }
        : { error: connection.error },
      error: null,
    };
    try {
      const read = await readHead({ allowMissingEtag: true });
      if (read.head !== null) status.head = { ...read.head, revisionToken: read.token };
      if (read.invalid !== null) {
        status.invalidHead = {
          reason: read.invalid.reason,
          etag: read.invalid.etag,
          revisionToken: read.invalid.token,
          bytesLength: read.invalid.bytes.length,
          sha256: sha256Hex(read.invalid.bytes),
        };
      }
      status.revisions = (await listRevisions()).length;
      status.history = (await listHistory()).length;
      status.peers = (await listPeerIds()).length;
      status.ok = connection.ok;
    } catch (error) {
      status.error = publicError(error);
      status.ok = false;
    }
    if (!connection.ok && status.error === null) {
      status.error = connection.error;
    }
    return status;
  }

  function snapshotHeadCandidate(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new VaultError('INVALID_OPTION', 'repair head must be an object');
    }
    const candidate = { ...value, generation: randomUUID() };
    const reason = validateHeadValue(candidate);
    if (reason !== null) {
      throw new VaultError('INVALID_OPTION', `repair head is invalid: ${reason}`);
    }
    const bytes = Buffer.from(JSON.stringify(candidate), 'utf8');
    const reparsed = JSON.parse(bytes.toString('utf8'));
    const reparsedReason = validateHeadValue(reparsed);
    if (reparsedReason !== null) {
      throw new VaultError('INVALID_OPTION', `repair head bytes are invalid: ${reparsedReason}`);
    }
    return { head: Object.freeze(reparsed), bytes };
  }

  function buildRepairOriginal(options) {
    if (options.kind === 'invalid-head') {
      const invalid = options.invalid;
      if (!invalid || !Buffer.isBuffer(invalid.bytes)) {
        throw new VaultError('INVALID_OPTION', 'invalid-head repair requires the exact invalid bytes');
      }
      const bytes = Buffer.from(invalid.bytes);
      const digest = sha256Hex(bytes);
      if (invalid.digest !== undefined && invalid.digest !== digest) {
        throw new VaultError('INVALID_OPTION', 'invalid-head digest does not match its bytes');
      }
      return {
        original: Object.freeze({
          kind: 'invalid-head',
          bytes,
          digest,
          etag: typeof invalid.etag === 'string' ? invalid.etag : null,
          revisionToken: `digest:${digest}`,
        }),
      };
    }
    if (options.kind === 'damaged-revision') {
      const observed = options.observedHead;
      const damage = options.damage;
      if (!observed || !Buffer.isBuffer(observed.bytes) || !damage || typeof damage !== 'object') {
        throw new VaultError('INVALID_OPTION', 'damaged-revision repair requires observed head bytes and damage');
      }
      if (damage.status !== 'missing' && damage.status !== 'hash-mismatch') {
        throw new VaultError('INVALID_OPTION', 'only confirmed missing or hash-mismatched revisions are damage');
      }
      const bytes = Buffer.from(observed.bytes);
      const digest = sha256Hex(bytes);
      if (observed.digest !== undefined && observed.digest !== digest) {
        throw new VaultError('INVALID_OPTION', 'observed head digest does not match its bytes');
      }
      let parsed;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        throw new VaultError('INVALID_OPTION', 'damaged-revision repair requires a structurally valid observed head');
      }
      const reason = validateHeadValue(parsed);
      if (reason !== null) {
        throw new VaultError('INVALID_OPTION', `observed head is not repairable: ${reason}`);
      }
      if (typeof damage.revision !== 'string' || !REVISION_ID_PATTERN.test(damage.revision)) {
        throw new VaultError('INVALID_OPTION', 'damage.revision must be a revision id');
      }
      if (damage.revision !== parsed.revision) {
        throw new VaultError('INVALID_OPTION', 'damage.revision does not match the observed head');
      }
      return {
        original: Object.freeze({
          kind: 'damaged-revision',
          bytes,
          digest,
          etag: typeof observed.etag === 'string' ? observed.etag : null,
          revisionToken: `digest:${digest}`,
          head: Object.freeze(parsed),
        }),
        damage: Object.freeze({ revision: damage.revision, status: damage.status }),
      };
    }
    throw new VaultError('INVALID_OPTION', 'repair kind must be invalid-head or damaged-revision');
  }

  function prepareHeadRepair(options = {}) {
    const built = buildRepairOriginal(options);
    const candidate = snapshotHeadCandidate(options.newHead);
    assertMetadataSize('repair-head', candidate.bytes);
    const digest = sha256Hex(candidate.bytes);
    return Object.freeze({
      kind: options.kind,
      generation: candidate.head.generation,
      head: candidate.head,
      bytes: candidate.bytes,
      digest,
      revisionToken: `digest:${digest}`,
      original: built.original,
      ...(built.damage ? { damage: built.damage } : {}),
    });
  }

  function validateRepairAttempt(attempt) {
    if (attempt === null || typeof attempt !== 'object' || Array.isArray(attempt)) {
      throw new VaultError('INVALID_OPTION', 'repair attempt must be a candidate object');
    }
    if (attempt.kind !== 'invalid-head' && attempt.kind !== 'damaged-revision') {
      throw new VaultError('INVALID_OPTION', 'repair attempt kind is invalid');
    }
    if (!Buffer.isBuffer(attempt.bytes)) {
      throw new VaultError('INVALID_OPTION', 'repair attempt bytes are required');
    }
    const bytes = Buffer.from(attempt.bytes);
    const digest = sha256Hex(bytes);
    if (attempt.digest !== digest || attempt.revisionToken !== `digest:${digest}`) {
      throw new VaultError('INVALID_OPTION', 'repair attempt digest does not match its bytes');
    }
    let parsed;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new VaultError('INVALID_OPTION', 'repair attempt bytes are not JSON');
    }
    const reason = validateHeadValue(parsed);
    if (reason !== null) throw new VaultError('INVALID_OPTION', `repair attempt head is invalid: ${reason}`);
    if (!bytesEqual(Buffer.from(JSON.stringify(parsed), 'utf8'), bytes)) {
      throw new VaultError('INVALID_OPTION', 'repair attempt bytes are not canonical');
    }
    if (attempt.generation !== parsed.generation || attempt.generation !== attempt.head?.generation) {
      throw new VaultError('INVALID_OPTION', 'repair attempt generation does not match its head');
    }
    for (const key of HEAD_KEYS) {
      if (attempt.head?.[key] !== parsed[key]) {
        throw new VaultError('INVALID_OPTION', `repair attempt head field ${key} does not match its bytes`);
      }
    }
    assertMetadataSize('repair-head', bytes);

    const original = attempt.original;
    if (original === null || typeof original !== 'object' || !Buffer.isBuffer(original.bytes)) {
      throw new VaultError('INVALID_OPTION', 'repair attempt original bytes are required');
    }
    if (original.etag !== undefined && original.etag !== null && typeof original.etag !== 'string') {
      throw new VaultError('INVALID_OPTION', 'repair attempt original etag must be a string or null');
    }
    const originalBytes = Buffer.from(original.bytes);
    const originalDigest = sha256Hex(originalBytes);
    if (original.kind !== attempt.kind || original.digest !== originalDigest
      || original.revisionToken !== `digest:${originalDigest}`) {
      throw new VaultError('INVALID_OPTION', 'repair attempt original identity is invalid');
    }
    if (attempt.kind === 'damaged-revision') {
      let originalHead;
      try {
        originalHead = JSON.parse(originalBytes.toString('utf8'));
      } catch {
        throw new VaultError('INVALID_OPTION', 'damaged repair original head is not JSON');
      }
      const originalReason = validateHeadValue(originalHead);
      if (originalReason !== null) {
        throw new VaultError('INVALID_OPTION', `damaged repair original head is invalid: ${originalReason}`);
      }
      if (attempt.damage?.revision !== originalHead.revision
        || (attempt.damage.status !== 'missing' && attempt.damage.status !== 'hash-mismatch')) {
        throw new VaultError('INVALID_OPTION', 'repair attempt damage identity is invalid');
      }
    }
    return {
      kind: attempt.kind,
      generation: parsed.generation,
      head: parsed,
      bytes,
      digest,
      original: { ...original, bytes: originalBytes, digest: originalDigest },
      damage: attempt.damage ? { ...attempt.damage } : null,
    };
  }

  async function putPreparedHeadOnce(attempt, current) {
    let response = null;
    let ambiguous = false;
    try {
      response = await transport.put(paths.head, attempt.bytes, {
        'If-Match': current.etag,
        'Content-Type': 'application/octet-stream',
      });
    } catch {
      ambiguous = true;
    }
    const verify = async (recovery) => {
      let latest;
      try {
        latest = await readHead();
      } catch (error) {
        return {
          status: 'unknown',
          reason: `prepared-write-readback-${error?.code ?? 'failed'}`,
          readbackCode: error?.code ?? null,
          candidateDigest: attempt.digest,
          generation: attempt.generation,
        };
      }
      if (latest.raw !== null && bytesEqual(latest.raw, attempt.bytes)) {
        return {
          status: 'applied',
          etag: latest.etag,
          revisionToken: latest.token,
          ...(recovery ? { recovery } : {}),
        };
      }
      return {
        status: 'unknown',
        reason: recovery ?? 'prepared-write-unresolved',
        ...(latest.head ? { head: latest.head } : {}),
      };
    };
    if (ambiguous) return verify('prepared-write-ambiguous');
    if (response.status === 200 || response.status === 201 || response.status === 204) {
      return verify('prepared-write-applied');
    }
    if (response.status === 401 || response.status === 403) {
      return { status: 'denied', httpStatus: response.status };
    }
    if (response.status === 412) {
      return { status: 'precondition-failed', etag: response.etag ?? null, reason: 'precondition-failed' };
    }
    if (isAmbiguousStatus(response.status)) {
      return verify('prepared-write-ambiguous');
    }
    return {
      status: 'unknown',
      reason: `prepared-write-status-${response.status}`,
      httpStatus: response.status,
    };
  }

  async function repairHeadAttempt(attemptInput) {
    const attempt = validateRepairAttempt(attemptInput);

    const exact = (current) => current.raw !== null && bytesEqual(current.raw, attempt.bytes);
    const matchesOriginal = (current) => {
      if (attempt.kind === 'invalid-head') {
        return current.invalid !== null && bytesEqual(current.invalid.bytes, attempt.original.bytes);
      }
      return current.head !== null
        && bytesEqual(current.raw, attempt.original.bytes)
        && current.head.revision === attempt.damage.revision;
    };
    const observation = (current) => ({
      head: current.head,
      invalid: current.invalid ? { reason: current.invalid.reason, digest: current.invalid.digest } : null,
      etag: current.etag,
      revisionToken: current.token,
    });

    const initial = await readHead({ allowMissingEtag: true });
    if (exact(initial)) {
      return {
        status: 'exact-landed',
        candidateDigest: attempt.digest,
        generation: attempt.generation,
        head: attempt.head,
        etag: initial.etag,
        revisionToken: initial.token,
      };
    }

    await ensureCapabilities();
    if (writeState?.strategy !== 'lock' && attempt.original.etag === null) {
      throw new VaultError('INVALID_OPTION', 'repair attempt requires a raw ETag on the strong ETag path');
    }
    const first = await readHead();
    if (exact(first)) {
      return {
        status: 'exact-landed',
        candidateDigest: attempt.digest,
        generation: attempt.generation,
        head: attempt.head,
        etag: first.etag,
        revisionToken: first.token,
      };
    }
    if (!matchesOriginal(first)) {
      return { status: 'superseded', candidateDigest: attempt.digest, generation: attempt.generation, current: observation(first) };
    }
    if (attempt.kind === 'invalid-head') {
      if (first.invalid.reason === 'unsupported-format' || first.invalid.reason === 'head-too-large') {
        return {
          status: 'refused',
          reason: 'head-not-repairable',
          candidateDigest: attempt.digest,
          generation: attempt.generation,
          current: observation(first),
        };
      }
    } else {
      const damage = await readRevisionStatus(attempt.damage.revision);
      if (damage.status !== 'missing' && damage.status !== 'hash-mismatch') {
        return {
          status: 'refused',
          reason: damage.status === 'ok' ? 'not-damaged' : `revision-status-${damage.status}`,
          candidateDigest: attempt.digest,
          generation: attempt.generation,
          revisionStatus: damage.status,
        };
      }
    }

    const targetRevision = await readRevision(attempt.head.revision);
    try {
      const header = inspectSealHeader(targetRevision.bytes);
      if (header.ciphertextLength !== header.plaintextLength) {
        throw new SealError('BAD_ENVELOPE', 'repair target has inconsistent seal framing');
      }
    } catch (error) {
      if (error instanceof SealError) {
        throw new VaultError('INVALID_SEALED_BYTES', 'repair target is not a supported sealed revision', { reason: error.code });
      }
      throw error;
    }
    if (attempt.head.parent !== null) await readRevision(attempt.head.parent);

    let retainedRevision = null;
    if (attempt.kind === 'damaged-revision') {
      const damage = await readRevisionStatus(attempt.damage.revision);
      if (damage.status !== 'missing' && damage.status !== 'hash-mismatch') {
        return {
          status: 'refused',
          reason: damage.status === 'ok' ? 'not-damaged' : `revision-status-${damage.status}`,
          candidateDigest: attempt.digest,
          generation: attempt.generation,
          revisionStatus: damage.status,
        };
      }
      if (damage.status === 'hash-mismatch') {
        const retained = await putImmutable(
          `${paths.quarantineRevisions}${sha256Hex(damage.bytes)}.json`,
          damage.bytes,
        );
        if (retained.status === 'collision' || retained.status === 'unknown' || retained.status === 'failed') {
          throw new VaultError('REVISION_RETENTION_FAILED', 'damaged revision bytes could not be preserved', {
            reason: retained.status,
          });
        }
        retainedRevision = {
          revisionId: attempt.damage.revision,
          digest: sha256Hex(damage.bytes),
          quarantineId: sha256Hex(damage.bytes),
        };
      }
    }

    const quarantinedId = sha256Hex(attempt.original.bytes);
    const quarantine = await putImmutable(`${paths.quarantine}${quarantinedId}.json`, attempt.original.bytes);
    if (quarantine.status === 'collision') {
      throw new VaultError('QUARANTINE_COLLISION', 'quarantine object already contains different bytes');
    }
    if (quarantine.status === 'unknown') {
      throw new VaultError('WRITE_OUTCOME_UNKNOWN', 'quarantine outcome could not be verified', { reason: quarantine.reason });
    }

    const recheck = await readHead();
    if (exact(recheck)) {
      return {
        status: 'exact-landed',
        candidateDigest: attempt.digest,
        generation: attempt.generation,
        quarantinedId,
        ...(retainedRevision ? { retainedRevision } : {}),
      };
    }
    if (!matchesOriginal(recheck)) {
      return { status: 'superseded', candidateDigest: attempt.digest, generation: attempt.generation, current: observation(recheck), quarantinedId };
    }
    if (attempt.kind === 'damaged-revision') {
      const damage = await readRevisionStatus(attempt.damage.revision);
      if (damage.status !== 'missing' && damage.status !== 'hash-mismatch') {
        return {
          status: 'refused',
          reason: damage.status === 'ok' ? 'not-damaged' : `revision-status-${damage.status}`,
          candidateDigest: attempt.digest,
          generation: attempt.generation,
          quarantinedId,
          revisionStatus: damage.status,
        };
      }
      if (damage.status === 'hash-mismatch') {
        const finalDigest = sha256Hex(damage.bytes);
        if (retainedRevision === null || finalDigest !== retainedRevision.digest) {
          return {
            status: 'refused',
            reason: 'damage-changed',
            candidateDigest: attempt.digest,
            generation: attempt.generation,
            quarantinedId,
            revisionStatus: damage.status,
          };
        }
      }
    }

    let currentForWrite;
    if (attempt.kind === 'invalid-head') {
      if (writeState?.strategy !== 'lock') {
        const finalEtag = recheck.etag;
        if (!isStrongEtag(attempt.original.etag) || !isStrongEtag(finalEtag)
          || finalEtag !== attempt.original.etag) {
          return {
            status: 'refused',
            reason: 'validator-not-bound',
            candidateDigest: attempt.digest,
            generation: attempt.generation,
            quarantinedId,
          };
        }
      }
      currentForWrite = {
        etag: attempt.original.etag,
        digest: attempt.original.digest,
        token: writeState?.strategy === 'lock'
          ? `digest:${attempt.original.digest}`
          : `etag:${attempt.original.etag}`,
      };
    } else {
      currentForWrite = {
        etag: recheck.etag,
        digest: recheck.digest,
        token: recheck.token,
      };
    }
    const result = writeState?.strategy === 'lock'
      ? await putMutable(paths.head, attempt.bytes, { current: currentForWrite })
      : await putPreparedHeadOnce(attempt, currentForWrite);
    if (result.status === 'denied') {
      throw davStatusError({ status: result.httpStatus }, 'PUT', paths.head);
    }
    if (result.status === 'applied') {
      const historyRecorded = await recordHistory(attempt.bytes);
      return {
        status: 'applied',
        outcome: 'applied',
        candidateDigest: attempt.digest,
        generation: attempt.generation,
        head: attempt.head,
        etag: result.etag,
        revisionToken: result.revisionToken,
        quarantinedId,
        ...(retainedRevision ? { retainedRevision } : {}),
        historyRecorded,
        ...(result.recovery ? { recovery: result.recovery } : {}),
        ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
        ...(result.lockCleanup !== undefined ? { lockCleanup: result.lockCleanup } : {}),
      };
    }
    if (result.status === 'precondition-failed') {
      const latest = await readHead();
      if (exact(latest)) {
        return {
          status: 'exact-landed',
          candidateDigest: attempt.digest,
          generation: attempt.generation,
          quarantinedId,
          ...(retainedRevision ? { retainedRevision } : {}),
        };
      }
      if (matchesOriginal(latest)) {
        return {
          status: 'unchanged-original',
          candidateDigest: attempt.digest,
          generation: attempt.generation,
          quarantinedId,
          current: observation(latest),
          reason: result.reason ?? 'guarded-write-rejected',
          ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
        };
      }
      return {
        status: 'superseded',
        candidateDigest: attempt.digest,
        generation: attempt.generation,
        current: observation(latest),
        quarantinedId,
        ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
      };
    }
    return {
      status: 'unknown',
      candidateDigest: attempt.digest,
      generation: attempt.generation,
      quarantinedId,
      reason: result.reason ?? 'repair-outcome-unknown',
      ...(result.readbackCode !== undefined ? { readbackCode: result.readbackCode } : {}),
      ...(retainedRevision ? { retainedRevision } : {}),
      ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
      ...(result.lockCleanup !== undefined ? { lockCleanup: result.lockCleanup } : {}),
    };
  }

  async function repairHead(repairOptions = {}) {
    if (repairOptions.attempt !== undefined) {
      return repairHeadAttempt(repairOptions.attempt);
    }
    const invalidInput = repairOptions.invalid;
    if (!invalidInput || !Buffer.isBuffer(invalidInput.bytes)) {
      throw new VaultError('INVALID_OPTION', 'repairHead requires invalid head bytes');
    }
    const invalidBytes = Buffer.from(invalidInput.bytes);
    const invalidEtag = typeof invalidInput.etag === 'string' ? invalidInput.etag : null;
    const candidate = snapshotHeadCandidate(repairOptions.newHead);
    assertMetadataSize('repair-head', candidate.bytes);
    await ensureCapabilities();
    if (writeState?.strategy !== 'lock' && invalidEtag === null) {
      throw new VaultError('INVALID_OPTION', 'repairHead requires a raw ETag on the strong ETag path');
    }

    const current = await readHead();
    if (current.head !== null) {
      throw new VaultError('HEAD_NOT_INVALID', 'refusing to repair a remote head that parses normally');
    }
    if (current.invalid === null) {
      throw new VaultError('HEAD_NOT_INVALID', 'no invalid remote head is present to repair');
    }
    if (current.invalid.reason === 'unsupported-format') {
      throw new VaultError(
        'HEAD_VERSION_UNSUPPORTED',
        'refusing to repair a head written by an unsupported schema version',
        { reason: current.invalid.reason },
      );
    }
    if (current.invalid.reason === 'head-too-large') {
      throw new VaultError(
        'HEAD_NOT_REPAIRABLE',
        'refusing to repair an over-limit head whose schema cannot be classified safely',
        { reason: current.invalid.reason },
      );
    }
    if (writeState?.strategy === 'lock') {
      if (!bytesEqual(current.invalid.bytes, invalidBytes)) {
        throw new VaultError('INVALID_HEAD_CHANGED', 'the invalid remote head changed since it was read');
      }
    } else if (current.invalid.etag !== invalidEtag || !bytesEqual(current.invalid.bytes, invalidBytes)) {
      throw new VaultError('INVALID_HEAD_CHANGED', 'the invalid remote head changed since it was read');
    }

    const targetRevision = await readRevision(candidate.head.revision);
    try {
      const header = inspectSealHeader(targetRevision.bytes);
      if (header.ciphertextLength !== header.plaintextLength) {
        throw new SealError('BAD_ENVELOPE', 'repair target has inconsistent seal framing');
      }
    } catch (error) {
      if (error instanceof SealError) {
        throw new VaultError('INVALID_SEALED_BYTES', 'repair target is not a supported sealed revision', {
          reason: error.code,
        });
      }
      throw error;
    }
    if (candidate.head.parent !== null) await readRevision(candidate.head.parent);

    const quarantinedId = sha256Hex(invalidBytes);
    const quarantine = await putImmutable(`${paths.quarantine}${quarantinedId}.json`, invalidBytes);
    if (quarantine.status === 'collision') {
      throw new VaultError('QUARANTINE_COLLISION', 'quarantine object already contains different bytes');
    }
    if (quarantine.status === 'unknown') {
      throw new VaultError('WRITE_OUTCOME_UNKNOWN', 'quarantine outcome could not be verified', {
        reason: quarantine.reason,
        ...(quarantine.retryStatus !== undefined ? { retryStatus: quarantine.retryStatus } : {}),
      });
    }

    const result = await putMutable(paths.head, candidate.bytes, {
      current: {
        etag: invalidEtag,
        digest: sha256Hex(invalidBytes),
        token: writeState?.strategy === 'lock' ? `digest:${sha256Hex(invalidBytes)}` : `etag:${invalidEtag}`,
      },
    });
    if (result.status === 'applied') {
      const historyRecorded = await recordHistory(candidate.bytes);
      return {
        status: 'applied',
        head: candidate.head,
        etag: result.etag,
        revisionToken: result.revisionToken,
        quarantinedId,
        historyRecorded,
        ...(result.recovery ? { recovery: result.recovery } : {}),
        ...(result.retryStatus !== undefined ? { retryStatus: result.retryStatus } : {}),
        ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
      };
    }
    if (result.status === 'precondition-failed') {
      const latest = await readHead();
      throw new VaultError('HEAD_CONFLICT', 'the remote head changed during repair', {
        head: latest.head,
        etag: latest.etag,
        revisionToken: latest.token,
        reason: result.reason,
        ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
        ...(result.lockCleanup !== undefined ? { lockCleanup: result.lockCleanup } : {}),
      });
    }
    throw new VaultError('WRITE_OUTCOME_UNKNOWN', 'repair head outcome could not be verified', {
      reason: result.reason,
      ...(result.retryStatus !== undefined ? { retryStatus: result.retryStatus } : {}),
      ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
      ...(result.lockCleanup !== undefined ? { lockCleanup: result.lockCleanup } : {}),
    });
  }

  const limits = { maxRevisionBytes, maxMetadataBytes, maxDiscoveryBytes, lockTimeoutSeconds, refreshLeadMs };
  if (singleFile) {
    return createLatestStore({ vaultId, deviceId, paths, limits, inspectPublication: options.inspectPublication }, {
      VaultError, validateRevisionId, validateDeviceId, checkedSealedBytes, readRaw, putMutable,
      digestFromToken, expectedTokenMatches, ensureNamespace, verifyConnection, probeConditionalWrites,
      qualifyWriteStrategy, ensureCapabilities, cleanupProbeResidue, writeStrategy: () => writeState?.strategy ?? null,
    });
  }
  return {
    vaultId,
    namespace,
    deviceId,
    formatVersion,
    paths,
    limits,
    get writeStrategy() {
      return writeState?.strategy ?? null;
    },
    ensureNamespace,
    probeConditionalWrites,
    qualifyWriteStrategy,
    verifyConnection,
    getStatus,
    readHead,
    listRevisions,
    listHistory,
    readRevision,
    readRevisionStatus,
    prepareHeadRepair,
    listPeerIds,
    readPeer,
    putPeer,
    publish,
    repairHead,
  };
}
