import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

const MAX_BODY_BYTES = 32 * 1024 * 1024;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function asCollection(path) {
  return path.endsWith('/') ? path : `${path}/`;
}

function asFile(path) {
  return path.endsWith('/') && path.length > 1 ? path.slice(0, -1) : path;
}

function parentCollection(path) {
  const file = asFile(path);
  const index = file.lastIndexOf('/');
  return index <= 0 ? '/' : file.slice(0, index + 1);
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function encodeHref(path) {
  return path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

function normalizeToken(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*<([^<>]+)>\s*$/.exec(value);
  return match ? match[1] : null;
}

function parseIfHeader(value) {
  if (typeof value !== 'string') return { untagged: [], tagged: [] };
  const untagged = [];
  const tagged = [];
  const taggedPattern = /<([^<>]+)>\s*\(([^)]*)\)/g;
  let rest = value;
  let match;
  while ((match = taggedPattern.exec(value)) !== null) {
    const tokens = match[2].split(/\s+/).map((entry) => normalizeToken(entry)).filter(Boolean);
    tagged.push({ url: match[1], tokens });
    rest = rest.replace(match[0], ' ');
  }
  for (const entry of rest.matchAll(/\(\s*([^)]*?)\s*\)/g)) {
    for (const token of entry[1].split(/\s+/)) {
      const normalized = normalizeToken(token);
      if (normalized !== null) untagged.push(normalized);
    }
  }
  return { untagged, tagged };
}

function parseEtags(value) {
  return String(value).split(',').map((entry) => entry.trim()).filter(Boolean);
}

function strongEqual(candidate, etag) {
  if (candidate.startsWith('W/') || etag.startsWith('W/')) return false;
  return candidate === etag;
}

