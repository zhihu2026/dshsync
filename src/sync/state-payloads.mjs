import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, opendir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { syncDirectory } from '../backup/atomic.mjs';

const STORAGE_FIELD = 'coordinatorPayloads';
const PAYLOAD_DIRECTORY = '.coordinator-payloads';
const BINARY = 'bin';
const LEDGER = 'json';
const DIGEST = /^[0-9a-f]{64}$/u;
const MANAGED_FILE = /^[0-9a-f]{64}\.(?:bin|json)$/u;
const TEMP_FILE = /^\.[0-9a-f]{64}\.(?:bin|json)\.[0-9a-f]{16}\.tmp$/u;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MIB = 1024 * 1024;
const DEFAULTS = Object.freeze({ maxPayloadBytes: 192 * MIB, maxLedgerBytes: 256 * MIB, maxRetainedBytes: 1024 * MIB });
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const refName = ({ digest, kind }) => `${digest}.${kind}`;
const ownFile = (stat) => typeof process.getuid !== 'function' || stat.uid === BigInt(process.getuid());

export function boundedLimit(value, maximum, name) {
  if (value === undefined) return maximum;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new TypeError(`invalid ${name}`);
  return value;
}

export function sameFile(left, right) {
  return left !== null && right !== null && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

export async function readSizedFile(handle, size) {
  const bytes = Buffer.allocUnsafe(Number(size));
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await handle.read(bytes, offset, Math.min(MIB, bytes.length - offset), offset);
    if (bytesRead === 0) return null;
    offset += bytesRead;
  }
  return bytes;
}

export function copyState(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return structuredClone(value);
  const copy = Array.isArray(value) ? [] : {};
  seen.set(value, copy);
  for (const [key, member] of Object.entries(value)) {
    Object.defineProperty(copy, key, { value: copyState(member, seen), enumerable: true, configurable: true, writable: true });
  }
  return copy;
}

async function mapValues(value, mapper) {
  if (!record(value)) return value;
  const entries = [];
  for (const [key, member] of Object.entries(value)) entries.push([key, await mapper(member, key)]);
  return Object.fromEntries(entries);
}

async function mapFields(value, fields) {
  if (!record(value)) return value;
  const result = { ...value };
  for (const [key, mapper] of Object.entries(fields)) {
    if (value[key] !== undefined && value[key] !== null) result[key] = await mapper(value[key], value);
  }
  return result;
}

function digestKey(key) {
  return typeof key === 'string' && key.startsWith('sha256:') ? key.slice(7) : key;
}

function mapBlobs(value, binary) {
  return mapValues(value, (bytes, key) => binary(bytes, digestKey(key)));
}

function mapState(state, { binary, ledger }) {
  const sealRecord = (entry) => mapFields(entry, { seal: (bytes, value) => binary(bytes, value.revision) });
  const undo = (entry) => mapFields(entry, { blobs: (blobs) => mapBlobs(blobs, binary) });
  const target = (entry) => mapFields(entry, {
    seal: (bytes, value) => binary(bytes, value.revisionId),
    candidateBytes: (bytes, value) => binary(bytes, value.candidateDigest),
  });
  return mapFields(state, {
    replicaSync: (entry) => mapFields(entry, {
      bases: (bases) => mapValues(bases, ledger),
      pending: (pending) => mapValues(pending, ledger),
      lastVerifiedSeal: sealRecord,
    }),
    operation: (entry) => mapFields(entry, {
      target,
      replicaSeal: sealRecord,
      replicaAdoption: (adoption) => mapFields(adoption, { replica: ledger }),
      undo,
      restoreRecord: undo,
      retainedBlobs: (blobs) => mapBlobs(blobs, binary),
    }),
    undo,
    restoreUndo: undo,
    localQuarantine: async (entries) => {
      if (!Array.isArray(entries)) return entries;
      const result = [];
      for (const entry of entries) {
        result.push(await mapFields(entry, { bytes: (bytes, value) => binary(bytes, value.digest) }));
      }
      return result;
    },
  });
}

