import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const MAX_BODY_BYTES = 32 * 1024 * 1024;

function etagFor(bytes) {
  return `"${createHash('sha256').update(bytes).digest('hex')}"`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asCollection(path) {
  return path.endsWith('/') ? path : `${path}/`;
}

function asFile(path) {
  return path.endsWith('/') ? path.slice(0, -1) : path;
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
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function encodeHref(path) {
  return path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

function parseEntityTags(header) {
  return header.split(',').map((value) => value.trim().replace(/^W\//, ''));
}

function checkConditions(headers, existing, ignoreConditions) {
  if (ignoreConditions) return true;
  const ifMatch = headers['if-match'];
  const ifNoneMatch = headers['if-none-match'];
  if (ifMatch !== undefined) {
    if (ifMatch === '*') {
      if (!existing) return false;
    } else if (!existing || !parseEntityTags(ifMatch).includes(existing.etag)) {
      return false;
    }
  }
  if (ifNoneMatch !== undefined) {
    if (ifNoneMatch === '*') {
      if (existing) return false;
    } else if (existing && parseEntityTags(ifNoneMatch).includes(existing.etag)) {
      return false;
    }
  }
  return true;
}

async function readBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const error = new Error('body too large');
      error.code = 'BODY_TOO_LARGE';
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function responseXml(entries, style = 'prefix', mixedPropstat = false, hrefOptions = {}) {
  const prefix = style === 'arbitrary' ? 'x' : style === 'default' ? '' : 'D';
  const tag = prefix === '' ? '' : `${prefix}:`;
  const rootAttributes = style === 'default' ? ' xmlns="DAV:"' : ` xmlns:${prefix}="DAV:"`;
  const renderHref = (href) => {
    let value = escapeXml(encodeHref(href));
    if (hrefOptions.characterReferences) value = value.replaceAll('.', '&#46;');
    if (hrefOptions.authority === 'absolute' && hrefOptions.origin) {
      value = `${escapeXml(hrefOptions.origin)}${value}`;
    } else if (hrefOptions.authority === 'wrong') {
      value = `http://other.invalid${value}`;
    }
    return value;
  };
  const parts = ['<?xml version="1.0" encoding="utf-8"?>', `<${tag}multistatus${rootAttributes}>`];
  for (const entry of entries) {
    parts.push(`<${tag}response>`);
    parts.push(`<${tag}href>${renderHref(entry.href)}</${tag}href>`);
    if (mixedPropstat) {
      parts.push(`<${tag}propstat><${tag}prop>`);
      parts.push(`<${tag}getetag>"bogus-propstat-etag"</${tag}getetag>`);
      parts.push(`<${tag}getcontentlength>999999</${tag}getcontentlength>`);
      parts.push(`</${tag}prop><${tag}status>HTTP/1.1 404 Not Found</${tag}status></${tag}propstat>`);
    }
    parts.push(`<${tag}propstat><${tag}prop>`);
    if (entry.collection) {
      parts.push(`<${tag}resourcetype><${tag}collection/></${tag}resourcetype>`);
    } else {
      parts.push(`<${tag}resourcetype/>`);
      parts.push(`<${tag}getetag>${escapeXml(entry.etag)}</${tag}getetag>`);
      parts.push(`<${tag}getcontentlength>${entry.size}</${tag}getcontentlength>`);
    }
    parts.push(`</${tag}prop><${tag}status>HTTP/1.1 200 OK</${tag}status></${tag}propstat>`);
    parts.push(`</${tag}response>`);
  }
  parts.push(`</${tag}multistatus>`);
  return parts.join('');
}

/**
 * Minimal in-process WebDAV service. It is deliberately literal: it stores
 * files in memory, emits strong ETags and enforces If-Match / If-None-Match
 * unless a test fault disables them.
 */
export async function startLoopbackDav(options = {}) {
  const files = new Map();
  const collections = new Set(['/']);
  const requests = [];
  const faults = {};
  let expectedAuthorization = null;
  if (options.auth) {
    expectedAuthorization = `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`).toString('base64')}`;
  }

  function seedCollection(path) {
    const collection = asCollection(path);
    collections.add(collection);
  }

  function makeEtag(bytes) {
    const strong = etagFor(bytes);
    return faults.weakEtags ? `W/${strong}` : strong;
  }

  function seedFile(path, bytes) {
    const file = asFile(path);
    let current = '/';
    for (const segment of file.split('/').slice(1, -1)) {
      current = `${current}${segment}/`;
      collections.add(current);
    }
    const body = Buffer.from(bytes);
    files.set(file, { bytes: body, etag: makeEtag(body) });
  }

  const server = createServer(async (request, response) => {
    let path;
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      path = decodeURIComponent(url.pathname);
    } catch {
      response.writeHead(400);
      response.end('bad request');
      return;
    }
    if (!path.startsWith('/') || path.split('/').includes('..') || path.includes('\u0000')) {
      response.writeHead(400);
      response.end('bad path');
      return;
    }

    let body = Buffer.alloc(0);
    if (request.method === 'PUT' || request.method === 'PROPFIND') {
      try {
        body = await readBody(request);
      } catch {
        response.writeHead(413);
        response.end('too large');
        return;
      }
    }
    if (typeof faults.onRequestBody === 'function') {
      faults.onRequestBody({ method: request.method, path, body });
    }

    const record = {
      method: request.method,
      path,
      headers: { ...request.headers },
      status: null,
      dropped: false,
    };
    requests.push(record);

    const action = typeof faults.onRequest === 'function'
      ? faults.onRequest({ method: request.method, path, headers: record.headers })
      : null;
    const delay = action?.delayMs ?? faults.delayMs ?? 0;
    if (delay > 0) await sleep(delay);

    if (action?.status) {
      record.status = action.status;
      response.writeHead(action.status, { 'Content-Type': 'text/plain' });
      response.end('fault');
      return;
    }
    if (action?.dropBefore) {
      record.dropped = true;
      record.status = 'dropped-before';
      request.socket.destroy();
      return;
    }

    if (expectedAuthorization !== null && request.headers.authorization !== expectedAuthorization) {
      record.status = 401;
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="dshsync-test"' });
      response.end('unauthorized');
      return;
    }

    const finish = (status, headers = {}, payload = undefined) => {
      record.status = status;
      if (action?.dropAfter) {
        record.dropped = true;
        record.status = 'dropped-after';
        request.socket.destroy();
        return;
      }
      response.writeHead(status, headers);
      response.end(payload);
    };

    const ignoreConditions = faults.ignoreConditions === true;

    if (typeof faults.errorResponse === 'function') {
      const errorFault = faults.errorResponse({ method: request.method, path });
      if (errorFault) {
        const payload = Buffer.alloc(errorFault.bytes ?? 0, 0x45);
        record.status = errorFault.status;
        response.writeHead(errorFault.status, { 'Content-Length': String(payload.length) });
        response.end(payload);
        return;
      }
    }

    if (request.method === 'OPTIONS') {
      finish(200, {
        DAV: '1, 2',
        Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND',
        'MS-Author-Via': 'DAV',
      });
      return;
    }

    if (request.method === 'MKCOL') {
      const collection = asCollection(path);
      if (collections.has(collection)) {
        finish(405, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND' });
        return;
      }
      if (!collections.has(parentCollection(collection))) {
        finish(409);
        return;
      }
      collections.add(collection);
      finish(201);
      return;
    }

    if (request.method === 'PUT') {
      if (path.endsWith('/')) {
        finish(409);
        return;
      }
      if (typeof faults.putStatusEarly === 'function') {
        const earlyStatus = faults.putStatusEarly({ method: request.method, path, body });
        if (earlyStatus) {
          record.status = earlyStatus.status;
          response.writeHead(earlyStatus.status, { 'Content-Length': '0' });
          response.end();
          return;
        }
      }
      const existing = files.get(path);
      if (!checkConditions(request.headers, existing, ignoreConditions)) {
        if (typeof faults.applyRejectedWrite === 'function'
          && faults.applyRejectedWrite({ method: request.method, path, body, headers: request.headers })) {
          const rejectedEtag = makeEtag(body);
          files.set(path, { bytes: Buffer.from(body), etag: rejectedEtag });
        }
        finish(412);
        return;
      }
      if (!collections.has(parentCollection(path))) {
        finish(409);
        return;
      }
      const statusFault = typeof faults.putStatus === 'function'
        ? faults.putStatus({ method: request.method, path, body })
        : null;
      if (statusFault) {
        record.status = statusFault.status;
        const headers = { 'Content-Length': '0' };
        if (statusFault.etag) headers.ETag = makeEtag(body);
        response.writeHead(statusFault.status, headers);
        response.end();
        return;
      }
      const etag = makeEtag(body);
      files.set(path, { bytes: Buffer.from(body), etag });
      if (typeof faults.afterWrite === 'function') {
        await faults.afterWrite({ method: request.method, path, bytes: Buffer.from(body), seedFile });
      }
      const headers = { 'Content-Length': '0' };
      if (!faults.omitPutEtag) headers.ETag = etag;
      const bodyFault = typeof faults.bodyFault === 'function'
        ? faults.bodyFault({ method: request.method, path })
        : null;
      if (bodyFault === 'cut') {
        record.status = 'body-cut';
        response.writeHead(existing ? 204 : 201, { ...headers, 'Content-Length': '100' });
        response.flushHeaders();
        response.write('partial');
        setImmediate(() => response.destroy());
        return;
      }
      if (bodyFault === 'stall') {
        record.status = 'body-stall';
        response.writeHead(existing ? 204 : 201, { ...headers, 'Content-Length': '100' });
        response.flushHeaders();
        const timer = setTimeout(() => {
          if (!response.writableEnded) response.end('rest');
        }, 300);
        response.on('close', () => clearTimeout(timer));
        return;
      }
      finish(existing ? 204 : 201, headers);
      return;
    }

    if (request.method === 'DELETE') {
      const existing = files.get(path);
      if (!existing) {
        finish(404);
        return;
      }
      if (!checkConditions(request.headers, existing, ignoreConditions)) {
        finish(412);
        return;
      }
      files.delete(path);
      finish(204);
      return;
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      const existing = files.get(path);
      if (!existing) {
        finish(404, { 'Content-Type': 'text/plain' }, request.method === 'HEAD' ? undefined : 'not found');
        return;
      }
      const override = typeof faults.getResponse === 'function'
        ? faults.getResponse({ method: request.method, path })
        : null;
      if (override) {
        const headers = { 'Content-Length': String((override.bytes ?? existing.bytes).length) };
        if (override.etag !== false) headers.ETag = existing.etag;
        if (override.contentRange) headers['Content-Range'] = override.contentRange;
        record.status = override.status;
        response.writeHead(override.status, headers);
        response.end(request.method === 'HEAD' ? undefined : (override.bytes ?? existing.bytes));
        return;
      }
      const headers = {
        'Content-Length': String(existing.bytes.length),
        'Content-Type': 'application/octet-stream',
      };
      if (!(request.method === 'GET' && faults.omitGetEtag) && !(request.method === 'HEAD' && faults.omitHeadEtag)) {
        headers.ETag = existing.etag;
      }
      const bodyFault = typeof faults.bodyFault === 'function'
        ? faults.bodyFault({ method: request.method, path })
        : null;
      if (request.method === 'GET' && bodyFault === 'cut') {
        record.status = 'body-cut';
        response.writeHead(200, headers);
        response.flushHeaders();
        response.write(existing.bytes.subarray(0, 2));
        setImmediate(() => response.destroy());
        return;
      }
      if (request.method === 'GET' && bodyFault === 'stall') {
        record.status = 'body-stall';
        response.writeHead(200, headers);
        response.flushHeaders();
        response.write(existing.bytes.subarray(0, 2));
        const timer = setTimeout(() => {
          if (!response.writableEnded) response.end(existing.bytes.subarray(2));
        }, 300);
        response.on('close', () => clearTimeout(timer));
        return;
      }
      if (request.method === 'GET' && bodyFault === 'endless') {
        record.status = 'body-endless';
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        response.flushHeaders();
        const timer = setInterval(() => response.write(Buffer.alloc(256, 0x41)), 5);
        const stop = setTimeout(() => {
          clearInterval(timer);
          if (!response.writableEnded) response.end();
        }, 1200);
        response.on('close', () => {
          clearInterval(timer);
          clearTimeout(stop);
        });
        return;
      }
      finish(200, headers, request.method === 'HEAD' ? undefined : existing.bytes);
      return;
    }

    if (request.method === 'PROPFIND') {
      const depth = request.headers.depth ?? '1';
      const isCollection = path.endsWith('/');
      const entries = [];
      if (isCollection) {
        const collection = asCollection(path);
        if (!collections.has(collection)) {
          finish(404, { 'Content-Type': 'text/plain' }, 'not found');
          return;
        }
        entries.push({ href: collection, collection: true });
        if (depth !== '0') {
          for (const child of collections) {
            if (child === collection || !child.startsWith(collection)) continue;
            const remainder = child.slice(collection.length).replace(/\/$/, '');
            if (remainder.length > 0 && !remainder.includes('/')) {
              entries.push({ href: child, collection: true });
            }
          }
          for (const [filePath, file] of files) {
            if (!filePath.startsWith(collection)) continue;
            const remainder = filePath.slice(collection.length);
            if (remainder.length > 0 && !remainder.includes('/')) {
              entries.push({
                href: filePath,
                collection: false,
                etag: file.etag,
                size: file.bytes.length,
              });
            }
          }
        }
      } else {
        const file = files.get(path);
        if (!file) {
          finish(404, { 'Content-Type': 'text/plain' }, 'not found');
          return;
        }
        entries.push({ href: path, collection: false, etag: file.etag, size: file.bytes.length });
      }
      if (faults.brokenXml) {
        finish(207, { 'Content-Type': 'application/xml; charset=utf-8' }, '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/broken');
        return;
      }
      const xmlEntries = [...entries];
      if (typeof faults.preHref === 'string') {
        xmlEntries.unshift({ href: faults.preHref, collection: false, etag: '"pre"', size: 1 });
      }
      if (typeof faults.extraHref === 'string') {
        xmlEntries.push({ href: faults.extraHref, collection: false, etag: '"extra"', size: 1 });
      }
      if (faults.duplicateHref && entries.length > 1) {
        xmlEntries.push({ ...entries[1] });
      }
      if (typeof faults.deepHref === 'string') {
        xmlEntries.push({ href: faults.deepHref, collection: false, etag: '"deep"', size: 1 });
      }
      const origin = `http://${request.headers.host}`;
      finish(207, { 'Content-Type': 'application/xml; charset=utf-8' }, responseXml(
        xmlEntries,
        faults.xmlStyle ?? 'prefix',
        faults.mixedPropstat === true,
        {
          characterReferences: faults.characterReferences === true,
          authority: faults.hrefAuthority ?? null,
          origin,
        },
      ));
      return;
    }

    finish(405, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    files,
    collections,
    requests,
    faults,
    seedFile,
    seedCollection,
    read(path) {
      const entry = files.get(asFile(path));
      return entry ? Buffer.from(entry.bytes) : null;
    },
    filePaths() {
      return [...files.keys()];
    },
    collectionPaths() {
      return [...collections];
    },
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}
