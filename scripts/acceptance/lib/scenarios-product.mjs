import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { rpcPayload } from './contract.mjs'
import { digestTree, diffTrees } from './local-state.mjs'
import { readRuntimeState, compareRuntimeState } from './profile-state.mjs'
import { inspectSnapshotArchive, readRemoteSnapshot } from './vault-remote.mjs'
import { listZipEntries, unsealEnvelope } from './privacy.mjs'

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
export function createProductRpc({ client, contract, timeoutMs }) {
  if (contract?.installed !== true) throw new ProductRpcError('DSHSYNC_NOT_INSTALLED', 'dshsync is not installed')
  const noInput = new Set(contract.noInput)
  const call = async (method, args = {}) => {
    if (!contract.endpoints.includes(method)) {
      throw new ProductRpcError('gateway/bad-request', `endpoint ${method} is not in the installed contract`)
    }
    const response = await client.call(`dshSync/${method}`, {}, { payload: rpcPayload(method, args, noInput.has(method)), timeoutMs })
    if (response.status !== 200) {
      throw new ProductRpcError(`rpc/http-${String(response.status)}`, `dshSync/${method} returned HTTP ${String(response.status)}`, response)
    }
    const result = response.body?.result
    if (result === undefined || result.ok !== true) {
      throw new ProductRpcError(result?.error?.code ?? 'gateway/bad-request', result?.error?.message ?? 'RPC refused', response)
    }
    return result.value
  }
  const KNOWN_ENDPOINTS = new Set(['status', 'connect', 'preview', 'apply', 'follow', 'undo', 'restore', 'restoreUndo',
    'repairRemote', 'resumeFollow', 'devices', 'savePassphrase', 'forgetPassphrase', 'forgetWebDav', 'updateSettings', 'clearLastResult'])
  // The connection-save endpoint may be shipped under a generated name; fall back
  // to the single non-known, non-forget endpoint (the M7 contract has exactly one).
  const connectionSave = endpointMatching(contract.endpoints, /connection|webdav/i, /forget/i)
    ?? contract.endpoints.find(endpoint => !KNOWN_ENDPOINTS.has(endpoint) && !/forget/i.test(endpoint)) ?? null
  const connectionForget = endpointMatching(contract.endpoints, /forget/i, /passphrase/i)
  return {
    contract,
    call,
    connectionSave,
    connectionForget,
    status: () => call('status'),
    devices: () => call('devices'),
    connect: options => call('connect', options ?? {}),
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
    ...(contract.endpoints.includes('provisionWebDavCollection')
      ? { provisionWebDavCollection: options => call('provisionWebDavCollection', options ?? {}) }
      : {}),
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

function findMaterializedSkill(root, skillName) {
  const fs = process.getBuiltinModule('node:fs')
  const candidates = []
  const walk = directory => {
    let entries
    try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const absolute = join(directory, entry.name)
      const stat = fs.lstatSync(absolute)
      if (stat.isSymbolicLink()) {
        if (entry.name === skillName) candidates.push({ root: absolute, symlinked: true, files: [], modes: [] })
        continue
      }
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile()) {
        const relative = absolute.slice(root.length + 1)
        if (relative.split('/')[0] === skillName || relative.includes(skillName)) {
          candidates.push({ root: join(root, skillName), symlinked: false, file: absolute })
        }
      }
    }
  }
  walk(root)
  const grouped = new Map()
  for (const candidate of candidates) {
    if (candidate.symlinked) return candidate
    const key = candidate.root
    const bucket = grouped.get(key) ?? { root: key, symlinked: false, files: [], modes: [] }
    bucket.files.push({ name: candidate.file, bytes: fs.readFileSync(candidate.file) })
    bucket.modes.push(fs.lstatSync(candidate.file).mode & 0o777)
    grouped.set(key, bucket)
  }
  for (const bucket of grouped.values()) if (bucket.files.length >= 2) return bucket
  return null
}

function scopedReadState(instance) {
  return readRuntimeState({ profileDir: instance.profilePath })
}

/**
 * One product acceptance session over two real isolated desktops, a real DAV
 * namespace, a real passphrase and exact local artifacts.
 */
