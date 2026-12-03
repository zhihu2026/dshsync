import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { seal, unseal } from '../../src/vault/seal.mjs';
import { createLegacyCleanup } from '../../src/vault/legacy-cleanup.mjs';

const VAULT_ID = 'vault-cleanup-fixture';
const PASSPHRASE = 'legacy cleanup fixture passphrase 7f3a';
const NAMESPACE = `/dshsync/v1/${VAULT_ID}`;
const FIXED_PATH = '/dshsync.seal';
const REVISION_DIR = `${NAMESPACE}/snapshots/revisions/`;
const HISTORY_DIR = `${NAMESPACE}/snapshots/history/`;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sealed(label) {
  return seal(Buffer.from(`legacy archive:${label}`, 'utf8'), PASSPHRASE);
}

function headFor(revision, parent = null) {
  return Buffer.from(JSON.stringify({
    format: 'dshsync.head/1',
    generation: '44444444-4444-4444-8444-444444444444',
    revision,
    parent,
    deviceId: 'device-legacy-a',
    createdAt: '2026-01-02T03:04:05.000Z',
  }), 'utf8');
}

function makeFixture(options = {}) {
  const firstBytes = sealed('first');
  const secondBytes = sealed('second');
  const firstId = digest(firstBytes);
  const secondId = digest(secondBytes);
  const firstHistoryBytes = headFor(firstId);
  const secondHistoryBytes = headFor(secondId, firstId);
  const firstHistoryId = digest(firstHistoryBytes);
  const secondHistoryId = digest(secondHistoryBytes);
  function currentArchive(label) {
    return seal(Buffer.from(JSON.stringify({
      publication: { vaultId: VAULT_ID, parentRevision: secondId, label },
    }), 'utf8'), PASSPHRASE);
  }

  const currentBytes = currentArchive('current-v2');
  const files = new Map();
  const events = [];
  let sourceEpoch = 1;
  let currentEpoch = 1;
  let sourceQuiescent = true;
  let failOncePath = options.failOncePath ?? null;
  let afterDelete = null;

  function put(path, bytes, kind = 'other') {
    files.set(path, { bytes: Buffer.from(bytes), etag: `"etag-${files.size + 1}"`, kind });
  }

  put(`${REVISION_DIR}${firstId}.seal`, firstBytes, 'revision');
  put(`${REVISION_DIR}${secondId}.seal`, secondBytes, 'revision');
  put(`${HISTORY_DIR}${firstHistoryId}.json`, firstHistoryBytes, 'history');
  put(`${HISTORY_DIR}${secondHistoryId}.json`, secondHistoryBytes, 'history');
  put(`${NAMESPACE}/snapshots/head.json`, secondHistoryBytes, 'other');
  put(`${NAMESPACE}/notes.txt`, Buffer.from('unrelated note', 'utf8'), 'other');
  if (options.includeForeign !== false) {
    put(`/dshsync/v1/other-vault/snapshots/revisions/${'a'.repeat(64)}.seal`, Buffer.from('foreign', 'utf8'), 'foreign');
  }
  put('/shared/readme.txt', Buffer.from('shared', 'utf8'), 'foreign');
  put(FIXED_PATH, currentBytes, 'other');

  function classify(path, entry) {
    if (entry.kind === 'revision' || entry.kind === 'history') {
      const suffix = entry.kind === 'revision' ? '.seal' : '.json';
      const directory = entry.kind === 'revision' ? REVISION_DIR : HISTORY_DIR;
      const id = path.startsWith(directory) && path.endsWith(suffix)
        ? path.slice(directory.length, -suffix.length)
        : null;
      return id && /^[a-f0-9]{64}$/.test(id) ? { kind: entry.kind, id } : { kind: 'other' };
    }
    return { kind: entry.kind === 'foreign' ? 'foreign' : 'other' };
  }

  function entries() {
    return [...files.entries()].map(([path, entry]) => ({
      path,
      ...classify(path, entry),
      etag: entry.etag,
      size: entry.bytes.length,
      collection: false,
    })).sort((left, right) => left.path.localeCompare(right.path));
  }

  function mutateCurrent() {
    currentEpoch += 1;
    const next = currentArchive(`changed-current-${currentEpoch}`);
    files.set(FIXED_PATH, { bytes: next, etag: `"current-${currentEpoch}"`, kind: 'other' });
  }

  function addSourceFile(path, bytes = Buffer.from('new source file', 'utf8')) {
    sourceEpoch += 1;
    put(path, bytes, 'other');
  }

  const source = {
    formatVersion: 1,
    vaultId: VAULT_ID,
    namespace: NAMESPACE,
    capability: { reliable: true, strategy: 'etag', validator: 'etag' },
    async verify() {
      return {
        status: 'verified',
        formatVersion: 1,
        vaultId: VAULT_ID,
        namespace: NAMESPACE,
        selected: true,
        adopted: true,
        readback: true,
        writersQuiescent: sourceQuiescent,
        epoch: `v1-${sourceEpoch}`,
      };
    },
    async list() {
      const all = entries();
      return {
        epoch: `v1-${sourceEpoch}`,
        complete: true,
        entries: all,
        revisions: all.filter((entry) => entry.kind === 'revision'),
        history: all.filter((entry) => entry.kind === 'history'),
      };
    },
    async read(item) {
      const path = typeof item === 'string' ? item : item.path;
      const entry = files.get(path);
      if (!entry) return { status: 'missing', path };
      return {
        status: 'read',
        path,
        bytes: Buffer.from(entry.bytes),
        digest: digest(entry.bytes),
        etag: entry.etag,
      };
    },
    async verifyRevision({ bytes, id }) {
      try {
        unseal(bytes, PASSPHRASE);
        return { verified: digest(bytes) === id, vaultId: VAULT_ID };
      } catch {
        return { verified: false, vaultId: VAULT_ID };
      }
    },
    async deleteIfUnchanged({ path, etag, digest: expectedDigest }) {
      events.push({ method: 'DELETE', path, etag, digest: expectedDigest });
      const entry = files.get(path);
      if (!entry) return { status: 'missing' };
      if (failOncePath === path) {
        failOncePath = null;
        return { status: 'conflict', reason: ' 경쟁写入' };
      }
      if (entry.etag !== etag || digest(entry.bytes) !== expectedDigest) {
        return { status: 'conflict', reason: 'validator-mismatch' };
      }
      files.delete(path);
      if (typeof afterDelete === 'function') await afterDelete(path);
      return {
        status: 'deleted',
        conditional: true,
        validator: { kind: 'etag', value: etag },
      };
    },
  };

  const current = {
    formatVersion: 2,
    vaultId: VAULT_ID,
    path: FIXED_PATH,
    async verify({ passphrase }) {
      const bytes = files.get(FIXED_PATH)?.bytes ?? currentBytes;
      const currentDigest = digest(bytes);
      let publication;
      try {
        publication = JSON.parse(unseal(bytes, passphrase).toString('utf8')).publication;
      } catch {
        return {
          status: 'verified', formatVersion: 2, vaultId: VAULT_ID, path: FIXED_PATH,
          publicationStatus: 'applied', published: true, readback: true,
          passphraseVerified: false, writersQuiescent: true, digest: currentDigest,
        };
      }
      return {
        status: 'verified',
        formatVersion: 2,
        vaultId: VAULT_ID,
        path: FIXED_PATH,
        publicationStatus: 'applied',
        published: true,
        readback: true,
        passphraseVerified: true,
        writersQuiescent: true,
        revisionId: currentDigest,
        digest: currentDigest,
        readbackDigest: currentDigest,
        parentRevision: publication.parentRevision,
        epoch: `v2-${currentEpoch}`,
      };
    },
  };

  function setAfterDelete(handler) {
    afterDelete = handler;
  }

  function setSourceQuiescent(value) {
    sourceQuiescent = value;
  }

  function localCopyRetention() {
    const saved = new Set();
    const calls = [];
    return {
      calls,
      mode: 'local-copy',
      async save(item) {
        calls.push({ method: 'SAVE', path: item.path });
        if (saved.has(item.path)) return { status: 'already-saved', digest: item.digest };
        saved.add(item.path);
        return { status: 'saved', digest: item.digest };
      },
    };
  }

  return {
    source,
    current,
    local: {
      vaultId: VAULT_ID,
      namespace: NAMESPACE,
      revisionIds: [firstId, secondId],
      historyIds: [firstHistoryId, secondHistoryId],
    },
    retention: localCopyRetention(),
    ids: { firstId, secondId, firstHistoryId, secondHistoryId },
    files,
    events,
    mutateCurrent,
    addSourceFile,
    setAfterDelete,
    setSourceQuiescent,
  };
}

