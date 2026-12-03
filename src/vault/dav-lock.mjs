import { createHash, randomUUID } from 'node:crypto';

const AMBIGUOUS_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524]);
const DEFAULT_LOCK_TIMEOUT_SECONDS = 120;
const MAX_LOCK_TIMEOUT_SECONDS = 3600;
const DEFAULT_REFRESH_LEAD_MS = 30_000;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9._:/-]{1,512}$/;
const PROBE_PREFIX_DEFAULT = '/_probe/';
const MAX_LOCK_XML_BYTES = 64 * 1024;
const MAX_XML_DEPTH = 64;
const MAX_XML_NODES = 2048;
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

function parseLockTokenHeader(value) {
  if (value === null || value === undefined) return { present: false };
  if (typeof value !== 'string' || value.trim() === '') {
    return { present: true, valid: false, reason: 'empty' };
  }
  const tokens = [];
  let index = 0;
  const skip = () => {
    while (index < value.length && /\s/.test(value[index])) index += 1;
  };
  skip();
  while (index < value.length) {
    if (value[index] !== '<') return { present: true, valid: false, reason: 'shape' };
    const close = value.indexOf('>', index + 1);
    if (close === -1) return { present: true, valid: false, reason: 'shape' };
    const token = parseLockTokenValue(value.slice(index, close + 1));
    if (token === null) return { present: true, valid: false, reason: 'shape' };
    tokens.push(token);
    index = close + 1;
    skip();
    if (index >= value.length) break;
    if (value[index] !== ',') return { present: true, valid: false, reason: 'shape' };
    index += 1;
    skip();
    if (index >= value.length) return { present: true, valid: false, reason: 'shape' };
  }
  if (tokens.length !== 1) return { present: true, valid: false, reason: 'multiple' };
  return { present: true, valid: true, token: tokens[0] };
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

function isXmlChar(codePoint) {
  return codePoint === 0x9 || codePoint === 0xA || codePoint === 0xD
    || (codePoint >= 0x20 && codePoint <= 0xD7FF)
    || (codePoint >= 0xE000 && codePoint <= 0xFFFD)
    || (codePoint >= 0x10000 && codePoint <= 0x10FFFF);
}

function validateXmlCharacters(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const low = value.charCodeAt(index + 1);
      if (!(low >= 0xDC00 && low <= 0xDFFF)) throw new Error('lone surrogate');
      const codePoint = ((code - 0xD800) * 0x400) + (low - 0xDC00) + 0x10000;
      if (!isXmlChar(codePoint)) throw new Error('invalid xml character');
      index += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      throw new Error('lone surrogate');
    } else if (!isXmlChar(code)) {
      throw new Error('invalid xml character');
    }
  }
}

function validateXmlText(value) {
  validateXmlCharacters(value);
  let index = 0;
  while (index < value.length) {
    const amp = value.indexOf('&', index);
    if (amp === -1) return;
    const match = /^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/.exec(value.slice(amp));
    if (match === null) throw new Error('invalid entity reference');
    const name = match[1];
    if (name.startsWith('#')) {
      const codePoint = name.startsWith('#x')
        ? Number.parseInt(name.slice(2), 16)
        : Number.parseInt(name.slice(1), 10);
      if (!Number.isSafeInteger(codePoint) || !isXmlChar(codePoint)) {
        throw new Error('invalid numeric character reference');
      }
    }
    index = amp + match[0].length;
  }
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function parseAttributes(text) {
  const attributes = {};
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) break;
    const nameMatch = /^[A-Za-z_][\w.:-]*/.exec(text.slice(index));
    if (nameMatch === null) throw new Error('invalid attribute name');
    const name = nameMatch[0];
    index += name.length;
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (text[index] !== '=') throw new Error('attribute without value');
    index += 1;
    while (index < text.length && /\s/.test(text[index])) index += 1;
    const quote = text[index];
    if (quote !== '"' && quote !== "'") throw new Error('attribute value must be quoted');
    const close = text.indexOf(quote, index + 1);
    if (close === -1) throw new Error('unterminated attribute value');
    if (attributes[name] !== undefined) throw new Error('duplicate attribute');
    const rawValue = text.slice(index + 1, close);
    if (rawValue.includes('<') || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(rawValue)) {
      throw new Error('invalid attribute character');
    }
    validateXmlText(rawValue);
    attributes[name] = decodeXml(rawValue);
    index = close + 1;
    if (index < text.length && !/\s/.test(text[index])) throw new Error('attributes must be separated');
  }
  return attributes;
}

