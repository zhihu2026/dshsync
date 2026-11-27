const STATUSES = new Set(['pass', 'fail', 'blocked', 'skipped'])

/** Create the run report that every scenario appends to. */
export function createReport({ runId, startedAt = Date.now() } = {}) {
  if (typeof runId !== 'string' || runId.length === 0) throw new Error('runId is required')
  return { runId, startedAt, scenarios: [], blocked: [], notes: [] }
}

/**
 * Append one scenario exactly once.
 * A `pass` needs at least one observed evidence row; a `blocked` needs its reason.
 */
export function recordScenario(report, scenario) {
  const { id, title, status, evidence = [], reason, commands = [] } = scenario
  if (typeof id !== 'string' || id.length === 0) throw new Error('scenario id is required')
  if (typeof title !== 'string' || title.length === 0) throw new Error(`scenario ${id} needs a title`)
  if (!STATUSES.has(status)) throw new Error(`scenario ${id} has unknown status ${JSON.stringify(status)}`)
  if (report.scenarios.some(existing => existing.id === id)) throw new Error(`scenario ${id} recorded twice`)
  if (status === 'pass' && !evidence.some(row => row.source === 'observed')) {
    throw new Error(`scenario ${id} cannot pass without observed evidence`)
  }
  if ((status === 'blocked' || status === 'fail') && typeof reason !== 'string') {
    throw new Error(`scenario ${id} ${status} must state a reason`)
  }
  for (const row of evidence) {
    if (!['observed', 'command', 'derived'].includes(row.source)) throw new Error(`scenario ${id} evidence source ${JSON.stringify(row.source)} is not allowed`)
    if (typeof row.detail !== 'string' || row.detail.length === 0) throw new Error(`scenario ${id} evidence needs detail text`)
  }
  const record = { id, title, status, evidence: [...evidence], commands: [...commands], ...(reason === undefined ? {} : { reason }) }
  report.scenarios.push(record)
  if (status === 'blocked') report.blocked.push({ id, reason })
  return record
}

/** Render the report as Markdown; every pass shows the observations that support it. */
export function renderMarkdown(report) {
  const counts = {}
  for (const scenario of report.scenarios) counts[scenario.status] = (counts[scenario.status] ?? 0) + 1
  const lines = [
    `# DSHSYNC acceptance — ${report.runId}`,
    '',
    `Started: ${new Date(report.startedAt).toISOString()}`,
    `Scenarios: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`,
    '',
  ]
  for (const scenario of report.scenarios) {
    lines.push(`## ${scenario.id} — ${scenario.title}`, '', `Status: **${scenario.status}**`, '')
    if (scenario.reason !== undefined) lines.push(`Reason: ${scenario.reason}`, '')
    for (const row of scenario.evidence) lines.push(`- [${row.source}] ${row.detail}`)
    if (scenario.evidence.length > 0) lines.push('')
    for (const command of scenario.commands) lines.push('```', command, '```')
    if (scenario.commands.length > 0) lines.push('')
  }
  for (const note of report.notes) lines.push(`> ${note}`, '')
  lines.push('## Blocked', '')
  if (report.blocked.length === 0) lines.push('None.', '')
  for (const blocked of report.blocked) lines.push(`- ${blocked.id}: ${blocked.reason}`)
  return lines.join('\n') + '\n'
}

/** Serialize the report; callers choose the destination inside their run root. */
export function renderJson(report) {
  return JSON.stringify(report, null, 2) + '\n'
}
