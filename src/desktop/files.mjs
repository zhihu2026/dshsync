// Anchored portable-file writes owned by the transaction: no destination
// component may be a symlink except the final file, whose link is backed up
// inside the controlled root before a regular file replaces it.
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { CREDENTIAL_PATH_NAMES } from './constants.mjs'
import { optionalLstat, sha256, within, writeFileAtomic, writeFileAtomicBytes } from './util.mjs'

const MODES = new Set([0o644, 0o755])
const DIGEST = /^sha256:[0-9a-f]{64}$/

function portableBase(write, rootAbs) {
  if (write.category === 'instruction') return rootAbs
  if (write.category === 'skill') return join(rootAbs, 'skills')
  return rootAbs
}

function normalizeRelative(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  if (value.includes('\u0000') || value.startsWith('/') || value.includes('\\')) return undefined
  const resolved = resolve('/', value).slice(1)
  if (resolved !== value || value.split('/').some((segment) => segment === '..')) return undefined
  return value
}

/**
 * Inspect only the ancestors of a destination. A linked ancestor is returned,
 * never followed: the transaction backs the link up and materializes a real
 * directory inside the controlled root.
 */
async function inspectPathChain(rootAbs, targetAbs) {
  const relativePath = relative(rootAbs, targetAbs)
  if (relativePath === '' || relativePath.startsWith(`..${sep}`) || relativePath === '..') return { error: 'invalid-path' }
  const segments = relativePath.split(sep)
  const rootInfo = await optionalLstat(rootAbs)
  if (rootInfo === undefined) return { error: 'root-missing' }
  if (rootInfo.isSymbolicLink()) return { error: 'symlink-component' }
  if (!rootInfo.isDirectory()) return { error: 'root-not-directory' }
  const linkedAncestors = []
  let current = rootAbs
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment)
    const info = await optionalLstat(current)
    if (info === undefined) break
    if (info.isSymbolicLink()) {
      linkedAncestors.push({ abs: current, rel: relative(rootAbs, current), target: await readlink(current) })
      // The controlled boundary is the first linked ancestor; nothing below it
      // is inspected or written as if it were inside the root.
      break
    }
    if (!info.isDirectory()) return { error: 'path-collision' }
  }
  return { linkedAncestors }
}

async function backupChainReason(rootAbs, backupAbs) {
  const relativePath = relative(rootAbs, backupAbs)
  if (relativePath === '' || relativePath.startsWith(`..${sep}`) || relativePath === '..') return 'invalid-path'
  let current = rootAbs
  const rootInfo = await optionalLstat(current)
  if (rootInfo?.isSymbolicLink() === true) return 'symlink-component'
  for (const segment of relativePath.split(sep).slice(0, -1)) {
    current = join(current, segment)
    const info = await optionalLstat(current)
    if (info === undefined) return null
    if (info.isSymbolicLink()) return 'symlink-component'
    if (!info.isDirectory()) return 'path-collision'
  }
  return null
}

function writeData(write, blobs) {
  if (write.data !== undefined) {
    if (Buffer.isBuffer(write.data) || write.data instanceof Uint8Array) return Buffer.from(write.data)
    if (typeof write.data === 'string') return Buffer.from(write.data)
    return undefined
  }
  if (typeof write.contentDigest === 'string' && blobs instanceof Map) {
    const bytes = blobs.get(write.contentDigest)
    if (bytes === undefined) return undefined
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  }
  return undefined
}

