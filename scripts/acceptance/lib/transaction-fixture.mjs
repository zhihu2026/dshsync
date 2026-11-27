import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { readRuntimeState } from './profile-state.mjs'
import { appCli } from './install.mjs'

const run = promisify(execFile)

export class TransactionDriverError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'TransactionDriverError'
    this.code = code
    this.details = details
  }
}

/** Fields any M5 fixture transaction result must carry before acceptance believes it. */
export const TRANSACTION_RESULT_FIELDS = Object.freeze([
  'status', 'targetUntouched', 'previousUsable', 'profileDigestBefore', 'profileDigestAfter',
  'oldVersion', 'enabledOrderBefore', 'enabledOrderAfter', 'remoteWrites', 'journal', 'oldActiveFiber',
])

/** Validate a fixture transaction result without assuming more than M5 promises. */
export function validateTransactionEvidence(result) {
  if (typeof result !== 'object' || result === null) return { ok: false, missing: [...TRANSACTION_RESULT_FIELDS] }
  const missing = []
  if (!['failed', 'rolled-back'].includes(result.status)) missing.push('status(failed|rolled-back)')
  if (result.targetUntouched !== true && result.previousUsable !== true) missing.push('targetUntouched|previousUsable')
  if (typeof result.profileDigestBefore !== 'string' || typeof result.profileDigestAfter !== 'string') missing.push('profileDigest')
  if (result.profileDigestBefore !== result.profileDigestAfter) missing.push('profileDigestChanged')
  if (typeof result.oldVersion !== 'string') missing.push('oldVersion')
  if (JSON.stringify(result.enabledOrderBefore) !== JSON.stringify(result.enabledOrderAfter)) missing.push('enabledOrderChanged')
  if (result.remoteWrites !== 0) missing.push('remoteWrites')
  const journalOk = result.journal?.recorded === true || ['failed', 'rolled-back'].includes(result.journal?.status)
  if (!journalOk) missing.push('journal')
  const fiber = result.oldActiveFiber
  const fiberOk = fiber?.active === true && fiber?.fiberPhase === 'active'
    && typeof fiber?.version === 'string' && fiber.version === result.oldVersion
  if (!fiberOk) missing.push('oldActiveFiber')
  return { ok: missing.length === 0, missing }
}

/**
 * Run M5's fixture transaction driver in a child process against the isolated
 * profile. The entry point is supplied by M5 (never copied into this repo); it
 * must print one JSON result document on stdout.
 */
export async function runTransactionFixtureDriver({ entry, instance, packageName, stageRoot, timeoutMs = 300_000 }) {
  if (typeof entry !== 'string' || !existsSync(entry)) {
    throw new TransactionDriverError('driver-missing', `transaction driver entry not found: ${String(entry)}`)
  }
  // M5's driver requires every input path under the isolated home. The fixture
  // bundle writes no agent files, so a home-local agents/stage path is enough
  // while the Host itself keeps its sibling DSH_AGENTS_HOME.
  const driverAgents = join(instance.home, 'agents')
  const driverStage = stageRoot.startsWith(instance.home + '/') ? stageRoot : join(instance.home, 'state', 'acceptance-stage')
  mkdirSync(driverAgents, { recursive: true, mode: 0o700 })
  mkdirSync(driverStage, { recursive: true, mode: 0o700 })
  const payload = {
    profileDir: instance.profilePath,
    home: instance.home,
    agents: driverAgents,
    appPath: instance.appPath,
    cliPath: appCli(instance.appPath),
    packageName,
    stageRoot: driverStage,
    packageTarballs: (process.env.DSH_SYNC_ACCEPTANCE_TXN_TARBALLS ?? '').split(',').filter(Boolean),
  }
  const { stdout, stderr } = await run(process.execPath, [entry, JSON.stringify(payload)], {
    env: { ...process.env, DSH_HOME: instance.home, DSH_AGENTS_HOME: instance.agents },
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  }).catch(error => ({ stdout: error.stdout ?? '', stderr: error.stderr ?? String(error.message ?? error) }))
  const line = stdout.split('\n').reverse().find(candidate => candidate.trim().startsWith('{'))
  if (line === undefined) throw new TransactionDriverError('driver-no-result', `driver printed no JSON result: ${String(stderr).slice(-500)}`)
  let result
  try {
    result = JSON.parse(line)
  } catch (error) {
    throw new TransactionDriverError('driver-bad-json', `driver result is not JSON: ${String(error.message ?? error)}`)
  }
  if (!Array.isArray(payload.packageTarballs) || payload.packageTarballs.length < 2) {
    throw new TransactionDriverError('tarballs-missing', 'set DSH_SYNC_ACCEPTANCE_TXN_TARBALLS=v1.tgz,v2.tgz for the M5 fixture driver')
  }
  const validation = validateTransactionEvidence(result)
  if (!validation.ok) throw new TransactionDriverError('driver-incomplete', `driver result lacks ${validation.missing.join(', ')}: ${JSON.stringify(result).slice(0, 600)}`, { result })
  const runtime = readRuntimeState({ profileDir: instance.profilePath })
  if (result.oldVersion !== runtime.installed[packageName]) {
    throw new TransactionDriverError('driver-stale-proof', `driver claims ${String(result.oldVersion)} but the profile has ${String(runtime.installed[packageName])}`)
  }
  return result
}