function cleanupFor(fixture, options = {}) {
  return createLegacyCleanup({
    source: fixture.source,
    current: fixture.current,
    local: fixture.local,
    passphrase: PASSPHRASE,
    retention: options.retention ?? fixture.retention,
  });
}

function deletedPaths(fixture) {
  return fixture.events.filter((event) => event.method === 'DELETE').map((event) => event.path);
}

test('migrated v1 entries are retained locally before exact conditional deletion', async () => {
  const fixture = makeFixture();
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.confirmation.required, false);
  assert.equal(preview.candidates.filter((entry) => entry.status === 'eligible').length, 4);
  assert.ok(preview.retained.some((entry) => entry.code === 'unrelated-entry'));
  assert.ok(preview.retained.some((entry) => entry.code === 'foreign-space'));

  const result = await cleanup.cleanup({ planId: preview.planId });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.cleaned.length, 4);
  assert.equal(fixture.retention.calls.length, 4);
  assert.deepEqual(fixture.retention.calls.map(({ method }) => method), ['SAVE', 'SAVE', 'SAVE', 'SAVE']);
  assert.equal(deletedPaths(fixture).length, 4);
  assert.ok(deletedPaths(fixture).every((path) => path.startsWith(REVISION_DIR) || path.startsWith(HISTORY_DIR)));
  assert.equal(deletedPaths(fixture).includes(FIXED_PATH), false);
  assert.ok(fixture.files.has(FIXED_PATH));
  assert.ok(fixture.files.has(`${NAMESPACE}/notes.txt`));
  assert.ok(fixture.files.has(`/dshsync/v1/other-vault/snapshots/revisions/${'a'.repeat(64)}.seal`));
  assert.ok(fixture.files.has('/shared/readme.txt'));
});

