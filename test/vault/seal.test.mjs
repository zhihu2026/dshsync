import test from 'node:test';
import assert from 'node:assert/strict';
import { seal, unseal, inspectSealHeader, SealError } from '../../src/vault/seal.mjs';

const PASSPHRASE = 'correct horse battery staple';

const OFFSETS = Object.freeze({
  magic: 0,
  version: 8,
  kdf: 9,
  iterations: 10,
  saltLength: 14,
  salt: 15,
  cipher: 31,
  ivLength: 32,
  iv: 33,
  plaintextLength: 45,
  ciphertext: 53,
});

function assertSealError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SealError, `expected SealError, got ${error?.constructor?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    return true;
  });
}

function tampered(envelope, offset, value) {
  const copy = Buffer.from(envelope);
  copy[offset] = value;
  return copy;
}

function tamperedU32(envelope, offset, value) {
  const copy = Buffer.from(envelope);
  copy.writeUInt32BE(value, offset);
  return copy;
}

test('seals with PBKDF2-SHA256 600000 and AES-256-GCM and roundtrips the payload', () => {
  const payload = Buffer.from('{"plugins":[{"name":"alpha"}]}');
  const envelope = seal(payload, PASSPHRASE);

  assert.equal(envelope.subarray(0, 8).toString('ascii'), 'DSHSEAL1');
  const header = inspectSealHeader(envelope);
  assert.equal(header.version, 1);
  assert.equal(header.kdf, 'PBKDF2-SHA256');
  assert.equal(header.iterations, 600000);
  assert.equal(header.salt.length, 16);
  assert.equal(header.cipher, 'AES-256-GCM');
  assert.equal(header.iv.length, 12);
  assert.equal(header.plaintextLength, payload.length);
  assert.equal(header.headerLength, 53);
  assert.equal(header.ciphertextLength, payload.length);
  assert.equal(envelope.length, 53 + payload.length + 16);

  assert.deepEqual(unseal(envelope, PASSPHRASE), payload);
  assert.deepEqual(unseal(envelope, PASSPHRASE), payload, 'unseal must not mutate the envelope');
});

test('uses a fresh salt and IV for every seal', () => {
  const payload = Buffer.from('same bytes');
  const first = seal(payload, PASSPHRASE);
  const second = seal(payload, PASSPHRASE);
  const firstHeader = inspectSealHeader(first);
  const secondHeader = inspectSealHeader(second);

  assert.notDeepEqual(firstHeader.salt, secondHeader.salt);
  assert.notDeepEqual(firstHeader.iv, secondHeader.iv);
  assert.notDeepEqual(first, second);
  assert.deepEqual(unseal(second, PASSPHRASE), payload);
});

test('roundtrips an empty payload', () => {
  const envelope = seal(Buffer.alloc(0), PASSPHRASE);
  assert.equal(inspectSealHeader(envelope).plaintextLength, 0);
  assert.equal(envelope.length, 53 + 16);
  assert.deepEqual(unseal(envelope, PASSPHRASE), Buffer.alloc(0));
});

test('rejects a wrong passphrase without exposing the payload', () => {
  const payload = Buffer.from('private marker 7f81c2');
  const envelope = seal(payload, PASSPHRASE);

  assert.throws(() => unseal(envelope, 'wrong horse battery staple'), (error) => {
    assert.ok(error instanceof SealError);
    assert.equal(error.code, 'AUTH_FAILED');
    assert.ok(!error.message.includes('private marker'));
    assert.ok(!error.message.includes(PASSPHRASE));
    assert.equal(error.envelopeBytes, envelope.length);
    return true;
  });
});

test('rejects tampering with header, ciphertext and authentication tag', () => {
  const envelope = seal(Buffer.from('tamper target'), PASSPHRASE);

  assertSealError(() => unseal(tampered(envelope, OFFSETS.magic, 0x00), PASSPHRASE), 'BAD_ENVELOPE');
  assertSealError(() => unseal(tampered(envelope, OFFSETS.version, 2), PASSPHRASE), 'UNSUPPORTED_VERSION');
  assertSealError(() => unseal(tampered(envelope, OFFSETS.kdf, 2), PASSPHRASE), 'UNSUPPORTED_KDF');
  assertSealError(() => unseal(tampered(envelope, OFFSETS.cipher, 2), PASSPHRASE), 'UNSUPPORTED_CIPHER');
  assertSealError(() => unseal(tamperedU32(envelope, OFFSETS.iterations, 1), PASSPHRASE), 'UNSUPPORTED_KDF');
  assertSealError(() => unseal(tampered(envelope, OFFSETS.iv, envelope[OFFSETS.iv] ^ 0xff), PASSPHRASE), 'AUTH_FAILED');
  assertSealError(() => unseal(tampered(envelope, OFFSETS.salt, envelope[OFFSETS.salt] ^ 0xff), PASSPHRASE), 'AUTH_FAILED');
  assertSealError(() => unseal(tampered(envelope, OFFSETS.plaintextLength + 7, 0x7f), PASSPHRASE), 'BAD_ENVELOPE');
  assertSealError(() => unseal(tampered(envelope, OFFSETS.ciphertext, envelope[OFFSETS.ciphertext] ^ 0xff), PASSPHRASE), 'AUTH_FAILED');
  assertSealError(() => unseal(tampered(envelope, envelope.length - 1, envelope[envelope.length - 1] ^ 0xff), PASSPHRASE), 'AUTH_FAILED');
});

test('rejects malformed, truncated and unsupported envelopes before decryption', () => {
  const envelope = seal(Buffer.from('payload'), PASSPHRASE);

  assertSealError(() => inspectSealHeader(Buffer.alloc(0)), 'BAD_ENVELOPE');
  assertSealError(() => inspectSealHeader(Buffer.from('not a seal envelope')), 'BAD_ENVELOPE');
  assertSealError(() => inspectSealHeader(envelope.subarray(0, 40)), 'BAD_ENVELOPE');
  assertSealError(() => unseal(envelope.subarray(0, 40), PASSPHRASE), 'BAD_ENVELOPE');
  assertSealError(() => unseal(envelope.subarray(0, envelope.length - 1), PASSPHRASE), 'BAD_ENVELOPE');
});

test('rejects invalid passphrases', () => {
  const payload = Buffer.from('payload');
  for (const passphrase of ['', null, undefined, 42, 'x'.repeat(1025)]) {
    assertSealError(() => seal(payload, passphrase), 'BAD_PASSPHRASE');
  }
  const envelope = seal(payload, PASSPHRASE);
  assertSealError(() => unseal(envelope, ''), 'BAD_PASSPHRASE');
  assertSealError(() => unseal(envelope, null), 'BAD_PASSPHRASE');
});

test('enforces plaintext bounds on seal and open', () => {
  const payload = Buffer.alloc(64, 0x61);
  assertSealError(() => seal(payload, PASSPHRASE, { maxPlaintextBytes: 63 }), 'PAYLOAD_TOO_LARGE');

  const envelope = seal(payload, PASSPHRASE);
  assertSealError(() => unseal(envelope, PASSPHRASE, { maxPlaintextBytes: 63 }), 'PAYLOAD_TOO_LARGE');
});

test('inspectSealHeader reports parameters without a passphrase', () => {
  const envelope = seal(Buffer.from('abc'), PASSPHRASE);
  const header = inspectSealHeader(envelope);
  assert.equal(header.plaintextLength, 3);
  assert.equal(header.envelopeBytes, envelope.length);
  assert.ok(Buffer.isBuffer(header.salt));
  assert.ok(Buffer.isBuffer(header.iv));
});
