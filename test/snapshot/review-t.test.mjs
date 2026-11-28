import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import { homeLinkReason, selectAdmissionBase } from '../../src/snapshot/files.mjs';
import { makeProfile, writeText } from './helpers.mjs';

/* Spec P1 RED at 901fd61 via mechanical export only, current behavior kept:
 * ordinary skill containment, trusted aliases and an exact explicit skills
 * root. Inert selector inputs plus ordinary synthetic directories only. */

const HOME_BINDING = { anchor: '/fixture/home', identity: '3:4' };
const EXPLICIT_BINDING = { anchor: '/fixture/approved', identity: '1:2' };

test('ordinary skill admission requires containment in the admitted home and its anchor', () => {
  const inside = selectAdmissionBase({
    kind: 'skill',
    linked: false,
    canonicalPath: '/fixture/home/skills',
    ownIdentity: '5:6',
    explicitBase: '/fixture/approved',
    explicitBinding: EXPLICIT_BINDING,
    homeCanonicalPath: '/fixture/home',
    homeBinding: HOME_BINDING,
  });
  assert.deepEqual(inside, { binding: HOME_BINDING });

  const outside = selectAdmissionBase({
    kind: 'skill',
    linked: false,
    canonicalPath: '/fixture/elsewhere/skills',
    ownIdentity: '7:8',
    explicitBase: '/fixture/approved',
    explicitBinding: EXPLICIT_BINDING,
    homeCanonicalPath: '/fixture/home',
    homeBinding: HOME_BINDING,
  });
  assert.equal(outside.reason, 'root-outside-approved');
});

test('a home reached only through a trusted macOS alias keeps its own binding even under a broad approval', async (t) => {
  const aliasPath = await mkdtemp('/tmp/dshsync-alias-');
  const realHome = await realpath(aliasPath);
  t.after(() => rm(aliasPath, { recursive: true, force: true }));

  const admission = await homeLinkReason(aliasPath, realHome, ['/private/tmp']);
  assert.deepEqual(admission, { linked: false });
});

test('an exact explicit skills directory remains usable for ordinary skill enumeration', async (t) => {
  const profile = await makeProfile(t);
  await writeText(join(profile.dshHome, 'skills', 'alpha', 'SKILL.md'), 'ordinary marker\n');

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [join(profile.dshHome, 'skills')],
  });
  assert.equal(snapshot.items.some((item) => item.key === 'file:skill/dsh-home/alpha/SKILL.md'), true);
});
