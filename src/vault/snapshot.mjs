import { createZip, readZip } from './zip.mjs';
import { seal, unseal } from './seal.mjs';

export class SnapshotError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SnapshotError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function packSnapshot(entries, passphrase, options = {}) {
  const zipBytes = createZip(entries, options.zipOptions);
  return seal(zipBytes, passphrase, options.sealOptions);
}

export function unpackSnapshot(envelope, passphrase, options = {}) {
  const zipBytes = unseal(envelope, passphrase, options.sealOptions);
  return readZip(zipBytes, options.zipOptions);
}

export async function publishSnapshot(store, options = {}) {
  if (!store || typeof store.publish !== 'function') {
    throw new SnapshotError('INVALID_OPTION', 'a vault store with publish is required');
  }
  const envelope = packSnapshot(options.entries, options.passphrase, {
    zipOptions: options.zipOptions,
    sealOptions: options.sealOptions,
  });
  return store.publish({
    sealedBytes: envelope,
    deviceId: options.deviceId,
    expectedEtag: options.expectedEtag,
  });
}

export async function readSnapshot(store, options = {}) {
  if (!store || typeof store.readRevision !== 'function') {
    throw new SnapshotError('INVALID_OPTION', 'a vault store with readRevision is required');
  }
  const revision = await store.readRevision(options.revisionId);
  const entries = unpackSnapshot(revision.bytes, options.passphrase, {
    zipOptions: options.zipOptions,
    sealOptions: options.sealOptions,
  });
  return {
    entries,
    revisionId: revision.id,
    etag: revision.etag,
    envelopeBytes: revision.bytes.length,
  };
}
