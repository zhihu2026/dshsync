import test from 'node:test';
import assert from 'node:assert/strict';
import { registerRootBinding } from '../../src/snapshot/files.mjs';

/* Spec P1 RED at fd049de (assertion-level via a mechanical seam exporting the
 * current overwrite behavior): a later root lookup replaced an earlier
 * approved identity. These are inert strings/maps only. */

test('approved root bindings are immutable and linked roots keep their authorization base', () => {
  const bindings = new Map();
  assert.equal(registerRootBinding(bindings, '/fixture/approved-root', '/fixture/approved-root', '1:2'), true);
  assert.equal(registerRootBinding(bindings, '/fixture/approved-root', '/fixture/approved-root', '9:9'), false);
  assert.deepEqual(bindings.get('/fixture/approved-root'), { anchor: '/fixture/approved-root', identity: '1:2' });

  assert.equal(registerRootBinding(bindings, '/fixture/approved-root/child', '/fixture/approved-root', '1:2'), true);
  assert.deepEqual(bindings.get('/fixture/approved-root/child'), {
    anchor: '/fixture/approved-root',
    identity: '1:2',
  });
});
