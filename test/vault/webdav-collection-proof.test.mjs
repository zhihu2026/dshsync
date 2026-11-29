import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyRequestedCollection } from '../../src/vault/webdav.mjs';

/**
 * The ordinary Apache shape for a depth-0 PROPFIND on a directory: the href
 * carries a trailing slash and the resourcetype carries a DAV:collection
 * child.
 */
function apacheDirectory(href) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:">',
    '<D:response>',
    `<D:href>${href}</D:href>`,
    '<D:propstat>',
    '<D:prop>',
    '<D:resourcetype><D:collection/></D:resourcetype>',
    '<D:getetag>"9f8b7a6c"</D:getetag>',
    '</D:prop>',
    '<D:status>HTTP/1.1 200 OK</D:status>',
    '</D:propstat>',
    '</D:response>',
    '</D:multistatus>',
  ].join('');
}

/** The ordinary Apache shape for a plain file: an explicitly closed, empty resourcetype. */
function apacheFile(href) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:">',
    '<D:response>',
    `<D:href>${href}</D:href>`,
    '<D:propstat>',
    '<D:prop>',
    '<D:resourcetype></D:resourcetype>',
    '<D:getcontentlength>12</D:getcontentlength>',
    '</D:prop>',
    '<D:status>HTTP/1.1 200 OK</D:status>',
    '</D:propstat>',
    '</D:response>',
    '</D:multistatus>',
  ].join('');
}

test('an ordinary Apache directory response proves the requested collection', () => {
  const result = verifyRequestedCollection(apacheDirectory('/owned/dsh/'), {
    basePath: '/owned',
    requestedPath: '/dsh',
  });
  assert.deepEqual(result, { status: 'collection', collection: true });
});

test('a percent-encoded collection name matches its encoded requested path', () => {
  const encoded = encodeURIComponent('dsh备份');
  const result = verifyRequestedCollection(apacheDirectory(`/owned/${encoded}/`), {
    basePath: '/owned',
    requestedPath: `/${encoded}`,
  });
  assert.deepEqual(result, { status: 'collection', collection: true });
});

test('an encoded parent is normalized consistently with the DAV href', () => {
  const result = verifyRequestedCollection(apacheDirectory('/Owned%41/Team/'), {
    basePath: '/Owned%41',
    requestedPath: '/Team',
  });
  assert.deepEqual(result, { status: 'collection', collection: true });
});

test('a name containing a percent sign is matched exactly once', () => {
  // The resource is literally named "a%b", so its href is "/owned/a%25b".
  const result = verifyRequestedCollection(apacheDirectory('/owned/a%25b/'), {
    basePath: '/owned',
    requestedPath: '/a%25b',
  });
  assert.deepEqual(result, { status: 'collection', collection: true });
});

test('an ordinary Apache file response is a file, not a collection', () => {
  const result = verifyRequestedCollection(apacheFile('/owned/dsh'), {
    basePath: '/owned',
    requestedPath: '/dsh',
  });
  assert.deepEqual(result, { status: 'file', collection: false });
});

test('a response about another resource proves nothing', () => {
  const other = verifyRequestedCollection(apacheDirectory('/owned/other/'), {
    basePath: '/owned',
    requestedPath: '/dsh',
  });
  assert.deepEqual(other, { status: 'unknown', collection: false });
});

test('a response about a descendant of the requested resource is refused', () => {
  // The discovery parser refuses a href below the base path outright, so a
  // descendant can never be mistaken for the requested resource.
  assert.throws(
    () => verifyRequestedCollection(apacheDirectory('/owned/dsh/child/'), {
      basePath: '/owned',
      requestedPath: '/dsh',
    }),
    (error) => error.code === 'DAV_DISCOVERY_INVALID',
  );
});

test('a response with more than one resource is not a proof', () => {
  const two = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:">',
    '<D:response><D:href>/owned/dsh/</D:href>',
    '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>',
    '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>',
    '<D:response><D:href>/owned/dsh/child/</D:href>',
    '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>',
    '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>',
    '</D:multistatus>',
  ].join('');
  // The discovery parser rejects a response whose entries lie outside the
  // requested depth, so it is refused rather than counted.
  assert.throws(
    () => verifyRequestedCollection(two, { basePath: '/owned', requestedPath: '/dsh' }),
    (error) => error.code === 'DAV_DISCOVERY_INVALID',
  );
});

