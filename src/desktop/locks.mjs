// Coordination with rc.5's distinct lock protocols. The transaction never treats
// a boot lock, a package write lock and an HMR reconcile as one mutex.
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_LOCK_WAIT_MS, LOCK_RETRY_INITIAL_MS, LOCK_RETRY_MAX_MS } from './constants.mjs'
import { optionalLstat } from './util.mjs'

function lockOwner(text) {
  const pid = Number.parseInt(String(text).trim(), 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

async function alive(pid, isProcessAlive) {
  try { return Boolean(await isProcessAlive(pid)) } catch { return true }
}

/** The Desktop boot lock is create-once and fatal to boot while a live owner exists. */
export async function inspectDesktopBootLock(profileDir, { isProcessAlive }) {
  const path = join(profileDir, 'lock')
  const info = await optionalLstat(path)
  if (info === undefined) return { state: 'absent' }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { state: 'busy', code: 'target-busy', message: 'the Desktop profile lock is not a regular file' }
  }
  const owner = lockOwner(await readFile(path, 'utf8'))
  if (owner === undefined) return { state: 'busy', code: 'target-busy', message: 'the Desktop profile lock has no readable owner' }
  if (await alive(owner, isProcessAlive)) {
    return { state: 'busy', code: 'target-busy', message: `DeepSeek Harness is using this profile (pid ${owner}); quit it fully first`, pid: owner }
  }
  return { state: 'stale', pid: owner }
}

/** Remove a boot lock whose owner is gone. Only called while holding the profile write lock. */
export async function clearStaleDesktopLock(profileDir) {
  await rm(join(profileDir, 'lock'), { force: true })
}

/** A recorded pnpm run whose process ended can still own a live child tree. */
export async function inspectRunRecord(profileDir, { isProcessAlive, isProcessGroupAlive }) {
  const path = join(profileDir, '.plugin-manager', 'run.json')
  const info = await optionalLstat(path)
  if (info === undefined) return { state: 'absent' }
  let parsed
  try { parsed = JSON.parse(await readFile(path, 'utf8')) } catch {
    return {
      state: 'busy', code: 'operation-record-invalid',
      message: `${path} does not name a package run; delete it once no earlier package operation is still running`,
    }
  }
  const pid = parsed?.pid
  const grouped = parsed?.grouped
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof grouped !== 'boolean') {
    return { state: 'busy', code: 'operation-record-invalid', message: `${path} does not name a package run` }
  }
  if (await alive(pid, isProcessAlive)) {
    return { state: 'busy', code: 'operation-active', message: `package run ${pid} started by an earlier operation is still active`, pid, grouped }
  }
  if (grouped === true && typeof isProcessGroupAlive === 'function' && await isProcessGroupAlive(pid)) {
    return { state: 'busy', code: 'operation-active', message: `package run group ${pid} started by an earlier operation is still active`, pid, grouped }
  }
  return { state: 'stale', pid }
}

/** All target-side preconditions that make a profile write unsafe. */
export async function inspectTarget(profileDir, { isProcessAlive, isProcessGroupAlive, scanProcesses, hostPaths = [profileDir] }) {
  const boot = await inspectDesktopBootLock(profileDir, { isProcessAlive })
  if (boot.state === 'busy') return { ok: false, code: boot.code, message: boot.message, pid: boot.pid }
  const run = await inspectRunRecord(profileDir, { isProcessAlive, isProcessGroupAlive })
  if (run.state === 'busy') return { ok: false, code: run.code, message: run.message, pid: run.pid, grouped: run.grouped }
  // The boot lock is only held while the profile is prepared; a running Host
  // normally has no lock file. A matching Host process keeps offline writes out.
  if (typeof scanProcesses === 'function') {
    const processes = await scanProcesses()
    const host = (processes ?? []).find((entry) => typeof entry === 'object' && typeof entry.command === 'string'
      && hostPaths.some((path) => typeof path === 'string' && path.length > 0 && entry.command.includes(path)))
    if (host !== undefined) {
      return { ok: false, code: 'target-busy', message: `a DeepSeek Harness Host process is still running (pid ${String(host.pid)})`, pid: host.pid }
    }
  }
  return { ok: true, staleBootLock: boot.state === 'stale', staleRunRecord: run.state === 'stale' }
}

export class ProfileLockTimeoutError extends Error {
  constructor(path) {
    super(`desktop transaction: timed out waiting for the profile write lock at ${path}`)
    this.code = 'lock-timeout'
  }
}

/** `package.json.lock`, wx 0600 with a PID, takeover only after the owner is gone. */
export async function withProfileLock(profileDir, { isProcessAlive, waitMs = DEFAULT_LOCK_WAIT_MS, sleep }, operation) {
  const lockPath = join(profileDir, 'package.json.lock')
  const deadline = Date.now() + waitMs
  let delayMs = LOCK_RETRY_INITIAL_MS
  let holdsLock = false
  while (!holdsLock) {
    try {
      await writeFile(lockPath, `${String(process.pid)}\n`, { mode: 0o600, flag: 'wx' })
      holdsLock = true
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let owner
      try { owner = lockOwner(await readFile(lockPath, 'utf8')) } catch { owner = undefined }
      if (owner !== undefined && !(await alive(owner, isProcessAlive))) {
        await rm(lockPath, { force: true }).catch(() => undefined)
        continue
      }
      if (Date.now() >= deadline) throw new ProfileLockTimeoutError(lockPath)
      await (sleep ?? defaultSleep)(delayMs)
      delayMs = Math.min(delayMs * 2, LOCK_RETRY_MAX_MS)
    }
  }
  try {
    return await operation()
  } finally {
    await rm(lockPath, { force: true }).catch(() => undefined)
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
