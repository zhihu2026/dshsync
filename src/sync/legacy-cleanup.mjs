import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { confirmDurability, publishFileExclusive } from '../backup/atomic.mjs';
import { acquireExclusiveLock, davConditionalHeader, ensureLockFresh, releaseLock } from '../vault/dav-lock.mjs';
import { createLegacyCleanup, LEGACY_CLEANUP_LIMITS as limits } from '../vault/legacy-cleanup.mjs';
import { createPeerRegistry } from '../vault/peer.mjs';
import { parseMultiStatus, validateHeadValue } from '../vault/webdav.mjs';
import { sha256Hex } from './observation.mjs';

const digestPattern = /^[a-f0-9]{64}$/;
const devicePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const strongEtag = (value) => typeof value === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);
const removed = (status) => [200, 204].includes(status);
const retained = (code) => ({ status: 'retained', code });
const pending = { status: 'pending' };

async function retainLocally(stateDir, { path, digest, bytes }) {
  if (!digestPattern.test(digest) || !Buffer.isBuffer(bytes) || sha256Hex(bytes) !== digest) return { status: 'unverified' };
  const directory = join(stateDir, 'legacy-archives');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory() || !(await confirmDurability(stateDir)).durable) return { status: 'unavailable' };
  const destination = join(directory, `${digest}${path.endsWith('.seal') ? '.seal' : '.json'}`);
  try {
    return (await publishFileExclusive(destination, bytes)).durable ? { status: 'saved', digest } : { status: 'unavailable' };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== bytes.length || !bytes.equals(await file.readFile())) return { status: 'unverified' };
    return (await confirmDurability(directory)).durable ? { status: 'already-saved', digest } : { status: 'unavailable' };
  } finally {
    await file.close();
  }
}

function parseV1Head(bytes) {
  try {
    const head = JSON.parse(bytes.toString('utf8'));
    return validateHeadValue(head) === null ? head : null;
  } catch { return null; }
}

function identityAt(path, directory, suffix, pattern = digestPattern) {
  if (!path.startsWith(directory) || !path.endsWith(suffix)) return null;
  const id = path.slice(directory.length, -suffix.length);
  return pattern.test(id) ? id : null;
}

function matchesInventory(observed, initial, owned) {
  const present = new Set();
  for (const { path, collection, etag, size } of observed) {
    const entry = initial.get(path);
    if (entry?.collection !== collection || (!collection && (entry.etag !== etag || entry.size !== size))) return false;
    present.add(path);
  }
  return [...initial.keys()].every((path) => owned.has(path) || present.has(path));
}

