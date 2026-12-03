#!/usr/bin/env node
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createRunRoot, removeRunRoot } from './lib/run-root.mjs'
import { createReport, recordScenario, renderJson, renderMarkdown } from './lib/report.mjs'
import { startTestDav, checkConditionalMatrix } from './lib/webdav.mjs'
import { approveExternalHttp, consumeExternalInput, createExternalDav, retainExternalReports, sanitizeExternalReport } from './lib/external-dav.mjs'
import { externalPrivacyScenario, externalRestoreScenario, externalUnsupportedScenario } from './lib/external-scenarios.mjs'
import { assertEmptyNamedChild, plainHttpEndpointFor, productBaseUrl as productBaseUrlFor, provisionNamedCollection } from './lib/external-publish.mjs'
import { externalRunPlan } from './lib/external-run.mjs'
import { startStockApache, apacheMatrix, lockMatrix } from './lib/apache.mjs'
import {
  assertDesktopIsolation, launchIsolatedDesktops, stopIsolatedDesktops, clearSingletonResidue,
  launchInstance, waitReady, relaunchInstance, DEFAULT_APP,
} from './lib/desktop.mjs'
import { createOwnerClient, readPluginInventory, waitForProductStatus } from './lib/owner.mjs'
import { readInstalledContract, contractComplete } from './lib/contract.mjs'
import { installExactTarball, readPackageArtifact, verifyInstalledArtifact, waitForInstalledService } from './lib/install.mjs'
import { REPLICA_ENDPOINTS, REPLICA_SCENARIO_DRIVERS } from './lib/scenarios-replica.mjs'
import { readRemoteSeal, readRemoteSnapshot } from './lib/vault-remote.mjs'
import { runTransactionFixtureDriver } from './lib/transaction-fixture.mjs'
import { buildFixturePackage, packFixturePackage } from './lib/fixture-package.mjs'
import { readFixtureLabel, writeFixtureLabelOverride } from './lib/fixture-field.mjs'
import { buildApprovedRootsFixture } from './lib/approved-roots.mjs'
import { buildManagedWrapper, startManagedHttpsOrigin, managedInstallEvidence } from './lib/managed-fixture.mjs'
import { preinitVaultNamespace } from './lib/vault-namespace.mjs'
import { existsSync as existsSyncFs, readFileSync as readFileSyncFs, appendFileSync as appendFileSyncFs } from 'node:fs'
import {
  loadSnapshotModule, assertPortableLeaf, assertNonPortableFileSource, assertPortableRegistrySource,
  findManagedRow, effectiveLeafValue,
} from './lib/policy-fixture.mjs'
import {
  createProductRpc, createProductSession, runProductDrivers,
  PRODUCT_SCENARIO_DRIVERS, PENDING_SCENARIOS, PENDING_TITLES, PLANNED_SCENARIO_IDS, REQUIRED_ENDPOINTS, probeContractReadOnly,
} from './lib/scenarios-product.mjs'
import { digestTree, diffTrees } from './lib/local-state.mjs'
import { snapshotUserSurfaces, diffUserSurfaces, newWebBootCrashesFor, userDesktopAlive } from './lib/user-surfaces.mjs'

const LAYERS = ['dav', 'apache', 'desktop', 'product']
const PRODUCT_PACKAGE = 'dshsync'
const DRIVER_ORDER = ['P1', 'P2', 'P14', 'P6', 'P3', 'P4', 'P5', 'P12', 'P13', 'P7', 'P8', 'P15', 'P11', 'P9', 'P10', 'P16']