export function createStatePayloads({ directory, limits, fail }) {
  const path = join(directory, PAYLOAD_DIRECTORY);
  const maxBinary = boundedLimit(limits.maxPayloadBytes, DEFAULTS.maxPayloadBytes, 'maxPayloadBytes');
  const maxLedger = boundedLimit(limits.maxLedgerBytes, DEFAULTS.maxLedgerBytes, 'maxLedgerBytes');
  const maxRetained = boundedLimit(limits.maxRetainedBytes, DEFAULTS.maxRetainedBytes, 'maxRetainedBytes');
  let cache = new Map();

  const invalid = (reason) => fail('STATE_PAYLOAD_INVALID', reason);
  const missing = () => fail('STATE_PAYLOAD_MISSING', 'referenced coordinator payload is missing');
  const tooLarge = () => fail('STATE_TOO_LARGE', 'coordinator payloads exceed the retention limit');

  async function privateDirectory(create = false) {
    if (create) await mkdir(path, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
    let info;
    try {
      info = await lstat(path, { bigint: true });
    } catch (error) {
      if (!create && error.code === 'ENOENT') return false;
      throw error;
    }
    if (!info.isDirectory() || (info.mode & 0o077n) !== 0n || !ownFile(info)) invalid('coordinator payload directory is not private');
    return true;
  }

  function checkedRef(value, kind, expectedDigest) {
    if (!record(value) || Object.keys(value).length !== 3 || value.kind !== kind
      || typeof value.digest !== 'string' || !DIGEST.test(value.digest)
      || !Number.isSafeInteger(value.size) || value.size < 0
      || (expectedDigest !== undefined && value.digest !== expectedDigest)) invalid('invalid coordinator payload reference');
    if (value.size > (kind === BINARY ? maxBinary : maxLedger)) tooLarge();
    return value;
  }

  function track(table, ref, count = 1) {
    const name = refName(ref);
    const old = table.get(name);
    if (old && old.size !== ref.size) invalid('inconsistent coordinator payload size');
    const next = (old?.count ?? 0) + count;
    if (!Number.isSafeInteger(next)) invalid('invalid coordinator payload reference count');
    table.set(name, { ...ref, count: next });
    return old === undefined ? ref.size : 0;
  }

  function referenceIndex(section) {
    if (!record(section) || Object.keys(section).length !== 2 || section.version !== 1
      || !Array.isArray(section.references) || section.references.length === 0) invalid('invalid coordinator payload index');
    const table = new Map();
    let size = 0;
    for (const entry of section.references) {
      if (!record(entry) || !Number.isSafeInteger(entry.count) || entry.count < 1
        || (entry.kind !== BINARY && entry.kind !== LEDGER)) invalid('invalid indexed coordinator payload');
      const { count, ...ref } = entry;
      checkedRef(ref, ref.kind);
      if (table.has(refName(ref))) invalid('duplicate indexed coordinator payload');
      size += track(table, ref, count);
      if (size > maxRetained) tooLarge();
    }
    return table;
  }

  async function openPayload(ref, lookup) {
    let handle;
    try {
      handle = await open(join(path, refName(ref)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'ELOOP') invalid('coordinator payload is a symbolic link');
      throw error;
    }
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || !ownFile(info) || (info.mode & 0o077n) !== 0n || info.nlink !== 1n
        || info.size !== BigInt(ref.size)) invalid('coordinator payload file does not match its reference');
      const cached = lookup();
      if (cached && sameFile(cached.info, info)) return cached;
      const bytes = await readSizedFile(handle, info.size);
      if (bytes === null || !sameFile(info, await handle.stat({ bigint: true })) || sha256(bytes) !== ref.digest) {
        invalid('coordinator payload digest does not match its reference');
      }
      if (ref.kind === BINARY) return { info, value: bytes.toString('base64') };
      let value;
      try { value = JSON.parse(bytes.toString('utf8')); } catch { invalid('coordinator ledger is not valid JSON'); }
      if (!record(value)) invalid('coordinator ledger is not an object');
      return { info, value };
    } finally {
      await handle.close();
    }
  }

  async function stagePayload(ref, bytes) {
    const name = refName(ref);
    const temporary = join(path, `.${name}.${randomBytes(8).toString('hex')}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await link(temporary, join(path, name));
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  function session(table = null) {
    const previousCache = cache;
    const verified = new Map();
    const references = new Map();
    let directoryReady;
    let size = 0;
    let staged = false;
    const checkDirectory = (create = false) => directoryReady ??= privateDirectory(create);
    const known = (name) => verified.get(name) ?? previousCache.get(name);

    function claim(ref) {
      const name = refName(ref);
      if (table && table.get(name)?.size !== ref.size) invalid('coordinator payload is not in its manifest index');
      size += track(references, ref);
      if (size > maxRetained) tooLarge();
    }

    async function load(ref) {
      const name = refName(ref);
      if (verified.has(name)) return verified.get(name);
      if (!(await checkDirectory())) missing();
      const cached = await openPayload(ref, () => known(name));
      if (cached === null) missing();
      verified.set(name, cached);
      return cached;
    }

    async function persist(ref, bytes, value) {
      const name = refName(ref);
      if (verified.has(name)) return;
      await checkDirectory(true);
      let cached = await openPayload(ref, () => known(name));
      if (cached === null) {
        if (bytes === null) missing();
        await stagePayload(ref, bytes);
        staged = true;
        const info = await lstat(join(path, name), { bigint: true });
        cached = { info, value: value() };
      }
      verified.set(name, cached);
    }

    function binarySize(value) {
      if (typeof value !== 'string' || value.length % 4 !== 0) invalid('coordinator payload is not base64');
      const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
      const size = value.length / 4 * 3 - padding;
      if (size > maxBinary) tooLarge();
      return { size, padding };
    }

    async function writeBinary(value, digest) {
      const { size, padding } = binarySize(value);
      const ref = checkedRef({ kind: BINARY, digest, size }, BINARY);
      claim(ref);
      const name = refName(ref);
      if (known(name)?.value === value) {
        await persist(ref, null);
        return ref;
      }
      const body = padding === 0 ? value : value.slice(0, -padding);
      if (/[^A-Za-z0-9+/]/u.test(body) || (padding > 0 && BASE64.indexOf(body.at(-1)) % (2 ** (padding * 2)) !== 0)) {
        invalid('coordinator payload is not canonical base64');
      }
      const bytes = Buffer.from(value, 'base64');
      if (bytes.length !== size || sha256(bytes) !== digest) invalid('coordinator payload digest does not match its value');
      await persist(ref, bytes, () => value);
      return ref;
    }

    async function writeLedger(value) {
      if (!record(value)) invalid('coordinator ledger is not an object');
      const detached = await mapFields(value, { blobs: (blobs) => mapBlobs(blobs, writeBinary) });
      const text = JSON.stringify(detached);
      const size = Buffer.byteLength(text, 'utf8');
      if (size > maxLedger) tooLarge();
      const bytes = Buffer.from(text, 'utf8');
      const ref = { kind: LEDGER, digest: sha256(bytes), size };
      claim(ref);
      await persist(ref, bytes, () => JSON.parse(text));
      return ref;
    }

    async function recover(state, hydrate) {
      async function binary(value, digest) {
        if (typeof digest !== 'string' || !DIGEST.test(digest)) invalid('invalid coordinator payload identity');
        const ref = checkedRef(value, BINARY, digest);
        claim(ref);
        return hydrate ? (await load(ref)).value : ref;
      }
      async function ledger(value) {
        const ref = checkedRef(value, LEDGER);
        claim(ref);
        const cached = (await load(ref)).value;
        const template = hydrate ? copyState(cached) : cached;
        return mapFields(template, { blobs: (blobs) => mapBlobs(blobs, binary) });
      }
      const result = await mapState(state, { binary, ledger });
      if (references.size !== table.size || [...references].some(([name, ref]) => table.get(name).count !== ref.count)) {
        invalid('coordinator payload index does not match the state references');
      }
      if (hydrate) cache = verified;
      return result;
    }

    async function detach(state) {
      if (Object.hasOwn(state, STORAGE_FIELD)) invalid('coordinator payload index is reserved');
      const detached = await mapState(state, { binary: writeBinary, ledger: writeLedger });
      if (references.size === 0) return detached;
      const ordered = [...references.keys()].sort().map((name) => references.get(name));
      return { ...detached, [STORAGE_FIELD]: { version: 1, references: ordered } };
    }

    return { recover, detach, references, async flush() { if (staged) await syncDirectory(path); }, commit() { cache = verified; } };
  }

  async function openState(value, hydrate = true) {
    if (!record(value) || !Object.hasOwn(value, STORAGE_FIELD)) {
      function inline(entry) {
        if (record(entry) && (entry.kind === BINARY || entry.kind === LEDGER)) {
          invalid('coordinator payload reference has no manifest index');
        }
        return entry;
      }
      const rendered = await mapState(value, {
        binary: inline,
        ledger: (entry) => mapFields(inline(entry), { blobs: (blobs) => mapBlobs(blobs, inline) }),
      });
      return { value: rendered, references: new Map() };
    }
    const { [STORAGE_FIELD]: section, ...state } = value;
    const references = referenceIndex(section);
    const rendered = await session(references).recover(state, hydrate);
    return { value: rendered, references };
  }

  async function sweep(references) {
    if (!(await privateDirectory())) return;
    const entries = await opendir(path);
    for await (const { name } of entries) {
      if (references.has(name) || (!MANAGED_FILE.test(name) && !TEMP_FILE.test(name))) continue;
      try { await unlink(join(path, name)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  return { openState, session, sweep, exists: privateDirectory };
}
