import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';

export const PEER_FORMAT = 'dshsync.peer/1';

const PEER_AUTH_DOMAIN = 'dshsync.peer-auth.v1';
const PEER_AUTH_ITERATIONS = 600000;
const PEER_AUTH_KEY_BYTES = 32;
const PEER_VERSION_MIN = 1;
const PEER_VERSION_MAX = 1_000_000;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const RECORD_KEYS = Object.freeze([
  'format',
  'vaultId',
  'deviceId',
  'version',
  'dshVersion',
  'updatedAt',
  'displayName',
  'auth',
]);
const AUTH_KEYS = Object.freeze(['algorithm', 'mac']);
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export class PeerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PeerError';
    this.code = code;
    Object.assign(this, details);
  }
}

function validateDeviceId(deviceId) {
  if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) {
    throw new PeerError('INVALID_DEVICE_ID', 'deviceId must match [A-Za-z0-9][A-Za-z0-9._-]{2,63}');
  }
  return deviceId;
}

function validateVaultId(vaultId) {
  if (typeof vaultId !== 'string' || !DEVICE_ID_PATTERN.test(vaultId)) {
    throw new PeerError('INVALID_VAULT_ID', 'vaultId must match [A-Za-z0-9][A-Za-z0-9._-]{2,63}');
  }
  return vaultId;
}

function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new PeerError('BAD_PASSPHRASE', 'passphrase must be a non-empty string');
  }
  if (Buffer.byteLength(passphrase, 'utf8') > 1024) {
    throw new PeerError('BAD_PASSPHRASE', 'passphrase must not exceed 1024 bytes');
  }
}

function canonicalTimestamp(value) {
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== value) return false;
  return true;
}

export function derivePeerAuthKey(passphrase, vaultId) {
  validatePassphrase(passphrase);
  validateVaultId(vaultId);
  const salt = createHash('sha256').update(`${PEER_AUTH_DOMAIN}\u0000${vaultId}`).digest();
  return pbkdf2Sync(passphrase, salt, PEER_AUTH_ITERATIONS, PEER_AUTH_KEY_BYTES, 'sha256');
}

export function createDeviceIdentity(identityOptions = {}) {
  if (identityOptions.deviceId !== undefined) {
    return { deviceId: validateDeviceId(identityOptions.deviceId) };
  }
  return { deviceId: `dev-${randomBytes(16).toString('hex')}` };
}

function macPayload(record) {
  return JSON.stringify([
    record.format,
    record.vaultId,
    record.deviceId,
    record.version,
    record.dshVersion,
    record.updatedAt,
    record.displayName,
  ]);
}

function validateDshVersion(dshVersion) {
  if (typeof dshVersion !== 'string' || !SEMVER_PATTERN.test(dshVersion)) {
    throw new PeerError('INVALID_DSH_VERSION', 'dshVersion must be an exact SemVer 2.0.0 string');
  }
  return dshVersion;
}

function recordSchemaReason(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return 'invalid-record';
  const keys = Object.keys(record);
  if (keys.length !== RECORD_KEYS.length || keys.some((key) => !RECORD_KEYS.includes(key))) {
    return 'invalid-record';
  }
  if (record.format !== PEER_FORMAT) return 'invalid-record';
  if (typeof record.vaultId !== 'string' || !DEVICE_ID_PATTERN.test(record.vaultId)) return 'invalid-record';
  if (typeof record.deviceId !== 'string' || !DEVICE_ID_PATTERN.test(record.deviceId)) return 'invalid-record';
  if (!Number.isInteger(record.version)
    || record.version < PEER_VERSION_MIN
    || record.version > PEER_VERSION_MAX) {
    return 'invalid-record';
  }
  if (typeof record.dshVersion !== 'string' || !SEMVER_PATTERN.test(record.dshVersion)) {
    return 'invalid-record';
  }
  if (typeof record.updatedAt !== 'string' || !canonicalTimestamp(record.updatedAt)) {
    return 'invalid-record';
  }
  if (record.displayName !== null
    && (typeof record.displayName !== 'string'
      || record.displayName.length === 0
      || record.displayName.length > 200)) {
    return 'invalid-record';
  }
  if (record.auth === null || typeof record.auth !== 'object' || Array.isArray(record.auth)) {
    return 'invalid-record';
  }
  const authKeys = Object.keys(record.auth);
  if (authKeys.length !== AUTH_KEYS.length || authKeys.some((key) => !AUTH_KEYS.includes(key))) {
    return 'invalid-record';
  }
  if (record.auth.algorithm !== 'HMAC-SHA256') return 'invalid-record';
  if (typeof record.auth.mac !== 'string' || !/^[0-9a-f]{64}$/.test(record.auth.mac)) {
    return 'invalid-record';
  }
  return null;
}

