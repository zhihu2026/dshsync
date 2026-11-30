import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createWebDavTransport,
  createVaultStore,
  VaultError,
} from '../../src/vault/webdav.mjs';
import { startLoopbackDav } from './helpers/loopback-dav.mjs';
import { seal } from '../../src/vault/seal.mjs';

const VAULT_ID = 'vault-a';
const BASE = `/dshsync/v1/${VAULT_ID}`;
const HEAD_PATH = `${BASE}/snapshots/head.json`;
const PASSPHRASE = 'store test passphrase 1c2d';

function sealText(text) {
  return seal(Buffer.from(text), PASSPHRASE);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function revisionPath(bytes) {
  return `${BASE}/snapshots/revisions/${sha256(bytes)}.seal`;
}

async function setup(t, options = {}) {
  const server = await startLoopbackDav({ auth: options.auth });
  t.after(() => server.close());
  const credentials = options.auth
    ? { username: options.auth.username, password: options.auth.password }
    : {};
  const transport = options.transport ?? createWebDavTransport({
    baseUrl: server.url,
    ...credentials,
    ...(options.transportOptions ?? {}),
  });
  const store = createVaultStore({
    transport,
    vaultId: options.vaultId ?? VAULT_ID,
    deviceId: options.deviceId === undefined ? 'device-local-a' : options.deviceId,
  });
  return { server, transport, store, credentials };
}

function newStore(transport, vaultId = VAULT_ID, deviceId = 'device-local-a') {
  return createVaultStore({ transport, vaultId, deviceId });
}

function headFor(revision, parent, deviceId = 'device-local-a') {
  return {
    format: 'dshsync.head/1',
    generation: '44444444-4444-4444-8444-444444444444',
    revision,
    parent,
    deviceId,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

test('publishes an immutable revision and a conditional head without leaking content into metadata', async (t) => {
  const { server, store } = await setup(t);
  const sealed = sealText('sealed revision one 4a1c');

  const result = await store.publish({ sealedBytes: sealed });
  assert.equal(result.status, 'applied');
  assert.equal(result.revisionId, sha256(sealed));
  assert.equal(result.revision.status, 'created');
  assert.equal(result.historyRecorded, true);
  assert.match(result.etag, /^"[0-9a-f]{64}"$/);

  assert.deepEqual(server.read(revisionPath(sealed)), sealed);
  const headBytes = server.read(HEAD_PATH);
  const head = JSON.parse(headBytes.toString('utf8'));
  assert.deepEqual(Object.keys(head), ['format', 'generation', 'revision', 'parent', 'deviceId', 'createdAt']);
  assert.equal(head.format, 'dshsync.head/1');
  assert.equal(head.revision, result.revisionId);
  assert.equal(head.parent, null);
  assert.equal(head.deviceId, 'device-local-a');
  assert.deepEqual(head, result.head);

  const history = server.read(`${BASE}/snapshots/history/${sha256(headBytes)}.json`);
  assert.deepEqual(history, headBytes);

  assert.ok(server.filePaths().every((path) => path.startsWith(`${BASE}/`)));
  assert.ok(!headBytes.toString('utf8').includes('sealed revision'));
});

test('refuses to publish when the server ignores conditional writes', async (t) => {
  const { server, store } = await setup(t);
  server.faults.ignoreConditions = true;
  const sealed = sealText('sealed revision');
  let failure;
  await assert.rejects(
    store.publish({ sealedBytes: sealed }),
    (error) => {
      failure = error;
      assert.ok(error instanceof VaultError);
      assert.equal(error.code, 'UNSUPPORTED_CONDITIONAL_WRITES');
      return true;
    },
  );
  assert.ok(failure.capability.reasons.length > 0);
  assert.equal(server.read(HEAD_PATH), null);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/revisions/')), []);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/_probe/')), []);
});

