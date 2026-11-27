import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'

const MAGIC = 'DSHSEAL1'
const HEADER_BYTES = 51
const TAG_BYTES = 16
const MIN_ITERATIONS = 600000
const MAX_ITERATIONS = 2000000

/**
 * Decrypt a DSHSEAL1 envelope with an implementation independent of the product's
 * seal module, so archive inspection cannot inherit a product bug.
 */
export function unsealEnvelope(envelope, passphrase) {
  if (!Buffer.isBuffer(envelope)) throw new Error('envelope must be a Buffer')
  if (envelope.length < HEADER_BYTES + TAG_BYTES) throw new Error('sealed envelope is truncated')
  if (envelope.subarray(0, 8).toString('ascii') !== MAGIC) throw new Error('sealed envelope magic is not DSHSEAL1')
  let offset = 8
  const version = envelope.readUInt8(offset); offset += 1
  const kdf = envelope.readUInt8(offset); offset += 1
  const iterations = envelope.readUInt32BE(offset); offset += 4
  const saltBytes = envelope.readUInt8(offset); offset += 1
  if (version !== 1 || kdf !== 1 || saltBytes !== 16) throw new Error('sealed envelope header is unsupported')
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) throw new Error('sealed envelope KDF work factor is out of range')
  const salt = envelope.subarray(offset, offset + saltBytes); offset += saltBytes
  const cipher = envelope.readUInt8(offset); offset += 1
  const ivBytes = envelope.readUInt8(offset); offset += 1
  if (cipher !== 1 || ivBytes !== 12) throw new Error('sealed envelope cipher is unsupported')
  const iv = envelope.subarray(offset, offset + ivBytes); offset += ivBytes
  const plaintextBytes = Number(envelope.readBigUInt64BE(offset)); offset += 8
  const header = envelope.subarray(0, offset)
  const sealed = envelope.subarray(offset, envelope.length - TAG_BYTES)
  if (sealed.length !== plaintextBytes) throw new Error('sealed envelope length does not match its header')
  const key = pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256')
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(header)
    decipher.setAuthTag(envelope.subarray(envelope.length - TAG_BYTES))
    const plaintext = Buffer.concat([decipher.update(sealed), decipher.final()])
    return { plaintext, header: { version, iterations, saltBytes, ivBytes, plaintextBytes } }
  } catch (error) {
    throw new Error(`sealed envelope authentication failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    key.fill(0)
  }
}

function runUnzip(args) {
  return execFileSync('unzip', args, { encoding: 'utf8' })
}

/**
 * Extract ZIP entries with the system unzip (never the product's zip code), rejecting
 * traversal entries before anything is written outside the scratch directory.
 */
export function listZipEntries(bytes) {
  if (!Buffer.isBuffer(bytes)) throw new Error('zip payload must be a Buffer')
  if (bytes.length === 0) throw new Error('zip payload is empty')
  if (bytes.length >= 22 && bytes.readUInt32LE(bytes.length - 22) === 0x06054b50
    && bytes.readUInt16LE(bytes.length - 12) === 0 && bytes.readUInt16LE(bytes.length - 10) === 0) {
    return []
  }
  const directory = mkdtempSync(join(tmpdir(), 'dshsync-acc-zip-'))
  try {
    const archive = join(directory, 'payload.zip')
    writeFileSync(archive, bytes, { mode: 0o600 })
    const names = runUnzip(['-Z1', archive]).split('\n').filter(Boolean)
    for (const name of names) {
      if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`zip entry escapes the archive: ${name}`)
    }
    if (names.length === 0) return []
    runUnzip(['-o', '-q', archive, '-d', join(directory, 'out')])
    const entries = []
    const walk = directory_ => {
      for (const name of readdirSync(directory_, { withFileTypes: true })) {
        const absolute = join(directory_, name.name)
        if (name.isDirectory()) walk(absolute)
        else if (name.isFile()) entries.push({
          name: relative(join(directory, 'out'), absolute).split(sep).join('/'),
          bytes: readFileSync(absolute),
          mode: statSync(absolute).mode & 0o777,
        })
      }
    }
    walk(join(directory, 'out'))
    return entries
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Fail when any marker appears in any entry, naming only the entry, never the value. */
export function assertNoSensitiveMarkers(entries, markers) {
  const leaked = []
  for (const entry of entries) {
    for (const marker of markers) {
      if (entry.bytes.includes(marker)) leaked.push({ name: entry.name })
    }
  }
  if (leaked.length > 0) {
    throw new Error(`snapshot leaked marker in ${leaked.map(item => item.name).join(', ')}`)
  }
  return true
}

/** Search every entry for a byte string and report only entry names. */
export function findMarkers(entries, markers) {
  const hits = []
  for (const entry of entries) {
    for (const marker of markers) {
      if (entry.bytes.includes(marker)) hits.push({ name: entry.name, marker: `sha256:${entry.bytes.length}` })
    }
  }
  return hits
}