function tagEnd(text, start) {
  let quote = null;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return index;
    }
  }
  throw new Error('unterminated tag');
}

function splitElementName(name) {
  const index = name.indexOf(':');
  return index === -1 ? { prefix: '', local: name } : { prefix: name.slice(0, index), local: name.slice(index + 1) };
}

function parseXmlTree(xml) {
  let text = xml;
  const declaration = /^\s*<\?xml\s+version\s*=\s*(?:"1\.0"|'1.0')(?:\s+encoding\s*=\s*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:\s+standalone\s*=\s*(?:"yes"|"no"|'yes'|'no'))?\s*\?>/i.exec(text);
  if (declaration !== null) {
    text = text.slice(declaration[0].length);
  } else if (/^\s*<\?/.test(text)) {
    throw new Error('processing instruction before root');
  }
  const root = { ns: '', local: '#document', children: [], text: '' };
  const stack = [{ node: root, ns: { '': '' } }];
  let nodeCount = 0;
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf('<', index);
    if (open === -1) {
      const tail = text.slice(index);
      validateXmlText(tail);
      stack.at(-1).node.text += decodeXml(tail);
      break;
    }
    if (open > index) {
      const segment = text.slice(index, open);
      validateXmlText(segment);
      stack.at(-1).node.text += decodeXml(segment);
    }
    if (text.startsWith('<!--', open)) {
      const close = text.indexOf('-->', open + 4);
      if (close === -1) throw new Error('unterminated comment');
      if (text.slice(open + 4, close).includes('--')) throw new Error('invalid comment');
      index = close + 3;
      continue;
    }
    if (text.startsWith('<?', open)) throw new Error('processing instruction not allowed');
    if (text.startsWith('<![CDATA[', open)) {
      const close = text.indexOf(']]>', open);
      if (close === -1) throw new Error('unterminated cdata');
      stack.at(-1).node.text += text.slice(open + 9, close);
      index = close + 3;
      continue;
    }
    if (text.startsWith('<!', open)) throw new Error('declaration not allowed');
    const close = tagEnd(text, open);
    const raw = text.slice(open + 1, close).replace(/\s+$/, '');
    if (raw.startsWith('/')) {
      const name = raw.slice(1);
      if (name === '' || /\s/.test(name[0])) throw new Error('whitespace in closing tag');
      if (stack.length === 1) throw new Error('unbalanced close');
      const current = stack.at(-1).node;
      const expected = `${current.prefix ?? ''}${current.prefix ? ':' : ''}${current.local}`;
      const closing = splitElementName(name);
      if (closing.prefix !== (current.prefix ?? '') || closing.local !== current.local) {
        throw new Error('mismatched close');
      }
      void expected;
      stack.pop();
      index = close + 1;
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const inner = selfClosing ? raw.slice(0, -1).trim() : raw;
    const nameMatch = /^([A-Za-z_][\w.-]*(?::[\w.-]+)?)/.exec(inner);
    if (nameMatch === null) throw new Error('invalid element name');
    const name = nameMatch[1];
    const attrs = parseAttributes(inner.slice(name.length));
    const parentNs = stack.at(-1).ns;
    const ns = { ...parentNs };
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'xmlns') ns[''] = value;
      else if (key.startsWith('xmlns:')) ns[key.slice(6)] = value;
    }
    for (const key of Object.keys(attrs)) {
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
      const attribute = splitElementName(key);
      if (attribute.prefix !== '' && attribute.prefix !== 'xml' && ns[attribute.prefix] === undefined) {
        throw new Error('undeclared attribute namespace prefix');
      }
    }
    const { prefix, local } = splitElementName(name);
    if (prefix !== '' && ns[prefix] === undefined) throw new Error('undeclared namespace prefix');
    const resolved = prefix === '' ? ns[''] ?? '' : ns[prefix];
    const node = {
      prefix,
      local,
      ns: resolved ?? 'urn:undeclared',
      children: [],
      text: '',
      attrs,
    };
    nodeCount += 1;
    if (nodeCount > MAX_XML_NODES) throw new Error('xml node limit');
    stack.at(-1).node.children.push(node);
    if (!selfClosing) {
      if (stack.length >= MAX_XML_DEPTH) throw new Error('xml depth limit');
      stack.push({ node, ns });
    }
    index = close + 1;
  }
  if (stack.length !== 1) throw new Error('unclosed elements');
  if (root.text.trim() !== '' || root.children.length !== 1) {
    throw new Error('document must have exactly one root element');
  }
  return root;
}