/** Read-only plan of the exact file effects; refusals leave the target untouched. */
export async function planPortableWrites({ roots, writes, blobs, transactionId }) {
  if (writes === null || writes === undefined) return { ok: true, effects: [] }
  if (!Array.isArray(writes)) return { ok: false, code: 'invalid-request', message: 'files.writes must be an array' }
  const effects = []
  const seen = new Set()
  for (const write of writes) {
    if (write === null || typeof write !== 'object') return { ok: false, code: 'invalid-request', message: 'each portable write must be an object' }
    const rootAbs = roots?.[write.root]
    if (typeof rootAbs !== 'string' || rootAbs.length === 0) {
      return { ok: false, code: 'invalid-path', message: `unknown portable root: ${String(write.root)}` }
    }
    const normalized = normalizeRelative(write.path)
    if (normalized === undefined) return { ok: false, code: 'invalid-path', message: `invalid portable path: ${String(write.path)}` }
    const components = normalized.split('/')
    if (components.some((component) => CREDENTIAL_PATH_NAMES.has(component.toLowerCase()) || component === '.dshsync')) {
      return { ok: false, code: 'credential-path', message: `credential/excluded path components stay device-local: ${normalized}` }
    }
    if (write.category !== undefined && !['instruction', 'skill'].includes(write.category)) {
      return { ok: false, code: 'invalid-path', message: `unknown portable category: ${String(write.category)}` }
    }
    if (write.category === 'instruction' && normalized !== 'AGENTS.md') {
      return { ok: false, code: 'invalid-path', message: `instruction files may only be AGENTS.md: ${normalized}` }
    }
    if (write.category === 'skill') {
      const parts = normalized.split('/')
      const valid = parts.length === 1
        ? /^[^/]+\.md$/.test(parts[0])
        : parts.length >= 2 && parts[0].length > 0
      if (!valid) return { ok: false, code: 'invalid-path', message: `skill files must be <name>.md or <dir>/...: ${normalized}` }
    }
    if (typeof write.contentDigest !== 'string' || !DIGEST.test(write.contentDigest)) {
      return { ok: false, code: 'invalid-request', message: `portable write must carry a verified content digest: ${normalized}` }
    }
    const mode = write.mode ?? 0o644
    if (!MODES.has(mode)) return { ok: false, code: 'invalid-path', message: `portable file mode must be 644 or 755: ${normalized}` }
    const baseAbs = portableBase(write, rootAbs)
    const abs = resolve(baseAbs, normalized)
    if (!within(rootAbs, abs)) return { ok: false, code: 'invalid-path', message: `path escapes its root: ${normalized}` }
    if (seen.has(abs)) return { ok: false, code: 'path-collision', message: `duplicate portable destination: ${normalized}` }
    seen.add(abs)
    const chain = await inspectPathChain(rootAbs, abs)
    if (chain.error !== undefined) {
      const code = chain.error === 'root-missing' || chain.error === 'root-not-directory' ? 'invalid-path' : chain.error
      return { ok: false, code, message: `${chain.error === 'symlink-component' ? 'the portable root is a symlink' : chain.error}: ${normalized}` }
    }
    const materialized = []
    for (const ancestor of chain.linkedAncestors) {
      const backupPath = join(rootAbs, '.dshsync-backups', transactionId, ancestor.rel)
      const backupChain = await backupChainReason(rootAbs, backupPath)
      if (backupChain !== null) {
        return { ok: false, code: backupChain, message: `the backup location for ${ancestor.rel} is not writable` }
      }
      materialized.push({
        abs: ancestor.abs, rel: ancestor.rel,
        prior: { kind: 'symlink', target: ancestor.target, backupPath, backupRelative: relative(rootAbs, backupPath) },
      })
    }
    const bytes = writeData(write, blobs)
    if (bytes === undefined) return { ok: false, code: 'invalid-request', message: `portable write has no verified content: ${normalized}` }
    if (sha256(bytes) !== write.contentDigest) {
      return { ok: false, code: 'invalid-request', message: `portable write content does not match its digest: ${normalized}` }
    }
    // A destination under a linked ancestor is unreachable inside the controlled
    // tree: the link is backed up, a real directory materialized, and the logical
    // path starts absent. Never lstat through the link.
    const destination = materialized.length > 0 ? undefined : await optionalLstat(abs)
    const rel = relative(rootAbs, abs)
    if (destination?.isDirectory() === true) {
      return { ok: false, code: 'destination-is-directory', message: `a directory is at ${normalized}` }
    }
    let prior
    if (materialized.length > 0) {
      prior = { kind: 'absent' }
    } else if (destination === undefined) {
      prior = { kind: 'absent' }
    } else if (destination.isSymbolicLink()) {
      const backupPath = join(rootAbs, '.dshsync-backups', transactionId, rel)
      if (!within(rootAbs, backupPath)) {
        return { ok: false, code: 'invalid-path', message: `backup path escapes its root: ${normalized}` }
      }
      const backupChain = await backupChainReason(rootAbs, backupPath)
      if (backupChain !== null) {
        return { ok: false, code: backupChain, message: `backup destination is not writable: ${normalized}` }
      }
      prior = {
        kind: 'symlink', target: await readlink(abs), backupPath,
        backupRelative: relative(rootAbs, backupPath),
      }
    } else if (destination.isFile()) {
      prior = { kind: 'file', base64: (await readFile(abs)).toString('base64'), mode: destination.mode & 0o777 }
    } else {
      return { ok: false, code: 'path-collision', message: `destination is not a regular file or symlink: ${normalized}` }
    }
    effects.push({
      key: write.key ?? `file:${normalized}`,
      root: write.root, rootAbs, abs, rel, mode,
      digest: sha256(bytes), bytes,
      prior, materialized,
    })
  }
  return { ok: true, effects }
}

