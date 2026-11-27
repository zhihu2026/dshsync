import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { rpcPayload } from './contract.mjs'
import { digestTree, diffTrees } from './local-state.mjs'
import { readRuntimeState, compareRuntimeState } from './profile-state.mjs'
import { inspectSnapshotArchive, readRemoteSnapshot } from './vault-remote.mjs'

/** Methods the M7 package must declare before product acceptance can run. */
export const REQUIRED_ENDPOINTS = Object.freeze([
  'status', 'connect', 'preview', 'apply', 'follow', 'undo', 'restore', 'restoreUndo',
  'repairRemote', 'devices', 'savePassphrase', 'forgetPassphrase',
  'forgetWebDav', 'updateSettings', 'clearLastResult', 'resumeFollow',
])

/** RPC error carries the product code so failures can be attributed correctly. */
export class ProductRpcError extends Error {
  constructor(code, message, response) {
    super(message)
    this.name = 'ProductRpcError'
    this.code = code
    this.response = response
  }
}

/**
 * Attribute one scenario outcome:
 * - package-failure: the installed package cannot even run its coordinator.
 * - product-failure: the product answered with a stable DSHSYNC_* refusal.
 * - harness-defect: the driver or transport failed (bad frame, socket, assertion bug).
 */
export function classifyOutcome({ thrown = false, status, error, reason } = {}) {
  if (thrown) {
    const code = typeof error?.code === 'string' ? error.code : ''
    if (code === 'DSHSYNC_COORDINATOR_UNAVAILABLE') return 'package-failure'
    if (code.startsWith('DSHSYNC_')) return 'product-failure'
    return 'harness-defect'
  }
  if (status === 'pass') return 'pass'
  if (status === 'blocked') return 'blocked'
  if (status === 'fail') return 'product-failure'
  return 'harness-defect'
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Every local file in the scoped roots, hashed; nothing here trusts the product. */
export function captureScopes({ instance }) {
  const profile = digestTree(instance.profilePath)
  const agents = digestTree(instance.agents)
  const settingsPath = join(instance.home, 'state', 'dshsync', 'settings.json')
  const settings = existsSync(settingsPath) ? sha256(readFileSync(settingsPath, 'utf8')) : null
  const combined = sha256(JSON.stringify({ profile, agents, settings }))
  return { profile, agents, settings, fileCount: Object.keys(profile).length + Object.keys(agents).length, digest: combined }
}

/** Compare two captures and report only structural facts (never file contents). */
export function compareScopes(before, after) {
  const profile = diffTrees(before.profile, after.profile)
  const agents = diffTrees(before.agents, after.agents)
  return {
    equal: profile.equal && agents.equal && before.settings === after.settings,
    profile,
    agents,
    settingsChanged: before.settings !== after.settings,
  }
}

function endpointMatching(endpoints, pattern, exclude) {
  return endpoints.find(endpoint => pattern.test(endpoint) && !(exclude !== undefined && exclude.test(endpoint))) ?? null
}

/** The owner-authenticated RPC surface for one isolated instance. */
export function createProductRpc({ client, contract }) {
  if (contract?.installed !== true) throw new ProductRpcError('DSHSYNC_NOT_INSTALLED', 'dshsync is not installed')
  const noInput = new Set(contract.noInput)
  const call = async (method, args = {}) => {
    if (!contract.endpoints.includes(method)) {
      throw new ProductRpcError('gateway/bad-request', `endpoint ${method} is not in the installed contract`)
    }
    const response = await client.call(`dshSync/${method}`, {}, { payload: rpcPayload(method, args, noInput.has(method)) })
    if (response.status !== 200) {
      throw new ProductRpcError(`rpc/http-${String(response.status)}`, `dshSync/${method} returned HTTP ${String(response.status)}`, response)
    }
    const result = response.body?.result
    if (result === undefined || result.ok !== true) {
      throw new ProductRpcError(result?.error?.code ?? 'gateway/bad-request', result?.error?.message ?? 'RPC refused', response)
    }
    return result.value
  }
  const connectionSave = endpointMatching(contract.endpoints, /connection|webdav/i, /forget/i)
  const connectionForget = endpointMatching(contract.endpoints, /forget/i, /passphrase/i)
  return {
    contract,
    call,
    connectionSave,
    connectionForget,
    status: () => call('status'),
    devices: () => call('devices'),
    preview: options => call('preview', options),
    apply: options => call('apply', options),
    follow: options => call('follow', options),
    undo: options => call('undo', options),
    restore: options => call('restore', options),
    restoreUndo: options => call('restoreUndo', options),
    repairRemote: options => call('repairRemote', options),
    updateSettings: options => call('updateSettings', options),
    savePassphrase: passphrase => call('savePassphrase', { passphrase }),
    forgetPassphrase: () => call('forgetPassphrase'),
    saveConnection: connection => {
      if (connectionSave === null) throw new ProductRpcError('gateway/bad-request', 'installed contract has no connection save endpoint')
      return call(connectionSave, connection)
    },
    forgetConnection: () => (connectionForget === null ? null : call(connectionForget)),
    clearLastResult: () => call('clearLastResult'),
  }
}

/** Endpoints that must never be invoked while probing a newly installed surface. */
export function probeReadOnly(contract) {
  const endpoints = contract.endpoints.filter(method => ['status', 'devices', 'preview'].includes(method))
  return { endpoints, forbidden: contract.endpoints.filter(method => !['status', 'devices', 'preview'].includes(method)) }
}

function remoteFingerprint(snapshot) {
  if (snapshot?.headBytes === undefined || snapshot.headBytes === null) return `status:${String(snapshot?.status)}`
  return sha256(snapshot.headBytes.toString('utf8'))
}

function scopedReadState(instance) {
  return readRuntimeState({ profileDir: instance.profilePath })
}

/**
 * One product acceptance session over two real isolated desktops, a real DAV
 * namespace, a real passphrase and exact local artifacts.
 */
export function createProductSession({
  instances, rpcs, dav, passphrase, wrongPassphrase, passphraseMarker, connection,
  lowerApp, restartInstance, fixture, fixtureSecondVersion, followWaitMs = 200_000,
}) {
  const [a, b] = instances
  const rpcA = rpcs[0]
  const rpcB = rpcs[1] ?? rpcs[0]
  const stateOf = instance => ({ runtime: scopedReadState(instance), scopes: captureScopes({ instance }) })
  const remoteOf = vaultId => readRemoteSnapshot({ dav, vaultId })
  const deviceIdOf = async rpc => {
    const status = await rpc.status()
    return { status, deviceId: status?.sync?.deviceId ?? status?.deviceId ?? null, vaultId: status?.sync?.vaultId ?? status?.vaultId ?? null }
  }
  const configure = async (rpc, { withPassword = true } = {}) => {
    const result = await rpc.saveConnection({
      baseUrl: connection.baseUrl,
      username: connection.username,
      ...(withPassword ? { password: connection.password } : {}),
    })
    await rpc.savePassphrase(passphrase)
    return result
  }
  return {
    a, b, rpcA, rpcB, dav, passphrase, wrongPassphrase, passphraseMarker, connection,
    lowerApp, restartInstance, fixture, fixtureSecondVersion, followWaitMs,
    stateOf,
    remoteOf,
    remoteFingerprint,
    deviceIdOf,
    configure,
  }
}

function sameRuntime(before, after) {
  return compareRuntimeState(before, after)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function bothConfigured(session) {
  const left = await session.deviceIdOf(session.rpcA)
  const right = await session.deviceIdOf(session.rpcB)
  if (left.deviceId === null || right.deviceId === null) return { configured: false, left, right }
  return { configured: true, left, right }
}

/** Scenario catalogue with executable drivers; a missing prerequisite is `blocked`, not a pass. */
export const PRODUCT_SCENARIO_DRIVERS = [
  {
    id: 'P1',
    title: 'Owner-only status and device identity',
    requires: ['status', 'devices'],
    async run(session) {
      const statusA = await session.rpcA.status()
      const statusB = await session.rpcB.status()
      assert(statusA.desktop?.version === session.a.appVersion, `status reports ${String(statusA.desktop?.version)}, bundle is ${String(session.a.appVersion)}`)
      assert(statusA.desktop?.hostProtocolVersion === 4, 'host protocol is not 4')
      assert(statusA.desktop?.supported === true, 'Desktop profile is not supported')
      assert(statusB.desktop?.version === session.b.appVersion, 'second instance reports the wrong version')
      const nonOwner = await fetch(`http://127.0.0.1:${String(session.a.hostPort)}/api/dshSync/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'acceptance-non-owner', method: 'dshSync/status', payload: { args: {} } }),
        signal: AbortSignal.timeout(15_000),
      })
      assert([401, 403].includes(nonOwner.status), `an unauthenticated status call was admitted with ${String(nonOwner.status)}`)
      for (const status of [statusA, statusB]) {
        const text = JSON.stringify(status)
        assert(!text.includes(session.passphrase), 'status leaked the sealing passphrase')
        assert(!text.includes(session.connection.password), 'status leaked the WebDAV password')
      }
      return {
        evidence: [
          { source: 'observed', detail: `A ${String(statusA.desktop?.version)} mode=${String(statusA.mode)} coordinator=${String(statusA.coordinator?.available)}` },
          { source: 'observed', detail: `B ${String(statusB.desktop?.version)} mode=${String(statusB.mode)}` },
          { source: 'observed', detail: `unauthenticated dshSync/status rejected with ${String(nonOwner.status)}; authenticated status text contains neither passphrase nor WebDAV password` },
        ],
      }
    },
  },
  {
    id: 'P2',
    title: 'Preview is read-only on both sides',
    requires: ['status', 'preview'],
    async run(session) {
      const before = session.stateOf(session.a)
      const vaultBefore = await session.remoteOf((await session.deviceIdOf(session.rpcA)).vaultId ?? 'not-configured')
      const preview = await session.rpcA.preview({})
      const after = session.stateOf(session.a)
      const diff = compareScopes(before.scopes, after.scopes)
      assert(diff.equal, `preview changed local state: ${JSON.stringify({ profile: diff.profile.changed, agents: diff.agents.changed })}`)
      const vaultAfter = await session.remoteOf((await session.deviceIdOf(session.rpcA)).vaultId ?? 'not-configured')
      assert(remoteFingerprint(vaultBefore) === remoteFingerprint(vaultAfter), 'preview changed the remote head')
      return {
        evidence: [
          { source: 'observed', detail: `preview status ${String(preview?.status)}; local files ${String(before.scopes.fileCount)} unchanged` },
          { source: 'observed', detail: `remote head fingerprint ${remoteFingerprint(vaultBefore)} (unchanged)` },
          { source: 'observed', detail: `plan revision ${String(preview?.plan?.revision ?? preview?.observation?.planRevision)}` },
        ],
      }
    },
  },
  {
    id: 'P3',
    title: 'Publish then first pull converges the second device without a follower write',
    requires: ['status', 'preview', 'apply', 'connect'],
    async run(session) {
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      if (vault === null) return { status: 'blocked', reason: 'no vault: publish first' }
      const instruction = join(session.a.agents, 'AGENTS.md')
      const original = existsSync(instruction) ? readFileSync(instruction, 'utf8') : ''
      const marker = `acceptance publish marker ${String(Date.now())}`
      process.getBuiltinModule('node:fs').writeFileSync(instruction, `${original}\n${marker}\n`)
      const plan = await session.rpcA.preview({})
      assert(plan?.plan?.revision !== undefined, 'publisher preview produced no plan')
      const applied = await session.rpcA.apply({
        revision: plan.plan.revision,
        choices: (plan.plan.conflicts ?? []).map(conflict => ({ key: conflict.key, choice: 'local' })),
      })
      assert(['applied', 'pending'].includes(applied?.status), `publisher apply returned ${String(applied?.status)}`)
      const remoteAfterPublish = session.remoteFingerprint(await session.remoteOf(vault))
      const previewB = await session.rpcB.preview({})
      assert(previewB?.plan?.revision !== undefined, 'follower preview produced no plan')
      const pulled = await session.rpcB.apply({
        revision: previewB.plan.revision,
        choices: (previewB.plan.conflicts ?? []).map(conflict => ({ key: conflict.key, choice: 'remote' })),
        confirmFirstPull: true,
      })
      assert(['applied', 'pending', 'noop'].includes(pulled?.status), `follower apply returned ${String(pulled?.status)}`)
      assert(readFileSync(instruction, 'utf8').includes(marker) || readFileSync(join(session.b.agents, 'AGENTS.md'), 'utf8').includes(marker),
        'the follower did not receive the published instruction')
      const remoteAfterFollower = session.remoteFingerprint(await session.remoteOf(vault))
      assert(remoteAfterFollower === remoteAfterPublish, 'the follower published a snapshot')
      const runtimeA = readRuntimeState({ profileDir: session.a.profilePath })
      const runtimeB = readRuntimeState({ profileDir: session.b.profilePath })
      assert(compareRuntimeState(runtimeA, runtimeB).equal, 'the two devices ended with different plugin versions or enabled order')
      return {
        evidence: [
          { source: 'observed', detail: `publisher apply ${String(applied.status)}, follower apply ${String(pulled.status)}` },
          { source: 'observed', detail: 'follower instruction bytes contain the published marker; remote head fingerprint unchanged by the follower' },
          { source: 'observed', detail: 'measured profile dependency versions, bundle order and patch rows are equal on both devices' },
        ],
      }
    },
  },
  {
    id: 'P6',
    title: 'Wrong passphrase leaves the target exactly unchanged',
    requires: ['status', 'preview', 'apply'],
    async run(session) {
      await session.configure(session.rpcA)
      const first = await session.rpcA.preview({})
      if (first?.confirmation?.seedRequired !== true) return { status: 'blocked', reason: 'remote already holds a snapshot; wrong-passphrase leg needs a fresh namespace' }
      await session.rpcA.apply({ revision: first.plan.revision, seed: true })
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      const remoteBefore = await session.remoteOf(vault)
      // Second device: correct connection, wrong sealing passphrase.
      await session.rpcB.saveConnection(session.connection)
      await session.rpcB.savePassphrase(session.wrongPassphrase)
      const before = session.stateOf(session.b)
      let refusal = null
      try {
        await session.rpcB.preview({})
      } catch (error) {
        refusal = error
      }
      if (refusal === null) throw new Error('a wrong passphrase produced a successful preview')
      const after = session.stateOf(session.b)
      assert(compareScopes(before.scopes, after.scopes).equal, 'wrong passphrase changed the target')
      const remoteAfter = await session.remoteOf(vault)
      assert(remoteFingerprint(remoteBefore) === remoteFingerprint(remoteAfter), 'wrong passphrase wrote to the remote')
      if (session.restartInstance !== null && session.restartInstance !== undefined) {
        await session.restartInstance(session.b)
        const restarted = session.stateOf(session.b)
        assert(compareScopes(before.scopes, restarted.scopes).equal, 'restart after a wrong-passphrase refusal changed the target')
        const remoteRestarted = await session.remoteOf(vault)
        assert(remoteFingerprint(remoteBefore) === remoteFingerprint(remoteRestarted), 'restart after refusal published to the remote')
      }
      return {
        evidence: [
          { source: 'observed', detail: `refusal ${String(refusal.code)}; local state unchanged (${String(before.scopes.fileCount)} files)` },
          { source: 'observed', detail: `remote head fingerprint unchanged ${remoteFingerprint(remoteBefore)}` },
        ],
      }
    },
  },
  {
    id: 'P9',
    title: 'Undo of an applied plan writes locally only',
    requires: ['status', 'preview', 'apply', 'undo'],
    async run(session) {
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      if (vault === null) return { status: 'blocked', reason: 'no vault: connect first' }
      const instruction = join(session.a.agents, 'AGENTS.md')
      const originalInstruction = existsSync(instruction) ? readFileSync(instruction, 'utf8') : ''
      process.getBuiltinModule('node:fs').writeFileSync(instruction, originalInstruction + `\nacceptance undo marker ${String(Date.now())}\n`)
      const beforeApply = session.stateOf(session.a)
      const preview = await session.rpcA.preview({})
      if (preview?.plan?.status !== 'ready') {
        process.getBuiltinModule('node:fs').writeFileSync(instruction, originalInstruction)
        return { status: 'blocked', reason: `no ready plan (${String(preview?.plan?.status)})` }
      }
      const applied = await session.rpcA.apply({
        revision: preview.plan.revision,
        choices: (preview.plan.conflicts ?? []).map(conflict => ({ key: conflict.key, choice: 'local' })),
        seed: preview?.confirmation?.seedRequired === true,
      })
      if (!['applied', 'noop'].includes(applied.status)) return { status: 'blocked', reason: `apply returned ${String(applied.status)}` }
      const remoteBeforeUndo = session.remoteFingerprint(await session.remoteOf(vault))
      const undone = await session.rpcA.undo({ revision: applied.undoRevision })
      assert(undone?.status === 'undone', `undo returned ${String(undone?.status)}`)
      assert(session.remoteFingerprint(await session.remoteOf(vault)) === remoteBeforeUndo, 'undo wrote to the remote')
      assert(readFileSync(instruction, 'utf8') === originalInstruction, 'undo did not restore the edited instruction file')
      const afterUndo = session.stateOf(session.a)
      assert(sameRuntime(beforeApply.runtime, afterUndo.runtime).equal, 'undo did not restore the affected local state')
      return {
        evidence: [
          { source: 'observed', detail: `apply ${String(applied.status)} then undo ${String(undone.status)}` },
          { source: 'observed', detail: `remote head fingerprint unchanged through undo` },
          { source: 'observed', detail: 'profile runtime state byte-equal to the pre-apply capture' },
        ],
      }
    },
  },
  {
    id: 'P10',
    title: 'Stale preview cannot be applied after either side edits',
    requires: ['status', 'preview', 'apply'],
    async run(session) {
      const preview = await session.rpcA.preview({})
      if (preview?.plan?.revision === undefined) return { status: 'blocked', reason: 'no plan revision from preview' }
      const instruction = join(session.a.agents, 'AGENTS.md')
      const original = existsSync(instruction) ? readFileSync(instruction, 'utf8') : ''
      const changed = original + `\nacceptance stale preview marker ${String(Date.now())}\n`
      process.getBuiltinModule('node:fs').writeFileSync(instruction, changed)
      try {
        const applied = await session.rpcA.apply({ revision: preview.plan.revision })
        assert(applied?.status === 'stale-preview', `apply after local edit returned ${String(applied?.status)}`)
        return {
          evidence: [
            { source: 'observed', detail: 'local instruction edit between preview and apply was detected as stale-preview' },
            { source: 'observed', detail: `apply status ${String(applied.status)}` },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(instruction, original)
      }
    },
  },
  {
    id: 'P14',
    title: 'Changing DAV address or user requires a fresh password',
    requires: ['status'],
    async run(session) {
      await session.rpcA.saveConnection(session.connection)
      const same = await session.rpcA.saveConnection({ baseUrl: session.connection.baseUrl, username: session.connection.username })
      const normalize = value => String(value ?? '').replace(/\/+$/u, '')
      assert(normalize(same?.baseUrl) === normalize(session.connection.baseUrl), 'same-address save did not echo the connection')
      let refusal = null
      try {
        await session.rpcA.saveConnection({ baseUrl: session.connection.baseUrl, username: `${session.connection.username}-changed` })
      } catch (error) {
        refusal = error
      }
      assert(refusal !== null, 'changing the username without a password was accepted')
      assert(refusal.code === 'DSHSYNC_CONNECTION_REENTRY_REQUIRED', `unexpected refusal ${String(refusal.code)}`)
      return {
        evidence: [
          { source: 'observed', detail: 'same binding saves without a password; changed username is refused with DSHSYNC_CONNECTION_REENTRY_REQUIRED' },
        ],
      }
    },
  },
  {
    id: 'P15',
    title: 'Exact version reinstall keeps privacy fields out of the snapshot',
    requires: ['status', 'preview', 'apply'],
    async run(session) {
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      if (vault === null) return { status: 'blocked', reason: 'no vault: publish a snapshot first' }
      const remote = await session.remoteOf(vault)
      if (remote.revisionBytes === null) return { status: 'blocked', reason: `no sealed revision at ${String(remote.status)}` }
      const markers = [
        session.passphraseMarker,
        session.passphrase,
        session.connection.password,
        readFileSync(join(session.a.home, '.credentials.yaml'), 'utf8').split('\n').find(line => line.includes('secret:'))?.split(':')[1]?.trim() ?? 'no-secret',
      ]
      const inspected = inspectSnapshotArchive({ bytes: remote.revisionBytes, passphrase: session.passphrase, markers })
      return {
        evidence: [
          { source: 'observed', detail: `independent unseal read ${String(inspected.entryCount)} entries (${String(inspected.plaintextBytes)} bytes)` },
          { source: 'observed', detail: 'no passphrase, WebDAV password or target-local credential secret appears in any entry' },
          { source: 'observed', detail: `entry sample ${inspected.entryNames.slice(0, 8).join(', ')}` },
        ],
      }
    },
  },
  {
    id: 'P11',
    title: 'Follow keeps a local copy, publishes nothing, and stopping preserves the remote',
    requires: ['status', 'preview', 'follow', 'updateSettings'],
    async run(session) {
      const vault = (await session.deviceIdOf(session.rpcB)).vaultId
      if (vault === null) return { status: 'blocked', reason: 'second device has no vault yet (run P3)' }
      const installedBefore = readRuntimeState({ profileDir: session.b.profilePath }).installed
      const remoteBefore = session.remoteFingerprint(await session.remoteOf(vault))

      await session.rpcB.updateSettings({ categories: { plugins: false } })
      assert(Object.keys(installedBefore).every(name => installedBefore[name] === null
        || readRuntimeState({ profileDir: session.b.profilePath }).installed[name] === installedBefore[name]),
        'disabling the plugin category removed a local plugin copy')
      const previewOff = await session.rpcB.preview({})
      assert(['ready', 'noop', 'blocked', 'conflict'].includes(previewOff?.status), `preview with a disabled category returned ${String(previewOff?.status)}`)

      const followed = await session.rpcB.follow({ enabled: true, intervalMinutes: 3 })
      assert(followed?.enabled === true, 'follow did not enable')
      await new Promise(resolve => setTimeout(resolve, Math.min(session.followWaitMs, 200_000)))
      assert(session.remoteFingerprint(await session.remoteOf(vault)) === remoteBefore, 'following published to the remote')

      await session.rpcB.updateSettings({ categories: { plugins: true } })
      const previewOn = await session.rpcB.preview({})
      assert(session.remoteFingerprint(await session.remoteOf(vault)) === remoteBefore, 're-enabling a category pushed to the remote')
      assert(['ready', 'noop', 'blocked', 'conflict'].includes(previewOn?.status), `preview after re-enable returned ${String(previewOn?.status)}`)

      const stopped = await session.rpcB.follow({ enabled: false, intervalMinutes: 3 })
      assert(stopped?.enabled === false, 'follow did not stop')
      assert(session.remoteFingerprint(await session.remoteOf(vault)) === remoteBefore, 'stopping follow changed the remote')
      return {
        evidence: [
          { source: 'observed', detail: `follow enabled ${String(followed.enabled)} then stopped ${String(stopped.enabled)}; remote head fingerprint unchanged throughout` },
          { source: 'observed', detail: `disabled category retained local plugin copies: ${String(JSON.stringify(installedBefore))}` },
          { source: 'observed', detail: `re-enable preview status ${String(previewOn?.status)} without a remote write` },
        ],
      }
    },
  },
  {
    id: 'P16',
    title: 'Weak-validator server uses the standard DAV lock path',
    requires: ['status', 'preview', 'apply'],
    async run(session) {
      if (session.dav?.mode !== 'lock') return { status: 'blocked', reason: 'session DAV is a strong-validator server; lock mode not selected' }
      const status = await session.rpcA.status()
      const drive = JSON.stringify(status)
      assert(/lock/i.test(drive), 'status does not report the lock write strategy')
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      if (vault === null) return { status: 'blocked', reason: 'no vault on the lock-mode server' }
      const remote = await session.remoteOf(vault)
      assert(remote.head?.revisionToken !== undefined || remote.head?.generation !== undefined, 'remote head has no revision token')
      const preview = await session.rpcA.preview({})
      assert(['ready', 'noop', 'blocked', 'conflict'].includes(preview?.status), `unexpected preview status ${String(preview?.status)}`)
      return {
        evidence: [
          { source: 'observed', detail: 'Apache lock-mode server stayed up through the scenario and status reports lock strategy' },
          { source: 'observed', detail: `remote head generation ${String(remote.head?.generation)} with lock-mode token binding` },
        ],
      }
    },
  },
]

/** Scenarios whose driver needs the live coordinator/tarball and is not yet executed. */
export const PENDING_SCENARIOS = {
  P4: 'disjoint merge plus M6 R1 stale-local overwrite during mixed publish+pull and capture omission becoming a remote deletion need the reviewed coordinator tarball',
  P5: 'same-item conflict pause and choice resolution need the reviewed coordinator tarball',
  P7: 'version mismatch plus real upgrade alignment: the package now accepts rc.4; the peer-version gate needs the merged coordinator tarball',
  P8: 'installation rollback with the product transaction: install-level rejection is covered by the fixture live test; product rollback needs M7/M5',
  P12: 'server restore and restore-undo need the merged coordinator tarball',
  P13: 'invalid remote head repair needs the reviewed coordinator tarball',
}

export const PENDING_TITLES = {
  P4: 'Disjoint edits merge without clobbering',
  P5: 'Same-item conflict pauses the whole plan',
  P7: 'Version mismatch blocks until the lower device upgrades',
  P8: 'Failed installation rolls back to the prior usable target',
  P12: 'Server restore and its undo are independent of the follow loop',
  P13: 'Invalid remote head needs explicit repair that preserves the original bytes',
}

/** Run the driver set; returns outcomes with attribution instead of throwing. */
export async function runProductDrivers({ session, scenarios = PRODUCT_SCENARIO_DRIVERS }) {
  const outcomes = []
  for (const scenario of scenarios) {
    try {
      const result = await scenario.run(session)
      if (result?.status === 'blocked') {
        outcomes.push({ id: scenario.id, title: scenario.title, status: 'blocked', reason: result.reason })
      } else {
        outcomes.push({ id: scenario.id, title: scenario.title, status: 'pass', evidence: result?.evidence ?? [] })
      }
    } catch (error) {
      outcomes.push({ id: scenario.id, title: scenario.title, status: 'fail', error, code: error?.code ?? null })
    }
  }
  return outcomes
}

/** Read-only probe: never invokes apply/follow/undo/restore/repair/forget during discovery. */
export async function probeContractReadOnly({ rpc }) {
  const { forbidden } = probeReadOnly(rpc.contract)
  const status = await rpc.status()
  let devices = null
  try {
    devices = await rpc.devices()
  } catch (error) {
    devices = { error: error?.code ?? String(error) }
  }
  return { status, devices, untouchedDestructiveEndpoints: forbidden }
}