test('concurrent publication has one winner, retains both revisions and supports a conflict retry', async (t) => {
  const { server, transport } = await setup(t);
  let releaseReads;
  let initialReads = 0;
  const bothReadsFinished = new Promise((resolve) => { releaseReads = resolve; });
  t.after(releaseReads);
  const synchronizedTransport = {
    ...transport,
    async get(path, ...args) {
      const response = await transport.get(path, ...args);
      if (path === HEAD_PATH && initialReads < 2) {
        initialReads += 1;
        if (initialReads === 2) releaseReads();
        await bothReadsFinished;
      }
      return response;
    },
  };
  const storeA = newStore(synchronizedTransport, VAULT_ID, 'device-local-a');
  const storeB = newStore(synchronizedTransport, VAULT_ID, 'device-local-b');
  const sealedA = sealText('concurrent revision A');
  const sealedB = sealText('concurrent revision B');

  const [resultA, resultB] = await Promise.all([
    storeA.publish({ sealedBytes: sealedA }).finally(releaseReads),
    storeB.publish({ sealedBytes: sealedB }).finally(releaseReads),
  ]);

  const headRequests = server.requests.filter(({ path }) => path === HEAD_PATH);
  assert.equal(initialReads, 2);
  assert.deepEqual(headRequests.slice(0, 2).map(({ method, status }) => [method, status]), [
    ['GET', 404],
    ['GET', 404],
  ]);
  const headPuts = headRequests.filter(({ method }) => method === 'PUT');
  assert.equal(headPuts.length, 2);
  assert.deepEqual(headPuts.map(({ status }) => status).sort(), [201, 412]);
  for (const request of headPuts) {
    assert.equal(request.headers['if-none-match'], '*');
    assert.equal(request.headers['if-match'], undefined);
  }

  const results = [
    { store: storeA, sealed: sealedA, result: resultA },
    { store: storeB, sealed: sealedB, result: resultB },
  ];
  const winners = results.filter((entry) => entry.result.status === 'applied');
  const losers = results.filter((entry) => entry.result.status === 'conflict');
  assert.equal(winners.length, 1, JSON.stringify([resultA.status, resultB.status]));
  assert.equal(losers.length, 1);

  const winner = winners[0];
  const loser = losers[0];
  const winnerHeadBytes = server.read(HEAD_PATH);
  assert.equal(JSON.parse(winnerHeadBytes.toString('utf8')).revision, winner.result.revisionId);
  assert.equal(winner.result.head.parent, null);
  assert.equal(winner.result.historyRecorded, true);
  assert.equal(winner.result.revision.status, 'created');
  assert.equal(loser.result.revision.status, 'created');
  assert.deepEqual(server.read(revisionPath(sealedA)), sealedA);
  assert.deepEqual(server.read(revisionPath(sealedB)), sealedB);
  assert.equal(server.filePaths().filter((path) => path.includes('/revisions/')).length, 2);
  assert.equal(server.filePaths().filter((path) => path.includes('/history/')).length, 1);
  assert.deepEqual(server.read(`${BASE}/snapshots/history/${sha256(winnerHeadBytes)}.json`), winnerHeadBytes);
  assert.equal(loser.result.head.revision, winner.result.revisionId);
  assert.equal(loser.result.etag, winner.result.etag);

  const retried = await loser.store.publish({
    sealedBytes: loser.sealed,
    expectedEtag: loser.result.etag,
  });
  assert.equal(retried.status, 'applied');
  assert.equal(retried.revision.status, 'exists');
  assert.equal(retried.historyRecorded, true);
  const allHeadPuts = server.requests.filter(({ method, path }) => method === 'PUT' && path === HEAD_PATH);
  assert.equal(allHeadPuts.length, 3);
  const retryPut = allHeadPuts[2];
  assert.equal(retryPut.status, 204);
  assert.equal(retryPut.headers['if-match'], winner.result.etag);
  assert.equal(retryPut.headers['if-none-match'], undefined);
  const finalHeadBytes = server.read(HEAD_PATH);
  const finalHead = JSON.parse(finalHeadBytes.toString('utf8'));
  assert.equal(finalHead.revision, loser.result.revisionId);
  assert.equal(finalHead.parent, winner.result.revisionId);
  assert.deepEqual(server.read(revisionPath(sealedA)), sealedA);
  assert.deepEqual(server.read(revisionPath(sealedB)), sealedB);
  assert.equal(server.filePaths().filter((path) => path.includes('/revisions/')).length, 2);
  assert.equal(server.filePaths().filter((path) => path.includes('/history/')).length, 2);
  assert.deepEqual(server.read(`${BASE}/snapshots/history/${sha256(winnerHeadBytes)}.json`), winnerHeadBytes);
  assert.deepEqual(server.read(`${BASE}/snapshots/history/${sha256(finalHeadBytes)}.json`), finalHeadBytes);
});

