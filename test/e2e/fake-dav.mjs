import { createHash, randomBytes, pbkdf2Sync, createCipheriv } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A deterministic in-memory DAV server used only by acceptance unit tests. */
export function createFakeDav({ base = 'http://dav.test' } = {}) {
  const files = new Map()
  const collections = new Set()
  const calls = []
  const decode = path => decodeURI(path).split('/').map(segment => {
    try { return decodeURIComponent(segment) } catch { return segment }
  }).join('/')
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url)
    const path = decode(parsed.pathname)
    calls.push({ method: options.method, path: parsed.pathname, decoded: path })
    const exists = files.has(path) || collections.has(path)
      || [...files.keys()].some(key => key.startsWith(path + '/'))
    if (options.method === 'MKCOL') {
      if (exists) return new Response(null, { status: 405 })
      collections.add(path)
      return new Response(null, { status: 201 })
    }
    if (options.method === 'PUT') {
      const body = Buffer.from(options.body ?? Buffer.alloc(0))
      const ifNoneMatch = options.headers?.['if-none-match']
      if (ifNoneMatch === '*' && exists) return new Response(null, { status: 412 })
      files.set(path, body)
      const parent = path.slice(0, path.lastIndexOf('/'))
      if (parent.length > 0) collections.add(parent)
      return new Response(null, { status: exists ? 204 : 201 })
    }
    if (options.method === 'GET') {
      if (!exists) return new Response(null, { status: 404 })
      return new Response(files.get(path), { status: 200 })
    }
    if (options.method === 'DELETE') {
      for (const key of [...files.keys()]) if (key === path || key.startsWith(path + '/')) files.delete(key)
      for (const key of [...collections]) if (key === path || key.startsWith(path + '/')) collections.delete(key)
      return new Response(null, { status: 204 })
    }
    if (options.method === 'PROPFIND') return new Response(null, { status: exists ? 207 : 404 })
    return new Response(null, { status: 405 })
  }
  return { base, files, calls, fetch: fetchImpl }
}

/** Build a DSHSEAL1 envelope exactly as the documented format describes. */
export function sealEnvelope(plaintext, passphrase, { iterations = 600000, salt = randomBytes(16) } = {}) {
  const header = Buffer.alloc(53)
  header.write('DSHSEAL1', 0, 'ascii')
  header.writeUInt8(1, 8)
  header.writeUInt8(1, 9)
  header.writeUInt32BE(iterations, 10)
  header.writeUInt8(16, 14)
  salt.copy(header, 15)
  header.writeUInt8(1, 31)
  header.writeUInt8(12, 32)
  const iv = randomBytes(12)
  iv.copy(header, 33)
  header.writeBigUInt64BE(BigInt(plaintext.length), 45)
  const key = pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256')
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(header)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  key.fill(0)
  return Buffer.concat([header, body, tag])
}

/** Build a real zip archive so independent archive inspection can run. */
export function zipArchive(entries) {
  const directory = mkdtempSync(join(tmpdir(), 'fake-dav-zip-'))
  try {
    for (const [name, content] of Object.entries(entries)) {
      const target = join(directory, name)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, content)
    }
    execFileSync('zip', ['-q', '-r', '-X', join(directory, 'archive.zip'), '.'], { cwd: directory })
    return readFileSync(join(directory, 'archive.zip'))
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

export function digestBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}