test('a stale current publication fence stops cleanup after a competing writer', async () => {
  const fixture = makeFixture();
  let deletes = 0;
  fixture.setAfterDelete(() => {
    deletes += 1;
    if (deletes === 1) fixture.mutateCurrent();
  });
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();
  const result = await cleanup.cleanup({ planId: preview.planId });

  assert.equal(result.status, 'partial', JSON.stringify(result));
  assert.equal(result.cleaned.length, 1);
  assert.ok(result.retained.some((entry) => entry.code === 'current-publication-changed'));
  assert.equal(deletedPaths(fixture).length, 1);
  assert.equal(fixture.files.has(FIXED_PATH), true);
});

test('a new v1 entry after one deletion is reported and never recursively removed', async () => {
  const fixture = makeFixture();
  let deletes = 0;
  fixture.setAfterDelete(() => {
    deletes += 1;
    if (deletes === 1) fixture.addSourceFile(`${NAMESPACE}/snapshots/revisions/${'b'.repeat(64)}.seal`);
  });
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();
  const result = await cleanup.cleanup({ planId: preview.planId });

  assert.equal(result.status, 'partial', JSON.stringify(result));
  assert.equal(result.cleaned.length, 1);
  assert.ok(result.retained.some((entry) => entry.code === 'remote-inventory-changed'));
  assert.equal(deletedPaths(fixture).length, 1);
  assert.equal(fixture.files.has(`${NAMESPACE}/snapshots/revisions/${'b'.repeat(64)}.seal`), true);
  assert.equal(deletedPaths(fixture).some((path) => path === NAMESPACE || path === '/dshsync/v1/'), false);
});

test('a conditional-delete conflict is retryable only through a fresh plan', async () => {
  const fixture = makeFixture({ failOncePath: `${REVISION_DIR}${'0'.repeat(64)}.seal` });
  const firstPath = `${REVISION_DIR}${fixture.ids.firstId}.seal`;
  fixture.source.deleteIfUnchanged = async (input) => {
    if (input.path === firstPath && fixture.events.filter((event) => event.path === firstPath).length === 0) {
      fixture.events.push({ method: 'DELETE', path: input.path, etag: input.etag, digest: input.digest });
      return { status: 'conflict', reason: 'competing-validator' };
    }
    const entry = fixture.files.get(input.path);
    fixture.events.push({ method: 'DELETE', path: input.path, etag: input.etag, digest: input.digest });
    if (!entry) return { status: 'missing' };
    if (entry.etag !== input.etag || digest(entry.bytes) !== input.digest) return { status: 'conflict' };
    fixture.files.delete(input.path);
    return { status: 'deleted', conditional: true, validator: { kind: 'etag', value: input.etag } };
  };
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();
  const first = await cleanup.cleanup({ planId: preview.planId });
  assert.equal(first.status, 'partial', JSON.stringify(first));
  assert.ok(first.retained.some((entry) => entry.path === firstPath && entry.code === 'delete-conflict'));
  assert.equal(fixture.files.has(firstPath), true);

  const retryPreview = await cleanup.preview();
  const second = await cleanup.cleanup({ planId: retryPreview.planId });
  assert.equal(second.status, 'applied', JSON.stringify(second));
  assert.equal(fixture.files.has(firstPath), false);
});

test('unsupported conditional deletion blocks without touching any remote file', async () => {
  const fixture = makeFixture();
  fixture.source.capability = { reliable: false, strategy: 'none' };
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'conditional-delete-unsupported');
  const result = await cleanup.cleanup({ planId: preview.planId });
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'conditional-delete-unsupported');
  assert.deepEqual(deletedPaths(fixture), []);
  assert.ok(fixture.files.has(`${REVISION_DIR}${fixture.ids.firstId}.seal`));
});