test('a failed property status is not a collection proof', () => {
  const failed = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:">',
    '<D:response><D:href>/owned/dsh/</D:href>',
    '<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>',
    '<D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>',
    '</D:multistatus>',
  ].join('');
  // A response with no successful property status is unusable, and the
  // discovery parser refuses it outright.
  assert.throws(
    () => verifyRequestedCollection(failed, { basePath: '/owned', requestedPath: '/dsh' }),
    (error) => error.code === 'DAV_DISCOVERY_INVALID',
  );
});

test('a populated but childless resourcetype is not a collection', () => {
  const notCollection = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:">',
    '<D:response><D:href>/owned/dsh</D:href>',
    '<D:propstat><D:prop><D:resourcetype><D:something/></D:resourcetype></D:prop>',
    '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>',
    '</D:multistatus>',
  ].join('');
  const result = verifyRequestedCollection(notCollection, { basePath: '/owned', requestedPath: '/dsh' });
  assert.deepEqual(result, { status: 'file', collection: false });
});

test('a malformed body is refused rather than treated as a collection', () => {
  assert.throws(
    () => verifyRequestedCollection('<not-xml', { basePath: '/owned', requestedPath: '/dsh' }),
    (error) => error.code === 'DAV_DISCOVERY_INVALID',
  );
  // An empty multistatus is well formed but proves nothing.
  assert.deepEqual(
    verifyRequestedCollection('<D:multistatus xmlns:D="DAV:"></D:multistatus>', { basePath: '/owned', requestedPath: '/dsh' }),
    { status: 'unknown', collection: false },
  );
});

test('a href outside the base path is refused', () => {
  assert.throws(
    () => verifyRequestedCollection(apacheDirectory('/elsewhere/dsh/'), { basePath: '/owned', requestedPath: '/dsh' }),
    (error) => error.code === 'DAV_DISCOVERY_INVALID',
  );
});

/**
 * A response whose href is relative to the requested path, as some servers
 * (SabreDAV among them) emit it.
 */
function relativeHref(href) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:">',
    '<D:response>',
    `<D:href>${href}</D:href>`,
    '<D:propstat>',
    '<D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>',
    '<D:status>HTTP/1.1 200 OK</D:status>',
    '</D:propstat>',
    '</D:response>',
    '</D:multistatus>',
  ].join('');
}

test('a relative collection href resolves against the server origin', () => {
  const result = verifyRequestedCollection(relativeHref('dsh/'), {
    origin: 'http://dav.example.test:8080',
    basePath: '/owned',
    requestedPath: '/dsh',
  });
  assert.deepEqual(result, { status: 'collection', collection: true });
});

test('a relative collection href cannot be resolved without an origin', () => {
  assert.throws(
    () => verifyRequestedCollection(relativeHref('dsh/'), { basePath: '/owned', requestedPath: '/dsh' }),
    (error) => error.code === 'DAV_DISCOVERY_INVALID',
  );
});

test('an absolute collection href for the same server is accepted', () => {
  const result = verifyRequestedCollection(apacheDirectory('http://dav.example.test:8080/owned/dsh/'), {
    origin: 'http://dav.example.test:8080',
    basePath: '/owned',
    requestedPath: '/dsh',
  });
  assert.deepEqual(result, { status: 'collection', collection: true });
});

test('an absolute collection href for another server is refused', () => {
  assert.throws(
    () => verifyRequestedCollection(apacheDirectory('http://other.example.test:8080/owned/dsh/'), {
      origin: 'http://dav.example.test:8080',
      basePath: '/owned',
      requestedPath: '/dsh',
    }),
    (error) => error.code === 'DAV_DISCOVERY_INVALID',
  );
});

test('a root-relative collection href is accepted', () => {
  const result = verifyRequestedCollection(apacheDirectory('/owned/dsh/'), {
    origin: 'http://dav.example.test:8080',
    basePath: '/owned',
    requestedPath: '/dsh',
  });
  assert.deepEqual(result, { status: 'collection', collection: true });
});

test('the wrong-resource check still holds with an origin', () => {
  const other = verifyRequestedCollection(apacheDirectory('/owned/other/'), {
    origin: 'http://dav.example.test:8080',
    basePath: '/owned',
    requestedPath: '/dsh',
  });
  assert.deepEqual(other, { status: 'unknown', collection: false });
});