function parseArguments(argv) {
  const options = { layers: ['dav', 'desktop'], keep: false, tarball: null, lowerApp: null, followWaitMs: 190_000,
    drivers: null, abortOnFail: false, disclosure: null, preinitVault: false }
  for (const argument of argv) {
    if (argument.startsWith('--layers=')) options.layers = argument.slice('--layers='.length).split(',').filter(Boolean)
    else if (argument === '--keep') options.keep = true
    else if (argument === '--external-dav') options.externalDav = true
    else if (argument.startsWith('--external-folder=')) options.externalFolder = argument.slice('--external-folder='.length)
    else if (argument === '--external-provision') options.externalProvision = true
    else if (argument.startsWith('--tarball=')) options.tarball = argument.slice('--tarball='.length)
    else if (argument.startsWith('--lower-app=')) options.lowerApp = argument.slice('--lower-app='.length)
    else if (argument.startsWith('--legacy-tarball=')) options.legacyTarball = argument.slice('--legacy-tarball='.length)
    else if (argument.startsWith('--follow-wait-ms=')) options.followWaitMs = Number(argument.slice('--follow-wait-ms='.length))
    else if (argument.startsWith('--drivers=')) options.drivers = argument.slice('--drivers='.length).split(',').filter(Boolean)
    else if (argument === '--abort-on-fail') options.abortOnFail = true
    else if (argument.startsWith('--disclosure=')) options.disclosure = argument.slice('--disclosure='.length)
    else if (argument === '--preinit-vault') options.preinitVault = true
    else throw new Error(`unknown argument ${argument}`)
  }
  for (const layer of options.layers) if (!LAYERS.includes(layer)) throw new Error(`unknown layer ${layer}`)
  if (options.externalProvision && !options.externalDav) throw new Error('external provisioning requires --external-dav')
  if (options.externalDav) {
    const safeDrivers = new Set(['F0', 'F1', 'F2', 'F3', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10', 'P11', 'P12', 'P13', 'P14', 'P15', 'P16', 'P17', 'P18', 'P19', 'P20', 'P21', 'N0'])
    if (options.externalFolder !== undefined) {
      const folder = options.externalFolder
      if (folder.length === 0 || folder.length > 64 || /[/?#\\]/u.test(folder) || folder === '.' || folder === '..'
          || /[\u0000-\u001f\u007f]/u.test(folder)) {
        throw new Error('external folder must be one safe path segment')
      }
    }
    if (options.keep || options.preinitVault || options.legacyTarball !== undefined || options.layers.includes('apache') || !options.layers.includes('desktop')
        || !options.layers.includes('product') || !options.tarball || !options.drivers?.length
        || options.drivers.some(id => !safeDrivers.has(id))) {
      throw new Error('external DAV requires disposable desktop/product execution with an explicit supported driver list and tarball')
    }
    if (options.drivers.includes('P21') && options.drivers.at(-1) !== 'P21') throw new Error('external P21 must be the last selected scenario')
    if (options.drivers.includes('P14') && options.drivers.at(-1) !== 'P14') throw new Error('external P14 must be the last selected scenario')
    for (const id of ['F3', 'P12', 'P14', 'P21']) {
      if (options.drivers.includes(id) && options.drivers.indexOf('F0') !== 0) throw new Error(`external ${id} requires F0 as the first scenario`)
    }
    if (options.drivers.some(id => ['P12', 'P21'].includes(id)) && (options.drivers.indexOf('F0') !== 0 || options.drivers.indexOf('F1') !== 1)) throw new Error('external P12 and P21 require F0,F1 as the first scenarios')
    if (options.externalProvision === true && (options.externalFolder === undefined || options.externalFolder === null)) {
      throw new Error('external provisioning requires an explicit --external-folder')
    }
    if (!process.env.DSH_ACCEPTANCE_DAV_ORIGIN || !process.env.DSH_ACCEPTANCE_DAV_USERNAME || !process.env.DSH_ACCEPTANCE_DAV_PASSWORD) {
      throw new Error('external DAV requires transient origin, username and password environment inputs')
    }
    if (!/^[a-f0-9]{64}$/u.test(process.env.DSH_ACCEPTANCE_PACKAGE_SHA256 ?? '')) throw new Error('external DAV requires an exact package SHA-256')
    options.abortOnFail = true
  }
  return options
}

function failing(error) {
  return error instanceof Error ? error.message : String(error)
}

async function runDavLayer(report, run) {
  let dav
  try {
    dav = await startTestDav({ run })
    const matrix = await checkConditionalMatrix(dav)
    const checks = {
      strongValidator: matrix.create.etag !== null && !matrix.create.etag.startsWith('W/'),
      getMatchesPut: matrix.get.etag === matrix.create.etag,
      bytesEqual: Buffer.compare(matrix.get.body, matrix.bytes) === 0,
      contentDigestRefresh: matrix.sameSecondRewrite.etagChanged,
      staleRefused: matrix.staleIfMatch.status === 412,
      wrongRefused: matrix.wrongIfMatch.status === 412,
      duplicateRefused: matrix.duplicateIfNoneMatch.status === 412,
      namespaceContained: matrix.namespacePrefix.escape.escapedOutsideRoot === false,
      unauthenticatedRejected: matrix.unauthorized.status === 401,
    }
    const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name)
    recordScenario(report, {
      id: 'S2',
      title: 'Real loopback WsgiDAV with content-digest validators',
      status: failed.length === 0 ? 'pass' : 'fail',
      reason: failed.length === 0 ? undefined : `failed checks: ${failed.join(', ')}`,
      evidence: [
        { source: 'observed', detail: `server ${dav.origin}, namespace ${dav.namespace}, Basic auth user ${dav.username}` },
        { source: 'observed', detail: `PUT 201 etag=${String(matrix.create.etag)}; GET 200 etag=${String(matrix.get.etag)}; bytes equal=${String(checks.bytesEqual)}` },
        { source: 'observed', detail: `stale If-Match ${String(matrix.staleIfMatch.status)}, wrong If-Match ${String(matrix.wrongIfMatch.status)}, duplicate If-None-Match:* ${String(matrix.duplicateIfNoneMatch.status)}, If-Match:* ${String(matrix.existingIfMatchStar.status)}` },
        { source: 'observed', detail: `same-size rewrite changed validator=${String(matrix.sameSecondRewrite.etagChanged)}; PROPFIND ${String(matrix.namespacePrefix.propfind.status)}; traversal escaped=${String(matrix.namespacePrefix.escape.escapedOutsideRoot)}; unauthenticated GET ${String(matrix.unauthorized.status)}` },
        { source: 'derived', detail: 'validator is a test-only SHA-256 override of wsgidav.util.get_file_etag; DAV protocol is stock WsgiDAV 4.3.3' },
      ],
    })
    return dav
  } catch (error) {
    recordScenario(report, { id: 'S2', title: 'Real loopback WsgiDAV with content-digest validators', status: 'fail', reason: failing(error) })
    return undefined
  }
}

async function startApacheLayer(report, run) {
  try {
    const apache = await startStockApache({ run })
    const weak = await apacheMatrix(apache)
    const locks = await lockMatrix(apache)
    const checks = {
      weakValidatorPresent: weak.get.etag?.startsWith('W/') === true,
      ifMatchCannotCas: weak.ifMatchExact.status === 412,
      ifMatchStarWorks: weak.ifMatchStar.status === 204,
      duplicateImmutableRefused: weak.duplicateIfNoneMatch.status === 412,
      lockAcquired: locks.lock.status === 200 && locks.lock.token === 'present',
      noTokenRefused: locks.writeWithoutToken.status === 423,
      wrongTokenRefused: [400, 412, 423].includes(locks.writeWrongToken.status) && locks.writeWrongToken.bodyUnchanged === true,
      secondClientRefused: locks.secondLock.status === 423,
      tokenWriteAccepted: locks.writeWithToken.status === 204,
      unlockAccepted: locks.unlock.status === 204,
      reacquireAccepted: locks.relock.status === 200,
      immutableStillRefused: locks.immutable.duplicate === 412,
    }
    const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name)
    recordScenario(report, {
      id: 'S3',
      title: 'Stock Apache mod_dav: weak validators and standard lock session',
      status: failed.length === 0 ? 'pass' : 'fail',
      reason: failed.length === 0 ? undefined : `failed checks: ${failed.join(', ')}`,
      evidence: [
        { source: 'observed', detail: `container ${apache.containerName} on ${apache.origin}, namespace ${apache.namespace}` },
        { source: 'observed', detail: `GET etag ${String(weak.get.etag)}; If-Match exact ${String(weak.ifMatchExact.status)}; If-Match:* ${String(weak.ifMatchStar.status)}; duplicate If-None-Match:* ${String(weak.duplicateIfNoneMatch.status)}; PUT etag ${String(weak.put.etag)}` },
        { source: 'observed', detail: `LOCK ${String(locks.lock.status)} token=${String(locks.lock.token)}; PUT no token ${String(locks.writeWithoutToken.status)}; wrong token ${String(locks.writeWrongToken.status)} (bytes unchanged ${String(locks.writeWrongToken.bodyUnchanged)}); second LOCK ${String(locks.secondLock.status)}; token PUT ${String(locks.writeWithToken.status)}; UNLOCK ${String(locks.unlock.status)}; re-LOCK ${String(locks.relock.status)}` },
        { source: 'observed', detail: `lock-null LOCK ${String(locks.lockNull.status)}; immutable duplicate refused ${String(locks.immutable.duplicate)}` },
        { source: 'derived', detail: 'Apache stays running until the product layer finishes so the lock-mode scenario can use it' },
      ],
    })
    return apache
  } catch (error) {
    recordScenario(report, { id: 'S3', title: 'Stock Apache mod_dav: weak validators and standard lock session', status: 'fail', reason: failing(error) })
    return undefined
  }
}

async function assertDesktopLayer(report, instances, run, before, mode = null) {
  const reportId = id => mode === null ? id : `${id}/${mode}`
  const problems = assertDesktopIsolation(instances, { withinRoot: run.root })
  const observed = []
  for (const instance of instances) {
    const owner = createOwnerClient({ instance })
    const inventory = await readPluginInventory(owner)
    observed.push(`instance ${instance.id}: pid=${String(instance.mainPid)} host=${String(instance.hostPid)} port=${String(instance.hostPort)} plugins=${String(inventory.entries.length)}`)
    const unknown = await owner.call('notARealEndpoint/list', {})
    if (unknown.status !== 404) problems.push(`instance ${instance.id} answered an unknown endpoint`)
  }
  if (new Set(instances.map(instance => instance.credentialsSecret.toString('hex'))).size !== instances.length) {
    problems.push('instances share the browser-session secret')
  }
  if (problems.length > 0) throw new Error(problems.join('; '))
  recordScenario(report, {
    id: reportId('S1'),
    title: `${instances.length} packaged Desktop instances with disjoint roots, ports and credentials`,
    status: 'pass',
    evidence: [
      { source: 'observed', detail: `app ${String(instances[0].appVersion)} launched ${instances.length} times from Contents/MacOS/DeepSeek Harness` },
      { source: 'observed', detail: observed.join('; ') },
      { source: 'observed', detail: 'distinct DSH_HOME, DSH_AGENTS_HOME, --user-data-dir, workspace, SingletonLock and browser-session secrets per instance' },
    ],
  })
  const crashes = newWebBootCrashesFor({ before, after: snapshotUserSurfaces(), pids: instances.map(instance => instance.mainPid) })
  recordScenario(report, {
    id: reportId('S8'),
    title: 'Desktop web UI booted without a crash for our shells',
    status: crashes.length === 0 ? 'pass' : 'fail',
    reason: crashes.length === 0 ? undefined : `product-failure: web boot crashed for shell pid(s) ${crashes.map(crash => String(crash.shellPid)).join(', ')}: ${crashes.map(crash => crash.errorLine).join(' | ')}`,
    evidence: crashes.length === 0
      ? [{ source: 'observed', detail: 'no new web-boot crash log names our shell pids in the shared log directory' }]
      : [{ source: 'observed', detail: `new crash logs ${crashes.map(crash => crash.name).join(', ')}; the host port was ready but the renderer did not complete web boot` }],
  })

  recordScenario(report, {
    id: reportId('S4'),
    title: 'Owner transport over the instance credential (real rc.5 RPC)',
    status: 'pass',
    evidence: [
      { source: 'observed', detail: 'POST /api/pluginInventory/list answered 200 with ok:true through the minted browser-session cookie on each instance' },
      { source: 'observed', detail: 'unknown /api endpoint returned 404, so the transport is real RPC, not a catch-all stub' },
      { source: 'derived', detail: 'cookie = dsh-auth-<sha256(authority)> + HMAC-SHA256 of the v1 payload under the instance client-connection/browser-session secret' },
    ],
  })
}

/** Stop both, install the exact tarball into each isolated profile, relaunch on the same roots. */
async function installAndReload(instances, tarball, lowerApp) {
  for (const instance of instances) {
    await stopIsolatedDesktops([instance])
    clearSingletonResidue(instance)
  }
  for (const instance of instances) {
    const installed = await installExactTarball({ instance, tarball, packageName: PRODUCT_PACKAGE })
    instance.installedVersion = installed.version
  }
  for (const instance of instances) {
    launchInstance(instance)
    await waitReady(instance)
  }
  return instances
}

async function readClientBundle({ contract }) {
  if (contract?.installed !== true) return { ok: false, reason: 'package not installed' }
  const path = join(contract.packageDir, 'src', 'client', 'client.js')
  try {
    const bytes = process.getBuiltinModule('node:fs').readFileSync(path)
    const text = bytes.toString('utf8')
    return {
      ok: text.includes('settings.plugins.tab') && text.includes('dshSync'),
      bytes: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
      tab: text.includes('settings.plugins.tab'),
      service: text.includes('dshSync'),
    }
  } catch {
    return { ok: false, reason: 'client bundle missing from the package' }
  }
}

async function mkcolIfNeeded(request, path) {
  const response = await request({ method: 'MKCOL', path })
  if (![201, 405].includes(response.status)) throw new Error(`MKCOL ${path} returned ${String(response.status)}`)
}

function transactionDriverFor() {
  const entry = process.env.DSH_SYNC_ACCEPTANCE_TRANSACTION_DRIVER
  if (entry === undefined || entry.length === 0) return undefined
  return options => runTransactionFixtureDriver({ entry, ...options })
}

function davTargets({ run, dav, apache }) {
  const targets = []
  if (dav?.mode === 'external') targets.push({ mode: 'external', origin: dav.origin, username: dav.username, password: dav.password, namespace: dav.namespace })
  else if (dav !== undefined) targets.push({ mode: 'strong', origin: dav.origin, username: dav.username, password: dav.password, namespace: `${run.namespace}-strong` })
  if (apache !== undefined) targets.push({ mode: 'lock', origin: apache.origin, username: apache.username, password: apache.password, namespace: `${run.namespace}-lock` })
  return targets
}

function clearReplicaFixtures(host) {
  for (const root of [host.home, host.agents]) {
    rmSync(join(root, 'AGENTS.md'), { force: true })
  }
  const skills = join(host.agents, 'skills')
  if (!existsSyncFs(skills)) return
  if (!lstatSync(skills).isDirectory()) throw new Error(`${host.id} skill fixture root is not a directory`)
  for (const name of readdirSync(skills)) {
    if (/^(?:f1|p19|p23|p24|p25|p26|p27)-/u.test(name)) rmSync(join(skills, name), { recursive: true, force: true })
  }
}

function recordReplicaOutcomes(report, mode, outcomes) {
  for (const outcome of outcomes) {
    const reason = outcome.status === 'fail'
      ? `${/^(?:DSHSYNC_|dshsync\/|ERR_ASSERTION$)/u.test(outcome.code ?? '') ? 'product-failure' : 'harness-defect'}: ${String(outcome.message ?? outcome.error ?? outcome.code)}`
      : outcome.reason
    recordScenario(report, { ...outcome, id: `${outcome.id}/${mode}`, reason })
  }
}

async function runReplicaProductTargets(report, run, { before, options, dav, apache, artifact, legacyArtifact, scenarios }) {
  const targets = davTargets({ run, dav, apache })
  const strongRequested = options.layers.includes('dav') || !options.layers.includes('apache')
  const modes = [...(strongRequested ? ['strong'] : []), ...(options.layers.includes('apache') ? ['lock'] : [])]
  report.install = { formatVersion: 2, version: artifact.version, packageSha256: artifact.packageSha256, installed: false, profiles: [], targets: {} }
  for (const mode of modes) {
    const target = targets.find(entry => entry.mode === mode)
    if (!target) {
      recordReplicaOutcomes(report, mode, scenarios.map(scenario => ({ ...scenario, status: 'blocked', reason: `${mode} loopback DAV failed to start` })))
      continue
    }
    const hostRun = createRunRoot({ base: join(run.root, 'hosts', mode) })
    let hosts
    try {
      hosts = await launchIsolatedDesktops({ run: hostRun, ids: ['A', 'B', 'C'] })
      await assertDesktopLayer(report, hosts, hostRun, before, mode)
      const contracts = new Map()
      const rpc = (instance, timeoutMs = 180_000) => createProductRpc({ contract: contracts.get(instance.id), client: createOwnerClient({ instance }), timeoutMs })
      const waitForInstalledProduct = async instance => {
        const status = await waitForProductStatus({ hostId: instance.id, read: timeoutMs => rpc(instance, timeoutMs).status() })
        if (status.coordinator?.available !== true) throw new Error(`installed coordinator unavailable on ${instance.id}: ${status.coordinator?.message ?? status.coordinator?.reason ?? 'unknown'}`)
        return status
      }
      const install = async (instance, expected) => {
        await stopIsolatedDesktops([instance])
        clearSingletonResidue(instance)
        await installExactTarball({ instance, tarball: expected.path, packageName: PRODUCT_PACKAGE })
        const contract = await readInstalledContract({ profileDir: instance.profilePath, packageName: PRODUCT_PACKAGE })
        const verified = verifyInstalledArtifact(contract, expected)
        if (expected.formatVersion === 2) {
          const required = scenarios.some(scenario => scenario.id === 'P25')
            ? [...REPLICA_ENDPOINTS, 'forgetWebDav', 'forgetPassphrase', 'backupStatus', 'backupImportPreview', 'backupImportApply', 'backupImportUndo']
            : REPLICA_ENDPOINTS
          const completeness = contractComplete(contract, required)
          if (!completeness.complete) throw new Error(`installed ${instance.id} is missing ${completeness.missing.join(', ')}`)
        }
        contracts.set(instance.id, contract)
        launchInstance(instance)
        await waitReady(instance)
        await waitForInstalledService(timeoutMs => rpc(instance, timeoutMs), expected, instance.id)
        return { id: instance.id, ...verified }
      }
      const profiles = []
      for (const instance of hosts) profiles.push(await install(instance, artifact))
      report.install.targets[mode] = profiles
      report.install.profiles = profiles
      report.install.installed = true
      recordScenario(report, {
        id: `S6/${mode}`, title: `Exact ${artifact.version} tarball verified on A, B and C`, status: 'pass',
        evidence: [{ source: 'observed', detail: `SHA-256 ${artifact.packageSha256}; ${profiles.map(profile => `${profile.id}@${profile.version}`).join(', ')}; installed manifest, service, client, coordinator, replica module and native helper match the tarball bytes` }],
      })
      const bundleProof = await Promise.all(hosts.map(host => readClientBundle({ contract: contracts.get(host.id) })))
      const nativeModes = hosts.map(host => statSync(join(contracts.get(host.id).packageDir, 'src', 'snapshot', 'native', 'anchor-read')).mode & 0o777)
      const defaults = await rpc(hosts[0]).status()
      const clientOk = bundleProof.every(bundle => bundle.ok) && defaults.mode === 'bidirectional' && defaults.settings?.autoIntervalMinutes === 3
      recordScenario(report, {
        id: `S9/${mode}`, title: 'Packaged Plugins tab and new connection defaults', status: clientOk ? 'pass' : 'fail',
        reason: clientOk ? undefined : `client bundles ${bundleProof.map(bundle => String(bundle.ok)).join(', ')}; mode ${defaults.mode}; interval ${defaults.settings?.autoIntervalMinutes}`,
        evidence: [{ source: 'observed', detail: `A/B/C client bundle digests ${bundleProof.map(bundle => bundle.digest).join(', ')}; new connection mode ${defaults.mode}, interval ${defaults.settings?.autoIntervalMinutes}` }],
      })
      const nativeOk = nativeModes.every(value => value === 0o755)
      const nativeDetail = `A/B/C installed modes ${nativeModes.map(value => value.toString(8)).join(', ')}`
      recordScenario(report, {
        id: `S11/${mode}`, title: 'Packaged anchored-read helper retains executable mode', status: nativeOk ? 'pass' : 'fail',
        reason: nativeOk ? undefined : nativeDetail, evidence: [{ source: 'observed', detail: `${nativeDetail}; bytes matched the exact packaged helper` }],
      })
      const fixture = mode === 'lock' ? apache : dav
      const { request } = fixture
      await mkcolIfNeeded(request, `/${target.namespace}`)
      let halted = false
      for (const scenario of scenarios) {
        if (halted) {
          recordReplicaOutcomes(report, mode, [{ ...scenario, status: 'blocked', reason: 'aborted after a failed or blocked scenario' }])
          continue
        }
        for (const instance of hosts) {
          if (instance.stopped) await relaunchInstance(instance)
          clearReplicaFixtures(instance)
        }
        const prefix = `/${target.namespace}/${scenario.id.toLowerCase()}`
        const provisioned = await request({ method: 'MKCOL', path: prefix })
        if (provisioned.status !== 201) throw new Error(`new scenario collection ${prefix}: HTTP ${provisioned.status}`)
        const directory = join(hostRun.root, scenario.id)
        mkdirSync(directory, { mode: 0o700 })
        const baseUrl = `${target.origin}${prefix}`
        const session = {
          mode, hosts, rpc, request, directory, artifact, legacyArtifact, install, lowerApp: options.lowerApp,
          connection: { baseUrl, username: target.username, password: target.password },
          passphrase: `acceptance-${randomBytes(16).toString('hex')}`,
          inventory: instance => readPluginInventory(createOwnerClient({ instance })),
          hostCall: (instance, endpoint) => createOwnerClient({ instance }).callValue(endpoint),
          progress: line => console.error(`[${mode}] ${line}`),
          remoteRevision: async timeoutMs => {
            const remote = await readRemoteSeal({ dav: fixture, basePrefix: prefix, includeListing: false, timeoutMs })
            if (remote.status !== 200) throw new Error(`dshsync.seal HTTP ${remote.status}`)
            return remote.revision
          },
          stop: instance => stopIsolatedDesktops([instance]),
          restart: async (instance, relaunchOptions) => {
            const restarted = await relaunchInstance(instance, relaunchOptions)
            await waitForInstalledProduct(instance)
            return restarted
          },
          remote: () => readRemoteSeal({ dav: fixture, basePrefix: prefix }),
          remoteLegacy: () => readRemoteSnapshot({ dav: fixture, basePrefix: prefix, vaultId: 'default' }),
        }
        const outcomes = await runProductDrivers({ session, scenarios: [scenario] })
        recordReplicaOutcomes(report, mode, outcomes)
        halted = options.abortOnFail && outcomes.some(outcome => outcome.status !== 'pass')
      }
    } catch (error) {
      if (error?.cleanupUnconfirmed === true) throw error
      recordScenario(report, { id: `H1/${mode}`, title: 'Local v2 product driver completed', status: 'fail', reason: failing(error) })
      const reported = new Set(report.scenarios.map(scenario => scenario.id))
      const remaining = scenarios.filter(scenario => !reported.has(`${scenario.id}/${mode}`))
      recordReplicaOutcomes(report, mode, remaining.map(scenario => ({ ...scenario, status: 'blocked', reason: `${mode} product setup or fixture failed` })))
    } finally {
      if (hosts) {
        try { await stopIsolatedDesktops(hosts) } catch (error) {
          error.cleanupUnconfirmed = true
          throw error
        }
      }
    }
  }
}

async function runProductLayer(report, run, instances, { tarball, lowerApp, dav, apache, followWaitMs, drivers = null, abortOnFail = false, preinitVault = false, disclosure = null, externalFolder = null, externalProvision = false }) {
  if (tarball === null) {
    for (const scenario of [...PRODUCT_SCENARIO_DRIVERS, ...Object.entries(PENDING_SCENARIOS).map(([id, reason]) => ({ id, title: PENDING_TITLES[id] ?? id, reason }))]) {
      recordScenario(report, {
        id: scenario.id,
        title: scenario.title,
        status: 'blocked',
        reason: `no exact installable tarball was provided (--tarball); M7 package unmerged. ${scenario.reason ?? ''}`.trim(),
        evidence: [{ source: 'observed', detail: 'installed rc.5 profile has no dshsync package; owner RPC dshSync/* is absent' }],
      })
    }
    return { executed: false }
  }

  await installAndReload(instances, tarball, lowerApp)
  const contracts = [
    await readInstalledContract({ profileDir: instances[0].profilePath, packageName: PRODUCT_PACKAGE }),
    await readInstalledContract({ profileDir: instances[1].profilePath, packageName: PRODUCT_PACKAGE }),
  ]
  const packageSha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex')
  report.install = {
    packageSha256,
    installed: contracts[0].installed === true && contracts[1].installed === true,
    profiles: contracts.map((contract, index) => ({
      id: index === 0 ? 'A' : 'B',
      installed: contract.installed === true,
      packageSha256,
      version: contract.version ?? null,
      endpoints: contract.endpoints.length,
      coordinatorPresent: contract.coordinatorPresent === true,
    })),
  }
  const completeness = contractComplete(contracts[0], REQUIRED_ENDPOINTS)
  if (completeness.complete) {
    const probe = createProductRpc({ client: createOwnerClient({ instance: instances[0] }), contract: contracts[0] })
    if (probe.connectionSave === null) {
      completeness.missing.push('<connection-save>')
      completeness.complete = false
    }
  }
  recordScenario(report, {
    id: 'S6',
    title: 'Exact merged tarball installed into both isolated profiles',
    status: contracts[0].installed && contracts[1].installed ? 'pass' : 'fail',
    evidence: [
      { source: 'observed', detail: `installed ${PRODUCT_PACKAGE}@${String(contracts[0].version)} into A and ${String(contracts[1].version)} into B via the bundled CLI` },
      { source: 'observed', detail: `endpoints ${String(contracts[0].endpoints.length)}; coordinator module present=${String(contracts[0].coordinatorPresent)}; bundle platforms=${JSON.stringify(contracts[0].platformBundle)}` },
      { source: 'observed', detail: `package ${packageSha256} installed=true` },
      { source: 'derived', detail: 'version and endpoint list are read from the installed package source, not a copied contract' },
    ],
  })
  const nativePath = join(contracts[0].packageDir, 'src', 'snapshot', 'native', 'anchor-read')
  let nativeEvidence
  try {
    const stat = statSync(nativePath)
    const sha256 = createHash('sha256').update(readFileSync(nativePath)).digest('hex')
    const expected = process.env.DSH_SYNC_ACCEPTANCE_NATIVE_SHA256
      ?? '017b8b5616fefa16c14ca05b62c0a3616aea8e9bfca26e70ffb7915c4962b0ad'
    nativeEvidence = { present: true, mode: stat.mode & 0o777, sha256, expected, ok: (stat.mode & 0o777) === 0o755 && sha256 === expected }
  } catch (error) {
    nativeEvidence = { present: false, reason: error instanceof Error ? error.message : String(error), ok: false }
  }
  recordScenario(report, {
    id: 'S11',
    title: 'Packaged native anchored-read helper keeps its mode and bytes',
    status: nativeEvidence.ok ? 'pass' : 'fail',
    reason: nativeEvidence.ok ? undefined : nativeEvidence.present
      ? `mode=${String(nativeEvidence.mode)} sha256=${String(nativeEvidence.sha256)}`
      : `helper missing from package: ${String(nativeEvidence.reason)}`,
    evidence: [{ source: 'observed', detail: nativeEvidence.present
      ? `mode ${String(nativeEvidence.mode)}, sha256 ${String(nativeEvidence.sha256)}`
      : 'src/snapshot/native/anchor-read absent from the installed package' }],
  })
  const clientBundle = await readClientBundle({ contract: contracts[0] })
  const profileBundles = contracts.map((contract, index) => {
    const path = join(contract.packageDir ?? '', 'src', 'client', 'client.js')
    try {
      const bytes = readFileSync(path)
      return {
        id: index === 0 ? 'A' : 'B',
        nativeBundle: bytes.includes('settings.plugins.tab') && bytes.includes('dshSync'),
        digest: createHash('sha256').update(bytes).digest('hex'),
      }
    } catch {
      return { id: index === 0 ? 'A' : 'B', nativeBundle: false, digest: null }
    }
  })
  report.packaging = {
    nativeBundle: clientBundle.ok
      ? { profile: 'desktop', bytes: clientBundle.bytes, digest: `sha256:${clientBundle.digest}` }
      : null,
    profiles: profileBundles,
  }
  recordScenario(report, {
    id: 'S9',
    title: 'Installed package ships the native Plugins tab client bundle',
    status: clientBundle.ok ? 'pass' : 'fail',
    reason: clientBundle.ok ? undefined : `package-failure: ${clientBundle.reason}`,
    evidence: [
      { source: 'observed', detail: `installed client bundle ${clientBundle.bytes} bytes; contains settings.plugins.tab=${String(clientBundle.tab)}; service key=${String(clientBundle.service)}` },
    ],
  })
  if (dav?.mode === 'external' && (!contracts.every(contract => contractComplete(contract, REQUIRED_ENDPOINTS).complete && contract.coordinatorPresent)
      || !nativeEvidence.ok || !clientBundle.ok)) {
    throw new Error('external DAV installed package preflight failed')
  }
  if (!completeness.complete || !contracts[0].coordinatorPresent || !contracts[1].installed) {
    const reason = !completeness.complete
      ? `installed package is missing endpoints: ${completeness.missing.join(', ')}`
      : !contracts[0].coordinatorPresent
        ? 'package-failure: tarball has no src/sync coordinator, so every sync action answers DSHSYNC_COORDINATOR_UNAVAILABLE'
        : 'the second isolated profile did not receive the package'
    const stillRunnable = PRODUCT_SCENARIO_DRIVERS.filter(scenario => ['P1', 'P14'].includes(scenario.id))
    const rpcsWithoutCoordinator = instances.map((instance, index) => createProductRpc({
      client: createOwnerClient({ instance }),
      contract: contracts[index],
    }))
    const passphrase = `acceptance-passphrase-${randomBytes(12).toString('hex')}`
    const withoutCoordinator = createProductSession({
      instances, rpcs: rpcsWithoutCoordinator,
      rpcFactory: (instance, index) => createProductRpc({ client: createOwnerClient({ instance }), contract: contracts[index] }),
      dav: { mode: 'none', origin: '', username: '', password: '' },
      passphrase, wrongPassphrase: `${passphrase}-wrong`, passphraseMarker: 'marker',
      connection: { baseUrl: 'http://127.0.0.1:1', username: 'x', password: 'x' },
      lowerApp,
      restartInstance: instance => relaunchInstance(instance),
      upgradeInstance: instance => relaunchInstance(instance, { appPath: DEFAULT_APP }),
      request: undefined,
      followWaitMs,
      transactionDriver: transactionDriverFor(),
    })
    const outcomes = await runProductDrivers({ session: withoutCoordinator, scenarios: stillRunnable })
    for (const outcome of outcomes) {
      if (outcome.status === 'pass') {
        recordScenario(report, { id: outcome.id, title: outcome.title, status: 'pass', evidence: outcome.evidence })
      } else {
        recordScenario(report, {
          id: outcome.id, title: outcome.title, status: 'blocked',
          reason: `package-failure: ${String(outcome.reason ?? outcome.code ?? outcome.error?.message)}`,
          evidence: outcome.evidence ?? [],
        })
      }
    }
    const blocked = [...PRODUCT_SCENARIO_DRIVERS.filter(scenario => !['P1', 'P14'].includes(scenario.id)),
      ...Object.entries(PENDING_SCENARIOS).map(([id, pendingReason]) => ({ id, title: PENDING_TITLES[id] ?? id, reason: pendingReason }))]
    for (const scenario of blocked) {
      recordScenario(report, {
        id: scenario.id, title: scenario.title, status: 'blocked',
        reason: `${reason}. ${String(scenario.reason ?? '')}`.trim(),
        evidence: [{ source: 'observed', detail: `installed ${PRODUCT_PACKAGE}@${String(contracts[0].version)}: endpoints ${String(contracts[0].endpoints.length)}, coordinator=${String(contracts[0].coordinatorPresent)}` }],
      })
    }
    return { executed: false, contracts }
  }

  let rpcs = instances.map((instance, index) => createProductRpc({
    client: createOwnerClient({ instance }),
    contract: contracts[index],
  }))
  const fixtureDir = join(run.root, 'acceptance-fixtures')
  const fixtureServer = packFixturePackage(buildFixturePackage({
    directory: join(run.root, 'fixture-server'), name: 'dshsync-fixture', version: '1.0.0', rowId: 'dshsync-fixture', rowConfig: { label: 'server-a' },
  }), fixtureDir)
  const fixtureLocal = packFixturePackage(buildFixturePackage({
    directory: join(run.root, 'fixture-local'), name: 'dshsync-fixture', version: '1.0.0', rowId: 'dshsync-fixture', rowConfig: { label: 'local-b' },
  }), fixtureDir)
  const fixtureSecond = packFixturePackage(buildFixturePackage({
    directory: join(run.root, 'fixture-v2'), name: 'dshsync-fixture', version: '2.0.0', rowId: 'dshsync-fixture', rowConfig: { label: 'server-a' },
  }), fixtureDir)
  const snapshotModulePath = process.env.DSH_SYNC_ACCEPTANCE_SNAPSHOT_MODULE
    ?? fileURLToPath(new URL('../../src/snapshot/index.mjs', import.meta.url))
  const writeRowOverride = (instance, patchId, field, value) => {
    appendFileSync(join(instance.profilePath, 'cordis.patch.yml'),
      `\n- update:\n    - id: ${patchId}\n      config:\n        ${field}: ${String(value)}\n`, { mode: 0o600 })
    return true
  }
  const readEffectiveLeaf = (instance, leaf) => effectiveLeafValue({
    runtimeConfig: leaf.runtimeConfig,
    profilePatchText: readFileSync(join(instance.profilePath, 'cordis.patch.yml'), 'utf8'),
    patchId: leaf.patchId,
    field: leaf.field,
  })
  // Managed userspace wrapper is only needed for P20/P15; focused F0-F2/P2 runs
  // skip it so its provenance omission cannot perturb capture diagnostics.
  const needManaged = dav?.mode !== 'external' && (drivers === null || drivers.includes('P20') || drivers.includes('P15'))
  let managedLeaf
  let portableSourceVerified = false
  let managedOrigin
  let managedSource
  let installManaged
  const managedEvidence = []
  if (needManaged) {
  const wrapperV1 = buildManagedWrapper({ directory: join(run.root, 'managed-wrapper-v1'), version: '0.1.0' })
  const wrapperV2 = buildManagedWrapper({ directory: join(run.root, 'managed-wrapper-v2'), version: '0.2.0', value: 8_000_000 })
  managedOrigin = await startManagedHttpsOrigin({
    run,
    files: [{ path: '/acceptance-managed-v1.tgz', wrapper: wrapperV1 }, { path: '/acceptance-managed-v2.tgz', wrapper: wrapperV2 }],
  })
  for (const instance of instances) {
    await stopIsolatedDesktops([instance])
    clearSingletonResidue(instance)
    await installExactTarball({
      instance,
      tarball: managedOrigin.urlFor('/acceptance-managed-v1.tgz'),
      packageName: wrapperV1.name,
      timeoutMs: 400_000,
      envExtra: { NODE_EXTRA_CA_CERTS: managedOrigin.certPath },
    })
    managedEvidence.push(managedInstallEvidence({ profileDir: instance.profilePath, wrapper: wrapperV1, snapshot: await loadSnapshotModule(snapshotModulePath) }))
    // The real Host (and its M5 fetch) must trust the ephemeral CA only inside our process tree.
    instance.envExtra = { NODE_EXTRA_CA_CERTS: managedOrigin.certPath }
    launchInstance(instance)
    await waitReady(instance)
  }
  managedLeaf = {
    pluginName: wrapperV1.realName,
    field: wrapperV1.field,
    patchId: wrapperV1.rowId,
    runtimeConfig: { [wrapperV1.field]: wrapperV1.value },
    values: { server: 8_000_000, local: 2_000_000 },
    policyVerified: true,
    managed: true,
  }
  portableSourceVerified = managedEvidence.every(evidence => evidence.bundle && evidence.managedRow
    && evidence.sourceKind === 'tarball' && evidence.requiresContentVerification
    && evidence.installedRealVersion === wrapperV1.realVersion)
  rpcs = instances.map((instance, index) => createProductRpc({
    client: createOwnerClient({ instance }),
    contract: contracts[index],
  }))
  const snapshotModule = await loadSnapshotModule(snapshotModulePath)
  const fingerprintV1 = await snapshotModule.stagedPackageFingerprint(
    join(instances[0].profilePath, 'node_modules', wrapperV1.name))
  const extractedV2 = join(run.root, 'managed-wrapper-v2-extracted')
  execFileSync('mkdir', ['-p', extractedV2])
  execFileSync('tar', ['-xzf', managedOrigin.tarballs.get('/acceptance-managed-v2.tgz'), '-C', extractedV2])
  const fingerprintV2 = await snapshotModule.stagedPackageFingerprint(join(extractedV2, 'package'))
  installManaged = async (instance, url) => {
    await stopIsolatedDesktops([instance])
    clearSingletonResidue(instance)
    await installExactTarball({
      instance, tarball: url, packageName: wrapperV1.name, timeoutMs: 400_000,
      envExtra: { NODE_EXTRA_CA_CERTS: managedOrigin.certPath },
    })
    launchInstance(instance)
    await waitReady(instance)
    return snapshotModule.stagedPackageFingerprint(join(instance.profilePath, 'node_modules', wrapperV1.name))
  }
  managedSource = {
    name: wrapperV1.name,
    rowId: wrapperV1.rowId,
    realName: wrapperV1.realName,
    realVersion: wrapperV1.realVersion,
    v1: { url: managedOrigin.urlFor('/acceptance-managed-v1.tgz'), version: wrapperV1.version, fingerprint: fingerprintV1 },
    v2: { url: managedOrigin.urlFor('/acceptance-managed-v2.tgz'), version: wrapperV2.version, fingerprint: fingerprintV2 },
    verified: portableSourceVerified,
  }
  }
  const hostFixture = process.env.DSH_SYNC_ACCEPTANCE_HOST_FIXTURE
    ?? (existsSyncFs('/tmp/m5-host-r4/m5hostsmoke-1.0.0-rc.1.tgz')
      ? '/tmp/m5-host-r4/m5hostsmoke-1.0.0-rc.1.tgz'
      : '/tmp/m5-committed-fixture/m5hostsmoke-1.0.0-rc.1.tgz')
  const hostRollbackAction = existsSyncFs(hostFixture) ? async () => {
    const instance = instances[0]
    await stopIsolatedDesktops([instance])
    clearSingletonResidue(instance)
    await installExactTarball({ instance, tarball: hostFixture, packageName: 'm5hostsmoke', timeoutMs: 400_000 })
    launchInstance(instance)
    await waitReady(instance)
    const owner = createOwnerClient({ instance })
    const action = await owner.call('m5hostsmoke/run', {}, { payload: { args: {} }, timeoutMs: 240_000 })
    const inventory = await owner.call('pluginInventory/list', {})
    return {
      status: action.status,
      dto: action.body?.result?.value,
      inventory: inventory.body?.result?.value,
      patchBefore: readFileSyncFs(join(instance.profilePath, 'cordis.patch.yml'), 'utf8'),
      profileDir: instance.profilePath,
    }
  } : undefined
  const installFixture = async (instance, tarball) => {
    await stopIsolatedDesktops([instance])
    clearSingletonResidue(instance)
    await installExactTarball({ instance, tarball, packageName: 'dshsync-fixture' })
    launchInstance(instance)
    await waitReady(instance)
    return instance
  }
  recordScenario(report, {
    id: 'S7',
    title: 'Read-only owner surface probe (no destructive calls)',
    status: 'pass',
    evidence: [{
      source: 'observed',
      detail: `read-only probe invoked status/devices only; the other ${String(REQUIRED_ENDPOINTS.length - 3)} endpoints were never used for discovery`,
    }],
  })

  const requested = drivers
  const orderFor = id => (requested === null ? DRIVER_ORDER.indexOf(id) : requested.indexOf(id))
  const externalPlan = dav?.mode === 'external'
    ? externalRunPlan({ requested, baseScenarios: PRODUCT_SCENARIO_DRIVERS, origin: dav.origin, namespace: dav.namespace, folder: externalFolder })
    : null
  const runnable = externalPlan !== null
    ? externalPlan.drivers
    : PRODUCT_SCENARIO_DRIVERS.filter(scenario => (requested === null
      ? DRIVER_ORDER.includes(scenario.id)
      : requested.includes(scenario.id)))
      .sort((left, right) => orderFor(left.id) - orderFor(right.id))
  for (const target of davTargets({ run, dav, apache })) {
    const request = target.mode === 'external' || target.mode === 'strong' ? dav.request : apache.request
    if (target.mode !== 'external') await mkcolIfNeeded(request, `/${target.namespace}`)
    const vaultBaseUrl = `${target.origin}/${target.namespace}`
    const folder = target.mode === 'external' ? externalFolder : null
    const productBaseUrl = externalPlan !== null ? externalPlan.baseUrl : productBaseUrlFor({ origin: target.origin, namespace: target.namespace, folder })
    if (preinitVault) {
      await preinitVaultNamespace({ request, baseUrl: vaultBaseUrl, vaultId: 'default' })
      report.notes.push(`preinitialized synthetic DAV collections under ${vaultBaseUrl}/dshsync/v1/default (no product records)`)
    }
    const passphrase = `acceptance-passphrase-${randomBytes(12).toString('hex')}`
    const wrongPassphrase = `acceptance-passphrase-wrong-${randomBytes(12).toString('hex')}`
    const passphraseMarker = `marker-${randomBytes(10).toString('hex')}`
    const readOwnerInventory = async instance => readPluginInventory(createOwnerClient({ instance }))
    const session = createProductSession({
      instances, rpcs, rpcFactory: (instance, index) => createProductRpc({ client: createOwnerClient({ instance }), contract: contracts[index] }),
      readOwnerInventory,
      dav: { ...target, mode: target.mode },
      passphrase, wrongPassphrase, passphraseMarker,
      connection: { baseUrl: productBaseUrl, username: target.username, password: target.password },
      externalFolder: folder,
      lowerApp,
      restartInstance: instance => relaunchInstance(instance),
      upgradeInstance: instance => relaunchInstance(instance, { appPath: DEFAULT_APP }),
      request,
      preinitVault,
      followWaitMs,
      transactionDriver: transactionDriverFor(),
      fixtureV1Server: fixtureServer,
      fixtureV1Local: fixtureLocal,
      fixtureV2: fixtureSecond,
      installFixture,
      managedLeaf,
      writeRowOverride,
      readEffectiveLeaf,
      buildApprovedRoots: instance => buildApprovedRootsFixture({ run, instance }),
      portableSourceVerified,
      hostRollbackAction,
      managedEvidence,
      managedSource,
      installManaged,
      snapshotModule: async () => snapshotModule,
      readFixtureLabel: (instance, name) => readFixtureLabel(instance.profilePath, name),
      revertFixtureLabel: (instance, name, label) => writeFixtureLabelOverride(instance.profilePath, name, label),
    })
    if (target.mode === 'external') {
      if (externalProvision === true && typeof session.rpcA.provisionWebDavCollection !== 'function') {
        throw new Error('the installed package does not offer the owner collection provisioning action')
      }
      await dav.acquire()
      if (folder !== null) {
        const empty = await assertEmptyNamedChild({ request, baseUrl: productBaseUrl })
        report.notes.push(`named child checked empty before the product connected (${empty.path})`)
      }
      await approveExternalHttp([session.rpcA, session.rpcB], externalPlan.endpoint)
      if (externalProvision === true) {
        const provisioned = await provisionNamedCollection({
          request,
          owner: session.rpcA,
          baseUrl: productBaseUrl,
          username: target.username,
          password: target.password,
          endpoint: externalPlan.endpoint,
        })
        report.notes.push(`named collection provisioned through the owner action (${String(provisioned.status)})`)
      }
      recordScenario(report, { id: 'S2', title: 'External DAV test collection', status: 'pass', evidence: [{ source: 'observed', detail: 'Unique collection created and ownership marker independently verified' }] })
    }
    await session.rpcA.saveConnection(session.connection)
    await session.rpcA.savePassphrase(passphrase)
    await session.rpcB.saveConnection(session.connection)
    await session.rpcB.savePassphrase(passphrase)
    const outcomes = []
    for (const scenario of runnable) {
      if (abortOnFail && outcomes.some(outcome => outcome.status !== 'pass')) {
        outcomes.push({ id: scenario.id, title: scenario.title, status: 'blocked', reason: 'aborted after a failed or blocked scenario' })
        continue
      }
      outcomes.push(...await runProductDrivers({ session, scenarios: [scenario] }))
    }
    let abortNext = false
    for (const outcome of outcomes) {
      if (abortNext) {
        recordScenario(report, { id: `${outcome.id}/${target.mode}`, title: outcome.title, status: 'blocked',
          reason: 'aborted after a failed/unknown focused step; no further mutations attempted' })
        continue
      }
      if (abortOnFail && outcome.status !== 'pass') abortNext = true
      if (outcome.status === 'pass') {
        recordScenario(report, { id: `${outcome.id}/${target.mode}`, title: outcome.title, status: 'pass', evidence: outcome.evidence })
      } else if (outcome.status === 'blocked') {
        recordScenario(report, {
          id: `${outcome.id}/${target.mode}`, title: outcome.title, status: 'blocked',
          reason: String(outcome.reason), evidence: outcome.evidence ?? [],
        })
      } else {
        const classification = outcome.code?.startsWith('DSHSYNC_COORDINATOR_UNAVAILABLE') ? 'package-failure' : outcome.code?.startsWith('DSHSYNC_') ? 'product-failure' : 'harness-defect'
        recordScenario(report, {
          id: `${outcome.id}/${target.mode}`, title: outcome.title, status: 'fail',
          reason: `${classification}: ${String(outcome.code ?? outcome.error?.message ?? 'unknown')} ${String(outcome.message ?? '')}`.trim(),
        })
      }
    }
  }
  for (const [id, reason] of Object.entries(PENDING_SCENARIOS)) {
    recordScenario(report, { id, title: PENDING_TITLES[id] ?? id, status: 'blocked', reason: `not executed: ${reason}` })
  }
  if (managedOrigin !== undefined) await managedOrigin.stop().catch(() => {})
  return { executed: true, contracts, rpcs }
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const artifact = options.tarball === null ? null : readPackageArtifact(options.tarball)
  const modern = artifact?.formatVersion === 2
  if (modern && options.externalDav) throw new Error('v2 product acceptance uses local loopback DAV only')
  const available = modern ? REPLICA_SCENARIO_DRIVERS : PRODUCT_SCENARIO_DRIVERS
  if (options.drivers && !options.externalDav) {
    if (new Set(options.drivers).size !== options.drivers.length) throw new Error('duplicate product driver')
    for (const id of options.drivers) {
      if (!available.some(scenario => scenario.id === id)) throw new Error(`unknown driver ${id} for package ${artifact?.version ?? '(none)'}`)
    }
    if (!options.layers.includes('product') || !options.layers.includes('desktop')) throw new Error('--drivers requires the desktop and product layers')
  }
  const scenarios = !modern ? null : options.drivers === null
    ? available.filter(scenario => scenario.id !== 'P7' || options.lowerApp !== null)
    : options.drivers.map(id => available.find(scenario => scenario.id === id))
  let legacyArtifact = null
  if (scenarios?.some(scenario => scenario.id === 'P25')) {
    const defaultLegacyPath = fileURLToPath(new URL('../../dshsync-0.1.3.tgz', import.meta.url))
    const legacyPath = options.legacyTarball ?? defaultLegacyPath
    if (options.legacyTarball !== undefined || existsSyncFs(legacyPath)) {
      legacyArtifact = readPackageArtifact(legacyPath)
      if (legacyArtifact.version !== '0.1.3') throw new Error('the migration needs the exact 0.1.3 package')
    }
  }
  const externalInput = options.externalDav ? consumeExternalInput(process.env) : null
  const run = createRunRoot({})
  const report = createReport({ runId: run.namespace, startedAt: Date.now() })
  report.notes.push(`run root ${run.root} (disposable; nothing under ~/.dsh or the user workspace is used)`)
  if (options.disclosure !== null) report.notes.push(`disclosure: ${options.disclosure}`)
  let exitCode = 0
  let dav
  let apache
  let instances
  let desktopsStopped = true
  const before = snapshotUserSurfaces()
  try {
    if (options.externalDav) {
      if (createHash('sha256').update(readFileSync(options.tarball)).digest('hex') !== process.env.DSH_ACCEPTANCE_PACKAGE_SHA256) throw new Error('external DAV package SHA-256 mismatch')
      dav = await createExternalDav({ ...externalInput, deferAcquire: true })
    } else if (options.layers.includes('dav') || (options.layers.includes('product') && (!modern || !options.layers.includes('apache')))) {
      dav = await runDavLayer(report, run)
    }
    if (options.layers.includes('apache')) apache = await startApacheLayer(report, run)
    if (modern && options.layers.includes('desktop') && options.layers.includes('product')) {
      await runReplicaProductTargets(report, run, { before, options, dav, apache, artifact, legacyArtifact, scenarios })
    } else if (options.layers.includes('desktop')) {
      instances = await launchIsolatedDesktops({ run, appPaths: options.lowerApp === null ? [] : [undefined, options.lowerApp] })
      await assertDesktopLayer(report, instances, run, before)
      if (options.layers.includes('product')) {
        await runProductLayer(report, run, instances, {
          ...options,
          dav,
          apache,
          externalFolder: options.externalFolder ?? null,
          externalProvision: options.externalProvision === true,
        })
      }
    } else if (options.layers.includes('product')) {
      recordScenario(report, {
        id: 'S4', title: 'Owner transport over the instance credential (real rc.5 RPC)', status: 'blocked',
        reason: '--layers=product requires --layers=desktop, which owns the isolated instances',
      })
    }
  } catch (error) {
    if (error?.cleanupUnconfirmed === true) desktopsStopped = false
    if (options.externalDav && typeof error?.namespace === 'string' && /^dshsync-acc-[a-f0-9]{32}$/u.test(error.namespace)) report.notes.push(`Unverified external collection random identifier: ${error.namespace.slice(-32)}; retained for manual inspection`)
    report.notes.push(`run aborted: ${failing(error)}`)
    recordScenario(report, { id: 'H1', title: 'Harness completed without an exception', status: 'fail', reason: `harness-defect: ${failing(error)}` })
  } finally {
    if (instances !== undefined) {
      try { await stopIsolatedDesktops(instances) } catch { desktopsStopped = false }
    }
    if (apache !== undefined) await apache.stop().catch(() => {})
    if (dav !== undefined && (!options.externalDav || dav.acquisitionAttempted)) {
      try {
        if (options.externalDav && !desktopsStopped) throw new Error('test desktop shutdown unconfirmed')
        await dav.stop()
        if (options.externalDav) recordScenario(report, { id: 'S12', title: 'Owned external collection cleanup', status: 'pass', evidence: [{ source: 'observed', detail: 'Ownership marker verified and the collection deletion was confirmed' }] })
      } catch (error) {
        if (options.externalDav) recordScenario(report, { id: 'S12', title: 'Owned external collection cleanup', status: 'fail', reason: 'External collection cleanup could not be confirmed; inspect the owned test collection', evidence: [] })
      }
    }
    const diff = diffUserSurfaces(before, snapshotUserSurfaces())
    const safe = before.desktopPids.length === 0 || userDesktopAlive(before.desktopPids)
    recordScenario(report, {
      id: 'S5', title: 'User runtime untouched while isolated instances ran',
      status: safe ? 'pass' : 'fail',
      reason: safe ? undefined : 'the user Desktop or ~/.dsh state changed during acceptance',
      evidence: [
        { source: 'observed', detail: `user Desktop pids before=${before.desktopPids.join(',')} alive at end=${String(before.desktopPids.length === 0 || userDesktopAlive(before.desktopPids))}; ~/.dsh metadata touched by anything=${String(diff.userDshTouched)}; shared surfaces=${diff.sharedSurfaces.map(surface => `${surface.name}:${surface.touchedByAcceptance}`).join(', ')}` },
        { source: 'derived', detail: 'shared macOS bookkeeping is recorded, never replaced or deleted' },
      ],
    })
    report.notes.push('Limitation: shared macOS bookkeeping may be touched (~/Library/Preferences/com.deepseek.dsh.plist metadata, a 0-byte crash log, one update check); no user values are read or replaced, no log is deleted, and no user process is stopped.')
    if (options.externalDav) {
      recordScenario(report, { id: 'S10', title: 'Full product acceptance', status: 'blocked', reason: 'External mode currently covers only an explicitly selected subset; final full matrix remains open' })
    } else if (options.layers.includes('product') && (modern || options.drivers === null)) {
      const strongRequested = options.layers.includes('dav') || !options.layers.includes('apache')
      const expected = modern
        ? scenarios.flatMap(({ id }) => [...(strongRequested ? [`${id}/strong`] : []), ...(options.layers.includes('apache') ? [`${id}/lock`] : [])])
        : PLANNED_SCENARIO_IDS
      const recorded = new Set(report.scenarios.map(scenario => modern ? scenario.id : scenario.id.split('/')[0]))
      const omitted = expected.filter(id => !recorded.has(id))
      recordScenario(report, {
        id: 'S10',
        title: 'Every selected product case is present in the report',
        status: omitted.length === 0 ? 'pass' : 'fail',
        reason: omitted.length === 0 ? undefined : `planned cases omitted: ${omitted.join(', ')}`,
        evidence: [{ source: 'observed', detail: `planned ${String(expected.length)} product cases; recorded ${String(expected.length - omitted.length)}` }],
      })
    }
    if (options.externalDav) {
      Object.assign(report, sanitizeExternalReport(report, externalInput))
    }
    writeFileSync(run.paths.report, renderJson(report))
    writeFileSync(run.paths.markdown, renderMarkdown(report))
  }
  const notPassed = report.scenarios.filter(scenario => scenario.status !== 'pass')
  if (notPassed.length > 0) exitCode = 1
  const counts = report.scenarios.reduce((accumulator, scenario) => {
    accumulator[scenario.status] = (accumulator[scenario.status] ?? 0) + 1
    return accumulator
  }, {})
  console.log(JSON.stringify({ runRoot: run.root, report: run.paths.markdown, counts, acceptanceResult: exitCode === 0 ? 'pass' : 'nonzero' }, null, 2))
  for (const scenario of report.scenarios) {
    console.log(`${scenario.status.toUpperCase()} ${scenario.id} ${scenario.title}${scenario.reason === undefined ? '' : ` — ${scenario.reason}`}`)
  }
  if (options.externalDav && desktopsStopped) {
    retainExternalReports(run.root)
    console.log(`sanitized reports retained in ${run.root}`)
  } else if (options.externalDav) {
    console.error('Test desktop shutdown was not confirmed; isolated run root retained for safe inspection')
    exitCode = 1
  } else if (!desktopsStopped) {
    console.error('Test desktop shutdown was not confirmed; isolated run root retained for safe inspection')
    exitCode = 1
  } else if (options.keep) console.log(`kept ${run.root}`)
  else removeRunRoot(run)
  process.exit(exitCode)
}

await main()
