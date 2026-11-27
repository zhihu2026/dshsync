import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  VaultError,
  createVaultStore,
  createWebDavTransport,
} from '../../src/vault/webdav.mjs';
import { acquireExclusiveLock, releaseLock } from '../../src/vault/dav-lock.mjs';
import { seal } from '../../src/vault/seal.mjs';

const APACHE_URL = process.env.DSHSYNC_APACHE_DAV_URL;
const APACHE_USER = process.env.DSHSYNC_APACHE_DAV_USER;
const APACHE_PASSWORD = process.env.DSHSYNC_APACHE_DAV_PASSWORD;
const skip = APACHE_URL === undefined
  ? 'set DSHSYNC_APACHE_DAV_URL (plus user/password) to a disposable loopback stock Apache mod_dav'
  : false;

const PASSPHRASE = 'apache lock qualification passphrase 9b2e';

function sealText(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

function vaultPath(vaultId, suffix) {
  return `/dshsync/v1/${vaultId}${suffix}`;
}

test('stock Apache mod_dav qualifies through exclusive locks and preserves stale previews', { skip }, async (t) => {
  const vaultId = `apache-lock-${randomUUID().slice(0, 8)}`;
  const transport = createWebDavTransport({
    baseUrl: APACHE_URL,
    username: APACHE_USER,
    password: APACHE_PASSWORD,
  });
  const store = createVaultStore({ transport, vaultId, deviceId: 'device-apache-a' });
  const headPath = vaultPath(vaultId, '/snapshots/head.json');

  const statusBefore = await store.getStatus();
  assert.equal(statusBefore.ok, true);
  assert.equal(statusBefore.writeStrategy, null);
  assert.equal(statusBefore.head, null);

  const selection = await store.qualifyWriteStrategy();
  assert.equal(selection.strategy, 'lock', JSON.stringify(selection));
  assert.equal(selection.capability.supported, true, JSON.stringify(selection.capability));
  assert.equal(selection.capability.exclusiveLock, true);
  assert.equal(selection.capability.rejectionPreservesBytes, true);
  assert.equal(selection.capability.inactiveTokenRejected, true);
  assert.equal(selection.capability.inactiveTokenPreservesBytes, true);
  assert.equal(selection.capability.immutableCreate, true);
  assert.deepEqual(selection.capability.reasons, []);

  const first = await store.publish({ sealedBytes: sealText('apache revision one') });
  assert.equal(first.status, 'applied', JSON.stringify(first));
  assert.match(first.revisionToken, /^digest:[a-f0-9]{64}$/);
  const statusAfter = await store.getStatus();
  assert.equal(statusAfter.ok, true);
  assert.equal(statusAfter.writeStrategy, 'lock');
  assert.match(statusAfter.head.revisionToken, /^digest:/);

  const second = await store.publish({ sealedBytes: sealText('apache revision two') });
  assert.equal(second.status, 'applied');
  assert.equal(second.head.parent, first.revisionId);
  const preview = await store.readHead();
  const third = await store.publish({ sealedBytes: sealText('apache revision three') });
  assert.equal(third.status, 'applied');
  assert.equal(third.head.parent, second.revisionId);
  assert.equal(
    (serverEtagOf(await transport.head(headPath)) ?? '').startsWith('W/'),
    true,
    'stock Apache only offers a weak validator for the changed head',
  );

  const stale = await store.publish({
    sealedBytes: sealText('apache stale revision'),
    expectedEtag: preview.token,
  });
  assert.equal(stale.status, 'conflict');
  assert.equal(stale.reason, 'expected-revision-token-mismatch');

  const held = await acquireExclusiveLock(transport, headPath, { timeoutSeconds: 60 });
  assert.equal(held.status, 'held');
  const refreshed = await held.lock.refresh({ timeoutSeconds: 60 });
  assert.equal(refreshed.status, 'refreshed');
  assert.ok(held.lock.timeoutSeconds <= 60);
  const contended = await store.publish({ sealedBytes: sealText('apache contended revision') });
  assert.equal(contended.status, 'conflict');
  assert.equal(contended.reason, 'locked-by-other');
  assert.equal((await releaseLock(held.lock)).status, 'released');

  const peer = await store.putPeer('device-apache-b', Buffer.from('{"dshVersion":"1.2.3"}'), {
    ifNoneMatch: '*',
  });
  assert.equal(peer.status, 'applied');
  const existing = await store.readPeer('device-apache-b');
  const updated = await store.putPeer('device-apache-b', Buffer.from('{"dshVersion":"1.2.4"}'), {
    ifMatch: existing.revisionToken,
  });
  assert.equal(updated.status, 'applied');
  const stalePeer = await store.putPeer('device-apache-b', Buffer.from('{"dshVersion":"1.2.5"}'), {
    ifMatch: existing.revisionToken,
  });
  assert.equal(stalePeer.status, 'conflict');

  const invalidBytes = Buffer.from('{ invalid apache head');
  const overwrite = await transport.put(headPath, invalidBytes, { 'If-Match': '*' });
  assert.ok(overwrite.status >= 200 && overwrite.status < 300);
  const read = await store.readHead();
  assert.equal(read.invalid.reason, 'invalid-json');
  const targetSealed = sealText('apache repair target');
  await transport.put(vaultPath(vaultId, `/snapshots/revisions/${sha256Hex(targetSealed)}.seal`),
    targetSealed, { 'If-None-Match': '*' });
  const repaired = await store.repairHead({
    invalid: read.invalid,
    newHead: {
      format: 'dshsync.head/1',
      generation: randomUUID(),
      revision: sha256Hex(targetSealed),
      parent: null,
      deviceId: 'device-apache-a',
      createdAt: new Date().toISOString(),
    },
  });
  assert.equal(repaired.status, 'applied', JSON.stringify(repaired));
  assert.equal((await store.readHead()).head.revision, sha256Hex(targetSealed));

});

function serverEtagOf(response) {
  return response.etag ?? null;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('stock Apache weak ETags are rejected as HTTP CAS validators', { skip }, async (t) => {
  const vaultId = `apache-etag-${randomUUID().slice(0, 8)}`;
  const transport = createWebDavTransport({
    baseUrl: APACHE_URL,
    username: APACHE_USER,
    password: APACHE_PASSWORD,
  });
  const store = createVaultStore({ transport, vaultId, deviceId: 'device-apache-c' });
  const capability = await store.probeConditionalWrites();
  assert.equal(capability.conditionalWrites, false);
  assert.ok(capability.reasons.includes('weak-etags'), JSON.stringify(capability.reasons));
  assert.equal(capability.strongEtags, false);
});
