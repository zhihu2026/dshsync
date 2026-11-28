#!/usr/bin/env node
/**
 * Attach-only acceptance entry. It never launches, quits, installs, upgrades or
 * cleans a Desktop profile, and it never deletes a remote collection. Ordinary
 * cases are planned against the already-running instances; lifecycle cases are
 * reported blocked.
 */
import { runAttachEntry } from './lib/attach-entry.mjs'

function arg(name) {
  const hit = process.argv.find(entry => entry.startsWith(`--${name}=`))
  return hit === undefined ? undefined : hit.slice(name.length + 3)
}

function descriptor(role) {
  const root = arg(`${role.toLowerCase()}-root`)
  const pid = Number(arg(`${role.toLowerCase()}-pid`))
  const hostPid = Number(arg(`${role.toLowerCase()}-host-pid`))
  const hostPort = Number(arg(`${role.toLowerCase()}-port`))
  if (root === undefined || !Number.isSafeInteger(pid) || !Number.isSafeInteger(hostPid) || !Number.isSafeInteger(hostPort)) return null
  return { role, root, instance: role, pid, hostPid, hostPort }
}

const descriptors = [descriptor('A'), descriptor('B')].filter(Boolean)
const cases = String(arg('cases') ?? '').split(',').filter(Boolean)
const expectedDigest = arg('expected-digest')
const execute = process.argv.includes('--execute')

if (descriptors.length !== 2) {
  console.error('attach mode requires explicit --a-root/--a-pid/--a-host-pid/--a-port and the same for B')
  process.exit(2)
}

const result = await runAttachEntry({ descriptors, cases, expectedDigest, execute })
console.log(JSON.stringify({
  status: result.status,
  problems: result.problems,
  supported: result.plan?.supported ?? [],
  blocked: result.plan?.blocked ?? [],
  lifecycle: result.plan?.lifecycle ?? 'none',
}, null, 2))
process.exit(result.status === 'ready' || result.status === 'pass' ? 0 : 1)
