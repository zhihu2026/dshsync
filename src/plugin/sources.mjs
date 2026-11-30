/**
 * Narrow approved skill-source roots for Magpie-style linked libraries.
 *
 * M4 accepts explicit canonical directories beyond `$DSH_HOME/skills` and
 * `$DSH_AGENTS_HOME/skills`. M7 lets the user approve one narrow library root on
 * this device; it never approves a home, a profile control directory, an
 * ancestor of them, or reads the linker destination to make the decision.
 * @module dshsync/plugin/sources
 */

import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'

/** A refused approved source root. */
export class SourceRootError extends Error {
  /**
   * @param {string} code - stable failure code.
   * @param {string} message - diagnostic without contents.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SourceRootError'
    this.code = code
  }
}

/** Maximum number of approved source roots on one device. */
export const MAX_APPROVED_SOURCE_ROOTS = 16

function isWithin(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)
}

async function canonicalPath(path) {
  const resolved = resolve(path)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
}

/**
 * Validate and canonicalize the device-local approved source roots.
 * @param {unknown} input - user-selected absolute directory paths.
 * @param {{ home?: string, dshHome?: string, agents?: string, agentsHome?: string, profileDir?: string, profile?: string }} facts - trusted Host paths.
 * @returns {Promise<string[]>} canonical approved roots.
 * @throws {SourceRootError} when a root is malformed or would expose protected data.
 */
export async function normalizeApprovedSourceRoots(input, facts = {}) {
  if (!Array.isArray(input) || input.length > MAX_APPROVED_SOURCE_ROOTS) {
    throw new SourceRootError('DSHSYNC_INVALID_SOURCE_ROOT', `approvedSourceRoots must be an array of at most ${MAX_APPROVED_SOURCE_ROOTS} directories`)
  }
  const dshHome = await canonicalPath(facts.dshHome ?? facts.home ?? '')
  const agentsHome = await canonicalPath(facts.agentsHome ?? facts.agents ?? '')
  const profileDir = await canonicalPath(facts.profileDir ?? facts.profile ?? '')
  if (typeof facts.home !== 'string' && typeof facts.dshHome !== 'string') {
    throw new SourceRootError('DSHSYNC_INVALID_SOURCE_ROOT', 'the DSH home is required to validate source roots')
  }
  if (typeof facts.profileDir !== 'string' && typeof facts.profile !== 'string') {
    throw new SourceRootError('DSHSYNC_INVALID_SOURCE_ROOT', 'the Desktop profile directory is required to validate source roots')
  }
  const lexicalProtected = [facts.dshHome ?? facts.home, facts.agentsHome ?? facts.agents, facts.profileDir ?? facts.profile]
    .filter(path => typeof path === 'string' && path.length > 0)
    .map(path => resolve(path))
  const protectedRoots = [dshHome, profileDir, agentsHome, ...lexicalProtected].filter(path => typeof path === 'string' && path.length > 0)
  const approved = []
  for (const value of input) {
    if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
      throw new SourceRootError('DSHSYNC_INVALID_SOURCE_ROOT', 'an approved source root must be an absolute directory path')
    }
    const lexical = resolve(value)
    for (const protectedRoot of protectedRoots) {
      if (isWithin(lexical, protectedRoot)) {
        throw new SourceRootError('DSHSYNC_SOURCE_ROOT_PROTECTED', 'an approved source root must not be a DSH home, agents home or profile control directory')
      }
      if (isWithin(protectedRoot, lexical)) {
        throw new SourceRootError('DSHSYNC_SOURCE_ROOT_PROTECTED', 'an approved source root must not contain a DSH home, agents home or profile control directory')
      }
    }
    const canonical = await canonicalPath(value)
    let info
    try {
      info = await stat(canonical)
    } catch {
      throw new SourceRootError('DSHSYNC_INVALID_SOURCE_ROOT', 'an approved source root does not exist')
    }
    if (!info.isDirectory()) throw new SourceRootError('DSHSYNC_INVALID_SOURCE_ROOT', 'an approved source root must be a directory')
    if (canonical === sep) throw new SourceRootError('DSHSYNC_SOURCE_ROOT_PROTECTED', 'the filesystem root cannot be an approved source root')
    for (const protectedRoot of protectedRoots) {
      if (isWithin(canonical, protectedRoot) || isWithin(protectedRoot, canonical)) {
        throw new SourceRootError('DSHSYNC_SOURCE_ROOT_PROTECTED', 'an approved source root must not be or contain a DSH home, agents home or profile control directory')
      }
    }
    if (approved.includes(canonical)) throw new SourceRootError('DSHSYNC_INVALID_SOURCE_ROOT', 'approved source roots must be unique')
    approved.push(canonical)
  }
  return approved
}