function digestOf(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}


/**
 * Explicit portable deletion of files the projection approved. The target must
 * still exist with the approved digest/mode; an absent or already-changed file
 * is a refusal, not a silent success.
 */
export async function planPortableDeletes({ roots, deletes, affected = [] }) {
  if (deletes === null || deletes === undefined) return { ok: true, effects: [] }
  if (!Array.isArray(deletes)) return { ok: false, code: 'invalid-request', message: 'files.deletes must be an array' }
  const effects = []
  const affectedByKey = new Map((affected ?? []).filter((entry) => typeof entry?.key === 'string').map((entry) => [entry.key, entry]))
  for (const request of deletes) {
    if (request === null || typeof request !== 'object') return { ok: false, code: 'invalid-request', message: 'each portable delete must be an object' }
    const rootAbs = roots?.[request.root]
    if (typeof rootAbs !== 'string' || rootAbs.length === 0) return { ok: false, code: 'invalid-path', message: `unknown portable root: ${String(request.root)}` }
    const normalized = normalizeRelative(request.path)
    if (normalized === undefined) return { ok: false, code: 'invalid-path', message: `invalid portable path: ${String(request.path)}` }
    const components = normalized.split('/')
    if (components.some((component) => CREDENTIAL_PATH_NAMES.has(component.toLowerCase()) || component === '.dshsync')) {
      return { ok: false, code: 'credential-path', message: `credential/excluded path components stay device-local: ${normalized}` }
    }
    if (request.category !== undefined && !['instruction', 'skill'].includes(request.category)) {
      return { ok: false, code: 'invalid-path', message: `unknown portable category: ${String(request.category)}` }
    }
    if (request.category === 'instruction' && normalized !== 'AGENTS.md') {
      return { ok: false, code: 'invalid-path', message: `instruction files may only be AGENTS.md: ${normalized}` }
    }
    if (request.category === 'skill') {
      const parts = normalized.split('/')
      const valid = parts.length === 1 ? /^[^/]+\.md$/.test(parts[0]) : parts.length >= 2 && parts[0].length > 0
      if (!valid) return { ok: false, code: 'invalid-path', message: `skill files must be <name>.md or <dir>/...: ${normalized}` }
    }
    const abs = resolve(portableBase(request, rootAbs), normalized)
    if (!within(rootAbs, abs)) return { ok: false, code: 'invalid-path', message: `path escapes its root: ${normalized}` }
    const chain = await inspectPathChain(rootAbs, abs)
    if (chain.error !== undefined) {
      const code = chain.error === 'root-missing' || chain.error === 'root-not-directory' ? 'invalid-path' : chain.error
      return { ok: false, code, message: `${chain.error}: ${normalized}` }
    }
    if ((chain.linkedAncestors ?? []).length > 0) {
      return { ok: false, code: 'symlink-component', message: `refusing to delete through a linked ancestor: ${normalized}` }
    }
    const info = await optionalLstat(abs)
    if (info === undefined) return { ok: false, code: 'delete-target-missing', message: `the approved deletion target is absent: ${normalized}` }
    if (info.isDirectory()) return { ok: false, code: 'destination-is-directory', message: `a directory is at ${normalized}` }
    let prior
    if (info.isSymbolicLink()) {
      prior = { kind: 'symlink', target: await readlink(abs) }
    } else if (info.isFile()) {
      const bytes = await readFile(abs)
      prior = { kind: 'file', base64: bytes.toString('base64'), mode: info.mode & 0o777 }
      const approvedBefore = affectedByKey.get(request.key)?.before
      const expected = request.expectedContentDigest ?? approvedBefore?.digest
      if (typeof expected === 'string' && sha256(bytes) !== expected) {
        return { ok: false, code: 'local-changed-after-approval', message: `${normalized} no longer matches the approved content; re-preview before deleting` }
      }
      const expectedMode = request.expectedMode ?? approvedBefore?.mode
      if (typeof expectedMode === 'number' && (info.mode & 0o777) !== expectedMode) {
        return { ok: false, code: 'local-changed-after-approval', message: `${normalized} mode no longer matches the approved deletion` }
      }
    } else {
      return { ok: false, code: 'path-collision', message: `target is not a regular file or symlink: ${normalized}` }
    }
    effects.push({
      operation: 'delete', key: request.key ?? `file:${normalized}`,
      root: request.root, rootAbs, abs, rel: relative(rootAbs, abs),
      prior, after: { kind: 'absent' },
    })
  }
  return { ok: true, effects }
}

