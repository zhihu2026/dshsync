// Small, dependency-free filesystem helpers used by the Desktop transaction.
import { createHash, randomUUID } from 'node:crypto'
import { access, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile, open, readdir } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const PROFILE_FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml']
export const TRANSACTION_DIR = '.dshsync'

export function newTransactionId() {
  return `tx-${randomUUID()}`
}

export function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

export async function optionalText(path) {
  try { return await readFile(path, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

export async function optionalLstat(path) {
  try { return await lstat(path) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
    throw error
  }
}

export async function ensurePrivateDirectory(path, mode = 0o700) {
  await mkdir(path, { recursive: true, mode })
  return path
}

/** Write a file through a private sibling temp file, fsync and rename. */
export async function writeFileAtomic(path, text, options = {}) {
  const mode = options.mode ?? 0o600
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(path), `.${requireBasename(path)}.tmp-${String(process.pid)}-${randomUUID()}`)
  const handle = await open(temporary, 'wx', mode)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await chmod(temporary, mode)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  return path
}

function requireBasename(path) {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || 'file'
}

export async function writeFileAtomicBytes(path, bytes, options = {}) {
  const mode = options.mode ?? 0o600
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(path), `.${requireBasename(path)}.tmp-${String(process.pid)}-${randomUUID()}`)
  const handle = await open(temporary, 'wx', mode)
  try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
  try { await chmod(temporary, mode); await rename(temporary, path) } catch (error) { await rm(temporary, { force: true }); throw error }
  return path
}

export async function removeFile(path) {
  await rm(path, { force: true })
}

/**
 * The staging root is a dedicated parent for the throwaway profile copies.
 * A caller may hand over a path whose own directory does not exist yet, so
 * the root is created privately before the first copy. An existing root
 * keeps its own mode and owner.
 */
export async function ensureStageRoot(stageRoot) {
  await ensurePrivateDirectory(stageRoot, 0o700)
  return stageRoot
}

/**
 * Prepare one throwaway staging directory.
 *
 * Preparing the root and allocating the child belong to the same boundary:
 * a root that cannot hold a child fails here, before any staging work
 * starts. The caller owns the returned directory and removes it with
 * `removeStageDirectory`.
 */
export async function prepareStageDirectory(stageRoot, prefix = 'dshsync-stage-') {
  await ensureStageRoot(stageRoot)
  return await mkdtemp(join(stageRoot, prefix))
}

/** Remove a prepared staging directory; the root itself stays in place. */
export async function removeStageDirectory(directory) {
  await rm(directory, { recursive: true, force: true }).catch(() => undefined)
}

export async function withStageDirectory(stageRoot, operation, prefix = 'dshsync-stage-') {
  const directory = await prepareStageDirectory(stageRoot, prefix)
  try {
    return await operation(directory)
  } finally {
    await removeStageDirectory(directory)
  }
}

export async function isExecutable(path) {
  try { await access(path, fsConstants.X_OK); return true } catch { return false }
}

export async function isRegularFile(path) {
  const info = await optionalLstat(path)
  return info !== undefined && info.isFile()
}

export async function within(root, target) {
  const normalizedRoot = resolve(root)
  const normalizedTarget = resolve(target)
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`)
}

export async function listFiles(root) {
  const names = []
  const walk = async (directory, prefix) => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) await walk(join(directory, entry.name), rel)
      else names.push(rel)
    }
  }
  await walk(root, '')
  return names
}

export function canonicalJson(value) {
  return JSON.stringify(value)
}

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
