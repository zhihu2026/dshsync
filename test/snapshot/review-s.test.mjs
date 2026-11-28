import test from 'node:test';
import assert from 'node:assert/strict';
import { selectAdmissionBase } from '../../src/snapshot/files.mjs';

/* Spec P1 RED at 67dd952 through a mechanical selector seam carrying the
 * then-current behavior: linked homes lost their explicit ancestor, ordinary
 * skills took a broader explicit approval, and unapproved canonical skill
 * targets became their own grant. Inert strings/maps only. */

const EXPLICIT = { anchor: '/fixture/approved', identity: '1:2' };
const HOME = { anchor: '/fixture/home', identity: '3:4' };

test('production admission selection keeps the authorizing base for homes and skills', () => {
  const ordinaryHome = selectAdmissionBase({
    kind: 'home',
    linked: false,
    canonicalPath: '/fixture/home',
    ownIdentity: '3:4',
    explicitBase: '/fixture/approved',
    explicitBinding: EXPLICIT,
  });
  assert.deepEqual(ordinaryHome, { binding: HOME });

  const linkedHome = selectAdmissionBase({
    kind: 'home',
    linked: true,
    canonicalPath: '/fixture/approved/linked-home',
    ownIdentity: '9:10',
    explicitBase: '/fixture/approved',
    explicitBinding: EXPLICIT,
  });
  assert.deepEqual(linkedHome, { binding: EXPLICIT });

  const ordinarySkill = selectAdmissionBase({
    kind: 'skill',
    linked: false,
    canonicalPath: '/fixture/home/skills',
    ownIdentity: '5:6',
    explicitBase: '/fixture/approved',
    explicitBinding: EXPLICIT,
    homeCanonicalPath: '/fixture/home',
    homeBinding: HOME,
  });
  assert.deepEqual(ordinarySkill, { binding: HOME });

  const linkedSkill = selectAdmissionBase({
    kind: 'skill',
    linked: true,
    canonicalPath: '/fixture/approved/library',
    ownIdentity: '7:8',
    explicitBase: '/fixture/approved',
    explicitBinding: EXPLICIT,
    homeBinding: HOME,
  });
  assert.deepEqual(linkedSkill, { binding: EXPLICIT });

  const unapprovedSkill = selectAdmissionBase({
    kind: 'skill',
    linked: true,
    canonicalPath: '/fixture/elsewhere/library',
    ownIdentity: '11:12',
    explicitBase: undefined,
    explicitBinding: undefined,
    homeBinding: HOME,
  });
  assert.equal(unapprovedSkill.reason, 'root-outside-approved');
  assert.equal(unapprovedSkill.binding, undefined);
});
