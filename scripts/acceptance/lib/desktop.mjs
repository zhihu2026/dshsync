import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { findHostLine, findHostProcess, profilePathFromHostLine, readListenerTable, readProcessTable, parseListeningPorts } from './process-scan.mjs'
import { parseBrowserSessionSecret } from './credentials.mjs'

export const DEFAULT_APP = '/Applications/DeepSeek Harness.app'

/** Read the installed bundle version from its Info.plist (the About box authority). */
export function readAppVersion(appPath = DEFAULT_APP) {
  try {
    return execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(appPath, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

/** Refuse to write anything whose parent root is not this run's root. */
export function assertPathsWithinRun({ run, paths }) {
  const root = run.root.endsWith('/') ? run.root : run.root + '/'
  for (const [key, value] of Object.entries(paths)) {
    if (typeof value !== 'string' || !value.startsWith(root)) throw new Error(`${key} ${String(value)} escapes the run root`)
  }
  return true
}

/** Record a fresh workspace into the instance home so the packaged app never seeds the user's Documents. */
export function preseedWorkspace(instance) {
  const storages = join(instance.home, 'storages')
  mkdirSync(storages, { recursive: true, mode: 0o700 })
  const storage = join(storages, 'workspace.json')
  const timestamp = new Date().toISOString()
  try {
    writeFileSync(storage, JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-acceptance'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { 'ws-acceptance': {
        path: instance.workspace, title: 'acceptance-workspace', sessionIds: [], createdAt: timestamp, updatedAt: timestamp,
      } } },
    }, null, 2), { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
}

/** Describe one isolated Desktop instance; nothing here refers to the installed user profile. */
export function createInstance({ run, id, appPath = DEFAULT_APP }) {
  const home = run.paths[`home${id}`]
  assertPathsWithinRun({ run, paths: { home, agents: run.paths[`agents${id}`], userData: run.paths[`userData${id}`], workspace: run.paths[`workspace${id}`] } })
  return {
    id,
    appPath,
    binary: join(appPath, 'Contents', 'MacOS', 'DeepSeek Harness'),
    home,
    agents: run.paths[`agents${id}`],
    userData: run.paths[`userData${id}`],
    workspace: run.paths[`workspace${id}`],
    cache: run.paths[`cache${id}`],
    log: run.paths[`log${id}`],
    credentialsPath: join(home, '.credentials.yaml'),
    profilePath: null,
    lockPath: join(run.paths[`userData${id}`], 'SingletonLock'),
    appVersion: readAppVersion(appPath),
  }
}

/** Start one instance as a direct binary launch so DSH_* environment reaches it. */
export function launchInstance(instance) {
  instance.hostPid = undefined
  instance.hostPort = undefined
  instance.credentialsSecret = undefined
  preseedWorkspace(instance)
  const logFd = openSync(instance.log, 'a', 0o600)
  const child = spawn(instance.binary, [
    `--user-data-dir=${instance.userData}`,
    `--disk-cache-dir=${instance.cache}`,
    '--use-mock-keychain',
  ], {
    env: {
      ...process.env,
      DSH_HOME: instance.home,
      DSH_AGENTS_HOME: instance.agents,
      DSH_DESKTOP_UPDATE_CHECK_INTERVAL_MS: String(24 * 60 * 60 * 1000),
      ...(instance.envExtra ?? {}),
    },
    stdio: ['ignore', logFd, logFd],
    detached: true,
  })
  closeSync(logFd)
  child.unref()
  instance.stopped = false
  instance.mainPid = child.pid
  return instance
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

/** Wait until the instance Host answers on a loopback port and its credential is readable. */
export async function waitReady(instance, { timeoutMs = 120_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let hostPid
  while (Date.now() < deadline) {
    const table = readProcessTable()
    const line = findHostLine(table, { home: instance.home })
    hostPid = line === undefined ? undefined : Number(line.trim().split(/\s+/u)[0])
    if (line !== undefined) {
      const observed = profilePathFromHostLine(line, { home: instance.home })
      if (observed !== undefined) instance.profilePath = observed
    }
    if (hostPid !== undefined) {
      const ports = parseListeningPorts(readListenerTable(), { pid: hostPid })
      if (ports.length > 0) {
        instance.hostPid = hostPid
        instance.hostPort = ports[0]
        break
      }
    }
    await delay(1000)
  }
  if (instance.hostPort === undefined) throw new Error(`instance ${instance.id} did not open a Host port`)
  if (instance.profilePath === null || !instance.profilePath.startsWith(instance.home + '/')) {
    throw new Error(`instance ${instance.id} profile directory was not observed under its own home`)
  }
  while (Date.now() < deadline) {
    if (existsSync(instance.credentialsPath)) {
      const parsed = parseBrowserSessionSecret(readFileSync(instance.credentialsPath, 'utf8'))
      if (parsed.secret !== null) {
        instance.credentialsSecret = parsed.secret
        instance.credentialsMode = statSync(instance.credentialsPath).mode & 0o777
        instance.hostUrl = `http://127.0.0.1:${instance.hostPort}`
        return instance
      }
    }
    await delay(500)
  }
  throw new Error(`instance ${instance.id} never wrote its browser-session credential`)
}

function processAlive(pid) {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Stop one instance (host first, then the shell) and remove its singleton lock residue. */
export async function stopInstance(instance, { timeoutMs = 15_000 } = {}) {
  if (instance.stopped === true) return instance
  for (const pid of [instance.hostPid, instance.mainPid]) {
    if (pid === undefined) continue
    try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && [instance.hostPid, instance.mainPid].some(pid => processAlive(pid))) await delay(500)
  for (const pid of [instance.hostPid, instance.mainPid]) {
    if (processAlive(pid)) {
      try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    }
  }
  await delay(1500)
  for (const pid of [instance.hostPid, instance.mainPid]) {
    if (pid !== undefined && processAlive(pid)) throw new Error(`instance ${instance.id} pid ${pid} survived shutdown`)
  }
  instance.stopped = true
  return instance
}

/**
 * Assert the invariants that make two Desktops genuinely isolated: distinct home,
 * agents, Electron data, workspace and ports, owner-only credentials, own singleton lock.
 */
export function assertDesktopIsolation(instances, { withinRoot } = {}) {
  const problems = []
  if (instances.length < 2) problems.push('fewer than two instances')
  const root = withinRoot === undefined ? undefined : withinRoot.endsWith('/') ? withinRoot : withinRoot + '/'
  for (let i = 0; i < instances.length; i += 1) {
    const instance = instances[i]
    if (root !== undefined) {
      for (const key of ['home', 'agents', 'userData', 'workspace']) {
        if (!instance[key].startsWith(root)) problems.push(`instance ${instance.id} ${key} is outside the run root`)
      }
    }
    if ((instance.credentialsMode & 0o777) !== 0o600) problems.push(`instance ${instance.id} credentials are not owner-only`)
    if (!instance.lockPath.startsWith(instance.userData + '/')) problems.push(`instance ${instance.id} singleton lock is outside its Electron data`)
    if (instance.hostPort === undefined || instance.hostPid === undefined) problems.push(`instance ${instance.id} has no host`)
  }
  for (let i = 0; i < instances.length; i += 1) {
    for (let j = i + 1; j < instances.length; j += 1) {
      const a = instances[i]
      const b = instances[j]
      const labels = {
        home: 'home', agents: 'agent root', userData: 'Electron user data',
        workspace: 'workspace', credentialsPath: 'credentials', lockPath: 'the Electron singleton lock',
      }
      for (const [key, label] of Object.entries(labels)) {
        if (a[key] === b[key]) problems.push(`${a.id} and ${b.id} share ${label}`)
      }
      if (a.hostPort === b.hostPort) problems.push(`${a.id} and ${b.id} share host port`)
      if (a.hostPid === b.hostPid) problems.push(`${a.id} and ${b.id} share host process`)
    }
  }
  return problems
}

/** Launch isolated instances and return them after all Hosts answer. */
export async function launchIsolatedDesktops({ run, timeoutMs = 180_000, ids = ['A', 'B'], appPaths = [], makeInstance = createInstance, launch = launchInstance, wait = waitReady, stop = stopIsolatedDesktops } = {}) {
  if (ids.length < 2 || new Set(ids).size !== ids.length || ids.some(id => !['A', 'B', 'C'].includes(id))) {
    throw new Error('isolated Desktop IDs must be distinct members of A, B, C')
  }
  const instances = ids.map((id, index) => makeInstance({ run, id, appPath: appPaths[index] ?? DEFAULT_APP }))
  try {
    for (const instance of instances) launch(instance)
    await Promise.all(instances.map(instance => wait(instance, { timeoutMs })))
  } catch (error) {
    try { await stop(instances) } catch {
      const failure = new Error('isolated desktop cleanup was not confirmed')
      failure.cleanupUnconfirmed = true
      throw failure
    }
    throw error
  }
  return instances
}

/** Stop every instance, swallowing per-instance cleanup errors into one diagnostic. */
export async function stopIsolatedDesktops(instances) {
  const errors = []
  for (const instance of instances ?? []) {
    try {
      await stopInstance(instance)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (errors.length > 0) throw new Error(errors.join('; '))
  return true
}

/** Restart one instance on the same roots, optionally with another authentic app bundle. */
export async function relaunchInstance(instance, { appPath = instance.appPath, timeoutMs = 120_000 } = {}) {
  await stopInstance(instance)
  clearSingletonResidue(instance)
  instance.appPath = appPath
  instance.binary = join(appPath, 'Contents', 'MacOS', 'DeepSeek Harness')
  instance.appVersion = readAppVersion(appPath)
  instance.hostPid = undefined
  instance.hostPort = undefined
  instance.profilePath = null
  instance.credentialsSecret = undefined
  launchInstance(instance)
  return await waitReady(instance, { timeoutMs })
}

/** Remove Electron singleton residue from an instance's own data directory. */
export function clearSingletonResidue(instance) {
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    const path = join(instance.userData, name)
    if (existsSync(path)) {
      try { unlinkSync(path) } catch { /* already gone */ }
    }
  }
}