/** Apply the planned effects; the caller holds whatever writer lock the mode requires. */
async function revalidateAnchors(effect, plannedAncestors) {
  const chain = await inspectPathChain(effect.rootAbs, effect.abs)
  if (chain.error !== undefined) throw new Error(`portable ancestor changed: ${chain.error}`)
  const linkedNow = chain.linkedAncestors
  const planned = new Set((plannedAncestors ?? []).map((ancestor) => ancestor.abs))
  for (const ancestor of linkedNow) {
    if (!planned.has(ancestor.abs)) {
      throw new Error(`an unplanned symlink ancestor appeared at ${ancestor.rel}`)
    }
    const expected = (plannedAncestors ?? []).find((entry) => entry.abs === ancestor.abs)
    if (expected !== undefined && expected.prior?.target !== ancestor.target) {
      throw new Error(`the symlink target at ${ancestor.rel} changed after planning`)
    }
  }
}

export async function applyPortableWrites(effects) {
  const applied = []
  for (const effect of effects) {
    await revalidateAnchors(effect, effect.materialized ?? [])
    const currentDestination = await optionalLstat(effect.abs)
    if (effect.operation === 'delete') {
      if (currentDestination === undefined) throw new Error(`the deletion target disappeared after planning: ${effect.rel}`)
      if (effect.prior.kind === 'file') {
        if (!currentDestination.isFile()
          || sha256(await readFile(effect.abs)) !== sha256(Buffer.from(effect.prior.base64 ?? '', 'base64'))
          || (currentDestination.mode & 0o777) !== effect.prior.mode) {
          throw new Error(`the deletion target changed after planning: ${effect.rel}`)
        }
      } else if (!currentDestination.isSymbolicLink()
        || (await readlink(effect.abs)) !== effect.prior.target) {
        throw new Error(`the deletion target changed after planning: ${effect.rel}`)
      }
      await rm(effect.abs, { force: true })
      applied.push({ ...effect, after: { kind: 'absent' }, createdParents: [] })
      continue
    }
    if (effect.materialized.length === 0) {
      const plannedKind = effect.prior.kind
      if (plannedKind === 'absent' && currentDestination !== undefined) {
        throw new Error(`the portable destination appeared after planning: ${effect.rel}`)
      }
      if (plannedKind === 'file') {
        if (currentDestination === undefined || !currentDestination.isFile()
          || (currentDestination.mode & 0o777) !== effect.prior.mode
          || sha256(await readFile(effect.abs)) !== sha256(Buffer.from(effect.prior.base64 ?? '', 'base64'))) {
          throw new Error(`the portable destination changed after planning: ${effect.rel}`)
        }
      }
      if (plannedKind === 'symlink') {
        if (currentDestination === undefined || !currentDestination.isSymbolicLink()
          || (await readlink(effect.abs)) !== effect.prior.target) {
          throw new Error(`the portable destination changed after planning: ${effect.rel}`)
        }
      }
    }
    for (const ancestor of effect.materialized ?? []) {
      const info = await optionalLstat(ancestor.abs)
      if (info === undefined) {
        await mkdir(ancestor.abs, { recursive: true, mode: 0o755 })
        continue
      }
      if (info.isDirectory()) continue
      if (!info.isSymbolicLink()) throw new Error(`portable ancestor is neither a directory nor a symlink: ${ancestor.rel}`)
      await mkdir(dirname(ancestor.prior.backupPath), { recursive: true, mode: 0o700 })
      await rename(ancestor.abs, ancestor.prior.backupPath)
      await mkdir(ancestor.abs, { recursive: true, mode: 0o755 })
    }
    const createdParents = []
    let current = dirname(effect.abs)
    const missing = []
    while (current !== effect.rootAbs && !(await optionalLstat(current))) { missing.push(current); current = dirname(current) }
    for (const directory of missing.reverse()) {
      await mkdir(directory, { mode: 0o755 })
      createdParents.push(directory)
    }
    if (effect.prior.kind === 'symlink') {
      await mkdir(dirname(effect.prior.backupPath), { recursive: true, mode: 0o700 })
      await rename(effect.abs, effect.prior.backupPath)
    }
    const temporary = join(dirname(effect.abs), `.${basename(effect.abs)}.dshsync-${String(process.pid)}`)
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(effect.bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await chmod(temporary, effect.mode)
      await rename(temporary, effect.abs)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
    const after = { digest: digestOf(effect.bytes), mode: effect.mode }
    applied.push({ ...effect, after, createdParents })
  }
  return { ok: true, applied }
}

async function currentFileState(effect) {
  const info = await optionalLstat(effect.abs)
  if (info === undefined) return { kind: 'absent' }
  if (info.isSymbolicLink()) return { kind: 'symlink', target: await readlink(effect.abs) }
  if (info.isFile()) return { kind: 'file', digest: digestOf(await readFile(effect.abs)), mode: info.mode & 0o777 }
  return { kind: 'other' }
}

function matchesFileState(current, expected) {
  if (expected === undefined) return true
  if (expected.kind === 'absent') return current.kind === 'absent'
  if (expected.kind === 'symlink') return current.kind === 'symlink' && current.target === expected.target
  if (expected.kind === 'file' || (expected.kind === undefined && typeof expected.digest === 'string')) {
    return current.kind === 'file' && current.digest === expected.digest && current.mode === expected.mode
  }
  return false
}

async function assertCurrentState(effect, phases) {
  const current = await currentFileState(effect)
  const candidates = phases.map((phase) => phase === 'after' ? effect.after : effect.prior)
  if (!candidates.some((candidate) => matchesFileState(current, candidate))) {
    throw new Error(`cannot restore ${effect.rel}: the current bytes/mode/link are newer than the recorded state`)
  }
}

async function assertRestorable(effect) {
  const chain = await inspectPathChain(effect.rootAbs, effect.abs)
  if (chain.error !== undefined) throw new Error(`cannot restore ${effect.rel}: ${chain.error}`)
  const unexpectedLinks = (chain.linkedAncestors ?? []).filter((ancestor) =>
    !(effect.materialized ?? []).some((planned) => planned.abs === ancestor.abs))
  if (unexpectedLinks.length > 0) throw new Error(`cannot restore ${effect.rel}: an unexpected symlink ancestor exists`)
  const info = await optionalLstat(effect.abs)
  if (info?.isDirectory() === true && effect.prior.kind !== 'absent') {
    throw new Error(`cannot restore ${effect.rel}: the destination became a directory`)
  }
}

export async function precheckPortableRestoration(effects) {
  for (const effect of effects) {
    await assertRestorable(effect)
    await assertCurrentState(effect, ['after', 'before'])
  }
  const ancestors = new Map()
  for (const effect of effects) {
    for (const ancestor of effect.materialized ?? []) ancestors.set(ancestor.abs, ancestor)
  }
  const removableFiles = new Set(effects.filter((effect) => effect.prior.kind === 'absent').map((effect) => effect.abs))
  const removableDirs = new Set(effects.flatMap((effect) => effect.createdParents ?? []))
  async function checkResidual(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory() && removableDirs.has(path)) await checkResidual(path)
      else if (!removableFiles.has(path)) throw new Error(`the linked ancestor still holds files and cannot be restored: ${path}`)
    }
  }
  for (const ancestor of ancestors.values()) {
    const backup = await optionalLstat(ancestor.prior.backupPath)
    if (backup === undefined) {
      const current = await optionalLstat(ancestor.abs)
      if (current?.isSymbolicLink() && await readlink(ancestor.abs) === ancestor.prior.target) continue
      throw new Error(`the linked ancestor ${ancestor.rel} has no link backup`)
    }
    if (!backup.isSymbolicLink() || await readlink(ancestor.prior.backupPath) !== ancestor.prior.target) {
      throw new Error(`the linked ancestor ${ancestor.rel} has no matching link backup`)
    }
    const info = await optionalLstat(ancestor.abs)
    if (info === undefined) continue
    if (!info.isDirectory()) throw new Error(`the linked ancestor ${ancestor.rel} is not a directory`)
    await checkResidual(ancestor.abs)
  }
}

