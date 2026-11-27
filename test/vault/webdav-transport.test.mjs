import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWebDavTransport,
  davStatusError,
  DavError,
} from '../../src/vault/webdav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';

async function withServer(t, options, fn) {
  const server = await startLoopbackDav(options);
  t.after(() => server.close());
  return fn(server);
}

test('refuses plain http to non-loopback hosts unless explicitly allowed', () => {
  assert.throws(
    () => createWebDavTransport({ baseUrl: 'http://example.com/dav/', username: 'u', password: 'p' }),
    (error) => error instanceof DavError && error.code === 'INSECURE_TRANSPORT',
  );
  assert.doesNotThrow(
    () => createWebDavTransport({ baseUrl: 'http://127.0.0.1:1/dav/', username: 'u', password: 'p' }),
  );
  assert.doesNotThrow(
    () => createWebDavTransport({ baseUrl: 'http://localhost:1/dav/', username: 'u', password: 'p' }),
  );
  assert.doesNotThrow(
    () => createWebDavTransport({ baseUrl: 'https://dav.example.com/', username: 'u', password: 'p' }),
  );
});

test('maps authentication failures without exposing credentials', async (t) => {
  await withServer(t, { auth: { username: 'alice', password: 'right-secret' } }, async (server) => {
    const transport = createWebDavTransport({
      baseUrl: server.url,
      username: 'alice',
      password: 'wrong-secret',
    });
    const response = await transport.get('/dshsync/v1/vault-a/head.json');
    assert.equal(response.status, 401);

    const error = davStatusError(response, 'GET', '/dshsync/v1/vault-a/head.json');
    assert.equal(error.code, 'AUTH');
    assert.equal(error.status, 401);
    assert.ok(!error.message.includes('wrong-secret'));
    assert.ok(!error.message.includes('right-secret'));
    assert.equal(server.files.size, 0);

    const good = createWebDavTransport({ baseUrl: server.url, username: 'alice', password: 'right-secret' });
    const options = await good.options('/dshsync/');
    assert.equal(options.status, 200);
    assert.match(options.headers.get('dav'), /1/);
  });
});

test('maps HTTP statuses to stable error codes', async (t) => {
  await withServer(t, {}, async (server) => {
    const transport = createWebDavTransport({ baseUrl: server.url });

    const missing = await transport.get('/missing');
    assert.equal(davStatusError(missing, 'GET', '/missing').code, 'NOT_FOUND');

    const missingParent = await transport.put('/missing-parent/file', Buffer.from('x'), {
      'If-None-Match': '*',
    });
    assert.equal(missingParent.status, 409);
    assert.equal(davStatusError(missingParent, 'PUT', '/missing-parent/file').code, 'CONFLICT');

    server.faults.onRequest = ({ method }) => (method === 'GET' ? { status: 403 } : null);
    const forbidden = await transport.get('/whatever');
    assert.equal(davStatusError(forbidden, 'GET', '/whatever').code, 'FORBIDDEN');

    server.faults.onRequest = () => ({ status: 500 });
    const failed = await transport.get('/whatever');
    assert.equal(davStatusError(failed, 'GET', '/whatever').code, 'SERVER');
  });
});

test('maps slow responses to TIMEOUT', async (t) => {
  await withServer(t, { faults: {} }, async (server) => {
    server.faults.onRequest = () => ({ delayMs: 250 });
    const transport = createWebDavTransport({ baseUrl: server.url, timeoutMs: 40 });
    await assert.rejects(
      () => transport.get('/slow'),
      (error) => error instanceof DavError && error.code === 'TIMEOUT',
    );
  });
});

test('percent-encodes path segments and sends basic auth', async (t) => {
  const auth = { username: 'alice', password: 'secret' };
  await withServer(t, { auth }, async (server) => {
    const transport = createWebDavTransport({ baseUrl: server.url, ...auth });
    const path = '/dshsync/v1/vault-a/文件 name.txt';
    server.seedFile(path, Buffer.from('unicode body'));

    const response = await transport.get(path);
    assert.equal(response.status, 200);
    assert.equal(response.bytes.toString('utf8'), 'unicode body');
    assert.equal(server.requests.at(-1).path, path);
    assert.equal(server.requests.at(-1).headers.authorization, `Basic ${Buffer.from('alice:secret').toString('base64')}`);
  });
});

test('enforces a response-size bound', async (t) => {
  await withServer(t, {}, async (server) => {
    server.seedFile('/dshsync/v1/vault-a/big.bin', Buffer.from('123456'));
    const transport = createWebDavTransport({ baseUrl: server.url, maxResponseBytes: 4 });
    await assert.rejects(
      () => transport.get('/dshsync/v1/vault-a/big.bin'),
      (error) => error instanceof DavError && error.code === 'RESPONSE_TOO_LARGE',
    );
  });
});

test('rejects invalid paths and credentials without making a request', () => {
  assert.throws(
    () => createWebDavTransport({ baseUrl: 'http://127.0.0.1:1/', username: 'u', password: 'p\nX' }),
    (error) => error instanceof DavError && error.code === 'BAD_CREDENTIALS',
  );
  const transport = createWebDavTransport({ baseUrl: 'http://127.0.0.1:1/' });
  assert.throws(
    () => transport.request('GET', '/a/../b'),
    (error) => error instanceof DavError && error.code === 'INVALID_PATH',
  );
  assert.throws(
    () => transport.request('GET', 'relative'),
    (error) => error instanceof DavError && error.code === 'INVALID_PATH',
  );
});
