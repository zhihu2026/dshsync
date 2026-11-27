import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';

const MAGIC = Buffer.from('DSHSEAL1', 'ascii');
const VERSION = 1;
const KDF_PBKDF2_SHA256 = 1;
const CIPHER_AES_256_GCM = 1;
const ITERATIONS = 600000;
const MIN_ITERATIONS = 600000;
const MAX_ITERATIONS = 2000000;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const PLAINTEXT_LENGTH_BYTES = 8;
const HEADER_BYTES = 8 + 1 + 1 + 4 + 1 + SALT_BYTES + 1 + 1 + IV_BYTES + PLAINTEXT_LENGTH_BYTES;
const MAX_PASSPHRASE_BYTES = 1024;

export const SEAL_LIMITS = Object.freeze({
  maxPlaintextBytes: 512 * 1024 * 1024,
  maxEnvelopeBytes: 512 * 1024 * 1024 + HEADER_BYTES + TAG_BYTES,
});

export const SEAL_PARAMETERS = Object.freeze({
  version: VERSION,
  kdf: 'PBKDF2-SHA256',
  iterations: ITERATIONS,
  saltBytes: SALT_BYTES,
  cipher: 'AES-256-GCM',
  keyBytes: KEY_BYTES,
  ivBytes: IV_BYTES,
  tagBytes: TAG_BYTES,
  headerBytes: HEADER_BYTES,
});

export class SealError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SealError';
    this.code = code;
    Object.assign(this, details);
  }
}

function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new SealError('BAD_PASSPHRASE', 'passphrase must be a non-empty string');
  }
  if (Buffer.byteLength(passphrase, 'utf8') > MAX_PASSPHRASE_BYTES) {
    throw new SealError('BAD_PASSPHRASE', `passphrase must not exceed ${MAX_PASSPHRASE_BYTES} bytes`);
  }
}

function validateLimit(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SealError('INVALID_OPTION', `${name} must be a non-negative integer`);
  }
  return value;
}

function deriveKey(passphrase, salt, iterations) {
  return pbkdf2Sync(passphrase, salt, iterations, KEY_BYTES, 'sha256');
}

export function seal(payload, passphrase, options = {}) {
  validatePassphrase(passphrase);
  if (!Buffer.isBuffer(payload) && !(payload instanceof Uint8Array)) {
    throw new SealError('INVALID_PAYLOAD', 'payload must be a Buffer or Uint8Array');
  }
  const body = Buffer.from(payload);
  const maxPlaintextBytes = validateLimit(options.maxPlaintextBytes, SEAL_LIMITS.maxPlaintextBytes, 'maxPlaintextBytes');
  const maxEnvelopeBytes = validateLimit(options.maxEnvelopeBytes, SEAL_LIMITS.maxEnvelopeBytes, 'maxEnvelopeBytes');
  if (body.length > maxPlaintextBytes) {
    throw new SealError('PAYLOAD_TOO_LARGE', `payload exceeds ${maxPlaintextBytes} bytes`);
  }
  if (HEADER_BYTES + body.length + TAG_BYTES > maxEnvelopeBytes) {
    throw new SealError('PAYLOAD_TOO_LARGE', `sealed envelope would exceed ${maxEnvelopeBytes} bytes`);
  }
  if (body.length > Number.MAX_SAFE_INTEGER) {
    throw new SealError('PAYLOAD_TOO_LARGE', 'payload length is not representable');
  }

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  let offset = 0;
  MAGIC.copy(header, offset);
  offset += MAGIC.length;
  header.writeUInt8(VERSION, offset);
  offset += 1;
  header.writeUInt8(KDF_PBKDF2_SHA256, offset);
  offset += 1;
  header.writeUInt32BE(ITERATIONS, offset);
  offset += 4;
  header.writeUInt8(SALT_BYTES, offset);
  offset += 1;
  salt.copy(header, offset);
  offset += SALT_BYTES;
  header.writeUInt8(CIPHER_AES_256_GCM, offset);
  offset += 1;
  header.writeUInt8(IV_BYTES, offset);
  offset += 1;
  iv.copy(header, offset);
  offset += IV_BYTES;
  header.writeBigUInt64BE(BigInt(body.length), offset);

  const key = deriveKey(passphrase, salt, ITERATIONS);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(header);
    const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = Buffer.concat([header, ciphertext, tag]);
    if (envelope.length > SEAL_LIMITS.maxEnvelopeBytes) {
      throw new SealError('PAYLOAD_TOO_LARGE', 'sealed envelope exceeds the supported size');
    }
    return envelope;
  } finally {
    key.fill(0);
  }
}