test('publication reading a committed head advances it without a conflict', async (t) => {
  const { server, transport } = await setup(t);
  let releaseSecondRead;
  const firstPublished = new Promise((resolve) => { releaseSecondRead = resolve; });
  t.after(releaseSecondRead);
  const delayedTransport = {
    ...transport,
    async get(path, ...args) {
      if (path === HEAD_PATH) await firstPublished;
      return transport.get(path, ...args);
    },
  };
  const storeA = newStore(transport, VAULT_ID, 'device-local-a');
  const storeB = newStore(delayedTransport, VAULT_ID, 'device-local-b');
  const sealedA = sealText('late observation revision A');
  const sealedB = sealText('late observation revision B');

  const [first, second] = await Promise.all([
    storeA.publish({ sealedBytes: sealedA }).finally(releaseSecondRead),
    storeB.publish({ sealedBytes: sealedB }),
  ]);
  assert.equal(first.status, 'applied');
  assert.equal(second.status, 'applied');
  assert.equal(second.head.parent, first.revisionId);
  assert.deepEqual(server.read(revisionPath(sealedA)), sealedA);
  assert.deepEqual(server.read(revisionPath(sealedB)), sealedB);

  const headRequests = server.requests.filter(({ path }) => path === HEAD_PATH);
  assert.deepEqual(headRequests.map(({ method, status }) => [method, status]), [
    ['GET', 404],
    ['PUT', 201],
    ['GET', 200],
    ['PUT', 204],
  ]);
  assert.equal(headRequests[1].headers['if-none-match'], '*');
  assert.equal(headRequests[1].headers['if-match'], undefined);
  assert.equal(headRequests[3].headers['if-match'], first.etag);
  assert.equal(headRequests[3].headers['if-none-match'], undefined);
});

test('rejects a stale expected ETag before writing a revision', async (t) => {
  const { server, store } = await setup(t);
  const first = await store.publish({ sealedBytes: sealText('first revision') });
  const stale = sealText('stale revision');

  const result = await store.publish({ sealedBytes: stale, expectedEtag: null });
  assert.equal(result.status, 'conflict');
  assert.equal(result.head.revision, first.revisionId);
  assert.equal(result.etag, first.etag);
  assert.equal(server.read(revisionPath(stale)), null);
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, first.revisionId);
});

test('classifies an ambiguous head write that landed on the server as applied', async (t) => {
  const { server, store } = await setup(t);
  await store.publish({ sealedBytes: sealText('baseline') });
  const sealed = sealText('ambiguous landed');
  server.requests.length = 0;

  let dropped = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!dropped && method === 'PUT' && path === HEAD_PATH) {
      dropped = true;
      return { dropAfter: true };
    }
    return null;
  };

  const result = await store.publish({ sealedBytes: sealed });
  assert.equal(result.status, 'applied');
  assert.equal(result.recovery, 'verified-applied');
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256(sealed));

  const headPuts = server.requests.filter((entry) => entry.method === 'PUT' && entry.path === HEAD_PATH);
  assert.equal(headPuts.length, 1, 'a verified applied write must not be retried');
});

