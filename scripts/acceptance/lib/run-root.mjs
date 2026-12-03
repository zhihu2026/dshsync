import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'

const PREFIX = 'dshsync-acc-'

/** Collapse a run identifier into the DAV/namespace-safe slug form. */
export function namespaceForRun(value) {
  return PREFIX + String(value).toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
}

// Canonical base: macOS /tmp is a /private/tmp symlink, and the snapshot
// projection refuses any root whose ancestor chain contains a symlink.
const DEFAULT_BASE = realpathSync('/tmp')

/**
 * Create a disposable run root holding every path the acceptance owns.
 * Nothing here is shared with the installed Desktop, its home, or its workspace.
 */
export function createRunRoot({ base = DEFAULT_BASE, clock = Date.now } = {}) {
  const token = `${String(clock()).slice(-6)}-${randomBytes(4).toString('hex')}`
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const root = realpathSync(mkdtempSync(join(base, PREFIX)))
  const runId = `${basename(root)}-${token}`
  const paths = {
    davData: join(root, 'dav', 'data'),
    davConfig: join(root, 'dav', 'config'),
    report: join(root, 'report.json'),
    markdown: join(root, 'report.md'),
  }
  const instanceDirectories = { home: 'home', agents: 'agents', userData: 'user-data', workspace: 'workspace', cache: 'cache' }
  for (const id of ['A', 'B', 'C']) {
    const instanceRoot = join(root, 'instances', id)
    for (const [key, name] of Object.entries(instanceDirectories)) paths[key + id] = join(instanceRoot, name)
    paths['log' + id] = join(instanceRoot, 'desktop.log')
  }
  for (const [key, path] of Object.entries(paths)) {
    if (!['report', 'markdown'].includes(key) && !key.startsWith('log')) mkdirSync(path, { recursive: true, mode: 0o700 })
  }
  return { root, runId, namespace: namespaceForRun(runId), paths }
}

/** Remove a run root; safe to call twice and never throws on cleanup. */
export function removeRunRoot(run) {
  if (run === undefined || run === null) return true
  try {
    rmSync(run.root, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}