function davChildren(node, local) {
  return node.children.filter((child) => child.ns === 'DAV:' && child.local === local);
}

function collectDav(node, local, out = []) {
  const stack = [node];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    visited += 1;
    if (visited > MAX_XML_NODES + 1) throw new Error('xml node limit');
    if (current.ns === 'DAV:' && current.local === local) out.push(current);
    for (let index = current.children.length - 1; index >= 0; index -= 1) {
      stack.push(current.children[index]);
    }
  }
  return out;
}

function directText(node) {
  return node.text.trim();
}

function hasElementChildren(node) {
  return node.children.length > 0;
}

function elementHref(node, label) {
  const hrefs = davChildren(node, 'href');
  if (node.children.length !== 1 || hrefs.length !== 1 || hasElementChildren(hrefs[0])) {
    return { error: `${label}-shape` };
  }
  const value = directText(hrefs[0]);
  if (value === '') return { error: `${label}-empty` };
  return { value };
}

function parseLockDiscovery(xml) {
  if (typeof xml !== 'string' || xml.trim() === '') {
    return { ok: false, reason: 'missing-lockdiscovery' };
  }
  if (xml.length > MAX_LOCK_XML_BYTES) return { ok: false, reason: 'xml-too-large' };
  let document;
  try {
    document = parseXmlTree(xml);
  } catch {
    return { ok: false, reason: 'malformed-xml' };
  }
  const documentRoot = document.children[0];
  const discoveries = collectDav(document, 'lockdiscovery');
  if (discoveries.length === 0) return { ok: false, reason: 'missing-lockdiscovery' };
  if (discoveries.length > 1) return { ok: false, reason: 'multiple-lockdiscovery' };
  let discovery;
  if (documentRoot.ns === 'DAV:' && documentRoot.local === 'lockdiscovery') {
    discovery = documentRoot;
  } else if (documentRoot.ns === 'DAV:' && documentRoot.local === 'prop') {
    if (directText(documentRoot) !== '' || documentRoot.children.length !== 1) {
      return { ok: false, reason: 'lockdiscovery-not-prop-child' };
    }
    discovery = documentRoot.children[0];
    if (discovery.ns !== 'DAV:' || discovery.local !== 'lockdiscovery') {
      return { ok: false, reason: 'lockdiscovery-not-prop-child' };
    }
  } else {
    return { ok: false, reason: 'lockdiscovery-structure' };
  }
  if (discovery !== discoveries[0]) return { ok: false, reason: 'lockdiscovery-structure' };
  if (directText(discovery) !== '') return { ok: false, reason: 'lockdiscovery-text' };
  if (discovery.children.length !== 1) return { ok: false, reason: 'lockdiscovery-children' };
  const active = discovery.children[0];
  if (active.ns !== 'DAV:' || active.local !== 'activelock') {
    return { ok: false, reason: 'non-dav-activelock' };
  }
  const allActive = collectDav(document, 'activelock');
  if (allActive.length !== 1 || allActive[0] !== active) {
    return { ok: false, reason: 'extra-activelock' };
  }
  if (directText(active) !== '') return { ok: false, reason: 'activelock-text' };

  const known = ['locktype', 'lockscope', 'depth', 'owner', 'timeout', 'locktoken', 'lockroot'];
  const fields = {};
  for (const child of active.children) {
    if (child.ns !== 'DAV:' || !known.includes(child.local)) {
      return { ok: false, reason: 'foreign-activelock-child' };
    }
    if (fields[child.local] !== undefined) {
      return { ok: false, reason: `duplicate-${child.local}` };
    }
    fields[child.local] = child;
  }
  for (const required of ['locktype', 'lockscope', 'locktoken', 'timeout']) {
    if (fields[required] === undefined) return { ok: false, reason: `missing-${required}` };
  }

  const locktype = fields.locktype;
  if (directText(locktype) !== '' || locktype.children.length !== 1
    || locktype.children[0].ns !== 'DAV:' || locktype.children[0].local !== 'write') {
    return { ok: false, reason: 'locktype-not-write' };
  }
  const writeType = locktype.children[0];
  if (writeType.children.length !== 0 || directText(writeType) !== '') {
    return { ok: false, reason: 'locktype-write-shape' };
  }
  const lockscope = fields.lockscope;
  if (directText(lockscope) !== '' || lockscope.children.length !== 1) {
    return { ok: false, reason: 'lockscope-shape' };
  }
  const scopeElement = lockscope.children[0];
  if (scopeElement.ns !== 'DAV:' || (scopeElement.local !== 'exclusive' && scopeElement.local !== 'shared')) {
    return { ok: false, reason: 'lockscope-not-dav' };
  }
  if (hasElementChildren(scopeElement) || directText(scopeElement) !== '') {
    return { ok: false, reason: 'lockscope-shape' };
  }
  const scope = scopeElement.local;

  const locktoken = elementHref(fields.locktoken, 'locktoken');
  if (locktoken.error !== undefined) return { ok: false, reason: locktoken.error };
  let root = null;
  if (fields.lockroot !== undefined) {
    const parsedRoot = elementHref(fields.lockroot, 'lockroot');
    if (parsedRoot.error !== undefined) return { ok: false, reason: parsedRoot.error };
    root = parsedRoot.value;
  }
  const timeoutNode = fields.timeout;
  if (hasElementChildren(timeoutNode)) return { ok: false, reason: 'timeout-shape' };
  const timeout = directText(timeoutNode);
  if (timeout === '') return { ok: false, reason: 'missing-timeout-value' };
  let depth = null;
  if (fields.depth !== undefined) {
    if (hasElementChildren(fields.depth)) return { ok: false, reason: 'depth-shape' };
    depth = directText(fields.depth);
  }

  return {
    ok: true,
    locks: [{
      token: parseLockTokenValue(`<${locktoken.value}>`),
      root,
      scope,
      depth,
      timeout,
    }],
  };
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
      path: canonicalUrlPath(url.pathname),
      search: url.search,
      hash: url.hash,
    };
  } catch {
    return null;
  }
}

