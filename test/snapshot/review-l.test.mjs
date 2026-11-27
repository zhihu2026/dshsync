import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { resolveCredentialsLocalStore } from '../../src/snapshot/providers.mjs';

/* Spec P1 RED at 4377cbf: an already-absolute provider value was passed through
 * unchanged, so Node `resolve` normalization never ran before filesystem
 * discovery. These assertions use inert strings and touch no filesystem. */

const HOST_CWD = '/fixture/host/work';

test('credentials-local path and home values use Node resolve parity before discovery', () => {
  const absolutePath = '/fixture/host/work/../provider.txt';
  assert.deepEqual(
    resolveCredentialsLocalStore({ path: absolutePath }, { hostCwd: HOST_CWD }),
    { paths: [resolve(absolutePath)] },
  );

  const dottedAbsolute = '/fixture/host/./nested/../provider.txt';
  assert.deepEqual(
    resolveCredentialsLocalStore({ path: dottedAbsolute }, { hostCwd: HOST_CWD }),
    { paths: [resolve(dottedAbsolute)] },
  );

  const relativePath = 'nested/../provider.txt';
  assert.deepEqual(
    resolveCredentialsLocalStore({ path: relativePath }, { hostCwd: HOST_CWD }),
    { paths: [resolve(HOST_CWD, relativePath)] },
  );

  const absoluteHome = '/fixture/host/../account-home';
  assert.deepEqual(
    resolveCredentialsLocalStore({ dshHome: absoluteHome }, { hostCwd: HOST_CWD }),
    { paths: [join(resolve(absoluteHome), '.credentials.yaml')] },
  );

  const inertUnresolved = resolveCredentialsLocalStore({ path: '../provider.txt' }, {});
  assert.deepEqual(inertUnresolved, { incomplete: true });
});
