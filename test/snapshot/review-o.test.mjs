import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedDirectoryReason } from '../../src/snapshot/files.mjs';

/* Spec P1 RED at 0013837: containment was still a lexical path predicate, so a
 * file handle could match an earlier stat while the approved directory objects
 * behind the path had changed. These are inert chain/identity records; nothing
 * is opened, raced or read. */

const CHAIN = Object.freeze({
  root: '/fixture/approved-root',
  components: Object.freeze(['/fixture/approved-root', '/fixture/approved-root/skills']),
  identities: Object.freeze(['1:2', '3:4']),
});

test('the opened file must still be under the approved directory objects observed at admission', () => {
  assert.equal(approvedDirectoryReason(CHAIN, ['1:2', '3:4']), undefined);

  assert.equal(
    approvedDirectoryReason(CHAIN, ['1:2', '9:9']),
    'approved-directory-changed',
    'a replaced nested directory must not keep the admission valid',
  );

  assert.equal(
    approvedDirectoryReason(undefined, []),
    'approved-directory-unavailable',
    'a missing approved chain must fail closed',
  );

  assert.equal(
    approvedDirectoryReason(CHAIN, ['1:2']),
    'approved-directory-unavailable',
    'an incomplete directory observation must fail closed',
  );
});