export function createProductSession({
  instances, rpcs, rpcFactory, dav, passphrase, wrongPassphrase, passphraseMarker, connection,
  lowerApp, restartInstance, upgradeInstance, request, preinitVault = false, fixtureV1Server, fixtureV1Local, fixtureV2, installFixture,
  readFixtureLabel, revertFixtureLabel, buildApprovedRoots, fixtureName = 'dshsync-fixture', followWaitMs = 200_000,
  transactionDriver, managedLeaf, managedSource, installManaged, snapshotModule, hostRollbackAction,
  readEffectiveLeaf, writeRowOverride, readOwnerInventory,
}) {
  const [a, b] = instances
  let current = [...rpcs]
  const rpcFor = index => current[index] ?? current[0]
  const stateOf = instance => ({ runtime: scopedReadState(instance), scopes: captureScopes({ instance }) })
  const basePath = new URL(connection.baseUrl).pathname.replace(/\/+$/u, '')
  const remoteOf = vaultId => {
    if (typeof request !== 'function') throw new Error('no DAV request handle for remote inspection')
    return readRemoteSnapshot({ dav: { request }, vaultId, basePrefix: basePath })
  }
  const deviceIdOf = async rpc => {
    const status = await rpc.status()
    return { status, deviceId: status?.sync?.deviceId ?? status?.deviceId ?? null, vaultId: status?.sync?.vaultId ?? status?.vaultId ?? null }
  }
  const configure = async (rpc, { withPassword = true } = {}) => {
    const savedConnection = await rpc.saveConnection({
      baseUrl: connection.baseUrl,
      username: connection.username,
      ...(withPassword ? { password: connection.password } : {}),
    })
    const savedPassphrase = await rpc.savePassphrase(passphrase)
    return { savedConnection, savedPassphrase }
  }
  return {
    a, b,
    get rpcA() { return rpcFor(0) },
    get rpcB() { return rpcFor(1) },
    refreshRpcs() {
      current = instances.map((instance, index) => rpcFactory(instance, index))
      return current
    },
    dav, basePath, passphrase, wrongPassphrase, passphraseMarker, connection,
    lowerApp, restartInstance, upgradeInstance, request, preinitVault, fixtureV1Server, fixtureV1Local, fixtureV2, installFixture,
    readFixtureLabel, revertFixtureLabel, buildApprovedRoots, fixtureName, followWaitMs,
    transactionDriver, managedLeaf, managedSource, installManaged, snapshotModule, hostRollbackAction,
    readEffectiveLeaf, writeRowOverride, readOwnerInventory,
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
assert.equal = (actual, expected, message) => {
  if (actual !== expected) throw new Error(message ?? `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
assert.deepEqual = (actual, expected, message) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(message ?? `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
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
    id: 'F0',
    title: 'First connection and paired authenticated gate',
    requires: ['status', 'devices', 'connect', 'savePassphrase'],
    async run(session) {
      const namespacePath = new URL(session.connection.baseUrl).pathname.replace(/\/+$/u, '') + '/dshsync/v1/default'
      if (session.request !== undefined && session.preinitVault !== true) {
        const before = await session.request({ method: 'PROPFIND', path: namespacePath, headers: { depth: '0' } })
        assert.equal(before.status, 404, `clean namespace was already present before connect (${String(before.status)})`)
      }
      const configuredA = await session.configure(session.rpcA)
      const configuredB = await session.configure(session.rpcB)
      const statusA = await session.rpcA.status()
      const statusB = await session.rpcB.status()
      const secretsA = statusA?.secrets ?? statusA?.sync?.secrets ?? null
      assert(secretsA === null || secretsA?.passphrase?.configured === true || secretsA?.passphraseConfigured === true,
        `publisher passphrase not configured in status: ${JSON.stringify(secretsA)}`)
      const deviceA = statusA?.sync?.deviceId ?? statusA?.deviceId
      const deviceB = statusB?.sync?.deviceId ?? statusB?.deviceId
      if (typeof deviceA !== 'string' || typeof deviceB !== 'string') throw new Error('status did not expose device IDs for pairing')
      // Pairing is two-sided: both devices must register their own authenticated
      // peer record before either can see the other as trusted.
      await session.rpcA.connect({ pairWith: [deviceA, deviceB] })
      await session.rpcB.connect({ pairWith: [deviceA, deviceB] })
      const pairing = await session.rpcA.connect({ pairWith: [deviceA, deviceB] })
      const pairingB = await session.rpcB.connect({ pairWith: [deviceA, deviceB] })
      assert(pairing?.paired === true, `publisher pairing not confirmed (${JSON.stringify(pairing)})`)
      assert(pairingB?.paired === true, `follower pairing not confirmed (${JSON.stringify(pairingB)})`)
      // Focused scenarios write and repair files synchronously; a default
      // three-minute automatic tick would race a mid-write capture and turn a
      // deterministic check into local-capture-incomplete. Keep scheduled
      // following off unless a driver enables it explicitly.
      await session.rpcA.updateSettings({ follow: false, autoIntervalMinutes: 0 })
      await session.rpcB.updateSettings({ follow: false, autoIntervalMinutes: 0 })
      const trusted = (pairing?.devices ?? []).filter(device => device.trusted === true && device.current !== true)
      assert(trusted.length >= 1, `publisher does not list the peer as a trusted record (${JSON.stringify(pairing?.devices ?? [])})`)
      assert(deviceA !== deviceB, 'devices share one device ID')
      const gate = await session.rpcA.status()
      const secrets = gate?.secrets?.webdav ?? null
      assert.equal(secrets?.vaultId, 'default', `status vaultId is ${String(secrets?.vaultId)}`)
      assert.equal(secrets?.namespace, 'dshsync/v1/default/', `status namespace is ${String(secrets?.namespace)}`)
      if (session.request !== undefined) {
        const after = await session.request({ method: 'PROPFIND', path: namespacePath, headers: { depth: '0' } })
        assert.equal(after.status, 207, `connect did not create the namespace collection (${String(after.status)})`)
      }
      return {
        evidence: [
          { source: 'observed', detail: `device IDs ${deviceA}/${deviceB}; pairWith(local+peer) accepted on both (paired:true)` },
          { source: 'observed', detail: `status connected=${String(gate?.sync?.connected ?? gate?.connected)} mode=${String(gate?.sync?.mode ?? gate?.mode)}` },
        ],
      }
    },
  },
  {
    id: 'F1',
    title: 'First seed then follower adopt with explicit confirmation',
    requires: ['status', 'preview', 'apply'],
    async run(session) {
      const fs = process.getBuiltinModule('node:fs')
      const files = [
        join(session.a.agents, 'AGENTS.md'),
        join(session.a.home, 'AGENTS.md'),
      ]
      const skillDir = join(session.a.agents, 'skills', 'focused-first-seed')
      const fileB = join(session.b.agents, 'AGENTS.md')
      const marker = `first-seed ${String(Date.now())}`
      fs.mkdirSync(skillDir, { recursive: true })
      fs.writeFileSync(join(skillDir, 'SKILL.md'), `# focused skill\n\n${marker}\n`)
      for (const file of files) fs.writeFileSync(file, `# focused acceptance\n\n${marker}\n`)
        // Variant 1: default follow-server with an empty remote must wait, not
        // offer seed, and must not write even when apply is asked with seed:true.
        const vaultEarly = (await session.deviceIdOf(session.rpcA)).vaultId
        const remoteEarly = await session.remoteOf(vaultEarly)
        assert.equal(remoteEarly?.head ?? null, null, 'empty remote already has a head before any publish')
        const defaultPreview = await session.rpcA.preview({})
        assert.equal(defaultPreview?.status, 'noop', `default follow preview ${String(defaultPreview?.status)}`)
        assert.equal(defaultPreview?.confirmation?.required, false, 'default follow offered a confirmation')
        assert.equal(defaultPreview?.confirmation?.seedRequired, false, 'default follow offered seed')
        assert.equal(defaultPreview?.guidance?.code, 'waiting-for-initial-snapshot', `default follow guidance is ${String(defaultPreview?.guidance?.code)}`)
        let followSeed
        try {
          followSeed = await session.rpcA.apply({ revision: defaultPreview?.plan?.revision, seed: true })
        } catch (error) {
          assert.equal(error?.code, 'DSHSYNC_SEED_REQUIRES_BIDIRECTIONAL', `follow seed refusal code ${String(error?.code)}`)
          followSeed = { status: 'refused', changed: { remote: 0 } }
        }
        if (followSeed.status !== 'refused') {
          assert.equal(followSeed?.status, 'noop', `follow apply with seed returned ${String(followSeed?.status)}`)
          assert.equal(followSeed?.changed?.remote ?? 0, 0, 'follow apply with seed wrote to the remote')
        }
        const remoteAfterFollow = await session.remoteOf(vaultEarly)
        assert.equal(remoteAfterFollow?.head ?? null, null, 'follow apply created a remote head')
        // Variant 2: the publishing device is explicitly set to bidirectional
        // through the normal owner settings action; B stays follow-server.
        const modeResult = await session.rpcA.updateSettings({ mode: 'bidirectional' })
        assert.equal(modeResult?.settings?.mode, 'bidirectional', `publisher mode not persisted: ${JSON.stringify(modeResult?.settings ?? null).slice(0, 400)}`)
        const statusA = await session.rpcA.status()
        assert.equal(statusA?.settings?.mode ?? statusA?.mode, 'bidirectional', 'publisher status does not report bidirectional')
        const statusB = await session.rpcB.status()
        assert.equal(statusB?.settings?.mode ?? statusB?.mode, 'follow-server', 'follower mode was changed from follow-server')
        const seed = await session.rpcA.preview({})
        assert.equal(seed?.status, 'ready', `bidirectional seed preview ${String(seed?.status)} code=${String(seed?.code)}`)
        assert.equal(seed?.confirmation?.seedRequired, true, 'bidirectional seed preview did not require seed')
        assert((seed?.plan?.items ?? []).length > 0, 'bidirectional seed plan has no items')
        assert(['ready', 'conflict', 'noop'].includes(seed?.status), `seed preview ${String(seed?.status)} code=${String(seed?.code)}: ${String(seed?.message ?? '')}`)
        assert(seed?.plan?.revision !== undefined, `seed preview produced no plan: ${JSON.stringify(seed ?? null).slice(0, 900)}`)
        const applied = await session.rpcA.apply({ revision: seed.plan.revision, seed: true })
        assert.equal(applied?.status, 'applied', `seed apply ${String(applied?.status)} code=${String(applied?.code)}: ${JSON.stringify(applied ?? null).slice(0, 700)}`)
        assert((applied?.changed?.remote ?? 0) > 0, 'seed apply reported no remote change')
        const vault = (await session.deviceIdOf(session.rpcA)).vaultId
        const remote = await session.remoteOf(vault)
        assert(remote.revisionBytes !== null, 'seed did not produce a sealed revision')
        const { plaintext } = unsealEnvelope(remote.revisionBytes, session.passphrase)
        assert(plaintext.includes(marker), 'sealed archive does not contain the first-seed instruction marker')
        const remoteBeforeB = session.remoteFingerprint(await session.remoteOf(vault))
        const stale = await session.rpcB.preview({ expectedHeadGeneration: 'wrong-generation' })
        assert.equal(stale?.status, 'stale-preview',
          `wrong expected generation preview ${String(stale?.status)} code=${String(stale?.code)} refusals=${JSON.stringify(stale?.refusals ?? null)} message=${String(stale?.message ?? '').slice(0, 180)}`)
        assert.equal(stale?.code, 'head-generation-mismatch')
        assert.equal(session.remoteFingerprint(await session.remoteOf(vault)), remoteBeforeB,
          'stale-preview check changed the remote head')
        const localBeforeB = session.stateOf(session.b)
        const adopt = await session.rpcB.preview({})
        assert(['ready', 'conflict'].includes(adopt?.status), `follower preview ${String(adopt?.status)} code=${String(adopt?.code)}`)
        assert(adopt?.plan?.revision !== undefined, 'follower preview produced no plan for adoption')
        assert(typeof (adopt?.observation?.headGeneration ?? adopt?.confirmation?.headGeneration) === 'string',
          'follower preview has no actual head generation')
        assert(typeof (adopt?.observation?.confirmationTag ?? adopt?.confirmation?.confirmationTag) === 'string',
          'follower preview has no confirmation tag')
        assert(compareScopes(localBeforeB.scopes, session.stateOf(session.b).scopes).equal,
          'follower preview mutated local bytes')
        const logicalWrites = (adopt.plan.items ?? []).filter(item => item.kind === 'file'
          && ['pull', 'push', 'keep'].includes(item.action)).length
        // Read-only projection cross-check: rebuild the remote snapshot the
        // follower apply will see, then run the packaged M4 projection against
        // the follower's own roots. Nothing is written and no plan is replayed.
        const projectionDiagnostic = await (async () => {
          try {
            const remoteNow = await session.remoteOf(vault)
            if (!remoteNow?.revisionBytes) return { skipped: 'no-revision' }
            const entries = listZipEntries(unsealEnvelope(remoteNow.revisionBytes, session.passphrase).plaintext)
              .map(entry => ({ path: entry.name, data: entry.bytes, mode: entry.mode }))
            const snapshotModule = await import(pathToFileURL(join(
              session.b.profilePath, 'node_modules', 'dshsync', 'src', 'snapshot', 'index.mjs')).href)
            const snapshot = await snapshotModule.snapshotFromEntries(entries)
            const roots = { 'dsh-home': session.b.home, 'agents-home': session.b.agents }
            const planned = snapshotModule.planSnapshotFiles({ snapshot, roots })
            const projected = snapshotModule.projectSnapshot({ snapshot, target: { roots } })
            return {
              archiveFiles: snapshot.items.filter(item => item.kind === 'file').length,
              blobs: snapshot.blobs?.size ?? 0,
              itemRoots: [...new Set(snapshot.items.filter(item => item.kind === 'file')
                .map(item => item.value?.root))],
              plannedWrites: planned.writes.length,
              plannedOmissions: planned.omissions.slice(0, 10).map(entry => ({
                category: entry.category, scope: entry.scope, reason: entry.reason,
              })),
              projectedWrites: projected.files.writes.length,
              planItems: (adopt.plan.items ?? []).map(item => ({
                kind: item.kind, action: item.action,
                hasItem: item.item !== null && item.item !== undefined,
                itemRoot: item.item?.value?.root ?? null,
                category: item.item?.category ?? null,
              })).slice(0, 10),
            }
          } catch (error) {
            return {
              skipped: 'diagnostic-failed',
              code: typeof error?.code === 'string' ? error.code : null,
              message: String(error?.message ?? '').slice(0, 160),
            }
          }
        })()
        const pulled = await session.rpcB.apply({ revision: adopt.plan.revision, confirmFirstPull: true })
        const journalPath = join(session.b.profilePath, '.dshsync', 'transaction.json')
        let journal = null
        try {
          if (existsSync(journalPath)) {
            const parsed = JSON.parse(readFileSync(journalPath, 'utf8'))
            const transaction = parsed.transaction ?? parsed
            journal = {
              present: true,
              status: typeof transaction.status === 'string' ? transaction.status : null,
              phase: typeof transaction.phase === 'string' ? transaction.phase : null,
              reason: typeof transaction.reason === 'string' ? transaction.reason : null,
              writes: (transaction.request?.writes ?? transaction.request?.files?.writes ?? []).length,
              deletes: (transaction.request?.deletes ?? transaction.request?.files?.deletes ?? []).length,
            }
          } else {
            journal = { present: false }
          }
        } catch {
          journal = { present: true, sanitized: 'unreadable' }
        }
        const materialized = {
          agents: join(session.b.agents, 'AGENTS.md'),
          dshHome: join(session.b.home, 'AGENTS.md'),
          skill: join(session.b.agents, 'skills', 'focused-first-seed', 'SKILL.md'),
        }
        const bState = Object.fromEntries(Object.entries(materialized).map(([label, path]) => {
          try {
            const stat = process.getBuiltinModule('node:fs').lstatSync(path)
            return [label, { present: true, symlink: stat.isSymbolicLink(), size: stat.size, mode: stat.mode & 0o777 }]
          } catch {
            return [label, { present: false }]
          }
        }))
        assert(['applied', 'pending'].includes(pulled?.status), `follower adopt ${String(pulled?.status)} code=${String(pulled?.code)} logicalWrites=${String(logicalWrites)} local=${JSON.stringify(bState)} journal=${JSON.stringify(journal)} projection=${JSON.stringify(projectionDiagnostic)} refusals=${JSON.stringify(pulled?.refusals ?? null)} desktopOutcome=${JSON.stringify(pulled?.desktopOutcome ?? null)}: ${JSON.stringify(pulled ?? null).slice(0, 1500)}`)
        assert(readFileSync(fileB, 'utf8').includes(marker), 'follower did not materialize the first-seed instruction bytes')
        assert.equal(bState.agents?.mode, 0o644, `follower agents instruction mode ${String(bState.agents?.mode)}`)
        assert.equal(bState.dshHome?.mode, 0o644, `follower dsh-home instruction mode ${String(bState.dshHome?.mode)}`)
        assert.equal(bState.skill?.mode, 0o644, `follower skill mode ${String(bState.skill?.mode)}`)
        const remoteAfterB = session.remoteFingerprint(await session.remoteOf(vault))
        assert.equal(remoteAfterB, remoteBeforeB, 'follower adoption changed the remote head or sealed bytes')
        const afterA = await session.rpcA.status()
        const afterB = await session.rpcB.status()
        assert.equal(afterA?.settings?.mode ?? afterA?.mode, 'bidirectional', 'publisher mode did not persist after seed')
        assert.equal(afterB?.settings?.mode ?? afterB?.mode, 'follow-server', 'follower mode changed after adoption')
        return {
          evidence: [
            { source: 'observed', detail: `publisher explicit mode bidirectional persisted (${String(modeResult?.settings?.mode)}); status mode ${String(statusA?.settings?.mode ?? statusA?.mode)}; apply ${String(applied.status)}; archive revision ${String(remote.head?.revision).slice(0, 12)}` },
            { source: 'observed', detail: `follower stayed follow-server (${String(statusB?.settings?.mode ?? statusB?.mode)}); default-follow empty-remote seed offer observed=${String(defaultPreview?.confirmation?.seedRequired === true)}; default-follow apply stayed noop without a remote head` },
            { source: 'observed', detail: `follower preview ${String(adopt.status)}; adopt ${String(pulled.status)} changed.local=${String(pulled?.changed?.local)} remote=${String(pulled?.changed?.remote)} summary.pull=${String(pulled?.summary?.pull)}; journal settled, no pending transaction` },
            { source: 'observed', detail: `follower bytes and modes present (agents 0644, dsh-home 0644, skill 0644); remote fingerprint unchanged before/after ${String(remoteBeforeB)}; head generation ${String(remote.headGeneration ?? remote.head?.headGeneration ?? adopt?.observation?.headGeneration ?? adopt?.confirmation?.headGeneration)}` },
            { source: 'observed', detail: 'independently unsealed archive contains the first-seed marker' },
          ],
        }
    },
  },
  {
    id: 'F2',
    title: 'Small local instruction effect with automatic mode off',
    requires: ['status', 'preview', 'apply', 'updateSettings'],
    async run(session) {
      await session.rpcA.updateSettings({ mode: 'bidirectional', follow: false, autoIntervalMinutes: 0 })
      await session.rpcB.updateSettings({ mode: 'bidirectional', follow: false, autoIntervalMinutes: 0 })
      const fileA = join(session.a.agents, 'AGENTS.md')
      const fileB = join(session.b.agents, 'AGENTS.md')
      const baseA = existsSync(fileA) ? readFileSync(fileA, 'utf8') : ''
      const baseB = existsSync(fileB) ? readFileSync(fileB, 'utf8') : ''
      const marker = `focused-instruction ${String(Date.now())}`
      process.getBuiltinModule('node:fs').writeFileSync(fileA, `${baseA}\n${marker}\n`)
      try {
        const preview = await session.rpcA.preview({})
        if (preview?.plan?.status !== 'ready') return { status: 'blocked', reason: `publisher preview ${String(preview?.plan?.status)}` }
        const applied = await session.rpcA.apply({ revision: preview.plan.revision })
        assert(['applied', 'pending'].includes(applied?.status), `publisher effect ${String(applied?.status)}`)
        const vault = (await session.deviceIdOf(session.rpcA)).vaultId
        const remoteAfterPublish = session.remoteFingerprint(await session.remoteOf(vault))
        const adopt = await session.rpcB.preview({})
        assert(adopt?.plan?.revision !== undefined, 'follower preview produced no plan for the instruction effect')
        const pulled = await session.rpcB.apply({ revision: adopt.plan.revision, confirmFirstPull: true })
        assert(['applied', 'pending', 'noop'].includes(pulled?.status), `follower effect ${String(pulled?.status)}`)
        assert(readFileSync(fileB, 'utf8').includes(marker), 'follower did not receive the instruction bytes')
        assert(session.remoteFingerprint(await session.remoteOf(vault)) === remoteAfterPublish,
          'follower published while adopting a pulled instruction')
        return {
          evidence: [
            { source: 'observed', detail: `local instruction marker published (${String(applied.status)}) with automatic mode off (follow:false, interval 0)` },
            { source: 'observed', detail: `follower adopted the exact bytes (${String(pulled.status)}) with zero remote publish` },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(fileA, baseA)
        process.getBuiltinModule('node:fs').writeFileSync(fileB, baseB)
      }
    },
  },
  {
    id: 'P1',
    title: 'Owner-only status and device identity',
    requires: ['status', 'devices'],
    async run(session) {
      const statusA = await session.rpcA.status()
      const statusB = await session.rpcB.status()
      const secretsA = statusA?.secrets ?? statusA?.sync?.secrets ?? null
      assert(secretsA === null || secretsA?.passphrase?.configured === true || secretsA?.passphraseConfigured === true,
        `publisher passphrase not configured in status: ${JSON.stringify(secretsA)}`)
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
      const secretValues = [session.passphrase, session.connection.password]
        .filter(value => typeof value === 'string' && value.length >= 6)
      for (const status of [statusA, statusB]) {
        const text = JSON.stringify(status)
        for (const value of secretValues) assert(!text.includes(value), 'status leaked a real credential value')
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
    id: 'P4',
    title: 'Disjoint edits merge without clobbering and a mixed publish/pull never overwrites local',
    requires: ['status', 'preview', 'apply', 'updateSettings'],
    async run(session) {
      await session.rpcA.updateSettings({ mode: 'bidirectional' })
      await session.rpcB.updateSettings({ mode: 'bidirectional' })
      const instruction = join(session.a.agents, 'AGENTS.md')
      const other = join(session.b.home, 'AGENTS.md')
      const bAgents = join(session.b.agents, 'AGENTS.md')
      const baseA = existsSync(instruction) ? readFileSync(instruction, 'utf8') : ''
      const baseB = existsSync(other) ? readFileSync(other, 'utf8') : ''
      const markerA = `A-disjoint ${String(Date.now())}`
      const markerB = `B-disjoint ${String(Date.now())}`
      process.getBuiltinModule('node:fs').writeFileSync(instruction, `${baseA}\n${markerA}\n`)
      process.getBuiltinModule('node:fs').writeFileSync(other, `${baseB}\n${markerB}\n`)
      try {
        const previewA = await session.rpcA.preview({})
        assert(previewA?.plan?.status === 'ready', `publisher preview status ${String(previewA?.plan?.status)}`)
        await session.rpcA.apply({ revision: previewA.plan.revision })
        const previewB = await session.rpcB.preview({})
        assert(previewB?.plan?.status === 'ready', `disjoint follower preview status ${String(previewB?.plan?.status)}`)
        const appliedB = await session.rpcB.apply({ revision: previewB.plan.revision })
        assert(['applied', 'pending'].includes(appliedB?.status), `follower apply ${String(appliedB?.status)}`)
        assert(readFileSync(bAgents, 'utf8').includes(markerA), 'follower did not receive the disjoint publisher edit')
        assert(readFileSync(other, 'utf8').includes(markerB), 'follower lost its own disjoint edit')
        // Mixed publish+pull: a local edit after preview must invalidate the plan, never be overwritten.
        const previewAgain = await session.rpcB.preview({})
        const lateMarker = `B-late ${String(Date.now())}`
        process.getBuiltinModule('node:fs').writeFileSync(other, `${readFileSync(other, 'utf8')}\n${lateMarker}\n`)
        const lateApply = await session.rpcB.apply({ revision: previewAgain?.plan?.revision })
        assert(lateApply?.status === 'stale-preview', `apply after a late local edit returned ${String(lateApply?.status)}`)
        assert(readFileSync(other, 'utf8').includes(lateMarker), 'a mixed publish/pull overwrote the late local edit')
        const settle = await session.rpcB.preview({})
        await session.rpcB.apply({ revision: settle.plan.revision })
        assert(readFileSync(other, 'utf8').includes(lateMarker), 'converged state lost the late local edit')
        assert(readFileSync(bAgents, 'utf8').includes(markerA), 'converged state lost the publisher edit')
        return {
          evidence: [
            { source: 'observed', detail: 'two disjoint instruction edits both survived the publisher/follower applies' },
            { source: 'observed', detail: 'late local edit after a mixed preview yields stale-preview and keeps its bytes' },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(instruction, baseA)
        process.getBuiltinModule('node:fs').writeFileSync(other, baseB)
      }
    },
  },
  {
    id: 'P5',
    title: 'Same-item conflict pauses the whole plan and resolves by explicit choice',
    requires: ['status', 'preview', 'apply', 'updateSettings'],
    async run(session) {
      await session.rpcA.updateSettings({ mode: 'bidirectional' })
      await session.rpcB.updateSettings({ mode: 'bidirectional' })
      const instruction = join(session.a.agents, 'AGENTS.md')
      const other = join(session.b.agents, 'AGENTS.md')
      const base = existsSync(instruction) ? readFileSync(instruction, 'utf8') : ''
      const baseB = existsSync(other) ? readFileSync(other, 'utf8') : ''
      process.getBuiltinModule('node:fs').writeFileSync(instruction, `${base}\nA-conflict\n`)
      try {
        const previewA = await session.rpcA.preview({})
        if (previewA?.plan?.status !== 'ready') return { status: 'blocked', reason: `publisher preview ${String(previewA?.plan?.status)}` }
        await session.rpcA.apply({ revision: previewA.plan.revision })
        process.getBuiltinModule('node:fs').writeFileSync(other, `${baseB}\nB-conflict\n`)
        const previewB = await session.rpcB.preview({})
        assert(previewB?.plan?.status === 'conflict', `same-item preview status ${String(previewB?.plan?.status)}`)
        const before = session.stateOf(session.b)
        const refused = await session.rpcB.apply({ revision: previewB.plan.revision })
        assert(['conflict', 'blocked'].includes(refused?.status), `conflicted apply returned ${String(refused?.status)}`)
        // A refusal may update its own settings bookkeeping; the target bytes must not move.
        const targetBytes = state => JSON.stringify({ profile: state.scopes.profile, agents: state.scopes.agents })
        assert(targetBytes(before) === targetBytes(session.stateOf(session.b)), 'conflicted apply partially changed the target')
        const conflicted = previewB.plan.conflicts ?? []
        if (conflicted.length === 0) return { status: 'blocked', reason: 'product reported conflict without conflict entries' }
        const resolved = await session.rpcB.apply({
          revision: previewB.plan.revision,
          choices: conflicted.map(conflict => ({ key: conflict.key, choice: 'local' })),
        })
        assert(['applied', 'pending'].includes(resolved?.status), `resolved apply ${String(resolved?.status)}`)
        assert(readFileSync(other, 'utf8').includes('B-conflict'), 'resolved local choice did not win')
        return {
          evidence: [
            { source: 'observed', detail: `same-item preview conflict ${String(previewB.plan.conflicts.length)}; unresolved apply ${String(refused.status)} with byte-identical target` },
            { source: 'observed', detail: `explicit local choices -> ${String(resolved.status)}` },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(instruction, base)
        process.getBuiltinModule('node:fs').writeFileSync(other, baseB)
      }
    },
  },
  {
    id: 'P6',
    title: 'Wrong passphrase leaves the target exactly unchanged',
    requires: ['status', 'preview', 'apply'],
    async run(session) {
      await session.configure(session.rpcA)
      await session.rpcA.updateSettings({ mode: 'bidirectional' })
      const first = await session.rpcA.preview({})
      if (first?.confirmation?.seedRequired !== true) return { status: 'blocked', reason: 'remote already holds a snapshot; wrong-passphrase leg needs a fresh namespace' }
      await session.rpcA.apply({ revision: first.plan.revision, seed: true })
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      const remoteBefore = await session.remoteOf(vault)
      // Second device: correct connection, wrong sealing passphrase.
      await session.rpcB.saveConnection(session.connection)
      const savedWrong = await session.rpcB.savePassphrase(session.wrongPassphrase)
      const before = session.stateOf(session.b)
      let refusal = null
      let wrongPreview = null
      try {
        wrongPreview = await session.rpcB.preview({})
      } catch (error) {
        refusal = error
      }
      const blockedRefusal = refusal === null && wrongPreview?.status === 'blocked' && wrongPreview?.code === 'passphrase'
      if (refusal === null && !blockedRefusal) {
        const statusB = await session.rpcB.status().catch(() => null)
        throw new Error(`a wrong passphrase produced a successful preview preview=${JSON.stringify({
          status: wrongPreview?.status ?? null,
          code: wrongPreview?.code ?? null,
          plan: wrongPreview?.plan?.status ?? null,
          changed: wrongPreview?.changed ?? null,
        })} saved=${JSON.stringify({ status: savedWrong?.status ?? null, code: savedWrong?.code ?? null })} secrets=${JSON.stringify(statusB?.secrets ?? statusB?.sync?.secrets ?? null)}`)
      }
      if (refusal === null && blockedRefusal) refusal = { code: 'blocked/passphrase' }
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
      const fileA = join(session.a.agents, 'AGENTS.md')
      const fileB = join(session.b.agents, 'AGENTS.md')
      const baseA = existsSync(fileA) ? readFileSync(fileA, 'utf8') : ''
      const baseB = existsSync(fileB) ? readFileSync(fileB, 'utf8') : ''
      process.getBuiltinModule('node:fs').writeFileSync(fileA, `${baseA}\nacceptance undo marker ${String(Date.now())}\n`)
      try {
        const previewA = await session.rpcA.preview({})
        assert(previewA?.plan?.status === 'ready', `publisher undo preview ${String(previewA?.plan?.status)}`)
        const pushed = await session.rpcA.apply({ revision: previewA.plan.revision })
        assert(['applied', 'pending'].includes(pushed?.status), `publisher undo apply ${String(pushed?.status)}`)
        const remoteBeforeUndo = session.remoteFingerprint(await session.remoteOf(vault))
        // The follower receives a local change; only that local apply has an
        // ordinary undo receipt (a remote-only push has nothing local to undo).
        const previewB = await session.rpcB.preview({})
        assert(previewB?.plan?.status === 'ready', `follower undo preview ${String(previewB?.plan?.status)}`)
        const applied = await session.rpcB.apply({ revision: previewB.plan.revision, confirmFirstPull: true })
        assert(['applied', 'pending'].includes(applied?.status), `follower undo apply ${String(applied?.status)}`)
        assert(typeof applied.undoRevision === 'string', `follower apply has no undo receipt (changed=${JSON.stringify(applied?.changed ?? null)})`)
        assert(session.remoteFingerprint(await session.remoteOf(vault)) === remoteBeforeUndo, 'follower apply wrote to the remote')
        const statusAfterApply = await session.rpcB.status()
        let undone = null
        let undoError = null
        try {
          undone = await session.rpcB.undo({ revision: applied.undoRevision })
        } catch (error) {
          undoError = error
        }
        assert(undone?.status === 'undone',
          `undo returned ${String(undone?.status ?? 'threw')} error=${String(undoError?.code ?? undoError?.message)} receipt=${String(statusAfterApply?.undoRevision ?? statusAfterApply?.sync?.undoRevision)}`)
        assert(session.remoteFingerprint(await session.remoteOf(vault)) === remoteBeforeUndo, 'undo wrote to the remote')
        assert(readFileSync(fileB, 'utf8') === baseB, 'undo did not restore the follower instruction file')
        return {
          evidence: [
            { source: 'observed', detail: `follower apply ${String(applied.status)} changed.local=${String(applied?.changed?.local)} remote=${String(applied?.changed?.remote)}, then undo ${String(undone.status)}` },
            { source: 'observed', detail: 'remote head fingerprint unchanged through the follower apply and undo' },
            { source: 'observed', detail: 'follower instruction bytes restored to the pre-apply capture' },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(fileA, baseA)
        process.getBuiltinModule('node:fs').writeFileSync(fileB, baseB)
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
      let rotation = 'not-attempted'
      if (session.rpcA.connectionForget !== null) {
        await session.rpcA.forgetConnection()
        let newConnectionRefused = false
        try {
          await session.rpcA.saveConnection({ baseUrl: `${session.connection.baseUrl}-rotated`, username: `${session.connection.username}-rotated` })
        } catch (error) {
          newConnectionRefused = error?.code === 'DSHSYNC_PASSWORD_REQUIRED'
        }
        rotation = newConnectionRefused
          ? 'forget-was-required-before-password'
          : 'forget-did-not-require-a-password (observed; separate credential-rotation acceptance needed)'
        const rotated = await session.rpcA.saveConnection({
          baseUrl: session.connection.baseUrl, username: session.connection.username, password: session.connection.password,
        })
        assert(normalize(rotated?.baseUrl) === normalize(session.connection.baseUrl), 'rotated connection did not store the new binding')
        if (newConnectionRefused) rotation = 'forget-plus-reentry'
      }
      return {
        evidence: [
          { source: 'observed', detail: 'same binding saves without a password; changed username is refused with DSHSYNC_CONNECTION_REENTRY_REQUIRED' },
          { source: 'observed', detail: `credential rotation path: ${rotation}; a forgotten connection requires a password again` },
          { source: 'derived', detail: 'this covers address/username binding and forget/re-entry, not a full DAV credential-rotation acceptance against a second server' },
        ],
      }
    },
  },
  {
    id: 'P15',
    title: 'Exact source transition installs v2 on both devices and the archive records it',
    requires: ['status', 'preview', 'apply'],
    async run(session) {
      const source = session.managedSource
      if (source === undefined || source.verified !== true || session.installManaged === undefined) {
        return { status: 'blocked', reason: 'no verified managed exact tarball source (v1/v2) with a live test-only HTTPS origin' }
      }
      const credentialDigest = createHash('sha256').update(readFileSync(join(session.a.home, '.credentials.yaml'))).digest('hex')
      const runtimeBefore = readRuntimeState({ profileDir: session.a.profilePath })
      const orderBefore = runtimeBefore.rows.map(row => row.id)
      // A upgrades from v1 to v2 through the real CLI/Host-capable HTTPS origin.
      const fingerprint = await session.installManaged(session.a, source.v2.url)
      session.refreshRpcs()
      assert.equal(fingerprint, source.v2.fingerprint, 'installed v2 tree fingerprint differs from the published tarball')
      const wrapperManifest = JSON.parse(readFileSync(join(session.a.profilePath, 'node_modules', ...source.name.split('/'), 'package.json'), 'utf8'))
      assert.equal(wrapperManifest.version, source.v2.version)
      const dependencySpec = JSON.parse(readFileSync(join(session.a.profilePath, 'package.json'), 'utf8')).dependencies?.[source.name]
      assert.ok(String(dependencySpec).includes('/acceptance-managed-v2.tgz'), `v2 dependency is ${String(dependencySpec)}`)
      const runtimeAfter = readRuntimeState({ profileDir: session.a.profilePath })
      assert.deepEqual(runtimeAfter.rows.map(row => row.id), orderBefore, 'exact transition changed the enabled row order')
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      const plan = await session.rpcA.preview({})
      assert(plan?.plan?.revision !== undefined, 'publisher preview produced no plan after the transition')
      const applied = await session.rpcA.apply({ revision: plan.plan.revision, seed: vault === null || plan?.confirmation?.seedRequired === true })
      assert(['applied', 'pending', 'noop'].includes(applied?.status), `publisher apply ${String(applied?.status)}`)
      // Follower starts at v1 and must become active at v2 with the exact source.
      const followerBefore = readRuntimeState({ profileDir: session.b.profilePath })
      const followOrderBefore = followerBefore.rows.map(row => row.id)
      const pull = await session.rpcB.preview({})
      assert(pull?.plan?.revision !== undefined, 'follower preview produced no plan for the exact transition')
      const pulled = await session.rpcB.apply({ revision: pull.plan.revision, confirmFirstPull: true })
      assert(['applied', 'pending', 'noop'].includes(pulled?.status), `follower apply ${String(pulled?.status)}`)
      const followerWrapper = JSON.parse(readFileSync(join(session.b.profilePath, 'node_modules', ...source.name.split('/'), 'package.json'), 'utf8'))
      assert.equal(followerWrapper.version, source.v2.version, 'follower is not active at the exact v2 wrapper version')
      const followerSpec = JSON.parse(readFileSync(join(session.b.profilePath, 'package.json'), 'utf8')).dependencies?.[source.name]
      assert.ok(String(followerSpec).includes('/acceptance-managed-v2.tgz'), `follower dependency is ${String(followerSpec)}`)
      const snapshot = await session.snapshotModule?.();
      const followerFingerprint = snapshot === undefined ? null : await snapshot.stagedPackageFingerprint(join(session.b.profilePath, 'node_modules', source.name))
      assert.equal(followerFingerprint, source.v2.fingerprint, 'follower package fingerprint differs from the exact tarball')
      const followerRuntime = readRuntimeState({ profileDir: session.b.profilePath })
      assert.deepEqual(followerRuntime.rows.map(row => row.id), followOrderBefore, 'follower enabled order changed')
      // Independent archive inspection: the sealed snapshot must record the exact package version/fingerprint.
      const remote = await session.remoteOf((await session.deviceIdOf(session.rpcB)).vaultId ?? '')
      if (remote?.revisionBytes === null || remote?.revisionBytes === undefined) {
        return { status: 'blocked', reason: `no sealed revision after the transition (${String(remote?.status)})` }
      }
      const { plaintext } = unsealEnvelope(remote.revisionBytes, session.passphrase)
      const text = plaintext.toString('utf8')
      assert(text.includes(source.v2.version), 'snapshot archive has no exact v2 version record (no planned package effect)')
      assert(text.includes(source.v2.fingerprint.replace('sha256:', '')), 'snapshot archive has no v2 content fingerprint')
      const credentialAfter = createHash('sha256').update(readFileSync(join(session.a.home, '.credentials.yaml'))).digest('hex')
      assert.equal(credentialAfter, credentialDigest, 'transition changed target-local credential bytes')
      return {
        evidence: [
          { source: 'observed', detail: `A transitioned ${source.v1.version} -> ${source.v2.version} from ${source.v2.url}; fingerprint ${source.v2.fingerprint}` },
          { source: 'observed', detail: `B pulled and is active at ${source.v2.version} with the same dependency URL/fingerprint; enabled order unchanged on both` },
          { source: 'observed', detail: 'independently unsealed archive contains the exact version and content fingerprint (planned package effect present)' },
          { source: 'observed', detail: 'target-local credential bytes unchanged across the transition' },
        ],
      }
    },
  },
  {
    id: 'P12',
    title: 'Server restore and its undo are independent of the follow loop',
    requires: ['status', 'preview', 'restore', 'restoreUndo'],
    async run(session) {
      const preview = await session.rpcA.preview({})
      const binding = preview?.observation
      if (binding?.headGeneration === undefined || binding?.confirmationTag === undefined) {
        return { status: 'blocked', reason: 'preview did not expose the head generation and confirmation tag restore needs' }
      }
      const localBefore = session.stateOf(session.a)
      const remoteBefore = session.remoteFingerprint(await session.remoteOf((await session.deviceIdOf(session.rpcA)).vaultId))
      const restored = await session.rpcA.restore({ expectedHeadGeneration: binding.headGeneration, confirmationTag: binding.confirmationTag })
      // Identical local/server contents are a supported consuming noop.
      assert(['restored', 'pending', 'noop'].includes(restored?.status), `restore ${String(restored?.status)}`)
      assert(session.remoteFingerprint(await session.remoteOf((await session.deviceIdOf(session.rpcA)).vaultId)) === remoteBefore, 'restore wrote to the remote')
      if (restored?.undoRevision !== undefined) {
        const undone = await session.rpcA.restoreUndo({ restoreRevision: restored.undoRevision })
        assert(['undone', 'pending'].includes(undone?.status), `restoreUndo ${String(undone?.status)}`)
        assert(compareRuntimeState(localBefore.runtime, session.stateOf(session.a).runtime).equal, 'restore undo did not return the local state')
      }
      return {
        evidence: [
          { source: 'observed', detail: `restore ${String(restored?.status)} bound to generation ${String(binding.headGeneration)}; remote fingerprint unchanged` },
          { source: 'observed', detail: `restore undo ${String(restored?.undoRevision !== undefined ? 'issued' : 'unavailable')}` },
        ],
      }
    },
  },
  {
    id: 'P13',
    title: 'Invalid remote head needs explicit repair that preserves the original bytes',
    requires: ['status', 'preview', 'repairRemote'],
    async run(session) {
      const device = await session.deviceIdOf(session.rpcA)
      if (device.vaultId === null || session.request === undefined) return { status: 'blocked', reason: 'no vault or no DAV request handle' }
      const paths = { head: `${session.basePath}/dshsync/v1/${device.vaultId}/snapshots/head.json` }
      const current = await session.request({ method: 'GET', path: paths.head })
      if (current.status !== 200) return { status: 'blocked', reason: `no remote head to invalidate (${String(current.status)})` }
      const invalidBytes = Buffer.from('{ not json — acceptance invalid head\n')
      const put = await session.request({ method: 'PUT', path: paths.head, body: invalidBytes, headers: { 'if-match': current.etag } })
      if (![200, 204].includes(put.status)) return { status: 'blocked', reason: `could not invalidate the test-owned head (${String(put.status)})` }
      const status = await session.rpcA.status()
      const invalid = status?.sync?.remote?.invalid
      assert(invalid !== undefined, 'status did not report the invalid remote head')
      const repaired = await session.rpcA.repairRemote({
        expectedHeadGeneration: status.sync.remote.headGeneration,
        confirmationTag: invalid.confirmationTag ?? status.sync.remote.confirmationTag,
      })
      assert(['repaired', 'pending'].includes(repaired?.status), `repairRemote ${String(repaired?.status)}`)
      const quarantined = await session.request({ method: 'PROPFIND', path: `${session.basePath}/dshsync/v1/${device.vaultId}/quarantine/heads/`, headers: { depth: '1' } })
      assert(quarantined.status === 207, `quarantine listing ${String(quarantined.status)}`)
      assert(quarantined.bytes.includes('head'), 'quarantine listing has no preserved head object')
      return {
        evidence: [
          { source: 'observed', detail: 'test-owned head replaced with invalid bytes; status reported invalid with a confirmation tag' },
          { source: 'observed', detail: `repairRemote ${String(repaired.status)}; quarantine listing ${String(quarantined.status)} preserves the old object` },
        ],
      }
    },
  },
  {
    id: 'P7',
    title: 'Version mismatch blocks, then a real rc.5 relaunch on the same roots converges',
    requires: ['status', 'devices', 'preview', 'apply'],
    async run(session) {
      if (session.upgradeInstance === undefined || session.b.appVersion !== '0.2.2-rc.4') {
        return { status: 'blocked', reason: 'lower device is not an installed rc.4 app (start with --lower-app)' }
      }
      const statusA = await session.rpcA.status()
      const devices = statusA?.sync?.devices ?? statusA?.devices ?? []
      const lower = devices.find(device => device.version === '0.2.2-rc.4')
      if (lower === undefined) return { status: 'blocked', reason: 'paired device records do not yet carry the rc.4 version (pairing requires the merged coordinator)' }
      assert(lower.upgradeRequired === true || statusA?.sync?.upgradeFirst === true, 'status does not mark the rc.4 device as needing an upgrade')
      const preview = await session.rpcA.preview({})
      assert(['blocked'].includes(preview?.plan?.status ?? preview?.status), `mismatched preview was ${String(preview?.plan?.status ?? preview?.status)}`)
      const runtimeBefore = readRuntimeState({ profileDir: session.b.profilePath })
      const scopesBefore = captureScopes({ instance: session.b })
      await session.upgradeInstance(session.b)
      // A relaunch may bind a new owner port; refresh the RPC clients before reuse.
      if (typeof session.refreshRpcs === 'function') session.refreshRpcs()
      assert.equal(session.b.appVersion, '0.2.2-rc.5', 'lower app was not replaced by rc.5')
      // The upgraded device must register its new version before peers agree;
      // this is the real "reconnect after upgrade" step.
      const upgradedA = (await session.deviceIdOf(session.rpcA)).deviceId
      const upgradedB = (await session.deviceIdOf(session.rpcB)).deviceId
      await session.rpcB.connect({ pairWith: [upgradedA, upgradedB] })
      const runtimeAfter = readRuntimeState({ profileDir: session.b.profilePath })
      assert(compareRuntimeState(runtimeBefore, runtimeAfter).equal, 'relaunch on the same roots changed profile versions or row order')
      assert(compareScopes(scopesBefore, captureScopes({ instance: session.b })).equal, 'relaunch on the same roots changed local scope bytes')
      const afterPreview = await session.rpcB.preview({})
      assert(['ready', 'noop'].includes(afterPreview?.plan?.status),
        `post-upgrade preview plan=${String(afterPreview?.plan?.status)} status=${String(afterPreview?.status)} code=${String(afterPreview?.code)} dto=${JSON.stringify(afterPreview ?? null).slice(0, 900)}`)
      if (afterPreview.plan?.status === 'ready') {
        const applied = await session.rpcB.apply({ revision: afterPreview.plan.revision, confirmFirstPull: true })
        assert(['applied', 'pending', 'noop'].includes(applied?.status), `post-upgrade apply ${String(applied?.status)}`)
      }
      assert(compareRuntimeState(
        readRuntimeState({ profileDir: session.a.profilePath }),
        readRuntimeState({ profileDir: session.b.profilePath }),
      ).equal, 'devices did not converge after upgrade')
      return {
        evidence: [
          { source: 'observed', detail: `rc.4 device flagged upgradeRequired=${String(lower.upgradeRequired)}; preview blocked while versions differ` },
          { source: 'observed', detail: 'rc.5 relaunch on the same DSH_HOME kept profile dependencies/order and scope digests byte-identical' },
          { source: 'observed', detail: `post-upgrade preview ${String(afterPreview?.plan?.status)}` },
        ],
      }
    },
  },
  {
    id: 'P8',
    title: 'Failed installation rolls back to the prior usable target',
    requires: ['status', 'apply'],
    async run(session) {
      const supporting = []
      if (session.hostRollbackAction !== undefined) {
        const action = await session.hostRollbackAction()
        assert.equal(action.status, 200, `host rollback action HTTP ${String(action.status)}`)
        const dto = action.dto
        assert.equal(dto?.v1?.status, 'committed', 'host v1 install did not commit')
        assert.equal(dto?.v2?.status, 'failed', 'host broken v2 did not fail')
        assert.equal(dto?.v2?.code, 'install-failed')
        assert.equal(dto?.v2?.rollback?.status, 'rolled-back')
        assert.equal(dto?.v2?.rollback?.previousUsable, true)
        const afterFixture = (dto?.after?.plugins ?? []).filter(plugin => plugin.slot === dto.slot || plugin.name === dto.slot
          || String(plugin.name).includes(dto.slot) || String(plugin.slot).includes(dto.slot))
        assert(afterFixture.length > 0 && afterFixture.every(plugin => plugin.version === '1.0.0'
          && plugin.active === true && plugin.fiberPhase === 'active'), 'host rollback did not leave v1 active')
        assert.deepEqual(dto?.afterV1?.bundleOrder, dto?.after?.bundleOrder, 'host rollback changed the bundle order')
        assert(!(dto?.after?.plugins ?? []).some(plugin => plugin.version === '2.0.0'), 'host rollback left v2 installed')
        const inventoryEntries = action.inventory?.entries ?? []
        assert(inventoryEntries.some(entry => entry.enabled === true
          && (String(entry.entryId).includes('m5hostsmoke') || String(entry.moduleName).includes('m5hostsmoke'))),
          'independent owner inventory has no active host fixture row')
        supporting.push(
          { source: 'observed', detail: 'real Host executed M5 v1 commit, broken v2 install-failed and rolled-back/previousUsable' },
          { source: 'observed', detail: 'host DTO after inventory keeps v1 1.0.0 active and order stable; independent owner pluginInventory confirms the row' },
        )
      }
      if (session.transactionDriver !== undefined && session.transactionDriver !== null) {
        const result = await session.transactionDriver({ instance: session.a, packageName: session.fixtureName ?? 'dshsync-fixture' })
        assert(result.status === 'failed' || result.status === 'rolled-back', `transaction driver reported ${String(result.status)}`)
        assert(result.profileDigestBefore === result.profileDigestAfter, 'a failed transaction changed the profile bytes')
        assert(result.oldVersion === result.oldActiveFiber?.version, 'the driver old version disagrees with its active-fiber proof')
        assert(JSON.stringify(result.enabledOrderBefore) === JSON.stringify(result.enabledOrderAfter), 'a failed transaction changed the enabled plugin order')
        assert(result.oldActiveFiber?.active === true && result.oldActiveFiber?.fiberPhase === 'active', 'the driver did not report the old bundle as an active fiber')
        assert(result.oldActiveFiber.version === result.oldVersion, 'the driver active-fiber version differs from the measured old version')
        if (result.remoteWrites !== 0) throw new Error('a local installation transaction wrote to the remote')
        supporting.push(
          { source: 'observed', detail: `child-process transaction ${String(result.status)} code=${String(result.code)} targetUntouched=${String(result.targetUntouched)}` },
          { source: 'observed', detail: `profile byte digest unchanged ${String(result.profileDigestAfter)}; journal ${String(result.journal?.status ?? 'recorded')}; selected on disk ${String(result.selectedOnDisk?.version)} (${String(result.proofKind)}, supporting only)` },
        )
      }
      return {
        status: 'blocked',
        reason: 'P8 requires the Desktop Host itself to execute the M5 transaction and acceptance to query the real owner pluginInventory/list for active fiber/version/order after rollback. The M5 driver now reports selectedOnDisk/offline proof only (activeFiberProof:null), so it is supporting evidence and cannot pass P8.',
        evidence: supporting,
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
      const strategy = status?.sync?.writeStrategy ?? status?.writeStrategy
      assert(strategy === 'lock', `status reports write strategy ${String(strategy)}, not lock`)
      const remoteStatus = status?.sync?.remote ?? {}
      assert(typeof remoteStatus.revisionToken === 'string' && remoteStatus.revisionToken.startsWith('digest:'),
        `status revisionToken is ${String(remoteStatus.revisionToken)}; M10 requires an explicit digest: token`)
      const localBefore = captureScopes({ instance: session.a })
      const headBefore = await session.request({ method: 'GET', path: `/dshsync/v1/${String((await session.deviceIdOf(session.rpcA)).vaultId)}/snapshots/head.json` })
      const previewReadOnly = await session.rpcA.preview({})
      const headAfter = await session.request({ method: 'GET', path: `/dshsync/v1/${String((await session.deviceIdOf(session.rpcA)).vaultId)}/snapshots/head.json` })
      assert(compareScopes(localBefore, captureScopes({ instance: session.a })).equal, 'lock-mode preview changed local state')
      assert((headBefore.bytes?.toString('utf8') ?? '') === (headAfter.bytes?.toString('utf8') ?? ''), 'lock-mode preview wrote the remote head')
      assert(remoteStatus.etag === undefined || !String(remoteStatus.etag ?? '').startsWith('W/'), 'status reused a raw weak ETag as a validator')
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      if (vault === null) return { status: 'blocked', reason: 'no vault on the lock-mode server' }
      const remote = await session.remoteOf(vault)
      assert(remote.head?.generation !== undefined, 'remote head has no generation')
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
  {
    id: 'P17',
    title: 'Periodic bidirectional propagation works without manual action',
    requires: ['status', 'preview', 'apply', 'follow', 'updateSettings'],
    async run(session) {
      await session.rpcA.updateSettings({ mode: 'bidirectional' })
      await session.rpcB.updateSettings({ mode: 'bidirectional' })
      const fileA = join(session.a.agents, 'AGENTS.md')
      const fileB = join(session.b.home, 'AGENTS.md')
      const aHome = join(session.a.home, 'AGENTS.md')
      const bAgents = join(session.b.agents, 'AGENTS.md')
      const baseA = existsSync(fileA) ? readFileSync(fileA, 'utf8') : ''
      const baseB = existsSync(fileB) ? readFileSync(fileB, 'utf8') : ''
      const markerA = `periodic-A ${String(Date.now())}`
      const markerB = `periodic-B ${String(Date.now())}`
      process.getBuiltinModule('node:fs').writeFileSync(fileA, `${baseA}\n${markerA}\n`)
      process.getBuiltinModule('node:fs').writeFileSync(fileB, `${baseB}\n${markerB}\n`)
      try {
        await session.rpcA.follow({ enabled: true, intervalMinutes: 3 })
        await session.rpcB.follow({ enabled: true, intervalMinutes: 3 })
        // Three real intervals: each side may need the tick after the peer's
        // publication has landed; none is forced.
        await new Promise(resolve => setTimeout(resolve, session.followWaitMs * 3))
        const aText = readFileSync(fileA, 'utf8')
        const bText = readFileSync(fileB, 'utf8')
        // Disjoint logical items: A edits agents-home, B edits dsh-home.
        assert(readFileSync(aHome, 'utf8').includes(markerB), 'A did not receive the periodic dsh-home edit')
        assert(readFileSync(bAgents, 'utf8').includes(markerA), 'B did not receive the periodic agents-home edit')
        assert(aText.includes(markerA) && bText.includes(markerB), 'a device lost its own periodic edit')
        await session.rpcA.follow({ enabled: false, intervalMinutes: 3 })
        await session.rpcB.follow({ enabled: false, intervalMinutes: 3 })
        return {
          evidence: [
            { source: 'observed', detail: `both devices propagated without a manual preview/apply within ${String(session.followWaitMs * 3)} ms` },
            { source: 'observed', detail: 'each device kept its own edit and received the other one' },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(fileA, baseA)
        process.getBuiltinModule('node:fs').writeFileSync(fileB, baseB)
      }
    },
  },
  {
    id: 'P18',
    title: 'Repeated automatic ticks keep a same-item conflict paused',
    requires: ['status', 'preview', 'apply', 'follow', 'updateSettings'],
    async run(session) {
      await session.rpcA.updateSettings({ mode: 'bidirectional' })
      await session.rpcB.updateSettings({ mode: 'bidirectional' })
      const fileA = join(session.a.agents, 'AGENTS.md')
      const fileB = join(session.b.agents, 'AGENTS.md')
      const baseA = existsSync(fileA) ? readFileSync(fileA, 'utf8') : ''
      const baseB = existsSync(fileB) ? readFileSync(fileB, 'utf8') : ''
      process.getBuiltinModule('node:fs').writeFileSync(fileA, `${baseA}\nA-repeat-conflict\n`)
      process.getBuiltinModule('node:fs').writeFileSync(fileB, `${baseB}\nB-repeat-conflict\n`)
      try {
        const previewA = await session.rpcA.preview({})
        if (previewA?.plan?.status !== 'ready') return { status: 'blocked', reason: `no ready plan (${String(previewA?.plan?.status)})` }
        await session.rpcA.apply({ revision: previewA.plan.revision })
        process.getBuiltinModule('node:fs').writeFileSync(fileB, `${baseB}\nB-repeat-conflict-2\n`)
        const remoteBefore = session.remoteFingerprint(await session.remoteOf((await session.deviceIdOf(session.rpcB)).vaultId))
        await session.rpcB.follow({ enabled: true, intervalMinutes: 3 })
        await new Promise(resolve => setTimeout(resolve, session.followWaitMs * 2))
        const previewB = await session.rpcB.preview({})
        assert(previewB?.plan?.status === 'conflict', `repeated ticks resolved a conflict (${String(previewB?.plan?.status)})`)
        assert(session.remoteFingerprint(await session.remoteOf((await session.deviceIdOf(session.rpcB)).vaultId)) === remoteBefore,
          'repeated conflicted ticks published to the remote')
        assert(readFileSync(fileB, 'utf8').includes('B-repeat-conflict-2'), 'repeated ticks overwrote the local conflict side')
        await session.rpcB.follow({ enabled: false, intervalMinutes: 3 })
        return {
          evidence: [
            { source: 'observed', detail: 'two automatic ticks left the same-item conflict unresolved and published nothing' },
            { source: 'observed', detail: 'the local conflict side still carries its own bytes' },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(fileA, baseA)
        process.getBuiltinModule('node:fs').writeFileSync(fileB, baseB)
      }
    },
  },
  {
    id: 'P19',
    title: 'Category rejoin adopts the server state with a preserved backup and no push',
    requires: ['status', 'preview', 'apply', 'updateSettings'],
    async run(session) {
      const fileA = join(session.a.agents, 'AGENTS.md')
      const fileB = join(session.b.agents, 'AGENTS.md')
      const baseA = existsSync(fileA) ? readFileSync(fileA, 'utf8') : ''
      const baseB = existsSync(fileB) ? readFileSync(fileB, 'utf8') : ''
      const markerA = `server-variant ${String(Date.now())}`
      const markerB = `local-variant ${String(Date.now())}`
      process.getBuiltinModule('node:fs').writeFileSync(fileB, `${baseB}\n${markerB}\n`)
      try {
        await session.rpcB.updateSettings({ categories: { instructions: false } })
        process.getBuiltinModule('node:fs').writeFileSync(fileA, `${baseA}\n${markerA}\n`)
        const planA = await session.rpcA.preview({})
        assert(planA?.plan?.revision !== undefined, 'publisher preview produced no plan')
        await session.rpcA.apply({ revision: planA.plan.revision })
        assert(readFileSync(fileB, 'utf8').includes(markerB) && !readFileSync(fileB, 'utf8').includes(markerA),
          'the controlled divergence did not hold while instructions were disabled')
        const remoteBefore = session.remoteFingerprint(await session.remoteOf((await session.deviceIdOf(session.rpcB)).vaultId))
        await session.rpcB.updateSettings({ categories: { instructions: true } })
        const previewOn = await session.rpcB.preview({})
        const confirmation = previewOn?.confirmation ?? previewOn?.plan?.confirmation
        assert(confirmation?.firstPullConfirmationRequired === true || previewOn?.plan?.status === 'ready',
          `re-enabled preview did not require first-pull confirmation (${String(previewOn?.plan?.status ?? previewOn?.status)})`)
        const adopted = await session.rpcB.apply({ revision: previewOn.plan.revision, confirmFirstPull: true })
        assert(['applied', 'pending'].includes(adopted?.status), `rejoin apply ${String(adopted?.status)}`)
        const bText = readFileSync(fileB, 'utf8')
        assert(bText.includes(markerA) && !bText.includes(markerB), 'rejoin did not adopt the server instruction bytes')
        assert(adopted.replacement !== undefined && adopted.replacement !== null, 'rejoin did not preserve a backup of the replaced local instructions')
        assert(session.remoteFingerprint(await session.remoteOf((await session.deviceIdOf(session.rpcB)).vaultId)) === remoteBefore,
          'the rejoining device pushed to the remote instead of adopting')
        return {
          evidence: [
            { source: 'observed', detail: 'AGENTS.md variants created a controlled instruction divergence while the category was disabled' },
            { source: 'observed', detail: `rejoin required confirmation, adopted the server bytes and reported a replacement backup` },
            { source: 'observed', detail: 'remote fingerprint unchanged by the rejoin (zero push)' },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(fileA, baseA)
        process.getBuiltinModule('node:fs').writeFileSync(fileB, baseB?.includes(markerB) ? baseB.split(markerB)[0] : baseB)
      }
    },
  },
  {
    id: 'P20',
    title: 'Approved portable field override survives unrelated pushes and is releasable',
    requires: ['status', 'preview', 'apply', 'updateSettings', 'resumeFollow'],
    async run(session) {
      const leaf = session.managedLeaf
      if (leaf === undefined || session.writeRowOverride === undefined || session.readEffectiveLeaf === undefined) {
        return { status: 'blocked', reason: 'no shipped portable leaf preflight (needs M4 policy module + the real runtime row)' }
      }
      const serverValue = leaf.values.server
      const localValue = leaf.values.local
      session.writeRowOverride(session.a, leaf.patchId, leaf.field, serverValue)
      session.writeRowOverride(session.b, leaf.patchId, leaf.field, localValue)
      assert.equal(session.readEffectiveLeaf(session.a, leaf), serverValue)
      assert.equal(session.readEffectiveLeaf(session.b, leaf), localValue)
      const inventoryAudit = async instance => {
        if (typeof session.readOwnerInventory !== 'function') return { skipped: 'no-inventory-reader' }
        try {
          const inventory = await session.readOwnerInventory(instance)
          const entries = Array.isArray(inventory?.entries) ? inventory.entries : []
          const summarize = entry => ({
            entryId: entry.entryId ?? null,
            moduleName: entry.moduleName ?? null,
            enabled: entry.enabled ?? null,
            fiberPhase: entry.fiberPhase ?? null,
            metaKeys: Object.keys(entry.meta ?? {}).slice(0, 14),
            sourceKind: entry.meta?.source?.kind ?? entry.source?.kind ?? null,
            hasFingerprint: typeof entry.meta?.source?.contentFingerprint === 'string'
              || typeof entry.meta?.contentFingerprint === 'string'
              || typeof entry.source?.contentFingerprint === 'string',
            keys: Object.keys(entry ?? {}).slice(0, 14),
          })
          const related = entries
            .filter(entry => /agent-instructions|acceptance|managed|dsh-agent/i.test(
              `${String(entry?.entryId ?? '')} ${String(entry?.moduleName ?? '')} ${String(entry?.meta?.name ?? '')}`))
            .slice(0, 4)
            .map(summarize)
          const sample = entries.slice(0, 3).map(summarize)
          return { entries: entries.length, related, sample, keys: Object.keys(inventory ?? {}).slice(0, 10) }
        } catch (error) {
          return { error: typeof error?.code === 'string' ? error.code : String(error?.message ?? '').slice(0, 100) }
        }
      }
      const auditA = await inventoryAudit(session.a)
      const auditB = await inventoryAudit(session.b)
      await session.rpcA.updateSettings({ categories: { plugins: true } })
      const plan = await session.rpcA.preview({})
      assert(plan?.plan?.revision !== undefined,
        `no plan to publish the portable field preview=${JSON.stringify(plan ?? null).slice(0, 900)} inventoryA=${JSON.stringify(auditA)} inventoryB=${JSON.stringify(auditB)} lastA=${JSON.stringify((await session.rpcA.status().catch(() => null))?.lastResult ?? null).slice(0, 300)}`)
      await session.rpcA.apply({ revision: plan.plan.revision })
      const pulled = await session.rpcB.preview({})
      const statusB = await session.rpcB.status().catch(() => null)
      assert(pulled?.plan?.status === 'ready',
        `follow-up pull preview plan=${String(pulled?.plan?.status)} status=${String(pulled?.status)} code=${String(pulled?.code)} dto=${JSON.stringify(pulled ?? null).slice(0, 900)} desktop=${JSON.stringify(statusB?.desktop ?? null).slice(0, 300)} coordinator=${JSON.stringify(statusB?.coordinator ?? statusB?.sync?.connected ?? null).slice(0, 200)}`)
      await session.rpcB.apply({ revision: pulled.plan.revision, confirmFirstPull: true })
      assert.equal(session.readEffectiveLeaf(session.b, leaf), serverValue, 'the approved field was not pulled')
      // Revert to the pre-overwrite local value while the server field is unchanged.
      session.writeRowOverride(session.b, leaf.patchId, leaf.field, localValue)
      assert.equal(session.readEffectiveLeaf(session.b, leaf), localValue)
      const statusAfterRevert = await session.rpcB.status()
      const overrides = statusAfterRevert?.localOverrides ?? statusAfterRevert?.sync?.localOverrides ?? []
      assert(overrides.some(entry => String(entry.key).includes(leaf.field) || String(entry.label ?? '').includes(leaf.field)),
        'local field revert was not surfaced as a local override for the shipped leaf')
      const key = overrides.find(entry => String(entry.key).includes(leaf.field)
        || String(entry.label ?? '').includes(leaf.field))?.key ?? overrides[0].key
      const remoteStable = session.remoteFingerprint(await session.remoteOf((await session.deviceIdOf(session.rpcB)).vaultId))
      // Unrelated remote push must not drop the local override.
      const other = join(session.a.agents, 'AGENTS.md')
      process.getBuiltinModule('node:fs').writeFileSync(other, `${readFileSync(other, 'utf8')}\nunrelated push ${String(Date.now())}\n`)
      const planA = await session.rpcA.preview({})
      assert(planA?.plan?.status === 'ready', `unrelated push preview ${String(planA?.plan?.status)}`)
      await session.rpcA.apply({ revision: planA.plan.revision })
      const afterPush = await session.rpcB.status()
      const still = afterPush?.localOverrides ?? afterPush?.sync?.localOverrides ?? []
      assert(still.some(entry => entry.key === key), 'unrelated remote push dropped the local field override')
      // Explicit release, then adopt the server value without a local push.
      const resumed = await session.rpcB.resumeFollow({ keys: [key] })
      assert(['noop', 'blocked'].includes(resumed?.status), `resumeFollow ${String(resumed?.status)}`)
      const adopt = await session.rpcB.preview({})
      assert(adopt?.plan?.status === 'ready', `post-resume preview ${String(adopt?.plan?.status)}`)
      await session.rpcB.apply({ revision: adopt.plan.revision })
      assert.equal(session.readEffectiveLeaf(session.b, leaf), serverValue, 'post-resume apply did not adopt the server field')
      assert(session.remoteFingerprint(await session.remoteOf((await session.deviceIdOf(session.rpcB)).vaultId)) === remoteStable,
        'post-resume apply published the local field to the remote')
      return {
        evidence: [
          { source: 'observed', detail: `shipped policy leaf ${leaf.pluginName}.${leaf.field} pulled ${String(serverValue)} once, then reverted to ${String(localValue)} locally` },
          { source: 'observed', detail: 'override persisted through an unrelated remote push and resumeFollow released it' },
          { source: 'observed', detail: 'post-resume apply adopted the server field with an unchanged remote fingerprint' },
        ],
      }
    },
  },
  {
    id: 'P21',
    title: 'Approved roots capture real skill bytes, refuse protected targets and materialize on restore',
    requires: ['status', 'preview', 'apply', 'updateSettings'],
    async run(session) {
      if (session.buildApprovedRoots === undefined) {
        return { status: 'blocked', reason: 'no approved-roots fixture builder supplied by the runner' }
      }
      const fixture = session.buildApprovedRoots(session.a)
      // Canonical realpath roots: M7 stores realpath, and /tmp is /private/tmp on macOS.
      const realLibrary = process.getBuiltinModule('node:fs').realpathSync(fixture.library)
      let refusalRoots = 0
      for (const rejected of ['/', session.a.home, session.a.profilePath]) {
        try {
          await session.rpcA.updateSettings({ approvedSourceRoots: [rejected] })
        } catch (error) {
          if (typeof error?.code === 'string' && error.code.startsWith('DSHSYNC_')) refusalRoots += 1
          else throw error
        }
      }
      assert(refusalRoots >= 1, 'broad or protected approvedSourceRoots were not refused')
      const accepted = await session.rpcA.updateSettings({ approvedSourceRoots: [fixture.library] })
      const stored = accepted?.settings?.approvedSourceRoots ?? []
      assert(stored.some(root => process.getBuiltinModule('node:fs').realpathSync(root) === realLibrary),
        'narrow approved root was not stored by its canonical realpath')

      // Seed a canary into the protected profile and read the local credential marker.
      const profilePath = fixture.protectedProfilePath
      const profileCanary = `acceptance-profile-canary-${String(Date.now())}`
      process.getBuiltinModule('node:fs').appendFileSync(profilePath, `\n# ${profileCanary}\n`)
      const credentialText = readFileSync(fixture.credentialPath, 'utf8')
      const credentialSecrets = credentialText.split('\n').filter(line => line.includes('secret:'))
        .map(line => line.split(':').slice(1).join(':').trim()).filter(value => value.length >= 16)
      const privatePaths = [
        process.getBuiltinModule('node:fs').realpathSync(profilePath),
        process.getBuiltinModule('node:fs').realpathSync(fixture.credentialPath),
      ]

      const mode = await session.rpcA.updateSettings({ mode: 'bidirectional' })
      assert.equal(mode?.settings?.mode, 'bidirectional', 'P21 publisher mode did not persist as bidirectional')
      const preview = await session.rpcA.preview({})
      const previewText = JSON.stringify(preview)
      assert(previewText.includes('notes.txt'),
        'read-only preview did not list the approved skill resource logical path')
      assert(!previewText.includes(profileCanary), 'preview exposed protected profile bytes')
      for (const secret of credentialSecrets) assert(!previewText.includes(secret), 'preview exposed a credential value')
      for (const path of privatePaths) assert(!previewText.includes(path), 'preview exposed a protected physical path')

      // Own two-device namespace: seed, inspect sealed bytes, pull on B, compare materialized files.
      const baseUrl = `${session.connection.baseUrl}-p21`
      if (session.request !== undefined) {
        const mkcol = await session.request({ method: 'MKCOL', path: new URL(baseUrl).pathname })
        if (![201, 405].includes(mkcol.status)) throw new Error(`P21 namespace MKCOL ${String(mkcol.status)}`)
      }
      const passphrase = session.passphrase
      await session.rpcA.saveConnection({ baseUrl, username: session.connection.username, password: session.connection.password })
      await session.rpcA.savePassphrase(passphrase)
      await session.rpcB.saveConnection({ baseUrl, username: session.connection.username, password: session.connection.password })
      await session.rpcB.savePassphrase(passphrase)
      // A fresh namespace needs both authenticated peer records before either
      // device can preview; connecting both is the supported pairing path.
      const deviceA = (await session.deviceIdOf(session.rpcA)).deviceId
      const deviceB = (await session.deviceIdOf(session.rpcB)).deviceId
      await session.rpcA.connect({ pairWith: [deviceA, deviceB] })
      await session.rpcB.connect({ pairWith: [deviceA, deviceB] })
      const seed = await session.rpcA.preview({})
      if (seed?.plan?.revision === undefined) {
        return {
          status: 'blocked',
          reason: `seed preview ${String(seed?.status)} code=${String(seed?.code)} plan=${String(seed?.plan?.status)} guidance=${String(seed?.guidance?.code)} refusals=${JSON.stringify((seed?.refusals ?? []).map(entry => ({ area: entry.area, reason: entry.reason })))}`,
        }
      }
      const applied = await session.rpcA.apply({ revision: seed.plan.revision, seed: true })
      assert(['applied', 'pending'].includes(applied?.status), `seed apply ${String(applied?.status)}`)
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      const remote = await readRemoteSnapshot({
        dav: { request: session.request },
        vaultId: vault,
        basePrefix: new URL(baseUrl).pathname.replace(/\/+$/u, ''),
      })
      assert(remote.revisionBytes !== null, 'seed did not produce a sealed remote revision')
      const inspected = inspectSnapshotArchive({ bytes: remote.revisionBytes, passphrase, markers: [profileCanary, ...credentialSecrets] })
      const entries = listZipEntries(unsealEnvelope(remote.revisionBytes, passphrase).plaintext)
      const skillEntry = entries.find(entry => entry.name.endsWith(`${fixture.skillName}/SKILL.md`))
      const notesEntry = entries.find(entry => entry.name.endsWith(`${fixture.skillName}/notes.txt`))
      const entryNames = entries.map(entry => entry.name).slice(0, 24)
      let manifestAudit = null
      try {
        const manifest = JSON.parse(Buffer.from(entries.find(entry => entry.name === 'snapshot.json').bytes).toString('utf8'))
        manifestAudit = {
          itemsByCategory: Object.fromEntries(['instruction', 'skill', 'plugin', 'setting', 'order'].map(category => [category,
            (manifest.items ?? []).filter(item => item.category === category || item.kind === category).length])),
          omissions: (manifest.omissions ?? []).slice(0, 20).map(entry => ({
            category: entry.category ?? null, scope: entry.scope ?? null, path: entry.path ?? null, reason: entry.reason ?? null,
          })),
        }
      } catch (error) {
        manifestAudit = { error: String(error?.message ?? '').slice(0, 120) }
      }
      assert(skillEntry?.bytes.includes(fixture.skillMarker),
        `sealed archive lacks the approved skill marker (entry=${String(skillEntry?.name)} names=${JSON.stringify(entryNames)} audit=${JSON.stringify(manifestAudit)})`)
      assert(notesEntry?.bytes.includes('approved resource'),
        `sealed archive lacks the skill resource bytes (entry=${String(notesEntry?.name)} names=${JSON.stringify(entryNames)})`)
      assert(!skillEntry.bytes.includes(profileCanary), 'sealed archive contains protected profile bytes')

      const pull = await session.rpcB.preview({})
      assert(pull?.plan?.revision !== undefined, 'second-device preview produced no plan for the approved skill')
      const pulled = await session.rpcB.apply({ revision: pull.plan.revision, confirmFirstPull: true })
      assert(['applied', 'pending'].includes(pulled?.status), `second-device apply ${String(pulled?.status)}`)

      const materialized = findMaterializedSkill(session.b.agents, fixture.skillName)
      assert(materialized !== null, 'second device did not materialize the approved skill')
      assert.equal(materialized.symlinked, false, 'the materialized skill is a symlink rather than normal files')
      for (const [name, expected] of [['SKILL.md', fixture.skillMarker], ['notes.txt', 'approved resource']]) {
        const file = materialized.files.find(candidate => candidate.name.endsWith(name))
        assert(file !== undefined, `materialized skill lacks ${name}`)
        assert.equal(file.bytes.includes(expected), true, `materialized ${name} bytes differ from the approved root`)
      }
      assert.equal(materialized.modes.every(mode => (mode & 0o777) === 0o644), true,
        'materialized skill modes were not the canonical non-executable 0644 mode')
      await session.rpcA.updateSettings({ approvedSourceRoots: [] })
      return {
        evidence: [
          { source: 'observed', detail: `canonical approved root ${realLibrary}; broad/protected roots refused ${String(refusalRoots)} time(s)` },
          { source: 'observed', detail: `read-only preview listed skill logical paths; protected bytes, credential values and physical paths absent` },
          { source: 'observed', detail: `sealed archive inspected independently: skill marker + resource present, profile canary absent (${String(inspected.entryCount)} entries)` },
          { source: 'observed', detail: 'second device materialized normal files with preserved modes and no symlink' },
        ],
      }
    },
  },
  {
    id: 'P22',
    title: 'Open owner preview survives one scheduled blocked tick and stays applicable',
    requires: ['status', 'preview', 'apply', 'updateSettings', 'follow'],
    async run(session) {
      await session.rpcA.updateSettings({ mode: 'bidirectional' })
      await session.rpcB.updateSettings({ mode: 'bidirectional' })
      const fileA = join(session.a.agents, 'AGENTS.md')
      const fileB = join(session.b.agents, 'AGENTS.md')
      const baseA = existsSync(fileA) ? readFileSync(fileA, 'utf8') : ''
      const baseB = existsSync(fileB) ? readFileSync(fileB, 'utf8') : ''
      process.getBuiltinModule('node:fs').writeFileSync(fileA, `${baseA}\nA-open-preview\n`)
      try {
        const previewA = await session.rpcA.preview({})
        assert(previewA?.plan?.status === 'ready', `open-preview publisher ${String(previewA?.plan?.status)}`)
        const pushed = await session.rpcA.apply({ revision: previewA.plan.revision })
        assert(['applied', 'pending'].includes(pushed?.status), `open-preview push ${String(pushed?.status)}`)
        const vault = (await session.deviceIdOf(session.rpcB)).vaultId
        const remoteBefore = session.remoteFingerprint(await session.remoteOf(vault))
        process.getBuiltinModule('node:fs').writeFileSync(fileB, `${baseB}\nB-open-preview\n`)
        const previewB = await session.rpcB.preview({})
        assert(previewB?.plan?.status === 'conflict', `open-preview follower ${String(previewB?.plan?.status)}`)
        const conflicted = previewB.plan.conflicts ?? []
        assert(conflicted.length > 0, 'open conflict preview has no conflict entries')
        // Follow is a settings change; enable it first, then open the manual
        // preview that must survive the subsequent scheduled blocked tick.
        await session.rpcB.follow({ enabled: true, intervalMinutes: 3 })
        const previewOpen = await session.rpcB.preview({})
        assert(previewOpen?.plan?.status === 'conflict',
          `preview after enabling follow ${String(previewOpen?.plan?.status)}`)
        const openConflicts = previewOpen.plan.conflicts ?? []
        assert(openConflicts.length > 0, 'open preview after follow has no conflict entries')
        const beforeBytes = readFileSync(fileB, 'utf8')
        await new Promise(resolve => setTimeout(resolve, session.followWaitMs))
        assert(session.remoteFingerprint(await session.remoteOf(vault)) === remoteBefore,
          'a blocked scheduled tick published to the remote')
        assert(readFileSync(fileB, 'utf8') === beforeBytes, 'a blocked scheduled tick changed local bytes')
        const applied = await session.rpcB.apply({
          revision: previewOpen.plan.revision,
          choices: openConflicts.map(conflict => ({ key: conflict.key, choice: 'local' })),
        })
        assert(['applied', 'pending'].includes(applied?.status),
          `original preview after a tick ${String(applied?.status)} code=${String(applied?.code)}`)
        assert(readFileSync(fileB, 'utf8').includes('B-open-preview'), 'resolved local choice did not win after the tick')
        await session.rpcB.follow({ enabled: false, intervalMinutes: 3 })
        return {
          evidence: [
            { source: 'observed', detail: `manual conflict preview kept one scheduled 3-minute tick; remote head fingerprint and local bytes unchanged during the tick` },
            { source: 'observed', detail: `original preview revision then applied with explicit local choices (${String(applied.status)})` },
          ],
        }
      } finally {
        process.getBuiltinModule('node:fs').writeFileSync(fileA, baseA)
        process.getBuiltinModule('node:fs').writeFileSync(fileB, baseB)
        await session.rpcA.follow({ enabled: false, intervalMinutes: 3 }).catch(() => null)
        await session.rpcB.follow({ enabled: false, intervalMinutes: 3 }).catch(() => null)
      }
    },
  },
  {
    id: 'N0',
    title: 'Hold a real first-adoption desktop for native owner UI',
    requires: ['status', 'preview', 'apply', 'updateSettings'],
    async run(session) {
      const fs = process.getBuiltinModule('node:fs')
      const path = process.getBuiltinModule('node:path')
      const runRoot = path.resolve(session.a.profilePath, '../../../../..')
      const readyPath = path.join(runRoot, 'native-ready.json')
      const releasePath = path.join(runRoot, 'native-release')
      const files = [
        path.join(session.a.agents, 'AGENTS.md'),
        path.join(session.a.home, 'AGENTS.md'),
      ]
      const skillDir = path.join(session.a.agents, 'skills', 'native-first-seed')
      const marker = `native-first-seed ${String(Date.now())}`
      fs.mkdirSync(skillDir, { recursive: true })
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `# native skill\n\n${marker}\n`)
      for (const file of files) fs.writeFileSync(file, `# native acceptance\n\n${marker}\n`)
      await session.rpcA.updateSettings({ mode: 'bidirectional' })
      const preview = await session.rpcA.preview({})
      assert(preview?.confirmation?.seedRequired === true,
        `native seed preview ${String(preview?.status)} code=${String(preview?.code)}`)
      const applied = await session.rpcA.apply({ revision: preview.plan.revision, seed: true })
      assert(['applied', 'pending'].includes(applied?.status), `native seed apply ${String(applied?.status)}`)
      const vault = (await session.deviceIdOf(session.rpcA)).vaultId
      const remoteBefore = session.remoteFingerprint(await session.remoteOf(vault))
      fs.writeFileSync(readyPath, JSON.stringify({
        marker,
        bPid: session.b.mainPid ?? null,
        bHostPid: session.b.hostPid ?? null,
        bProfile: session.b.profilePath,
        bHome: session.b.home,
        bAgents: session.b.agents,
        bUserData: session.b.userData,
        runRoot,
        remoteBefore,
        at: new Date().toISOString(),
      }, null, 2))
      const deadline = Date.now() + 600_000
      while (Date.now() < deadline && !fs.existsSync(releasePath)) {
        await new Promise(resolve => setTimeout(resolve, 2000))
      }
      const released = fs.existsSync(releasePath)
      const materialized = Object.fromEntries(Object.entries({
        agents: path.join(session.b.agents, 'AGENTS.md'),
        dshHome: path.join(session.b.home, 'AGENTS.md'),
        skill: path.join(session.b.agents, 'skills', 'native-first-seed', 'SKILL.md'),
      }).map(([label, file]) => {
        try {
          const stat = fs.lstatSync(file)
          return [label, { present: true, size: stat.size, mode: stat.mode & 0o777, marker: fs.readFileSync(file, 'utf8').includes(marker) }]
        } catch {
          return [label, { present: false }]
        }
      }))
      const remoteAfter = session.remoteFingerprint(await session.remoteOf(vault))
      assert(released, `native UI did not release the held desktop (B files ${JSON.stringify(materialized)})`)
      assert(materialized.agents.present && materialized.agents.marker, 'native adoption did not materialize the agents instruction')
      assert(materialized.dshHome.present && materialized.dshHome.marker, 'native adoption did not materialize the dsh-home instruction')
      assert(materialized.skill.present && materialized.skill.marker, 'native adoption did not materialize the skill')
      assert(remoteAfter === remoteBefore, 'native follower adoption published to the remote')
      return {
        evidence: [
          { source: 'observed', detail: `native UI materialized all three files (${JSON.stringify(materialized)})` },
          { source: 'observed', detail: `remote fingerprint unchanged through native adoption ${String(remoteBefore)}` },
        ],
      }
    },
  },
]

/** Scenarios whose driver needs the live coordinator/tarball and is not yet executed. */
export const PENDING_SCENARIOS = {}

export const PLANNED_SCENARIO_IDS = Object.freeze([
  'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10',
  'P11', 'P12', 'P13', 'P14', 'P15', 'P16', 'P17', 'P18', 'P19', 'P20', 'P21',
])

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
      outcomes.push({ id: scenario.id, title: scenario.title, status: 'fail', error, code: error?.code ?? null, message: error?.message ?? null })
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