export function createLegacyCleanupAdapter({ transport, store, recoveryStore, stateDir, snapshots, documents, passphraseProvider, vaultId, deviceId }) {
  const { paths, limits: davLimits } = recoveryStore;
  const namespace = paths.root.slice(0, -1);
  const directories = [paths.root, paths.snapshots, paths.revisions, paths.history, paths.peers, `${namespace}/quarantine/`,
    paths.quarantine, paths.quarantineRevisions, paths.probe];
  const structural = new Set(directories);
  const base = new URL(transport.urlFor('/')).pathname.replace(/\/$/, '');
  const save = (file) => retainLocally(stateDir, file);

  async function read(item) {
    const path = typeof item === 'string' ? item : item.path;
    const maxResponseBytes = path.endsWith('.seal') ? davLimits.maxRevisionBytes : davLimits.maxMetadataBytes;
    const response = await transport.get(path, { maxResponseBytes });
    if (response.status === 404) return { status: 'missing', path };
    if (response.status !== 200 || response.headers.get('content-range') !== null) throw new Error('legacy resource is not readable');
    return { status: 'read', path, bytes: response.bytes, digest: sha256Hex(response.bytes), etag: response.headers.get('etag') };
  }

  async function inventory() {
    const entries = [];
    for (const path of directories) {
      const expectedPath = new URL(transport.urlFor(path)).pathname;
      const response = await transport.propfind(path, '1', { maxResponseBytes: Math.min(davLimits.maxDiscoveryBytes, 128 * 1024) });
      if (response.status === 404) continue;
      if (response.status !== 207) throw new Error('legacy inventory is not readable');
      const children = parseMultiStatus(response.bytes.toString('utf8'), { expectedPath, origin: transport.origin });
      if (!children.some(({ href, collection }) => href === expectedPath && collection)) throw new Error('legacy inventory is not scoped to the requested collection');
      for (const { href, etag, ...entry } of children) {
        if (href === expectedPath) continue;
        entries.push({ ...entry, path: href.slice(base.length), etag: etag?.replace(/^W\//u, '') ?? null });
        if (entries.length > limits.maxEntries) return null;
      }
    }
    if (new Set(entries.map(({ path }) => path)).size !== entries.length) throw new Error('legacy inventory has duplicate paths');
    return entries.sort((left, right) => left.path.localeCompare(right.path));
  }

  async function verifyV1Archive(file, id, passphrase) {
    if (file.status !== 'read' || file.digest !== id) return false;
    try {
      const { snapshot } = await documents.decode(await snapshots.unpack(file.bytes, passphrase));
      return snapshot != null && snapshot.replica == null && snapshot.publication == null;
    } catch { return false; }
  }

  async function prepare(proof, entries, passphrase) {
    const headFile = await read(paths.head);
    const head = headFile.status === 'read' ? parseV1Head(headFile.bytes) : null;
    if (head?.revision !== proof.legacyRevision || headFile.digest !== proof.legacyHeadDigest) return retained('source-changed');
    const histories = new Map();
    for (const entry of entries) {
      const id = identityAt(entry.path, paths.history, '.json');
      if (entry.collection || !id) continue;
      const file = await read(entry);
      const ancestor = file.digest === id ? parseV1Head(file.bytes) : null;
      if (!ancestor) continue;
      const sameRevision = histories.get(ancestor.revision) ?? [];
      sameRevision.push({ file, head: ancestor, id });
      histories.set(ancestor.revision, sameRevision);
    }

    const files = [];
    let totalBytes = 0;
    async function keep(file, kind, id) {
      totalBytes += file.bytes.length;
      if (totalBytes > limits.maxBytes) return false;
      if (!['saved', 'already-saved'].includes((await save(file)).status)) throw new Error('legacy archive retention is unverified');
      files.push({ kind, id, path: file.path, digest: file.digest, etag: file.etag });
      return true;
    }
    const seen = new Set();
    let commit = { head, file: (histories.get(head.revision) ?? []).find(({ id }) => id === proof.legacyHeadDigest)?.file,
      id: proof.legacyHeadDigest };
    while (commit && !seen.has(commit.head.revision)) {
      const id = commit.head.revision;
      const file = await read(`${paths.revisions}${id}.seal`);
      if (!(await verifyV1Archive(file, id, passphrase))) break;
      if (!(await keep(file, 'revision', id)) || (commit.file && !(await keep(commit.file, 'history', commit.id)))) {
        return retained('limit-exceeded');
      }
      seen.add(id);
      const candidates = histories.get(commit.head.parent) ?? [];
      commit = candidates.length === 1 ? candidates[0] : null;
    }
    if (!seen.has(proof.legacyRevision)) return retained('archive-unverified');

    const peerFiles = new Map();
    for (const entry of entries) {
      const id = identityAt(entry.path, paths.peers, '.json', devicePattern);
      if (entry.collection || !id) continue;
      const file = await read(entry);
      if (file.status === 'read') peerFiles.set(id, file);
    }
    const registry = createPeerRegistry({ passphrase, store: {
      ...recoveryStore, listPeerIds: async () => [...peerFiles.keys()], readPeer: async (id) => peerFiles.get(id) ?? null,
    } });
    const { records } = await registry.list();
    for (const { record } of records) {
      if (!(await keep(peerFiles.get(record.deviceId), 'peer', record.deviceId))) return retained('limit-exceeded');
    }
    if (!(await keep(headFile, 'head', proof.legacyHeadDigest))) return retained('limit-exceeded');
    return { entries, files };
  }

  function pathFor(file) {
    if (file.kind === 'head') return paths.head;
    if (file.kind === 'revision') return `${paths.revisions}${file.id}.seal`;
    if (file.kind === 'history') return `${paths.history}${file.id}.json`;
    return `${paths.peers}${file.id}.json`;
  }

  function validJournal(journal, proof) {
    return Array.isArray(journal?.entries) && journal.entries.length <= limits.maxEntries
      && Array.isArray(journal.files) && journal.files.length <= limits.maxEntries
      && journal.files.every((file) => file && ['head', 'revision', 'history', 'peer'].includes(file.kind)
        && typeof file.id === 'string' && (file.kind === 'peer' ? devicePattern : digestPattern).test(file.id)
        && file.path === pathFor(file) && digestPattern.test(file.digest)
        && (file.kind === 'peer' || file.id === file.digest))
      && journal.files.some((file) => file.kind === 'head' && file.id === proof.legacyHeadDigest)
      && journal.files.some((file) => file.kind === 'revision' && file.id === proof.legacyRevision);
  }

  async function deleteObserved(file, strategy, verifyAdjacent) {
    async function underCondition(headers, lock) {
      if (!(await verifyAdjacent()) || (lock && (await ensureLockFresh(lock)).status !== 'held')) return { status: 'conflict' };
      const result = await transport.delete(file.path, headers);
      if ([412, 423].includes(result.status)) return { status: 'conflict' };
      if ([401, 403, 405, 501].includes(result.status)) return { status: 'unsupported' };
      if (!removed(result.status)) return { status: 'unknown' };
      if ((await read(file.path)).status !== 'missing') return { status: 'conflict' };
      const validator = lock ? { kind: 'digest', value: file.digest } : { kind: 'etag', value: file.etag };
      return { status: 'deleted', conditional: true, validator };
    }
    if (strategy === 'etag') {
      const adjacent = await read(file.path);
      if (adjacent.status === 'missing') return { status: 'missing' };
      if (!strongEtag(file.etag) || adjacent.etag !== file.etag || adjacent.digest !== file.digest) return { status: 'conflict' };
      return underCondition({ 'If-Match': file.etag });
    }
    const acquired = await acquireExclusiveLock(transport, file.path, { ifMatchExists: true });
    if (acquired.status !== 'held') {
      if (['denied', 'unsupported'].includes(acquired.status)) return { status: 'unsupported' };
      return { status: acquired.status === 'locked' ? 'conflict' : acquired.status };
    }
    const { lock } = acquired;
    try {
      if (lock.lockNullCreated || (await read(file.path)).digest !== file.digest) return { status: 'conflict' };
      return await underCondition({ If: davConditionalHeader(lock, transport.urlFor(file.path)) }, lock);
    } finally {
      await releaseLock(lock);
    }
  }

  async function qualify(proof, strategy) {
    const path = `/.dshsync-cleanup-${proof.probeId}.probe`;
    const bytes = Buffer.from(`dshsync cleanup ${proof.probeId} ${proof.publishedDigest}`);
    const digest = sha256Hex(bytes);
    if ((await read(path)).status === 'missing') {
      const result = await transport.put(path, bytes, { 'If-None-Match': '*' });
      if (![200, 201, 204].includes(result.status)) return false;
    }
    const file = await read(path);
    if (file.digest !== digest) return false;
    if (strategy === 'etag') {
      if (!strongEtag(file.etag)) return 'needs-lock';
      const wrong = await transport.delete(path, { 'If-Match': `"${randomUUID()}"` });
      if (wrong.status !== 412 || (await read(path)).digest !== digest) return false;
      return (await deleteObserved(file, strategy, async () => true)).status === 'deleted';
    }
    const acquired = await acquireExclusiveLock(transport, path, { ifMatchExists: true });
    if (acquired.status !== 'held') return false;
    const { lock } = acquired;
    try {
      if (lock.lockNullCreated || (await read(path)).digest !== digest) return false;
      const unconditional = await transport.delete(path);
      if (![412, 423].includes(unconditional.status) || (await read(path)).digest !== digest) return false;
      const wrong = await transport.delete(path, { If: `<${transport.urlFor(path)}> (<opaquelocktoken:${randomUUID()}>)` });
      if (![412, 423].includes(wrong.status) || (await read(path)).digest !== digest || lock.remainingMs <= 0) return false;
      const result = await transport.delete(path, { If: davConditionalHeader(lock, transport.urlFor(path)) });
      return removed(result.status) && (await read(path)).status === 'missing';
    } finally {
      await releaseLock(lock);
    }
  }

  return async (proof, checkpoint) => {
    async function verifyCurrent() {
      const observed = await store.readHead();
      return observed.head?.revision === proof.publishedDigest && observed.head.deviceId === deviceId
        && observed.head.parent === null && observed.raw && sha256Hex(observed.raw) === proof.publishedDigest;
    }
    if (!(await verifyCurrent())) return retained('fixed-backup-changed');
    const passphrase = await passphraseProvider();
    const entries = await inventory();
    if (entries === null) return retained('limit-exceeded');
    let journal = proof.journal;
    if (journal == null) {
      journal = await prepare(proof, entries, passphrase);
      if (journal.status) return journal;
      await checkpoint(journal);
    }
    if (!validJournal(journal, proof)) return retained('archive-unverified');
    const initial = new Map(journal.entries.map((entry) => [entry.path, entry]));
    const owned = new Map(journal.files.map((file) => [file.path, file]));
    const head = owned.get(paths.head);
    async function checkScope(retiredHead) {
      const observed = await inventory();
      if (observed === null || !matchesInventory(observed, initial, owned)) return false;
      const pointer = await read(paths.head);
      return retiredHead ? pointer.status === 'missing' : pointer.digest === head.digest;
    }
    const pointer = await read(paths.head);
    const isRetired = pointer.status === 'missing';
    const remaining = entries.filter(({ path }) => owned.has(path));
    if (!(await checkScope(isRetired))) return retained('source-changed');
    function finalResult() {
      return entries.some(({ path }) => !owned.has(path) && !structural.has(path)) ? retained('unproven-files') : { status: 'completed' };
    }
    if (isRetired && remaining.length === 0) return finalResult();
    let strategy = store.writeStrategy !== 'lock' && remaining.every(({ path }) => strongEtag(owned.get(path).etag)) ? 'etag' : 'lock';
    let qualified = await qualify(proof, strategy);
    if (qualified === 'needs-lock') {
      strategy = 'lock';
      qualified = await qualify(proof, strategy);
    }
    if (qualified !== true) return retained('conditional-delete-unsupported');
    async function guardCode(retiredHead) {
      if (!(await verifyCurrent())) return 'fixed-backup-changed';
      return await checkScope(retiredHead) ? null : 'source-changed';
    }
    async function guarded() { return (await guardCode(true)) === null; }
    async function failedDelete(outcome, retiredHead) {
      if (outcome.status === 'unsupported') return retained('conditional-delete-unsupported');
      if (outcome.status === 'conflict') return retained((await guardCode(retiredHead)) ?? 'source-changed');
      return pending;
    }
    if (!isRetired) {
      const outcome = await deleteObserved(head, strategy, async () => (await guardCode(false)) === null);
      if (outcome.status !== 'deleted') return failedDelete(outcome, false);
    }
    const blocked = await guardCode(true);
    if (blocked !== null) return retained(blocked);

    const digest = proof.publishedDigest;
    const epoch = proof.legacyHeadDigest;
    const archives = journal.files.filter(({ kind }) => kind === 'revision' || kind === 'history');
    const archivePaths = new Set(archives.map(({ path }) => path));
    const permitDelete = async ({ path, digest: expected }) => {
      const file = owned.get(path);
      if (!file || file.digest !== expected) return { status: 'conflict' };
      return deleteObserved(file, strategy, guarded);
    };
    const cleanup = createLegacyCleanup({
      passphraseProvider,
      source: {
        formatVersion: 1, namespace, vaultId,
        capability: { reliable: true, strategy, validator: strategy === 'etag' ? 'etag' : 'digest' },
        async verify() {
          const writersQuiescent = await checkScope(true);
          return { status: 'verified', formatVersion: 1, vaultId, namespace, selected: true,
            adopted: true, readback: true, writersQuiescent, epoch };
        },
        async list() {
          const entries = await inventory();
          return { epoch, complete: entries !== null, entries: entries?.filter(({ path }) => archivePaths.has(path)) ?? [] };
        },
        async read(item) {
          const file = await read(item);
          return strategy === 'lock' ? { ...file, etag: null } : file;
        },
        async verifyRevision({ id, bytes, passphrase: currentPassphrase }) {
          const verified = await verifyV1Archive({ status: 'read', digest: sha256Hex(bytes), bytes }, id, currentPassphrase);
          return { verified, vaultId };
        },
        deleteIfUnchanged: permitDelete,
      },
      current: {
        formatVersion: 2, vaultId, path: store.paths.backup,
        async verify() {
          return { status: await verifyCurrent() ? 'verified' : 'changed', formatVersion: 2, vaultId, path: store.paths.backup,
            published: true, readback: true, passphraseVerified: true, writersQuiescent: (await read(paths.head)).status === 'missing',
            digest, migratedFromRevision: proof.legacyRevision };
        },
      },
      local: { vaultId, namespace, revisionIds: archives.filter(({ kind }) => kind === 'revision').map(({ id }) => id),
        historyIds: archives.filter(({ kind }) => kind === 'history').map(({ id }) => id) },
      retention: { mode: 'local-copy', save },
    });
    const preview = await cleanup.preview();
    const outcome = preview.status === 'ready' ? await cleanup.cleanup({ planId: preview.planId }) : preview;
    const guard = await guardCode(true);
    if (guard !== null) return retained(guard);
    if (outcome.code === 'conditional-delete-unsupported') return retained(outcome.code);
    if (['delete-conflict', 'entry-changed', 'remote-inventory-changed'].includes(outcome.code)) return retained('source-changed');
    if (!['applied', 'noop'].includes(outcome.status)) return pending;
    if ((await inventory())?.some(({ path }) => archivePaths.has(path))) return retained('archive-unverified');
    for (const file of journal.files.filter(({ kind }) => kind === 'peer')) {
      const result = await permitDelete(file);
      if (!['deleted', 'missing'].includes(result.status)) return failedDelete(result, true);
    }
    const end = await guardCode(true);
    return end === null ? finalResult() : retained(end);
  };
}