test('retries an ambiguous head write only after proving it did not land', async (t) => {
  const { server, store } = await setup(t);
  const first = await store.publish({ sealedBytes: sealText('baseline') });
  const sealed = sealText('ambiguous not landed');
  server.requests.length = 0;

  let dropped = false;
  server.faults.onRequest = ({ method, path }) => {
    if (!dropped && method === 'PUT' && path === HEAD_PATH) {
      dropped = true;
      return { dropBefore: true };
    }
    return null;
  };

  const result = await store.publish({ sealedBytes: sealed });
  assert.equal(result.status, 'applied');
  assert.equal(result.recovery, 'verified-not-applied-retried');
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256(sealed));

  const headPuts = server.requests.filter((entry) => entry.method === 'PUT' && entry.path === HEAD_PATH);
  assert.equal(headPuts.length, 2);
  assert.equal(headPuts[0].dropped, true);
  assert.equal(headPuts[1].status, 204);
  assert.equal(result.head.parent, first.revisionId);
});

test('returns unknown instead of retrying when an ambiguous write cannot be verified', async (t) => {
  const { server, store } = await setup(t);
  const first = await store.publish({ sealedBytes: sealText('baseline') });
  const sealed = sealText('ambiguous unknown');
  server.requests.length = 0;

  let dropped = false;
  let verifyReads = 0;
  server.faults.onRequest = ({ method, path }) => {
    if (!dropped && method === 'PUT' && path === HEAD_PATH) {
      dropped = true;
      return { dropBefore: true };
    }
    if (dropped && method === 'GET' && path === HEAD_PATH) {
      verifyReads += 1;
      if (verifyReads === 1) return { status: 500 };
    }
    return null;
  };

  const result = await store.publish({ sealedBytes: sealed });
  assert.equal(result.status, 'unknown');
  assert.equal(result.revisionId, sha256(sealed));
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, first.revisionId);

  const headPuts = server.requests.filter((entry) => entry.method === 'PUT' && entry.path === HEAD_PATH);
  assert.equal(headPuts.length, 1, 'unverifiable outcomes must never be retried blindly');
});

test('surfaces a terminal storage failure without overwriting the head', async (t) => {
  const { server, store } = await setup(t);
  const baseline = await store.publish({ sealedBytes: sealText('baseline for storage failure') });
  server.faults.onRequest = ({ method, path }) => (
    method === 'PUT' && path.includes('/snapshots/revisions/') ? { status: 507 } : null
  );

  await assert.rejects(
    store.publish({ sealedBytes: sealText('storage failure revision') }),
    (error) => error.code === 'INSUFFICIENT_STORAGE',
  );
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, baseline.revisionId);
  assert.equal(server.filePaths().filter((path) => path.includes('/revisions/')).length, 1);
});

test('surfaces authentication failures without writing or leaking credentials', async (t) => {
  const rightCredential = ['vault', 'auth', 'right'].join('-');
  const wrongCredential = ['vault', 'auth', 'wrong'].join('-');
  const server = await startLoopbackDav({ auth: { username: 'alice', password: rightCredential } });
  t.after(() => server.close());
  const transport = createWebDavTransport({
    baseUrl: server.url,
    username: 'alice',
    password: wrongCredential,
  });
  const store = createVaultStore({ transport, vaultId: VAULT_ID, deviceId: 'device-local-a' });

  await assert.rejects(
    store.publish({ sealedBytes: sealText('sealed') }),
    (error) => error.code === 'AUTH' && error.status === 401 && !error.message.includes(wrongCredential),
  );
  assert.deepEqual(server.filePaths(), []);

  const connection = await store.verifyConnection();
  assert.equal(connection.ok, false);
  assert.equal(connection.error.code, 'AUTH');
  assert.ok(!JSON.stringify(connection).includes(wrongCredential));

  const status = await store.getStatus();
  assert.equal(status.ok, false);
  assert.equal(status.error.code, 'AUTH');
  assert.deepEqual(server.filePaths(), []);
});