/** Undo/rollback restore; removes only files/directories this transaction created. */
export async function restorePortableWrites(effects, { allowInflightBefore = true } = {}) {
  await precheckPortableRestoration(effects)
  for (const effect of [...effects].reverse()) {
    await assertRestorable(effect)
    await assertCurrentState(effect, ['after', 'before'])
    const info = await optionalLstat(effect.abs)
    if (effect.prior.kind === 'symlink') {
      if (info !== undefined) await rm(effect.abs, { force: true })
      const backup = await optionalLstat(effect.prior.backupPath)
      if (backup !== undefined) await rename(effect.prior.backupPath, effect.abs)
      else {
        // The link itself is gone; recreate the recorded target at the same controlled path.
        const { symlink } = await import('node:fs/promises')
        await symlink(effect.prior.target, effect.abs)
      }
    } else if (effect.prior.kind === 'file') {
      await writeFileAtomicBytes(effect.abs, Buffer.from(effect.prior.base64 ?? '', 'base64'), { mode: effect.prior.mode })
    } else {
      if (info !== undefined) await rm(effect.abs, { force: true })
    }
    // Materialized ancestors are shared by the whole batch and are restored
    // only after every file effect has been undone.
  }
  for (const effect of [...effects].reverse()) {
    for (const directory of [...(effect.createdParents ?? [])].reverse()) {
      await rmdir(directory).catch(() => undefined)
    }
    if (effect.prior.kind === 'symlink') {
      const backupRoot = join(effect.rootAbs, '.dshsync-backups')
      await rmdir(dirname(effect.prior.backupPath)).catch(() => undefined)
      await rmdir(backupRoot).catch(() => undefined)
    }
  }
  const ancestors = new Map()
  for (const effect of effects) {
    for (const ancestor of effect.materialized ?? []) ancestors.set(ancestor.abs, ancestor)
  }
  const ordered = [...ancestors.values()].sort((left, right) => right.abs.split(sep).length - left.abs.split(sep).length)
  for (const ancestor of ordered) {
    const backup = await optionalLstat(ancestor.prior.backupPath)
    if (backup === undefined) continue
    if (await optionalLstat(ancestor.abs) !== undefined) {
      await rmdir(ancestor.abs).catch(() => undefined)
      if (await optionalLstat(ancestor.abs) !== undefined) {
        throw new Error(`the linked ancestor ${ancestor.rel} still holds files and cannot be restored`)
      }
    }
    await rename(ancestor.prior.backupPath, ancestor.abs)
    const restored = await optionalLstat(ancestor.abs)
    if (restored?.isSymbolicLink() !== true || (await readlink(ancestor.abs)) !== ancestor.prior.target) {
      throw new Error(`the linked ancestor ${ancestor.rel} was not restored`)
    }
    await rmdir(dirname(ancestor.prior.backupPath)).catch(() => undefined)
  }
}

