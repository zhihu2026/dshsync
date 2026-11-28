import test from 'node:test';
import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as api from '../../src/snapshot/index.mjs';
import {
  credentialsLocalPrivatePaths,
  resolveCredentialsLocalStore,
} from '../../src/snapshot/providers.mjs';
import { makeProfile, writeText } from './helpers.mjs';

const HOST_CWD = '/fixture/host/work';
const HOST_HOME = '/fixture/account-home';
const CREDENTIALS_LOCAL = '@deepseek-ai/dsh-credentials-local';

function providerRecord(config) {
  return { id: 'row-credentials', slot: CREDENTIALS_LOCAL, name: CREDENTIALS_LOCAL, config };
}

/* Spec P1 RED at 699cbde: a whole-config Loader marker is a supported Desktop
 * expression, but the provider resolver treated it as a literal default with no
 * store. The marker is inert here — it is never evaluated. */

test('a dynamic credentials-local config root is unresolved while the literal empty config defaults', () => {
  const marker = { __jsExpr: 'ctx.config' };
  assert.deepEqual(
    resolveCredentialsLocalStore(marker, { hostCwd: HOST_CWD, hostHome: HOST_HOME }),
    { incomplete: true },
  );
  assert.deepEqual(
    resolveCredentialsLocalStore({ __jsExpr: 'ctx.config', path: '/fixture/provider.txt' }, { hostCwd: HOST_CWD }),
    { incomplete: true },
  );

  assert.deepEqual(
    resolveCredentialsLocalStore({}, { hostCwd: HOST_CWD, hostHome: HOST_HOME }),
    { paths: [] },
    'the literal empty config is a supported default control',
  );
  assert.deepEqual(
    resolveCredentialsLocalStore({ path: '/fixture/provider.txt' }, { hostCwd: HOST_CWD }),
    { paths: [resolve('/fixture/provider.txt')] },
    'a supported literal path stays accepted',
  );

  assert.deepEqual(
    resolveCredentialsLocalStore([], { hostCwd: HOST_CWD }),
    { incomplete: true },
    'a non-object config root is unknown',
  );
});

test('provider extraction reports an incomplete boundary for a dynamic root and keeps the empty control', () => {
  assert.deepEqual(
    credentialsLocalPrivatePaths([providerRecord({ __jsExpr: 'ctx.config' })], { hostCwd: HOST_CWD }, 3),
    { paths: [], complete: false },
  );
  assert.deepEqual(
    credentialsLocalPrivatePaths([providerRecord({})], { hostCwd: HOST_CWD }, 3),
    { paths: [], complete: true },
  );
});

/* Capture-level inert marker: without a trustworthy store location the whole
 * file capture must fail closed, leaving ordinary skill content uncaptured. */

test('an inert whole-config marker produces the redacted fail-closed capture result', async (t) => {
  const profile = await makeProfile(t);
  const library = join(profile.home, 'library');
  await writeText(join(library, 'alpha', 'SKILL.md'), 'ordinary marker\n');
  await writeText(join(library, 'alpha', 'notes.txt'), 'ordinary resource\n');
  await symlink(library, join(profile.dshHome, 'skills'));

  const snapshot = await api.captureSnapshot({
    profileDir: profile.profileDir,
    dshHome: profile.dshHome,
    agentsHome: profile.agentsHome,
    dshVersion: '0.2.2-rc.5',
    approvedSourceRoots: [library],
    hostCwd: '/fixture/host/work',
    hostHome: '/fixture/account-home',
    pluginConfigs: [providerRecord({ __jsExpr: 'ctx.config' })],
  });

  assert.equal(snapshot.items.some((item) => item.kind === 'file'), false);
  assert.equal(snapshot.blobs.size, 0);
  assert.ok(snapshot.omissions.some((omission) => (
    omission.category === 'global'
    && omission.reason === 'private-boundary-unavailable'
  )));
  assert.equal(JSON.stringify(snapshot.omissions).includes('ctx.config'), false);
});