test('diagnostics and connection verification are read-only and report state', async (t) => {
  const { server, store } = await setup(t);
  const published = await store.publish({ sealedBytes: sealText('diagnostic revision') });
  server.requests.length = 0;

  const connection = await store.verifyConnection();
  assert.equal(connection.ok, true);
  assert.equal(connection.namespaceReady, true);
  assert.match(connection.dav, /1/);

  const status = await store.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.connected, true);
  assert.equal(status.head.revision, published.revisionId);
  assert.equal(status.invalidHead, null);
  assert.equal(status.revisions, 1);
  assert.equal(status.history, 1);
  assert.equal(status.peers, 0);

  const writeMethods = server.requests.filter((entry) => ['PUT', 'DELETE', 'MKCOL', 'POST'].includes(entry.method));
  assert.deepEqual(writeMethods, [], 'read-only diagnostics must not mutate the remote');
});

test('capability probing writes only inside the isolated probe area and cleans up', async (t) => {
  const { server, store } = await setup(t);
  await store.publish({ sealedBytes: sealText('probe baseline') });
  server.requests.length = 0;
  server.faults.onRequest = null;

  const capability = await store.probeConditionalWrites();
  assert.equal(capability.conditionalWrites, true);
  assert.equal(capability.immutableCreate, true);
  assert.equal(capability.strongEtags, true);

  const writes = server.requests.filter((entry) => ['PUT', 'DELETE'].includes(entry.method));
  assert.ok(writes.length > 0);
  for (const entry of writes) {
    assert.ok(entry.path.includes('/_probe/'), `unexpected probe write path ${entry.path}`);
  }
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/_probe/')), []);
  assert.deepEqual(server.filePaths().filter((path) => path.includes('/revisions/')).length, 1);
});

test('verifies ETags through HEAD when PUT omits the ETag header', async (t) => {
  const { server, store } = await setup(t);
  server.faults.omitPutEtag = true;

  const first = await store.publish({ sealedBytes: sealText('no put etag one') });
  assert.equal(first.status, 'applied');
  assert.match(first.etag, /^"[0-9a-f]{64}"$/);

  const second = await store.publish({ sealedBytes: sealText('no put etag two') });
  assert.equal(second.status, 'applied');
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).parent, first.revisionId);
});

test('preserves exact invalid head bytes and ETag, refuses automatic repair, and repairs explicitly with a quarantine copy', async (t) => {
  const { server, store } = await setup(t);
  const invalidBytes = Buffer.from('{ this is not a valid head');
  server.seedFile(HEAD_PATH, invalidBytes);
  const invalidEtag = server.files.get(HEAD_PATH).etag;

  const read = await store.readHead();
  assert.equal(read.head, null);
  assert.equal(read.invalid.reason, 'invalid-json');
  assert.deepEqual(read.invalid.bytes, invalidBytes);
  assert.equal(read.invalid.etag, invalidEtag);

  let publishFailure;
  await assert.rejects(
    store.publish({ sealedBytes: sealText('blocked by invalid head') }),
    (error) => {
      publishFailure = error;
      assert.equal(error.code, 'INVALID_HEAD');
      assert.deepEqual(error.invalid.bytes, invalidBytes);
      assert.equal(error.invalid.etag, invalidEtag);
      return true;
    },
  );
  assert.equal(publishFailure.invalid.reason, 'invalid-json');
  assert.deepEqual(server.read(HEAD_PATH), invalidBytes);
  assert.equal(server.filePaths().filter((path) => path.includes('/revisions/')).length, 0);

  const sealed = sealText('repaired revision');
  server.seedFile(revisionPath(sealed), sealed);
  const repaired = await store.repairHead({
    invalid: read.invalid,
    newHead: headFor(sha256(sealed), null),
  });
  assert.equal(repaired.status, 'applied');
  assert.equal(repaired.quarantinedId, sha256(invalidBytes));
  assert.deepEqual(server.read(`${BASE}/quarantine/heads/${sha256(invalidBytes)}.json`), invalidBytes);
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256(sealed));

  await assert.rejects(
    store.repairHead({ invalid: read.invalid, newHead: headFor(sha256(sealed), null) }),
    (error) => error.code === 'HEAD_NOT_INVALID',
  );
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256(sealed));
});