/** Whether every applied file effect still holds its written bytes and mode. */
export async function portableWritesApplied(effects) {
  for (const effect of effects) {
    const info = await optionalLstat(effect.abs)
    if (effect.after === undefined) return false
    if (effect.operation === 'delete') {
      if (info !== undefined) return false
      continue
    }
    if (info === undefined || !info.isFile()) return false
    if ((info.mode & 0o777) !== effect.after.mode) return false
    if (sha256(await readFile(effect.abs)) !== effect.after.digest) return false
  }
  return true
}

/** Whether every planned file effect is back in its prior state after rollback. */
export async function portableWritesRestored(effects) {
  for (const effect of effects) {
    const materialized = effect.materialized ?? []
    if (effect.operation === 'delete') {
      const info = await optionalLstat(effect.abs)
      if (effect.prior.kind === 'file') {
        if (info === undefined || !info.isFile()) return false
        if (sha256(await readFile(effect.abs)) !== sha256(Buffer.from(effect.prior.base64 ?? '', 'base64'))) return false
        if ((info.mode & 0o777) !== effect.prior.mode) return false
      } else if (effect.prior.kind === 'symlink') {
        if (info === undefined || !info.isSymbolicLink() || (await readlink(effect.abs)) !== effect.prior.target) return false
      }
      continue
    }
    // A restored linked ancestor makes the logical destination unreachable
    // inside the controlled root; only the link itself is checked.
    if (materialized.length === 0) {
      const info = await optionalLstat(effect.abs)
      if (effect.prior.kind === 'absent') {
        if (info !== undefined) return false
      } else if (effect.prior.kind === 'symlink') {
      if (info === undefined || !info.isSymbolicLink() || (await readlink(effect.abs)) !== effect.prior.target) return false
      } else {
        if (info === undefined || !info.isFile()) return false
        if (sha256(await readFile(effect.abs)) !== sha256(Buffer.from(effect.prior.base64 ?? '', 'base64'))) return false
      }
    }
    for (const ancestor of materialized) {
      const ancestorInfo = await optionalLstat(ancestor.abs)
      if (ancestorInfo === undefined || !ancestorInfo.isSymbolicLink()) return false
      if ((await readlink(ancestor.abs)) !== ancestor.prior.target) return false
    }
  }
  return true
}