test('explicit migration confirmation is required when no local retention port is supplied', async () => {
  const fixture = makeFixture();
  const cleanup = cleanupFor(fixture, { retention: { mode: 'confirmed-migration' } });
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.equal(preview.confirmation.required, true);
  const refused = await cleanup.cleanup({ planId: preview.planId });
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.code, 'confirmation-required');
  assert.deepEqual(deletedPaths(fixture), []);

  const accepted = await cleanup.cleanup({
    planId: preview.planId,
    confirmation: { accepted: true, planId: preview.planId },
  });
  assert.equal(accepted.status, 'applied', JSON.stringify(accepted));
  assert.equal(accepted.cleaned.length, 4);
});

test('an unverified source or current publication is reported instead of claimed clean', async () => {
  const fixture = makeFixture();
  fixture.source.verify = async () => ({ status: 'verified', formatVersion: 1, vaultId: VAULT_ID, namespace: NAMESPACE, selected: false, readback: true, writersQuiescent: true, epoch: 'v1-1' });
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'source-not-adopted');
  assert.equal((await cleanup.cleanup({ planId: preview.planId })).code, 'source-not-adopted');
  assert.deepEqual(deletedPaths(fixture), []);
});

test('wrong current seal passphrase is a hard stop with no deletion', async () => {
  const fixture = makeFixture();
  const cleanup = createLegacyCleanup({
    source: fixture.source,
    current: fixture.current,
    local: fixture.local,
    passphrase: 'wrong cleanup passphrase',
    retention: fixture.retention,
  });
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'current-publication-unverified');
  assert.deepEqual(deletedPaths(fixture), []);
});

test('a cleanup call must supply a passphrase proof input even when the adapter has one', async () => {
  const fixture = makeFixture();
  const trusted = await fixture.current.verify({ passphrase: PASSPHRASE });
  fixture.current.verify = async () => trusted;
  const cleanup = createLegacyCleanup({
    source: fixture.source,
    current: fixture.current,
    local: fixture.local,
    retention: fixture.retention,
  });
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'passphrase-unavailable');
  assert.deepEqual(deletedPaths(fixture), []);
});

test('active legacy writers are reported before any cleanup', async () => {
  const fixture = makeFixture();
  fixture.setSourceQuiescent(false);
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'legacy-writers-active');
  assert.deepEqual(deletedPaths(fixture), []);
});

test('an inventory without exact paths is incomplete and cannot authorize deletion', async () => {
  const fixture = makeFixture();
  fixture.source.list = async () => ({
    epoch: 'v1-1',
    complete: false,
    revisions: [{ id: fixture.ids.firstId, etag: '"opaque"', size: 1 }],
    history: [],
  });
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'remote-inventory-incomplete');
  assert.deepEqual(deletedPaths(fixture), []);
});

test('a delete receipt without a matching conditional validator stays unverified', async () => {
  const fixture = makeFixture();
  fixture.source.deleteIfUnchanged = async () => ({ status: 'deleted', conditional: true });
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();
  const result = await cleanup.cleanup({ planId: preview.planId });

  assert.equal(result.status, 'partial', JSON.stringify(result));
  assert.ok(result.retained.some((entry) => entry.code === 'delete-outcome-unverified'));
  assert.equal(deletedPaths(fixture).length, 0);
  assert.ok(fixture.files.has(`${REVISION_DIR}${fixture.ids.firstId}.seal`));
});

test('a conditional capability without an explicit validator is not safe to use', async () => {
  const fixture = makeFixture();
  fixture.source.capability = { reliable: true, strategy: 'etag' };
  const cleanup = cleanupFor(fixture);
  const preview = await cleanup.preview();

  assert.equal(preview.status, 'blocked');
  assert.equal(preview.code, 'conditional-delete-unsupported');
  assert.deepEqual(deletedPaths(fixture), []);
});

test('local retention must prove it saved the exact archive digest', async () => {
  const fixture = makeFixture();
  const retention = {
    mode: 'local-copy',
    async save() { return { status: 'saved', digest: '0'.repeat(64) }; },
  };
  const cleanup = createLegacyCleanup({
    source: fixture.source,
    current: fixture.current,
    local: fixture.local,
    passphrase: PASSPHRASE,
    retention,
  });
  const preview = await cleanup.preview();
  const result = await cleanup.cleanup({ planId: preview.planId });

  assert.equal(result.status, 'partial', JSON.stringify(result));
  assert.ok(result.retained.some((entry) => entry.code === 'retention-unverified'));
  assert.deepEqual(deletedPaths(fixture), []);
});
