import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Digest every file in a directory tree so a scenario can prove it changed nothing.
 * Only the digest map is returned; file contents never reach reports.
 */
export function digestTree(root, { ignore = [] } = {}) {
  const files = {}
  const walk = directory => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const absolute = join(directory, entry.name)
      if (ignore.some(pattern => absolute.includes(pattern))) continue
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile()) {
        try {
          files[absolute] = createHash('sha256').update(readFileSync(absolute)).digest('hex')
        } catch {
          files[absolute] = 'unreadable'
        }
      }
    }
  }
  walk(root)
  return files
}

/** Compare two digest maps; returns added, removed and changed paths only. */
export function diffTrees(before, after) {
  const added = Object.keys(after).filter(path => !(path in before))
  const removed = Object.keys(before).filter(path => !(path in after))
  const changed = Object.keys(before).filter(path => path in after && before[path] !== after[path])
  const same = Object.keys(before).filter(path => before[path] === after[path]).length
  return { added, removed, changed, same, equal: added.length + removed.length + changed.length === 0 }
}

/** Stat-only snapshot for paths whose contents must not be read (user-owned prefs). */
export function statPaths(paths) {
  return Object.fromEntries(paths.map(path => {
    try {
      const stat = statSync(path)
      return [path, { mtimeMs: Math.round(stat.mtimeMs), size: stat.size }]
    } catch {
      return [path, null]
    }
  }))
}