/** Compare a written file with the effect's recorded after-state before undo. */
export async function portableWriteUnchanged(effect) {
  const info = await optionalLstat(effect.abs)
  if (effect.operation === 'delete') return info === undefined
  if (info === undefined || !info.isFile()) return false
  if ((info.mode & 0o777) !== effect.after.mode) return false
  const digest = sha256(await readFile(effect.abs))
  return digest === effect.after.digest
}


export async function precheckPortableAfterRestoration(effects) {
  for (const effect of effects) {
    if (effect.after === undefined) continue
    await assertRestorable(effect)
    let restoredLink = false
    for (const ancestor of effect.materialized ?? []) {
      const info = await optionalLstat(ancestor.abs)
      if (info?.isSymbolicLink() === true) {
        if (await readlink(ancestor.abs) !== ancestor.prior.target) throw new Error(`the linked ancestor ${ancestor.rel} changed`)
        restoredLink = true
        break
      }
    }
    if (!restoredLink) await assertCurrentState(effect, ['before', 'after'])
  }
}

/** Re-create the applied file state (used when an undo transaction must roll back). */
export async function restorePortableWritesAfter(effects) {
  await precheckPortableAfterRestoration(effects)
  for (const effect of effects) {
    if (effect.after === undefined) continue
    if (effect.operation === 'delete') {
      const info = await optionalLstat(effect.abs)
      if (info !== undefined) {
        if (info.isDirectory()) throw new Error(`cannot restore ${effect.rel}: the destination became a directory`)
        await rm(effect.abs, { force: true })
      }
      continue
    }
    for (const ancestor of effect.materialized ?? []) {
      const info = await optionalLstat(ancestor.abs)
      if (info?.isSymbolicLink() === true) {
        const backupPath = ancestor.prior.backupPath
        if (await optionalLstat(backupPath) !== undefined) throw new Error(`the linked ancestor ${ancestor.rel} backup already exists`)
        await mkdir(dirname(backupPath), { recursive: true, mode: 0o700 })
        await rename(ancestor.abs, backupPath)
      }
      await mkdir(ancestor.abs, { recursive: true, mode: 0o755 })
    }
    const current = await optionalLstat(effect.abs)
    if (current?.isDirectory() === true) throw new Error(`cannot restore ${effect.rel}: the destination became a directory`)
    if (current !== undefined) await rm(effect.abs, { force: true })
    await writeFileAtomicBytes(effect.abs, effect.bytes, { mode: effect.after.mode })
  }
}