function weakEqual(candidate, etag) {
  const strip = (value) => value.replace(/^W\//, '');
  return strip(candidate) === strip(etag);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startLockDav(options = {}) {
  let clockOffset = 0;
  const baseClock = options.clock ?? Date.now;
  const now = () => baseClock() + clockOffset;
  const files = new Map();
  const dirs = new Set(['/']);
  const locks = new Map();
  const requests = [];
  const faults = options.faults ?? {};
  const weakEtags = options.weakEtags !== false;
  let lockOnMissing = options.lockOnMissing ?? 'apache';
  const lockTokenHeader = options.lockTokenHeader ?? 'normal';
  const unlockUnknownStatus = options.unlockUnknownStatus ?? 400;
  const putReturnsEtag = options.putReturnsEtag === true;
  const locksDisabled = options.locksDisabled === true;
  const ignoreLockEnforcement = options.ignoreLockEnforcement === true;
  const mutateOnLockedRejection = options.mutateOnLockedRejection === true;
  const lockReturnsCreated = options.lockReturnsCreated === true;
  const basePath = typeof options.basePath === 'string' && options.basePath !== '/'
    ? options.basePath.replace(/\/$/, '')
    : '';
  let lockTimeoutValue = options.lockTimeoutValue;
  let acceptAnyTokenWhenLocked = options.acceptAnyProvidedTokenWhenLocked === true;
  const deleteAfterGet = new Set();
  let advanceOnGetOnce = 0;
  let advanceOnGetPath = null;
  let advanceOnGetSkip = 0;
  let ignoreLockIfMatch = options.ignoreLockIfMatch === true;
  const omitGetEtag = options.omitGetEtag === true;
  const lockBodyOverride = options.lockBodyOverride;
  const lockTokenHeaderOverride = options.lockTokenHeaderOverride;
  const acceptInactiveTokens = options.acceptInactiveTokens === true;
  const omitLockRoot = options.omitLockRoot === true;
  let origin = '';

  function externalPath(path) {
    return `${basePath}${path}`;
  }

  function timeoutXmlSeconds(seconds) {
    if (seconds >= 10 * 365 * 24 * 3600) return '<D:timeout>Infinite</D:timeout>';
    return `<D:timeout>Second-${seconds}</D:timeout>`;
  }

  function lockTimeoutXml() {
    if (lockTimeoutValue === undefined) return null;
    if (lockTimeoutValue === null) return '';
    return `<D:timeout>${escapeXml(String(lockTimeoutValue))}</D:timeout>`;
  }

  function grantedTimeoutSeconds(requested) {
    return typeof lockTimeoutValue === 'number' ? lockTimeoutValue : requested;
  }

  function purgeExpired() {
    const time = now();
    for (const [token, lock] of locks) {
      if (lock.expiresAt <= time) locks.delete(token);
    }
  }

  function etagFor(entry) {
    if (typeof entry.etagOverride === 'string') return entry.etagOverride;
    const value = `${entry.bytes.length}-${entry.mtimeSecond.toString(16)}`;
    return weakEtags ? `W/"${value}"` : `"${value}"`;
  }

  function locksFor(path) {
    purgeExpired();
    return [...locks.entries()]
      .filter(([, lock]) => lock.path === path)
      .map(([token, lock]) => ({ token, ...lock }));
  }

  function lockAuthorized(path, headers, urlForLock) {
    const active = locksFor(path);
    const conditional = parseIfHeader(headers.if);
    const candidates = [...conditional.untagged];
    for (const tagged of conditional.tagged) {
      const taggedPath = tagged.url.startsWith('http')
        ? decodeURIComponent(new URL(tagged.url).pathname)
        : tagged.url;
      if (taggedPath === externalPath(path)) {
        candidates.push(...tagged.tokens);
      }
    }
    if (active.length === 0) {
      if (candidates.length > 0 && !acceptInactiveTokens) return { ok: false, status: 412 };
      return { ok: true };
    }
    if (candidates.length === 0) return { ok: false, status: 423 };
    if (acceptAnyTokenWhenLocked) return { ok: true };
    if (active.some((lock) => candidates.includes(lock.token))) {
      return { ok: true };
    }
    return { ok: false, status: 412 };
  }

  function conditionFailure(headers, existing) {
    if (faults.ignoreConditions === true) return false;
    const ifMatch = headers['if-match'];
    const ifNoneMatch = headers['if-none-match'];
    if (ifMatch !== undefined) {
      if (ifMatch === '*') {
        if (existing === null) return true;
      } else if (existing === null || !parseEtags(ifMatch).some((tag) => strongEqual(tag, existing.etag))) {
        return true;
      }
    }
    if (ifNoneMatch !== undefined) {
      if (ifNoneMatch === '*') {
        if (existing !== null) return true;
      } else if (existing !== null && parseEtags(ifNoneMatch).some((tag) => weakEqual(tag, existing.etag))) {
        return true;
      }
    }
    return false;
  }

  function activeLockXml(path) {
    const active = locksFor(path);
    if (active.length === 0) return '';
    const entries = active.map((lock) => (
      '<D:activelock>'
      + '<D:locktype><D:write/></D:locktype>'
      + `<D:lockscope><D:${lock.scope === 'shared' ? 'shared' : 'exclusive'}/></D:lockscope>`
      + `<D:depth>${escapeXml(lock.depth)}</D:depth>`
      + `<D:locktoken><D:href>${escapeXml(lock.token)}</D:href></D:locktoken>`
      + (omitLockRoot ? '' : `<D:lockroot><D:href>${escapeXml(`${origin}${encodeHref(externalPath(path))}`)}</D:href></D:lockroot>`)
      + (lockTimeoutXml() === null ? timeoutXmlSeconds(lock.timeoutSeconds) : lockTimeoutXml())
      + '</D:activelock>'
    ));
    return `<D:lockdiscovery>${entries.join('')}</D:lockdiscovery>`;
  }

  function lockDiscoveryBody(path) {
    return Buffer.from(
      '<?xml version="1.0" encoding="utf-8"?>'
      + '<D:prop xmlns:D="DAV:">'
      + activeLockXml(path)
      + '</D:prop>',
      'utf8',
    );
  }

  function multistatus(entries, includeLocks) {
    const parts = ['<?xml version="1.0" encoding="utf-8"?>', '<D:multistatus xmlns:D="DAV:">'];
    for (const entry of entries) {
      parts.push('<D:response>');
      parts.push(`<D:href>${escapeXml(encodeHref(externalPath(entry.href)))}</D:href>`);
      parts.push('<D:propstat><D:prop>');
      if (entry.collection) {
        parts.push('<D:resourcetype><D:collection/></D:resourcetype>');
      } else {
        parts.push('<D:resourcetype/>');
        parts.push(`<D:getetag>${escapeXml(entry.etag)}</D:getetag>`);
        parts.push(`<D:getcontentlength>${entry.bytes.length}</D:getcontentlength>`);
      }
      if (includeLocks) parts.push(activeLockXml(entry.href));
      parts.push('</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>');
      parts.push('</D:response>');
    }
    parts.push('</D:multistatus>');
    return Buffer.from(parts.join(''), 'utf8');
  }

  function send(res, status, headers = {}, body = null) {
    if (res.writableEnded || res.destroyed) return;
    const responseHeaders = { ...headers };
    if (body !== null) responseHeaders['Content-Length'] = String(body.length);
    res.writeHead(status, responseHeaders);
    if (body !== null) res.end(body);
    else res.end();
  }

  function storeFile(path, bytes) {
    files.set(path, { bytes, mtimeSecond: Math.floor(now() / 1000) });
  }

  async function handle(request, response) {
    const url = new URL(request.url, 'http://127.0.0.1');
    const fullPath = decodeURIComponent(url.pathname);
    if (basePath !== '' && fullPath !== `${basePath}/` && !fullPath.startsWith(`${basePath}/`)) {
      send(response, 404);
      return;
    }
    const path = basePath === '' ? fullPath : (fullPath.slice(basePath.length) || '/');
    const method = request.method.toUpperCase();
    const headers = request.headers;
    const record = { method, path, headers };
    requests.push(record);
    purgeExpired();

    if (options.auth) {
      const expected = `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`).toString('base64')}`;
      if (headers.authorization !== expected) {
        send(response, 401, { 'WWW-Authenticate': 'Basic realm="lock-dav"' });
        return;
      }
    }

    const body = await readBody(request);
    record.body = body;

    const fault = faults.onRequest ? faults.onRequest({ method, path, headers, body, server }) : null;
    if (fault?.dropBefore) {
      request.socket.destroy();
      return;
    }
    if (fault?.delayMs) await sleep(fault.delayMs);

    const respond = (status, responseHeaders = {}, responseBody = null) => {
      if (fault?.dropAfter) {
        request.socket.destroy();
        return;
      }
      const finalStatus = fault?.apply === true && fault?.status !== undefined ? fault.status : status;
      const headers = fault?.apply === true && fault?.headers !== undefined
        ? { ...responseHeaders, ...fault.headers }
        : responseHeaders;
      send(response, finalStatus, headers, responseBody);
    };

    if (fault?.status !== undefined && fault?.apply !== true) {
      respond(fault.status);
      return;
    }

    if (method === 'OPTIONS') {
      respond(200, { DAV: '1,2', Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND, LOCK, UNLOCK' });
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      const target = asFile(path);
      const entry = files.get(target);
      if (!entry) {
        respond(404);
        return;
      }
      const responseHeaders = {
        'Last-Modified': new Date(entry.mtimeSecond * 1000).toUTCString(),
        'Content-Type': 'application/octet-stream',
      };
      if (!omitGetEtag) responseHeaders.ETag = etagFor(entry);
      respond(200, responseHeaders, method === 'HEAD' ? null : entry.bytes);
      if (deleteAfterGet.has(target)) {
        deleteAfterGet.delete(target);
        files.delete(target);
      }
      if (advanceOnGetOnce > 0 && (advanceOnGetPath === null || target.includes(advanceOnGetPath))) {
        if (advanceOnGetSkip > 0) {
          advanceOnGetSkip -= 1;
        } else {
          clockOffset += advanceOnGetOnce;
          advanceOnGetOnce = 0;
          advanceOnGetPath = null;
        }
      }
      return;
    }

    if (method === 'PROPFIND') {
      const target = path.endsWith('/') ? path : asCollection(path);
      const exists = dirs.has(target) || files.has(asFile(path));
      if (!exists) {
        respond(404);
        return;
      }
      const depth = headers.depth ?? '1';
      const includeLocks = body.toString('utf8').includes('lockdiscovery');
      const entries = [];
      const filePath = asFile(path);
      if (dirs.has(target)) {
        entries.push({ href: target, collection: true });
      } else {
        const entry = files.get(filePath);
        entries.push({ href: filePath, collection: false, etag: etagFor(entry), bytes: entry.bytes });
      }
      if (dirs.has(target) && depth !== '0') {
        for (const dir of dirs) {
          if (dir === target || !dir.startsWith(target)) continue;
          const rest = dir.slice(target.length);
          if (!rest.includes('/') && rest !== '') {
            entries.push({ href: dir, collection: true });
          }
        }
        for (const [file, entry] of files) {
          if (!file.startsWith(target)) continue;
          if (file.slice(target.length).includes('/')) continue;
          entries.push({ href: file, collection: false, etag: etagFor(entry), bytes: entry.bytes });
        }
      }
      respond(207, { 'Content-Type': 'application/xml; charset=utf-8' }, multistatus(entries, includeLocks));
      return;
    }

    if (method === 'MKCOL') {
      const target = asCollection(path);
      if (files.has(asFile(path)) || dirs.has(target)) {
        respond(405);
        return;
      }
      if (!dirs.has(parentCollection(target))) {
        respond(409);
        return;
      }
      dirs.add(target);
      respond(201);
      return;
    }

    if (method === 'PUT') {
      const target = asFile(path);
      if (!dirs.has(parentCollection(target))) {
        respond(409);
        return;
      }
      const existing = files.get(target) ?? null;
      const existingView = existing === null ? null : { etag: etagFor(existing) };
      if (conditionFailure(headers, existingView)) {
        respond(412);
        return;
      }
      const authorization = ignoreLockEnforcement ? { ok: true } : lockAuthorized(target, headers);
      if (!authorization.ok) {
        if (mutateOnLockedRejection) storeFile(target, body);
        respond(authorization.status);
        return;
      }
      const created = existing === null;
      storeFile(target, body);
      const status = created ? 201 : 204;
      if (putReturnsEtag) {
        respond(fault?.status ?? status, { ETag: etagFor(files.get(target)) });
      } else {
        respond(fault?.status ?? status);
      }
      return;
    }

    if (method === 'DELETE') {
      const target = asFile(path);
      if (!files.has(target)) {
        respond(404);
        return;
      }
      const entry = files.get(target);
      const existingView = { etag: etagFor(entry) };
      if (conditionFailure(headers, existingView)) {
        respond(412);
        return;
      }
      const authorization = lockAuthorized(target, headers, 'tagged');
      if (!authorization.ok) {
        respond(authorization.status);
        return;
      }
      files.delete(target);
      respond(204);
      return;
    }

    if (method === 'LOCK') {
      if (locksDisabled) {
        respond(405);
        return;
      }
      const target = asFile(path);
      const timeoutHeader = String(headers.timeout ?? 'Second-120');
      const timeoutMatch = /Second-(\d+)/.exec(timeoutHeader);
      const timeoutSeconds = timeoutMatch ? Number(timeoutMatch[1]) : 3600;
      const conditional = parseIfHeader(headers.if);
      if (conditional.untagged.length > 0 || conditional.tagged.length > 0) {
        const tokens = [...conditional.untagged, ...conditional.tagged.flatMap((entry) => entry.tokens)];
        const match = tokens.map((token) => [token, locks.get(token)]).find(([token]) => token !== undefined);
        if (!match || match[1] === undefined || match[1].path !== target) {
          respond(412);
          return;
        }
        const [token, lock] = match;
        const granted = grantedTimeoutSeconds(timeoutSeconds);
        lock.timeoutSeconds = granted;
        lock.expiresAt = now() + granted * 1000;
        locks.set(token, lock);
        const refreshBody = typeof lockBodyOverride === 'function'
          ? lockBodyOverride({ path: target, token })
          : null;
        respond(200, { 'Content-Type': 'application/xml; charset=utf-8' }, refreshBody ?? lockDiscoveryBody(target));
        return;
      }

      const exists = files.has(target);
      if (!exists && headers['if-match'] === '*' && !ignoreLockIfMatch) {
        respond(412);
        return;
      }
      if (!exists && lockOnMissing === 'reject') {
        respond(404);
        return;
      }
      if (exists && locksFor(target).some((lock) => lock.scope !== 'shared')) {
        respond(423);
        return;
      }
      if (!exists && lockOnMissing === 'rfc') {
        storeFile(target, Buffer.alloc(0));
      }
      const token = `opaquelocktoken:${randomUUID()}`;
      const granted = grantedTimeoutSeconds(timeoutSeconds);
      locks.set(token, {
        path: target,
        scope: 'exclusive',
        depth: headers.depth === 'infinity' ? 'infinity' : '0',
        timeoutSeconds: granted,
        expiresAt: now() + granted * 1000,
      });
      const status = lockReturnsCreated ? 201 : (exists ? 200 : (lockOnMissing === 'rfc' ? 201 : 200));
      const responseHeaders = { 'Content-Type': 'application/xml; charset=utf-8' };
      const headerOverride = typeof lockTokenHeaderOverride === 'function'
        ? lockTokenHeaderOverride({ path: target, token })
        : undefined;
      if (headerOverride !== undefined) {
        responseHeaders['Lock-Token'] = headerOverride;
      } else if (lockTokenHeader === 'normal') responseHeaders['Lock-Token'] = `<${token}>`;
      if (lockTokenHeader === 'mismatch') responseHeaders['Lock-Token'] = `<opaquelocktoken:${randomUUID()}>`;
      const overrideBody = typeof lockBodyOverride === 'function'
        ? lockBodyOverride({ path: target, token })
        : null;
      respond(
        status,
        responseHeaders,
        lockTokenHeader === 'none' ? null : (overrideBody ?? lockDiscoveryBody(target)),
      );
      return;
    }

    if (method === 'UNLOCK') {
      if (locksDisabled) {
        respond(405);
        return;
      }
      const target = asFile(path);
      const token = normalizeToken(headers['lock-token']);
      if (token === null) {
        respond(400);
        return;
      }
      const lock = locks.get(token);
      if (!lock) {
        respond(unlockUnknownStatus);
        return;
      }
      if (lock.path !== target) {
        respond(409);
        return;
      }
      locks.delete(token);
      respond(204);
      return;
    }

    respond(405);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500);
      else response.destroy();
    });
  });

  await new Promise((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;

  const serverApi = {
    url: `${origin}${basePath}/`,
    origin,
    files,
    dirs,
    locks,
    requests,
    faults,
    seedFile(path, bytes) {
      let directory = parentCollection(path);
      while (directory !== '/') {
        dirs.add(directory);
        directory = parentCollection(directory);
      }
      storeFile(asFile(path), Buffer.from(bytes));
    },
    read(path) {
      const entry = files.get(asFile(path));
      return entry === undefined ? null : entry.bytes;
    },
    digestOf(path) {
      const entry = files.get(asFile(path));
      return entry === undefined ? null : digest(entry.bytes);
    },
    filePaths() {
      return [...files.keys()];
    },
    etagOf(path) {
      const entry = files.get(asFile(path));
      return entry === undefined ? null : etagFor(entry);
    },
    methodCount(method) {
      return requests.filter((entry) => entry.method === method).length;
    },
    setLockTimeoutValue(value) {
      lockTimeoutValue = value;
    },
    setEtag(path, value) {
      const entry = files.get(asFile(path));
      if (entry !== undefined) entry.etagOverride = value;
    },
    setIgnoreLockIfMatch(value) {
      ignoreLockIfMatch = value === true;
    },
    setLockOnMissing(value) {
      lockOnMissing = value;
    },
    setAcceptAnyProvidedTokenWhenLocked(value) {
      acceptAnyTokenWhenLocked = value === true;
    },
    setAdvanceClockOnGet(ms, pathIncludes = null, skip = 0) {
      advanceOnGetOnce = ms;
      advanceOnGetPath = pathIncludes;
      advanceOnGetSkip = skip;
    },
    deleteFileAfterGet(path) {
      deleteAfterGet.add(asFile(path));
    },
    close() {
      return new Promise((resolve) => {
        for (const lock of locks.values()) void lock;
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
  serverApi.server = server;
  return serverApi;
}

export function createDavClient(baseUrl, options = {}) {
  const base = new URL(baseUrl);
  const origin = base.origin;
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  const authorization = options.username === undefined
    ? null
    : `Basic ${Buffer.from(`${options.username}:${options.password ?? ''}`).toString('base64')}`;

  function encodePath(path) {
    const trailing = path.length > 1 && path.endsWith('/');
    const segments = path.split('/').slice(1);
    if (trailing) segments.pop();
    return `/${segments.map((segment) => encodeURIComponent(segment)).join('/')}${trailing ? '/' : ''}`;
  }

  function urlFor(path) {
    return `${origin}${basePath === '/' ? '' : basePath.slice(0, -1)}${encodePath(path)}`;
  }

  async function request(method, path, requestOptions = {}) {
    const headers = { ...(requestOptions.headers ?? {}) };
    if (authorization !== null) headers.Authorization = authorization;
    const response = await fetch(urlFor(path), {
      method,
      headers,
      body: requestOptions.body === undefined ? undefined : Buffer.from(requestOptions.body),
    });
    const needsBody = method === 'GET' || method === 'PROPFIND' || method === 'LOCK';
    let bytes = Buffer.alloc(0);
    if (needsBody) bytes = Buffer.from(await response.arrayBuffer());
    else if (response.body) await response.body.cancel().catch(() => {});
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      etag: response.headers.get('etag'),
      bytes,
    };
  }

  return {
    origin,
    basePath,
    urlFor,
    request,
    get(path) {
      return request('GET', path);
    },
    put(path, bytes, headers = {}) {
      return request('PUT', path, { headers, body: bytes });
    },
    delete(path, headers = {}) {
      return request('DELETE', path, { headers });
    },
    options(path) {
      return request('OPTIONS', path);
    },
    mkcol(path) {
      return request('MKCOL', path);
    },
    propfind(path, depth = '1', headers = {}) {
      return request('PROPFIND', path, {
        headers: { Depth: depth, ...headers },
        body: Buffer.from('<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/></D:prop></D:propfind>'),
      });
    },
  };
}
