import { findAcceptanceInstanceCandidates, findOwnerHostProcess } from './attach.mjs'
import { parseListeningPorts } from './process-scan.mjs'

const LIFECYCLE_ACTIONS = ['launch', 'quit', 'kill', 'relaunch', 'install', 'upgrade', 'cleanupProfile', 'forgetWebDav']

/** Attach mode never performs a lifecycle action; this guard makes that explicit. */
export function assertNoLifecycleActions(actions) {
  const offending = (actions ?? []).filter(action => LIFECYCLE_ACTIONS.includes(action))
  if (offending.length > 0) throw new Error(`a lifecycle action is not allowed in attach mode: ${offending.join(', ')}`)
  return true
}

/**
 * Collect the instances named by explicit descriptors. A descriptor must match
 * the observed process, its owner host and the port that host owns; nothing is
 * discovered implicitly and nothing is started.
 */
export function collectAttachedInstances(psText, lsofText, { descriptors }) {
  const instances = []
  const problems = []
  for (const descriptor of descriptors ?? []) {
    // The role is the acceptance role; the instance letter is only the
    // observed directory name and may repeat across independent roots.
    const candidate = findAcceptanceInstanceCandidates(psText, { acceptanceRoot: descriptor.root })
      .find(entry => entry.pid === descriptor.pid)
    if (candidate === undefined) {
      problems.push(`role ${descriptor.role}: pid ${String(descriptor.pid)} is not running under ${descriptor.root}`)
      continue
    }
    const hostPid = findOwnerHostProcess(psText, { pid: descriptor.pid })
    if (hostPid !== descriptor.hostPid) {
      problems.push(`role ${descriptor.role}: owner host ${String(descriptor.hostPid ?? 'none')} does not match the observed host ${String(hostPid ?? 'none')}`)
      continue
    }
    const ports = parseListeningPorts(lsofText, { pid: descriptor.hostPid })
    if (!ports.includes(descriptor.hostPort)) {
      problems.push(`role ${descriptor.role}: port ${String(descriptor.hostPort)} is not owned by the host process`)
      continue
    }
    const home = `${descriptor.root}/instances/${candidate.instance}/home`
    instances.push({
      role: descriptor.role,
      root: descriptor.root,
      instance: candidate.instance,
      pid: descriptor.pid,
      hostPid: descriptor.hostPid,
      hostPort: descriptor.hostPort,
      userData: candidate.userData,
      home,
      agents: `${descriptor.root}/instances/${candidate.instance}/agents`,
      workspace: `${descriptor.root}/instances/${candidate.instance}/workspace`,
      profilePath: `${home}/profiles/desktop`,
      attached: true,
    })
  }
  const roles = instances.map(entry => entry.role)
  if (new Set(roles).size !== roles.length) problems.push('two descriptors claim the same acceptance role')
  const homes = instances.map(entry => entry.home)
  const ports = instances.map(entry => entry.hostPort)
  if (new Set(homes).size !== homes.length) problems.push('the attached instances share one home')
  if (new Set(ports).size !== ports.length) problems.push('the attached instances share one owner port')
  return { instances, problems }
}

const LIFECYCLE_CASES = {
  P7: 'the version-upgrade case needs a lifecycle action on the attached instance',
  P8: 'the rollback case needs an in-product transaction and a restart',
  N0: 'the native page case needs an interactive window on the attached instance',
  P15: 'the exact-source transition needs a package installation on the attached instance',
  P20: 'the managed portable field needs a managed install on the attached instance',
}

/** Plan an attach-only run: ordinary cases run as-is, lifecycle cases are blocked. */
export function attachPlan({ instances, cases }) {
  const attached = (instances ?? []).filter(instance => instance.attached === true)
  const supported = []
  const blocked = []
  for (const id of cases ?? []) {
    const reason = LIFECYCLE_CASES[id]
    if (reason !== undefined) blocked.push({ id, reason })
    else if (attached.length < 2) blocked.push({ id, reason: 'two attached isolated instances are required' })
    else supported.push(id)
  }
  return { actions: [], supported, blocked, lifecycle: 'none' }
}

/**
 * Guard a case that would need a restart, a new package or an interactive
 * window: it is flagged as unavailable instead of being forced.
 */
export function guardLifecycleCase(id, reasons = []) {
  const known = LIFECYCLE_CASES[id]
  if (known === undefined && reasons.length === 0) return { id, available: true, reason: null }
  return { id, available: false, reason: known ?? reasons.join('; ') }
}