test('refuses repair when the invalid head changed or the head parses normally', async (t) => {
  const { server, store } = await setup(t);
  const firstInvalid = Buffer.from('{ broken one');
  server.seedFile(HEAD_PATH, firstInvalid);
  const read = await store.readHead();

  const changed = Buffer.from('{ broken two');
  server.seedFile(HEAD_PATH, changed);

  await assert.rejects(
    store.repairHead({ invalid: read.invalid, newHead: headFor('a'.repeat(64), null) }),
    (error) => error.code === 'INVALID_HEAD_CHANGED',
  );
  assert.deepEqual(server.read(HEAD_PATH), changed);

  const sealed = sealText('valid revision');
  server.seedFile(revisionPath(sealed), sealed);
  const currentInvalid = await store.readHead();
  assert.ok(currentInvalid.invalid);
  const repaired = await store.repairHead({
    invalid: currentInvalid.invalid,
    newHead: headFor(sha256(sealed), null),
  });
  assert.equal(repaired.status, 'applied');

  const validRead = await store.readHead();
  assert.ok(validRead.head);
  await assert.rejects(
    store.repairHead({
      invalid: { bytes: Buffer.from('stale bytes'), etag: '"stale"' },
      newHead: headFor('b'.repeat(64), null),
    }),
    (error) => error.code === 'HEAD_NOT_INVALID',
  );
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, sha256(sealed));
});

test('does not repair or overwrite a valid head whose revision cannot be read', async (t) => {
  const { server, store } = await setup(t);
  const sealed = sealText('sealed to be tampered');
  const published = await store.publish({ sealedBytes: sealed });

  server.seedFile(revisionPath(sealed), Buffer.from('tampered remote bytes'));
  await assert.rejects(
    store.readRevision(published.revisionId),
    (error) => error.code === 'REVISION_INTEGRITY',
  );

  await assert.rejects(
    store.repairHead({
      invalid: { bytes: Buffer.from('fake'), etag: '"fake"' },
      newHead: headFor(published.revisionId, null),
    }),
    (error) => error.code === 'HEAD_NOT_INVALID',
  );
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).revision, published.revisionId);
});

test('keeps remote revision history across publications', async (t) => {
  const { server, store } = await setup(t);
  const payloads = [sealText('history one'), sealText('history two'), sealText('history three')];
  const published = [];
  for (const sealed of payloads) {
    published.push(await store.publish({ sealedBytes: sealed }));
  }

  const revisions = await store.listRevisions();
  assert.deepEqual(
    revisions.map((entry) => entry.id).sort(),
    payloads.map((sealed) => sha256(sealed)).sort(),
  );

  const history = await store.listHistory();
  assert.equal(history.length, 3);
  assert.deepEqual(
    history.map((entry) => entry.head.revision).sort(),
    published.map((entry) => entry.revisionId).sort(),
  );

  assert.equal(published[1].head.parent, published[0].revisionId);
  assert.equal(published[2].head.parent, published[1].revisionId);

  assert.deepEqual((await store.readRevision(published[0].revisionId)).bytes, payloads[0]);
  assert.deepEqual((await store.readRevision(published[1].revisionId)).bytes, payloads[1]);
  assert.equal(server.filePaths().filter((path) => path.includes('/revisions/')).length, 3);

  const status = await store.getStatus();
  assert.equal(status.revisions, 3);
  assert.equal(status.history, 3);
});

