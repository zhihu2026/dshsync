import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { listDesktopProcesses, readProcessTable } from './process-scan.mjs'

const PREFS = join(homedir(), 'Library', 'Preferences', 'com.deepseek.dsh.plist')
const LOGS = join(homedir(), 'Library', 'Logs', 'DeepSeek Harness')
const HARNESS_HOME = join(homedir(), '.dsh')

/** Metadata for a path only: no file name inventory and no content. */
function statOf(path) {
  try {
    const stat = lstatSync(path)
    return { mtimeMs: Math.round(stat.mtimeMs), size: stat.size, ino: stat.ino }
  } catch {
    return null
  }
}

/** The user-owned anchors an isolated launch could touch; all values are metadata. */
function userAnchors() {
  return {
    harnessHome: statOf(HARNESS_HOME),
    desktopProfiles: statOf(join(HARNESS_HOME, 'profiles')),
    desktopProfile: statOf(join(HARNESS_HOME, 'profiles', 'desktop')),
    desktopManifest: statOf(join(HARNESS_HOME, 'profiles', 'desktop', 'package.json')),
    workspaceStore: statOf(join(HARNESS_HOME, 'storages', 'workspace.json')),
    credentials: statOf(join(HARNESS_HOME, '.credentials.yaml')),
  }
}

function logsFootprint() {
  if (!existsSync(LOGS)) return null
  try {
    const entries = readdirSync(LOGS, { withFileTypes: true })
    return { count: entries.length, stat: statOf(LOGS) }
  } catch {
    return { count: null, stat: statOf(LOGS) }
  }
}

/** Record the user-owned surfaces an isolated launch is known to touch or share. */
export function snapshotUserSurfaces() {
  return {
    at: Date.now(),
    desktopPids: listDesktopProcesses(readProcessTable()),
    anchors: userAnchors(),
    prefs: statOf(PREFS),
    logs: logsFootprint(),
  }
}

function anchoredChange(before = {}, after = {}) {
  for (const key of Object.keys(before)) {
    const a = before[key]
    const b = after[key]
    if (a === null && b === null) continue
    if (b === null) return 'removed'
    if (a === null) return 'created'
    if (a.mtimeMs !== b.mtimeMs || a.size !== b.size || a.ino !== b.ino) return 'changed'
  }
  for (const key of Object.keys(after)) if (!(key in before) && after[key] !== null) return 'created'
  return 'unchanged'
}

/** Compare user surfaces around an acceptance run; never writes or reads their contents. */
export function diffUserSurfaces(before, after) {
  const anchors = Object.keys(before.anchors)
  const states = Object.fromEntries(anchors.map(key => [key, anchoredChange(
    { [key]: before.anchors[key] }, { [key]: after.anchors[key] },
  )]))
  const sharedSurfaces = [
    { name: '~/.dsh (harness home)', touchedByAcceptance: states.harnessHome },
    { name: '~/.dsh/profiles', touchedByAcceptance: states.desktopProfiles },
    { name: '~/.dsh/profiles/desktop', touchedByAcceptance: states.desktopProfile },
    { name: '~/.dsh/profiles/desktop/package.json', touchedByAcceptance: states.desktopManifest },
    { name: '~/.dsh/storages/workspace.json', touchedByAcceptance: states.workspaceStore },
    { name: '~/.dsh/.credentials.yaml', touchedByAcceptance: states.credentials },
    {
      name: '~/Library/Preferences/com.deepseek.dsh.plist',
      touchedByAcceptance: anchoredChange({ prefs: before.prefs }, { prefs: after.prefs }),
    },
    {
      name: '~/Library/Logs/DeepSeek Harness',
      touchedByAcceptance: before.logs === null && after.logs === null
        ? 'unchanged'
        : before.logs?.count !== after.logs?.count
          ? 'entries-changed'
          : anchoredChange({ logs: before.logs?.stat }, { logs: after.logs?.stat }),
    },
  ]
  return {
    userDesktopProcessesStopped: before.desktopPids.some(pid => !after.desktopPids.includes(pid)),
    userDshTouched: ['harnessHome', 'desktopProfiles', 'desktopProfile', 'desktopManifest', 'workspaceStore', 'credentials']
      .some(key => states[key] !== 'unchanged'),
    sharedSurfaces,
  }
}

/** The user's installed Desktop keeps running throughout acceptance. */
export function userDesktopAlive(pids) {
  return pids.length > 0 && pids.every(pid => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  })
}

/** Probe a path for existence without reading it. */
export function userPathExists(path) {
  return existsSync(path)
}

/** Stable identity of the installed app binary used for the run (no environment values). */
export function appBinaryIdentity(appPath) {
  try {
    const stat = lstatSync(join(appPath, 'Contents', 'MacOS', 'DeepSeek Harness'))
    return { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) }
  } catch {
    return null
  }
}

/** Read-only process listing helper used by diagnostics. */
export function processTable() {
  return execFileSync('ps', ['-Ao', 'pid,ppid,command'], { encoding: 'utf8' })
}
