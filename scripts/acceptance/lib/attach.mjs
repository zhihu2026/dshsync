import { listDesktopProcesses, parseListeningPorts, readListenerTable, readProcessTable } from './process-scan.mjs'

/**
 * Attach-only discovery: find already-running isolated Desktop instances that
 * belong to an acceptance root, without touching them. Nothing here launches,
 * stops, signals or writes to any process; it only reads the process and
 * listener tables.
 */
export function findAcceptanceInstanceCandidates(psText, { acceptanceRoot }) {
  if (typeof acceptanceRoot !== 'string' || !acceptanceRoot.startsWith('/')) {
    throw new Error('an absolute acceptance root is required')
  }
  const candidates = []
  for (const line of psText.split('\n')) {
    if (!line.includes('Contents/MacOS/DeepSeek Harness')) continue
    if (line.includes('--expose-internals') || line.includes('--type=')) continue
    if (!line.includes(acceptanceRoot)) continue
    const columns = line.trim().split(/\s+/u)
    const pid = Number(columns[0])
    if (!Number.isSafeInteger(pid)) continue
    const userData = /--user-data-dir=(\S+)/u.exec(line)?.[1] ?? null
    const instance = /\/instances\/([A-Z])\//u.exec(userData ?? '')?.[1] ?? null
    candidates.push({ pid, instance, userData, command: line.trim() })
  }
  return candidates
}

/** The owner Host process (the one with --expose-internals) under one instance home. */
export function findOwnerHostProcess(psText, { pid }) {
  const children = new Map()
  for (const line of psText.split('\n')) {
    const columns = line.trim().split(/\s+/u)
    const child = Number(columns[0])
    const parent = Number(columns[1])
    if (!Number.isSafeInteger(child) || !Number.isSafeInteger(parent)) continue
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(child)
  }
  const queue = [pid]
  const seen = new Set()
  while (queue.length > 0) {
    const current = queue.shift()
    if (seen.has(current)) continue
    seen.add(current)
    for (const child of children.get(current) ?? []) {
      const line = psText.split('\n').find(entry => entry.trim().startsWith(`${String(child)} `))
      if (line !== undefined && line.includes('--expose-internals')) return child
      queue.push(child)
    }
  }
  return undefined
}

/** Describe the read-only facts an attachment needs about one candidate. */
export function describeAttachedCandidate({ psText, lsofText, candidate }) {
  const hostPid = findOwnerHostProcess(psText, { pid: candidate.pid })
  const ports = hostPid === undefined ? [] : parseListeningPorts(lsofText, { pid: hostPid })
  return {
    pid: candidate.pid,
    instance: candidate.instance,
    userData: candidate.userData,
    hostPid: hostPid ?? null,
    hostPorts: ports,
  }
}

/** Read the currently running Desktop processes without controlling any of them. */
export function observeRunningDesktops({ acceptanceRoot } = {}) {
  const psText = readProcessTable()
  const lsofText = readListenerTable()
  if (acceptanceRoot === undefined) return { desktops: listDesktopProcesses(psText), candidates: [] }
  const candidates = findAcceptanceInstanceCandidates(psText, { acceptanceRoot })
  return {
    desktops: listDesktopProcesses(psText),
    candidates: candidates.map(candidate => describeAttachedCandidate({ psText, lsofText, candidate })),
  }
}

/**
 * Validate an attachable pair from observed metadata only. Any missing fact is
 * reported as a concrete reason; nothing here launches, restarts or stops an
 * instance, so an incomplete pair can only be reported, never repaired.
 */
export function validateAttachedPair(candidates, { acceptanceRoot }) {
  const problems = []
  const byInstance = new Map()
  for (const candidate of candidates ?? []) {
    if (!['A', 'B'].includes(candidate?.instance ?? '')) continue
    if (byInstance.has(candidate.instance)) problems.push(`duplicate instance ${candidate.instance}`)
    byInstance.set(candidate.instance, candidate)
  }
  for (const id of ['A', 'B']) {
    const candidate = byInstance.get(id)
    if (candidate === undefined) { problems.push(`instance ${id} is not running under the acceptance root`); continue }
    if (typeof candidate.userData !== 'string' || !candidate.userData.startsWith(`${acceptanceRoot}/instances/${id}/`)) {
      problems.push(`instance ${id} does not use its own acceptance user-data directory`)
    }
    if (candidate.hostPid === null || candidate.hostPid === undefined) problems.push(`instance ${id} has no owner host process`)
    if (!Array.isArray(candidate.hostPorts) || candidate.hostPorts.length !== 1) problems.push(`instance ${id} does not expose exactly one owner port`)
  }
  const [a, b] = [byInstance.get('A'), byInstance.get('B')]
  if (a !== undefined && b !== undefined) {
    if (a.userData === b.userData) problems.push('instances share one user-data directory')
    if (a.hostPorts?.[0] !== undefined && a.hostPorts[0] === b.hostPorts?.[0]) problems.push('instances share one owner port')
  }
  return { ok: problems.length === 0, problems, pair: problems.length === 0 ? { A: a, B: b } : null }
}
