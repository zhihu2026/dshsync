import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedHandleReason } from '../../src/snapshot/files.mjs';

/* Spec P1 RED at 24d6842: the opened-handle check knew only the private-inode
 * denylist and nlink, so a handle that disagreed with the approved canonical
 * regular-file observation was still read. These are inert stat-shaped objects;
 * no handle is opened and no file is read. */

function fakeStat(dev, ino, { file = true } = {}) {
  return {
    dev,
    ino,
    nlink: 1n,
    isFile: () => file,
    isDirectory: () => !file,
  };
}

const APPROVED_IDENTITY = '1:2';

test('an opened handle must match the approved regular-file identity before bytes are read', () => {
  const admission = {
    expectedIdentity: APPROVED_IDENTITY,
    allowedRoots: ['/fixture/approved-root'],
    privateRoots: [],
  };

  assert.equal(approvedHandleReason(fakeStat(1n, 2n), admission), undefined);
  assert.equal(
    approvedHandleReason(fakeStat(9n, 9n), admission),
    'approved-object-mismatch',
    'a different object must not be read as the approved file',
  );
  assert.equal(
    approvedHandleReason(fakeStat(1n, 2n, { file: false }), admission),
    'not-regular-file',
    'a non-regular object must not be read',
  );
  assert.equal(
    approvedHandleReason(fakeStat(1n, 2n), { allowedRoots: ['/fixture/approved-root'], privateRoots: [] }),
    'approved-boundary-unavailable',
    'a missing approved observation must fail closed',
  );
});