function sameResourceUrl(left, right) {
  const a = canonicalResourceUrl(left, right);
  const b = canonicalResourceUrl(right, right);
  return a !== null && b !== null
    && a.origin === b.origin && a.path === b.path
    && a.search === b.search && a.hash === b.hash;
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
  const header = parseLockTokenHeader(headerValue(response, 'lock-token'));
  if (header.present && !header.valid) {
    return { status: 'ambiguous', reason: 'lock-token-header-invalid' };
  }
  const headerToken = header.present ? header.token : null;
  const xml = Buffer.isBuffer(response.bytes) ? response.bytes.toString('utf8') : '';
  if (xml.trim() === '' && headerToken === null) {
    return { status: 'unknown', reason: 'missing-lock-token' };
  }
  const parsedDiscovery = parseLockDiscovery(xml);
  if (!parsedDiscovery.ok) {
    return { status: 'ambiguous', reason: `lockdiscovery-${parsedDiscovery.reason}` };
  }
  const locks = parsedDiscovery.locks;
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
  LOCK_STATE.set(lock, {
    token,
    dav,
    closed: false,
    cleanupAttempted: false,
    lastCleanup: null,
    now,
    requestUrl: options.requestUrl ?? null,
  });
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
    const headers = {
      Depth: '0',
      Timeout: `Second-${timeoutSeconds}`,
      'Content-Type': 'application/xml; charset=utf-8',
    };
    if (options.ifMatchExists === true) headers['If-Match'] = '*';
    response = await dav.request('LOCK', target, {
      headers,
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
      const cleanup = await releaseLock(lock);
      return {
        status: 'unknown',
        reason: 'lease-exhausted-before-use',
        cleanup: cleanup.status,
      };
    }
    return { status: 'held', lock };
  }
  if (status === 423) return { status: 'locked', httpStatus: status };
  if (status === 412 || status === 404) return { status: 'missing', httpStatus: status };
  if (status === 405 || status === 501) return { status: 'unsupported', httpStatus: status };
  if (status >= 200 && status < 300) {
    return { status: 'unknown', reason: 'lock-not-completed', httpStatus: status };
  }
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
    const cleanup = await releaseLock(lock);
    return { status: 'unknown', reason: 'refresh-transport', cleanup: cleanup.status };
  }
  if (response.status === 200) {
    const parsed = lockFromResponse(lock.path, response, {
      requestUrl: state.requestUrl,
      requestedTimeoutSeconds: timeoutSeconds,
      expectedToken: state.token,
    });
    if (parsed.status !== 'held') {
      const cleanup = await releaseLock(lock);
      return {
        status: 'unknown',
        reason: parsed.reason ?? 'refresh-metadata-untrusted',
        cleanup: cleanup.status,
      };
    }
    const expiresAt = startedAt + parsed.timeoutSeconds * 1000;
    if (expiresAt <= state.now()) {
      const cleanup = await releaseLock(lock);
      return { status: 'lost', reason: 'refresh-lease-exhausted', cleanup: cleanup.status };
    }
    lock.setExpiry(expiresAt);
    lock.timeoutSeconds = parsed.timeoutSeconds;
    return { status: 'refreshed', timeoutSeconds: parsed.timeoutSeconds, expiresAt };
  }
  if (response.status === 412) {
    const cleanupResult = await releaseLock(lock);
    return {
      status: 'lost',
      reason: 'refresh-rejected',
      httpStatus: 412,
      cleanup: cleanupResult.status,
    };
  }
  if (response.status === 405 || response.status === 501) {
    return { status: 'unsupported', httpStatus: response.status };
  }
  const cleanupResult = await releaseLock(lock);
  if (response.status === 202 || response.status === 204 || response.status === 207) {
    return {
      status: 'unknown',
      reason: `refresh-not-completed-${response.status}`,
      httpStatus: response.status,
      cleanup: cleanupResult.status,
    };
  }
  if (response.status === 423) {
    return { status: 'locked', httpStatus: 423, cleanup: cleanupResult.status };
  }
  if (AMBIGUOUS_STATUSES.has(response.status)) {
    return {
      status: 'unknown',
      reason: 'refresh-outcome-unknown',
      httpStatus: response.status,
      cleanup: cleanupResult.status,
    };
  }
  return { status: 'failed', httpStatus: response.status, cleanup: cleanupResult.status };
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
  if (!state) return { status: 'not-held', reason: 'unknown-lock' };
  if (state.cleanupAttempted) {
    return state.lastCleanup ?? { status: 'not-held', reason: 'cleanup-attempted' };
  }
  state.cleanupAttempted = true;
  state.closed = true;
  let response;
  try {
    response = await state.dav.request('UNLOCK', lock.path, {
      headers: { 'Lock-Token': tokenText(state.token) },
    });
  } catch {
    state.lastCleanup = { status: 'unknown', reason: 'unlock-transport' };
    return state.lastCleanup;
  }
  let result;
  if (response.status === 200 || response.status === 204) {
    result = { status: 'released', httpStatus: response.status };
  } else if (isSuccess(response.status)) {
    result = { status: 'unknown', reason: 'unlock-not-completed', httpStatus: response.status };
  } else if (response.status === 400 || response.status === 404 || response.status === 409) {
    result = { status: 'not-held', httpStatus: response.status };
  } else if (response.status === 423) {
    result = { status: 'locked', httpStatus: 423 };
  } else if (AMBIGUOUS_STATUSES.has(response.status)) {
    result = { status: 'unknown', reason: 'unlock-outcome-unknown', httpStatus: response.status };
  } else {
    result = { status: 'failed', httpStatus: response.status };
  }
  state.lastCleanup = result;
  return result;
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

  const freshness = options.refresh === false
    ? (options.lock.remainingMs > 0
      ? { status: 'held' }
      : { status: 'lost', reason: 'lease-exhausted-no-refresh' })
    : await ensureLockFresh(options.lock, options);
  if (freshness.status !== 'held' && freshness.status !== 'refreshed') {
    if (freshness.status === 'lost') {
      return {
        status: 'lock-lost',
        reason: freshness.reason ?? 'lock-lost',
        ...(freshness.cleanup !== undefined ? { cleanup: freshness.cleanup } : {}),
      };
    }
    return {
      status: 'lock-unknown',
      reason: freshness.reason ?? 'lock-not-proven',
      httpStatus: freshness.httpStatus ?? null,
      ...(freshness.cleanup !== undefined ? { cleanup: freshness.cleanup } : {}),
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
  if (!transportFailure && (httpStatus === 401 || httpStatus === 403)) {
    return { status: 'failed', httpStatus, reason: 'put-denied' };
  }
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
      return { status: 'collision', digest: current.digest, etag: current.etag ?? null, httpStatus: 412 };
    }
    return { status: 'precondition-failed', reason: 'rejected-create-not-observable', httpStatus: 412 };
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
  const salt = typeof options.probeNonce === 'string' ? Buffer.from(`${options.probeNonce}:`) : null;
  const [initial, untokenedWrite, tokened, staleWrite, releasedWrite, duplicateWrite] = [
    PROBE_A, PROBE_B, PROBE_C, PROBE_D, PROBE_E, PROBE_DUPLICATE,
  ].map(bytes => salt === null ? bytes : Buffer.concat([salt, bytes]));
  const lockPath = `${prefix}${suffix}-lock.dav`;
  const createPath = `${prefix}${suffix}-create.dav`;
  const missingPath = `${prefix}${suffix}-missing.dav`;
  const guardPath = `${prefix}${suffix}-guard.dav`;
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
    guardedLock: false,
    guardMode: null,
    staleTokenRejected: false,
    staleTokenPreservesBytes: false,
    timeoutSeconds,
    reasons: [],
  };
  let lock = null;

  try {
    const created = await createIfAbsent(dav, lockPath, initial);
    if (created.status !== 'created') {
      detail.reasons.push(`probe-create-${created.status}`);
      return detail;
    }

    const acquired = await acquireExclusiveLock(dav, lockPath, {
      timeoutSeconds,
      now,
      origin: options.origin,
      ifMatchExists: true,
    });
    if (acquired.status !== 'held') {
      detail.reasons.push(`lock-${acquired.status}${acquired.reason ? `-${acquired.reason}` : ''}`);
      return detail;
    }
    lock = acquired.lock;
    detail.exclusiveLock = true;
    detail.lockNullCreated = acquired.lock.lockNullCreated === true;
    if (detail.lockNullCreated) detail.reasons.push('lock-null-response');

    const competing = await acquireExclusiveLock(dav, lockPath, {
      timeoutSeconds,
      now,
      origin: options.origin,
      ifMatchExists: true,
    });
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
        body: untokenedWrite,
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

    const tokenWrite = await writeUnderLock(dav, lockPath, tokened, {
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
      const stale = await writeUnderLock(dav, lockPath, staleWrite, {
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
            body: releasedWrite,
          });
        } catch {
          inactive = null;
        }
        if (inactive === null) {
          detail.reasons.push('inactive-token-write-ambiguous');
        } else if (inactive.status !== 412 && inactive.status !== 423) {
          detail.reasons.push(`inactive-token-accepted-${inactive.status}`);
        } else {
          const unchanged = await readUnderLock(dav, lockPath, { expectedDigest: sha256Hex(tokened) });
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
          body: releasedWrite,
        });
      } catch {
        afterRelease = null;
      }
      if (afterRelease !== null && isSuccess(afterRelease.status)) {
        const observed = await readUnderLock(dav, lockPath, { expectedDigest: sha256Hex(releasedWrite) });
        detail.releaseWorks = observed.status === 'read';
        if (!detail.releaseWorks) detail.reasons.push('post-release-write-not-observable');
      } else {
        detail.reasons.push(afterRelease === null ? 'post-release-write-ambiguous' : `post-release-write-${afterRelease.status}`);
      }
    } else {
      detail.reasons.push(`unlock-${released.status}${released.reason ? `-${released.reason}` : ''}`);
    }

    const create = await createIfAbsent(dav, createPath, initial);
    if (create.status !== 'created') {
      detail.reasons.push(`immutable-create-${create.status}`);
    } else {
      let duplicate = null;
      try {
        duplicate = await dav.request('PUT', createPath, {
          headers: { 'If-None-Match': '*', 'Content-Type': 'application/octet-stream' },
          body: duplicateWrite,
        });
      } catch {
        duplicate = null;
      }
      if (duplicate === null) {
        detail.reasons.push('immutable-create-ambiguous');
      } else if (duplicate.status !== 412) {
        detail.reasons.push(`immutable-create-not-enforced-${duplicate.status}`);
      } else {
        const unchanged = await readUnderLock(dav, createPath, { expectedDigest: sha256Hex(initial) });
        if (unchanged.status === 'read') {
          detail.immutableCreate = true;
        } else {
          detail.reasons.push('immutable-create-mutated');
        }
      }
    }

    const guardCreated = await createIfAbsent(dav, guardPath, initial);
    if (guardCreated.status !== 'created') {
      detail.reasons.push(`guard-create-${guardCreated.status}`);
    } else {
      const oldLock = await acquireExclusiveLock(dav, guardPath, {
        timeoutSeconds,
        now,
        origin: options.origin,
        ifMatchExists: true,
      });
      let oldHeader = null;
      if (oldLock.status !== 'held') {
        detail.reasons.push(`guard-old-lock-${oldLock.status}`);
      } else {
        try {
          oldHeader = davConditionalHeader(oldLock.lock, resourceUrlFor(dav, guardPath, options));
        } catch {
          oldHeader = davConditionalHeader(oldLock.lock);
        }
        await releaseLock(oldLock.lock);
      }
      const freshLock = await acquireExclusiveLock(dav, guardPath, {
        timeoutSeconds,
        now,
        origin: options.origin,
        ifMatchExists: true,
      });
      if (freshLock.status !== 'held') {
        detail.reasons.push(`guard-new-lock-${freshLock.status}`);
      } else {
        const leaseDeadline = freshLock.lock.expiresAt;
        const leaseLive = () => now() < leaseDeadline;
        const positiveA = leaseLive()
          ? await writeUnderLock(dav, guardPath, untokenedWrite, {
            lock: freshLock.lock,
            expectedDigest: sha256Hex(initial),
            refresh: false,
          })
          : { status: 'lock-lost', reason: 'guard-lease-exhausted' };
        if (positiveA.status !== 'applied') {
          detail.reasons.push(`guard-positive-${positiveA.status}${positiveA.reason ? `-${positiveA.reason}` : ''}`);
        }
        let negativeOk = false;
        if (leaseLive() && oldHeader !== null) {
          let staleAttempt = null;
          try {
            staleAttempt = await dav.request('PUT', guardPath, {
              headers: { If: oldHeader, 'Content-Type': 'application/octet-stream' },
              body: tokened,
            });
          } catch {
            staleAttempt = null;
          }
          if (staleAttempt === null) {
            detail.reasons.push('stale-token-write-ambiguous');
          } else if (staleAttempt.status !== 412 && staleAttempt.status !== 423) {
            detail.reasons.push('stale-token-accepted');
          } else {
            const after = await readUnderLock(dav, guardPath, { expectedDigest: sha256Hex(untokenedWrite) });
            if (after.status === 'read') {
              detail.staleTokenRejected = true;
              detail.staleTokenPreservesBytes = true;
              negativeOk = true;
            } else {
              detail.reasons.push('stale-token-mutated');
            }
          }
        } else if (!leaseLive()) {
          detail.reasons.push('guard-lease-exhausted');
        } else {
          detail.reasons.push('stale-token-proof-unavailable');
        }
        const positiveB = !leaseLive()
          ? { status: 'lock-lost', reason: 'guard-lease-exhausted' }
          : await writeUnderLock(dav, guardPath, tokened, {
            lock: freshLock.lock,
            expectedDigest: sha256Hex(untokenedWrite),
            refresh: false,
          });
        if (positiveB.status !== 'applied') {
          detail.reasons.push(`guard-positive-after-negative-${positiveB.status}${positiveB.reason ? `-${positiveB.reason}` : ''}`);
        }
        if (!leaseLive()) {
          detail.reasons.push('guard-lease-exhausted-after-bracket');
        }
        if (!positiveA || !negativeOk) detail.lastGuard = false;
        await releaseLock(freshLock.lock);
      }
    }

    const missingLock = await acquireExclusiveLock(dav, missingPath, {
      timeoutSeconds,
      now,
      origin: options.origin,
      ifMatchExists: true,
    });
    if (missingLock.status === 'held') {
      if (missingLock.lock.lockNullCreated) {
        detail.reasons.push('lock-creates-missing-resource');
        const cleanup = await releaseLock(missingLock.lock);
        if (cleanup.status !== 'released' && cleanup.status !== 'not-held') {
          detail.reasons.push(`missing-lock-cleanup-${cleanup.status}`);
        }
      } else {
        const observed = await readUnderLock(dav, missingPath);
        if (observed.status === 'missing') {
          detail.guardedLock = true;
          detail.guardMode = 'no-create';
        } else {
          detail.reasons.push('missing-lock-left-resource');
        }
        await releaseLock(missingLock.lock);
      }
    } else if (missingLock.status === 'missing' || missingLock.status === 'precondition-failed') {
      const observed = await readUnderLock(dav, missingPath);
      if (observed.status === 'missing') {
        detail.guardedLock = true;
        detail.guardMode = 'if-match';
      } else {
        detail.reasons.push('guarded-lock-created-resource');
      }
    } else {
      detail.reasons.push(`missing-lock-${missingLock.status}${missingLock.reason ? `-${missingLock.reason}` : ''}`);
    }

    return detail;
  } finally {
    if (lock !== null) await releaseLock(lock);
    const cleanupPaths = options.cleanup === false ? [] : [lockPath, createPath, guardPath];
    for (const path of cleanupPaths) {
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
      && detail.lockNullCreated === false
      && detail.guardedLock
      && detail.staleTokenRejected
      && detail.staleTokenPreservesBytes;
  }
}
