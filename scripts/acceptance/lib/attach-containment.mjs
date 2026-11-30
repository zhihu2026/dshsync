import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const PACKAGE_NAME = 'dshsync'

function contained(root, target) {
  const base = resolve(root)
  const path = resolve(target)
  if (path === base) return true
  return path.startsWith(base.endsWith(sep) ? base : base + sep)
}

/**
 * Prove that an installed package tree can be hashed without leaving its
 * profile: the profile must sit under the expected acceptance root, the
 * package entry may be an in-profile symlink that is resolved exactly once,
 * and every file it contains must resolve inside the package itself.
 */
export function verifyPackageContainment({ profilePath, expectedRoot, packageName = PACKAGE_NAME }) {
  if (!isAbsolute(profilePath) || !isAbsolute(expectedRoot)) return { ok: false, reason: 'the profile and acceptance root must be absolute paths' }
  if (!contained(expectedRoot, profilePath)) return { ok: false, reason: 'the profile is outside the expected acceptance root' }
  let resolvedRoot
  let resolvedProfile
  try {
    resolvedRoot = realpathSync(expectedRoot)
    resolvedProfile = realpathSync(profilePath)
  } catch { return { ok: false, reason: 'the profile or acceptance root cannot be resolved' } }
  if (!contained(resolvedRoot, resolvedProfile)) return { ok: false, reason: 'the profile resolves outside the expected acceptance root' }
  const packageDir = join(profilePath, 'node_modules', packageName)
  let entry
  try { entry = lstatSync(packageDir) } catch { return { ok: false, reason: 'the installed package is not present' } }
  if (!entry.isDirectory() && !entry.isSymbolicLink()) return { ok: false, reason: 'the installed package is neither a directory nor a link' }
  let resolvedPackage
  try { resolvedPackage = realpathSync(packageDir) } catch { return { ok: false, reason: 'the installed package cannot be resolved' } }
  if (!contained(resolvedProfile, resolvedPackage)) return { ok: false, reason: 'the installed package resolves outside the profile' }
  const files = []
  const walk = directory => {
    for (const child of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, child.name)
      const stat = lstatSync(absolute)
      if (stat.isSymbolicLink()) {
        let target
        try { target = realpathSync(absolute) } catch { return { ok: false, reason: 'a link inside the package cannot be resolved' } }
        if (!contained(resolvedPackage, target)) return { ok: false, reason: 'a link inside the package resolves outside the package' }
        files.push({ path: relative(resolvedPackage, target).split(sep).join('/'), bytes: readFileSync(target), mode: stat.mode & 0o777 })
        continue
      }
      if (stat.isDirectory()) {
        const nested = walk(absolute)
        if (!nested.ok) return nested
        continue
      }
      if (!stat.isFile()) return { ok: false, reason: 'the package contains an unsupported file type' }
      files.push({ path: relative(resolvedPackage, absolute).split(sep).join('/'), bytes: readFileSync(absolute), mode: stat.mode & 0o777 })
    }
    return { ok: true }
  }
  const walked = walk(resolvedPackage)
  if (walked.ok !== true) return walked
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return { ok: true, reason: null, packageDir: resolvedPackage, files }
}