function decodeHeader(envelope, maxEnvelopeBytes = SEAL_LIMITS.maxEnvelopeBytes) {
  if (envelope.byteLength > maxEnvelopeBytes) {
    throw new SealError('PAYLOAD_TOO_LARGE', `sealed envelope exceeds ${maxEnvelopeBytes} bytes`);
  }
  const buffer = Buffer.from(envelope);
  if (buffer.length < HEADER_BYTES + TAG_BYTES) {
    throw new SealError('BAD_ENVELOPE', 'sealed envelope is too short', { envelopeBytes: buffer.length });
  }
  if (buffer.subarray(0, MAGIC.length).compare(MAGIC) !== 0) {
    throw new SealError('BAD_ENVELOPE', 'sealed envelope magic is invalid');
  }
  let offset = MAGIC.length;
  const version = buffer.readUInt8(offset);
  offset += 1;
  if (version !== VERSION) {
    throw new SealError('UNSUPPORTED_VERSION', `sealed envelope version ${version} is not supported`, { version });
  }
  const kdfId = buffer.readUInt8(offset);
  offset += 1;
  if (kdfId !== KDF_PBKDF2_SHA256) {
    throw new SealError('UNSUPPORTED_KDF', `sealed envelope KDF ${kdfId} is not supported`);
  }
  const iterations = buffer.readUInt32BE(offset);
  offset += 4;
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new SealError('UNSUPPORTED_KDF', `sealed envelope PBKDF2 iteration count ${iterations} is outside policy`);
  }
  const saltLength = buffer.readUInt8(offset);
  offset += 1;
  if (saltLength !== SALT_BYTES) {
    throw new SealError('BAD_ENVELOPE', `sealed envelope salt length ${saltLength} is invalid`);
  }
  const salt = Buffer.from(buffer.subarray(offset, offset + SALT_BYTES));
  offset += SALT_BYTES;
  const cipherId = buffer.readUInt8(offset);
  offset += 1;
  if (cipherId !== CIPHER_AES_256_GCM) {
    throw new SealError('UNSUPPORTED_CIPHER', `sealed envelope cipher ${cipherId} is not supported`);
  }
  const ivLength = buffer.readUInt8(offset);
  offset += 1;
  if (ivLength !== IV_BYTES) {
    throw new SealError('BAD_ENVELOPE', `sealed envelope IV length ${ivLength} is invalid`);
  }
  const iv = Buffer.from(buffer.subarray(offset, offset + IV_BYTES));
  offset += IV_BYTES;
  const plaintextLengthBig = buffer.readBigUInt64BE(offset);
  if (plaintextLengthBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SealError('BAD_ENVELOPE', 'sealed envelope plaintext length is not representable');
  }
  const plaintextLength = Number(plaintextLengthBig);
  offset += PLAINTEXT_LENGTH_BYTES;
  const ciphertextLength = buffer.length - offset - TAG_BYTES;
  if (ciphertextLength < 0) {
    throw new SealError('BAD_ENVELOPE', 'sealed envelope is missing its authentication tag');
  }

  return {
    buffer,
    header: buffer.subarray(0, offset),
    version,
    kdf: 'PBKDF2-SHA256',
    iterations,
    salt,
    cipher: 'AES-256-GCM',
    iv,
    plaintextLength,
    headerLength: offset,
    ciphertextLength,
  };
}

export function inspectSealHeader(envelope) {
  if (!Buffer.isBuffer(envelope) && !(envelope instanceof Uint8Array)) {
    throw new SealError('BAD_ENVELOPE', 'sealed envelope must be a Buffer or Uint8Array');
  }
  const decoded = decodeHeader(envelope);
  return {
    version: decoded.version,
    kdf: decoded.kdf,
    iterations: decoded.iterations,
    salt: decoded.salt,
    cipher: decoded.cipher,
    iv: decoded.iv,
    plaintextLength: decoded.plaintextLength,
    headerLength: decoded.headerLength,
    ciphertextLength: decoded.ciphertextLength,
    envelopeBytes: decoded.buffer.length,
  };
}

export function unseal(envelope, passphrase, options = {}) {
  validatePassphrase(passphrase);
  if (!Buffer.isBuffer(envelope) && !(envelope instanceof Uint8Array)) {
    throw new SealError('BAD_ENVELOPE', 'sealed envelope must be a Buffer or Uint8Array');
  }
  const maxPlaintextBytes = validateLimit(options.maxPlaintextBytes, SEAL_LIMITS.maxPlaintextBytes, 'maxPlaintextBytes');
  const maxEnvelopeBytes = validateLimit(options.maxEnvelopeBytes, SEAL_LIMITS.maxEnvelopeBytes, 'maxEnvelopeBytes');
  const decoded = decodeHeader(envelope, maxEnvelopeBytes);
  if (decoded.ciphertextLength !== decoded.plaintextLength) {
    throw new SealError('BAD_ENVELOPE', 'sealed envelope ciphertext length does not match its declared plaintext length', {
      envelopeBytes: decoded.buffer.length,
    });
  }
  if (decoded.plaintextLength > maxPlaintextBytes) {
    throw new SealError('PAYLOAD_TOO_LARGE', `sealed payload exceeds ${maxPlaintextBytes} bytes`);
  }

  const buffer = decoded.buffer;
  const ciphertext = buffer.subarray(decoded.headerLength, buffer.length - TAG_BYTES);
  const tag = buffer.subarray(buffer.length - TAG_BYTES);
  const key = deriveKey(passphrase, decoded.salt, decoded.iterations);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, decoded.iv);
    decipher.setAAD(decoded.header);
    decipher.setAuthTag(tag);
    let plaintext;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new SealError('AUTH_FAILED', 'sealed envelope authentication failed', {
        envelopeBytes: buffer.length,
      });
    }
    if (plaintext.length !== decoded.plaintextLength) {
      throw new SealError('AUTH_FAILED', 'sealed envelope plaintext length does not match its header', {
        envelopeBytes: buffer.length,
      });
    }
    return plaintext;
  } finally {
    key.fill(0);
  }
}