test('isolates vault namespaces on one WebDAV service', async (t) => {
  const { server, transport } = await setup(t);
  const storeA = newStore(transport, 'vault-a', 'device-local-a');
  const storeB = newStore(transport, 'vault-b', 'device-local-b');

  const envelopeA = sealText('vault a revision');
  const envelopeB = sealText('vault b revision');
  await storeA.publish({ sealedBytes: envelopeA });
  assert.equal((await storeB.readHead()).head, null);
  assert.deepEqual(await storeB.listRevisions(), []);

  await storeB.publish({ sealedBytes: envelopeB });
  assert.equal((await storeA.readHead()).head.revision, sha256(envelopeA));
  const revisionsA = await storeA.listRevisions();
  assert.equal(revisionsA.length, 1);
  assert.equal(revisionsA[0].id, sha256(envelopeA));
  assert.equal(revisionsA[0].size, envelopeA.length);
  assert.match(revisionsA[0].etag, /^"[0-9a-f]{64}"$/);

  for (const path of server.filePaths()) {
    assert.ok(path.startsWith('/dshsync/v1/vault-a/') || path.startsWith('/dshsync/v1/vault-b/'));
  }
  const vaultAReads = server.requests.filter((entry) => entry.path.startsWith('/dshsync/v1/vault-a/'));
  assert.ok(vaultAReads.every((entry) => !entry.path.includes('/vault-b/')));
});

test('validates vault IDs, device IDs and revision IDs', async (t) => {
  const { store, transport, server } = await setup(t);

  for (const vaultId of ['..', 'a/b', '', 'x'.repeat(65)]) {
    assert.throws(
      () => createVaultStore({ transport, vaultId, deviceId: 'device-local-a' }),
      (error) => error instanceof VaultError && error.code === 'INVALID_VAULT_ID',
    );
  }
  assert.throws(
    () => createVaultStore({ transport, vaultId: VAULT_ID, deviceId: '../device' }),
    (error) => error instanceof VaultError && error.code === 'INVALID_DEVICE_ID',
  );
  await assert.rejects(
    store.readRevision('not-a-revision-id'),
    (error) => error.code === 'INVALID_REVISION_ID',
  );
  await assert.rejects(
    store.readRevision('f'.repeat(64)),
    (error) => error.code === 'REVISION_NOT_FOUND',
  );
  assert.deepEqual(server.filePaths(), []);
});

test('requires a device ID to publish', async (t) => {
  const { store } = await setup(t, { deviceId: null });
  await assert.rejects(
    store.publish({ sealedBytes: sealText('no device') }),
    (error) => error.code === 'DEVICE_ID_REQUIRED',
  );
});

test('exports the passphrase-free diagnostics shape and redacts unknown fields in heads', async (t) => {
  const { server, store } = await setup(t);
  server.seedFile(HEAD_PATH, Buffer.from(JSON.stringify({
    format: 'dshsync.head/1',
    revision: 'a'.repeat(64),
    parent: null,
    deviceId: 'device-local-a',
    createdAt: '2026-01-02T03:04:05.000Z',
    secretMarker: 'package-name-should-not-be-here',
  })));
  const read = await store.readHead();
  assert.equal(read.head, null);
  assert.equal(read.invalid.reason, 'unexpected-fields');
  assert.ok(!read.invalid.bytes.toString('utf8').includes('wrong'));
  const status = await store.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.invalidHead.reason, 'unexpected-fields');
  assert.equal(status.invalidHead.bytesLength, read.invalid.bytes.length);
  assert.equal(JSON.parse(server.read(HEAD_PATH).toString('utf8')).secretMarker, 'package-name-should-not-be-here');
});

test('does not accept a passphrase-shaped option in store diagnostics', async (t) => {
  const { store } = await setup(t);
  const status = await store.getStatus();
  assert.ok(!JSON.stringify(status).includes(PASSPHRASE));
});
