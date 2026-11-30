import { execFileSync } from 'node:child_process'

const HOST_SCRIPT = 'dsh-desktop-host/lib/index.js'

/** Read the process table as text; failures surface as an empty table. */
export function readProcessTable() {
  try {
    return execFileSync('ps', ['-Ao', 'pid,ppid,command'], { encoding: 'utf8' })
  } catch {
    return ''
  }
}

/** Read every TCP listener with its owning pid (lsof -a ANDs pid with the address filter). */
export function readListenerTable() {
  try {
    return execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' })
  } catch {
    return ''
  }
}

function listenerRows(lsofText) {
  return lsofText.split('\n').filter(line => line.endsWith('(LISTEN)'))
}

function rowPid(row) {
  const columns = row.trim().split(/\s+/u)
  const pid = Number(columns[1])
  return Number.isSafeInteger(pid) ? pid : undefined
}

function rowPort(row) {
  const name = row.trim().split(/\s+/u).at(-2) ?? ''
  const match = /(?:^|:)(\d+)$/u.exec(name)
  return match ? Number(match[1]) : undefined
}

/** Ports owned by exactly this pid; a foreign listener is never attributed to it. */
export function parseListeningPorts(lsofText, { pid }) {
  return listenerRows(lsofText)
    .filter(row => rowPid(row) === pid)
    .map(rowPort)
    .filter(port => port !== undefined)
}

/** Pid that owns one listening port, or undefined when nothing listens there. */
export function hostingPidForPort(lsofText, port) {
  for (const row of listenerRows(lsofText)) {
    if (rowPort(row) === port) return rowPid(row)
  }
  return undefined
}

/** The packaged Desktop Host command line naming this instance's home or profile. */
export function findHostLine(psText, { profilePath, home }) {
  for (const line of psText.split('\n')) {
    if (!line.includes(HOST_SCRIPT)) continue
    if (profilePath !== undefined && !line.includes(profilePath)) continue
    if (home !== undefined && !line.includes(home)) continue
    return line
  }
  return undefined
}

/** Find the packaged Desktop Host process whose argv names this instance's home or profile. */
export function findHostProcess(psText, options) {
  const line = findHostLine(psText, options)
  if (line === undefined) return undefined
  const pid = Number(line.trim().split(/\s+/u)[0])
  return Number.isSafeInteger(pid) ? pid : undefined
}

/**
 * The profile directory the launcher actually passed to the Host, taken from the
 * observed argv rather than reconstructed from documentation or report text.
 */
export function profilePathFromHostLine(line, { home }) {
  for (const token of line.trim().split(/\s+/u)) {
    if (!token.startsWith(home + '/') || !token.endsWith('/desktop')) continue
    const segments = token.slice(home.length + 1).split('/')
    if (segments.length === 2 || segments.length === 3) return token
  }
  return undefined
}

/** Every packaged Desktop main process matching a pid filter; used to observe the user's own shell. */
export function listDesktopProcesses(psText, { exclude } = {}) {
  const found = []
  for (const line of psText.split('\n')) {
    if (!line.includes('Contents/MacOS/DeepSeek Harness')) continue
    if (line.includes('--expose-internals')) continue
    if (line.includes('--type=')) continue
    if (exclude !== undefined && line.includes(exclude)) continue
    const pid = Number(line.trim().split(/\s+/u)[0])
    if (Number.isSafeInteger(pid)) found.push(pid)
  }
  return found
}