function verifyMac(record, key) {
  const expected = createHmac('sha256', key).update(macPayload(record)).digest();
  const actual = Buffer.from(record.auth.mac, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function verifyRecordForPath(record, expectedDeviceId, expectedVaultId, key) {
  const schemaReason = recordSchemaReason(record);
  if (schemaReason !== null) return { ok: false, reason: schemaReason };
  if (record.deviceId !== expectedDeviceId) return { ok: false, reason: 'device-id-mismatch' };
  if (record.vaultId !== expectedVaultId) return { ok: false, reason: 'vault-id-mismatch' };
  if (!verifyMac(record, key)) return { ok: false, reason: 'invalid-mac' };
  return { ok: true };
}

function signedRecord(record, key) {
  const mac = createHmac('sha256', key).update(macPayload(record)).digest('hex');
  return { ...record, auth: { algorithm: 'HMAC-SHA256', mac } };
}

// `version` is the peer-record counter/schema generation; DSH releases use `dshVersion`.
function validateVersion(version) {
  if (!Number.isInteger(version) || version < PEER_VERSION_MIN || version > PEER_VERSION_MAX) {
    throw new PeerError(
      'INVALID_VERSION',
      `peer version must be an integer between ${PEER_VERSION_MIN} and ${PEER_VERSION_MAX}`,
    );
  }
  return version;
}

export function createPeerRegistry(options = {}) {
  const { store, passphrase, pairedDeviceIds = [] } = options;
  if (!store || (store.formatVersion !== undefined && store.formatVersion !== 1)
    || typeof store.putPeer !== 'function'
    || typeof store.readPeer !== 'function'
    || typeof store.listPeerIds !== 'function') {
    throw new PeerError('INVALID_OPTION', 'a vault store with peer methods is required');
  }
  const vaultId = validateVaultId(store.vaultId);
  validatePassphrase(passphrase);
  if (!Array.isArray(pairedDeviceIds)) {
    throw new PeerError('INVALID_OPTION', 'pairedDeviceIds must be an array');
  }
  const paired = new Set();
  for (const deviceId of pairedDeviceIds) paired.add(validateDeviceId(deviceId));
  const localDeviceId = store.deviceId === undefined || store.deviceId === null
    ? null
    : validateDeviceId(store.deviceId);
  const key = derivePeerAuthKey(passphrase, vaultId);
  const now = typeof options.now === 'function' ? options.now : () => new Date();

  async function register(registerOptions = {}) {
    const identity = registerOptions.identity;
    if (identity === null || typeof identity !== 'object' || typeof identity.deviceId !== 'string') {
      throw new PeerError('INVALID_IDENTITY', 'a device identity with a deviceId is required');
    }
    const deviceId = validateDeviceId(identity.deviceId);
    if (localDeviceId === null) {
      throw new PeerError('PEER_LOCAL_DEVICE_REQUIRED', 'the store must be configured with a local deviceId to register peers');
    }
    if (deviceId !== localDeviceId) {
      throw new PeerError('PEER_DEVICE_MISMATCH', 'peer registration must use the store\'s configured local deviceId', {
        localDeviceId,
      });
    }
    if (!paired.has(deviceId)) {
      throw new PeerError('PEER_NOT_PAIRED', 'only a paired local device ID may register a peer record');
    }
    const version = validateVersion(registerOptions.version ?? 1);
    const dshVersion = validateDshVersion(registerOptions.dshVersion);
    let displayName = registerOptions.displayName;
    if (displayName === undefined) displayName = null;
    if (displayName !== null) {
      if (typeof displayName !== 'string' || displayName.length === 0 || displayName.length > 200) {
        throw new PeerError('INVALID_OPTION', 'displayName must be a non-empty string of at most 200 characters');
      }
    }
    await store.ensureNamespace();

    const record = signedRecord({
      format: PEER_FORMAT,
      vaultId,
      deviceId,
      version,
      dshVersion,
      updatedAt: now().toISOString(),
      displayName,
    }, key);

    let existing = null;
    existing = await store.readPeer(deviceId);
    if (existing !== null) {
      let parsed;
      try {
        parsed = JSON.parse(existing.bytes.toString('utf8'));
      } catch {
        throw new PeerError('PEER_RECORD_UNTRUSTED', 'existing peer record is not valid JSON');
      }
      const verified = verifyRecordForPath(parsed, deviceId, vaultId, key);
      if (!verified.ok) {
        throw new PeerError('PEER_RECORD_UNTRUSTED', 'existing peer record is not authenticated by this vault', {
          reason: verified.reason,
        });
      }
    }

    const bytes = Buffer.from(JSON.stringify(record), 'utf8');
    const conditions = existing === null || existing === undefined
      ? { ifNoneMatch: '*' }
      : { ifMatch: existing.revisionToken ?? existing.etag };
    const result = await store.putPeer(deviceId, bytes, conditions);
    if (result.status === 'applied') {
      return {
        status: 'applied',
        record,
        etag: result.etag,
        ...(result.revisionToken ? { revisionToken: result.revisionToken } : {}),
        ...(result.retryStatus !== undefined ? { retryStatus: result.retryStatus } : {}),
        ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
        ...(result.lockCleanup !== undefined ? { lockCleanup: result.lockCleanup } : {}),
      };
    }
    if (result.status === 'conflict') {
      return {
        status: 'conflict',
        record,
        etag: result.etag,
        ...(result.revisionToken ? { revisionToken: result.revisionToken } : {}),
        ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
        ...(result.lockCleanup !== undefined ? { lockCleanup: result.lockCleanup } : {}),
      };
    }
    return {
      status: 'unknown',
      record,
      reason: result.reason,
      ...(result.retryStatus !== undefined ? { retryStatus: result.retryStatus } : {}),
      ...(result.lockRelease !== undefined ? { lockRelease: result.lockRelease } : {}),
      ...(result.lockCleanup !== undefined ? { lockCleanup: result.lockCleanup } : {}),
    };
  }

  async function list() {
    const ids = await store.listPeerIds();
    const records = [];
    const rejected = [];
    for (const deviceId of ids) {
      const raw = await store.readPeer(deviceId);
      if (raw === null) {
        rejected.push({ deviceId, reason: 'missing' });
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw.bytes.toString('utf8'));
      } catch {
        rejected.push({ deviceId, reason: 'invalid-record' });
        continue;
      }
      const verified = verifyRecordForPath(parsed, deviceId, vaultId, key);
      if (!verified.ok) {
        rejected.push({ deviceId, reason: verified.reason });
        continue;
      }
      records.push({
        record: parsed,
        etag: raw.etag,
        ...(raw.revisionToken ? { revisionToken: raw.revisionToken } : {}),
        trusted: paired.has(deviceId),
      });
    }
    records.sort((left, right) => left.record.deviceId.localeCompare(right.record.deviceId));
    rejected.sort((left, right) => left.deviceId.localeCompare(right.deviceId));
    return { records, rejected };
  }

  async function getVersionFloor() {
    const listed = await list();
    let floor = 0;
    for (const entry of listed.records) {
      if (entry.trusted && entry.record.version > floor) floor = entry.record.version;
    }
    return floor;
  }

  async function getDshVersions() {
    const listed = await list();
    return listed.records
      .filter((entry) => entry.trusted)
      .map((entry) => ({ deviceId: entry.record.deviceId, dshVersion: entry.record.dshVersion }))
      .sort((left, right) => left.deviceId.localeCompare(right.deviceId));
  }

  return {
    vaultId,
    register,
    list,
    getVersionFloor,
    getDshVersions,
  };
}
