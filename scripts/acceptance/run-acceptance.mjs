#!/usr/bin/env node
import { writeFileSync } from 'node:fs'

import { createRunRoot, removeRunRoot } from './lib/run-root.mjs'
import { createReport, recordScenario, renderJson, renderMarkdown } from './lib/report.mjs'
import { startTestDav, checkConditionalMatrix } from './lib/webdav.mjs'
import { startStockApache, apacheMatrix, lockMatrix } from './lib/apache.mjs'
import { assertDesktopIsolation, launchIsolatedDesktops, stopIsolatedDesktops } from './lib/desktop.mjs'
import { createOwnerClient, readPluginInventory } from './lib/owner.mjs'
import { createProductDriver, probeProductSurface, surfaceInstalled } from './lib/product.mjs'
import { recordMissingSurface, PRODUCT_SCENARIOS } from './lib/scenarios.mjs'
import { digestTree, diffTrees } from './lib/local-state.mjs'
import { snapshotUserSurfaces, diffUserSurfaces } from './lib/user-surfaces.mjs'

const LAYERS = ['dav', 'apache', 'desktop', 'product']

function parseArguments(argv) {
  const options = { layers: ['dav', 'desktop'], keep: false, reportDir: null }
  for (const argument of argv) {
    if (argument.startsWith('--layers=')) options.layers = argument.slice('--layers='.length).split(',').filter(Boolean)
    else if (argument === '--keep') options.keep = true
    else if (argument.startsWith('--report-dir=')) options.reportDir = argument.slice('--report-dir='.length)
    else throw new Error(`unknown argument ${argument}`)
  }
  for (const layer of options.layers) if (!LAYERS.includes(layer)) throw new Error(`unknown layer ${layer}`)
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
        { source: 'observed', detail: `same-size rewrite changed validator=${String(matrix.sameSecondRewrite.etagChanged)}; PROPFIND ${String(matrix.namespacePrefix.propfind.status)}; traversal write escaped=${String(matrix.namespacePrefix.escape.escapedOutsideRoot)}; unauthenticated GET ${String(matrix.unauthorized.status)}` },
        { source: 'derived', detail: 'validator is a test-only SHA-256 override of wsgidav.util.get_file_etag; DAV protocol is stock WsgiDAV 4.3.3' },
      ],
    })
    return dav
  } catch (error) {
    recordScenario(report, { id: 'S2', title: 'Real loopback WsgiDAV with content-digest validators', status: 'fail', reason: failing(error) })
    return undefined
  }
}

async function runApacheLayer(report, run) {
  let apache
  try {
    apache = await startStockApache({ run })
  } catch (error) {
    recordScenario(report, {
      id: 'S3', title: 'Stock Apache mod_dav: weak validators and standard lock session', status: 'blocked',
      reason: `stock Apache unavailable: ${failing(error)}`,
    })
    return undefined
  }
  try {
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
        { source: 'observed', detail: `LOCK ${String(locks.lock.status)} token=${String(locks.lock.token)}; PUT no token ${String(locks.writeWithoutToken.status)}; wrong token ${String(locks.writeWrongToken.status)}; second LOCK ${String(locks.secondLock.status)}; token PUT ${String(locks.writeWithToken.status)}; UNLOCK ${String(locks.unlock.status)}; re-LOCK ${String(locks.relock.status)}` },
        { source: 'observed', detail: `lock-null LOCK on missing resource ${String(locks.lockNull.status)}; immutable duplicate refused ${String(locks.immutable.duplicate)}` },
        { source: 'derived', detail: 'the product must select lock-token mode here and must not present an indeterminate response as success' },
      ],
    })
  } catch (error) {
    recordScenario(report, { id: 'S3', title: 'Stock Apache mod_dav: weak validators and standard lock session', status: 'fail', reason: failing(error) })
  } finally {
    await apache.stop()
  }
  return apache
}

async function runDesktopLayer(report, run, { productLayer }) {
  const before = snapshotUserSurfaces()
  let instances
  try {
    instances = await launchIsolatedDesktops({ run })
    const problems = assertDesktopIsolation(instances, { withinRoot: run.root })
    const observed = []
    for (const instance of instances) {
      const owner = createOwnerClient({ instance })
      const inventory = await readPluginInventory(owner)
      instance.inventoryCount = inventory.entries.length
      observed.push(`instance ${instance.id}: pid=${String(instance.mainPid)} host=${String(instance.hostPid)} port=${String(instance.hostPort)} plugins=${String(inventory.entries.length)}`)
      const unknown = await owner.call('notARealEndpoint/list', {})
      if (unknown.status !== 404) problems.push(`instance ${instance.id} answered an unknown endpoint`)
    }
    if (Buffer.compare(instances[0].credentialsSecret, instances[1].credentialsSecret) === 0) problems.push('instances share the browser-session secret')
    if (problems.length > 0) throw new Error(problems.join('; '))
    recordScenario(report, {
      id: 'S1',
      title: 'Two packaged Desktop instances with disjoint roots, ports and credentials',
      status: 'pass',
      evidence: [
        { source: 'observed', detail: `app ${String(instances[0].appVersion)} launched twice from Contents/MacOS/DeepSeek Harness` },
        { source: 'observed', detail: observed.join('; ') },
        { source: 'observed', detail: 'distinct DSH_HOME, DSH_AGENTS_HOME, --user-data-dir, workspace, SingletonLock and 32-byte browser-session secrets per instance' },
      ],
      commands: ['/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=<abs> --use-mock-keychain'],
    })

    recordScenario(report, {
      id: 'S4',
      title: 'Owner transport over the instance credential (real rc.5 RPC)',
      status: 'pass',
      evidence: [
        { source: 'observed', detail: 'POST /api/pluginInventory/list answered 200 with ok:true through the minted browser-session cookie on each instance' },
        { source: 'observed', detail: 'unknown /api endpoint returned 404, so the transport is real RPC, not a catch-all stub' },
        { source: 'derived', detail: 'cookie = dsh-auth-<sha256(authority)> + HMAC-SHA256 of the v1 payload under the instance client-connection/browser-session secret' },
      ],
      commands: ['POST http://127.0.0.1:<hostPort>/api/pluginInventory/list'],
    })

    if (productLayer) {
      const productRun = await runProductLayer(report, instances)
      return { instances, productRun }
    }
    for (const scenario of PRODUCT_SCENARIOS) {
      recordScenario(report, {
        id: scenario.id, title: scenario.title, status: 'blocked',
        reason: 'desktop layer ran without --layers=product',
      })
    }
    return { instances }
  } finally {
    if (instances !== undefined) await stopIsolatedDesktops(instances)
    const after = snapshotUserSurfaces()
    const diff = diffUserSurfaces(before, after)
    const safe = !diff.userDesktopProcessesStopped && !diff.userDshTouched
    recordScenario(report, {
      id: 'S5',
      title: 'User runtime untouched while isolated instances ran',
      status: safe ? 'pass' : 'fail',
      reason: safe ? undefined : 'the user Desktop or ~/.dsh state changed during acceptance',
      evidence: [
        { source: 'observed', detail: `user Desktop pids before=${before.desktopPids.join(',')} after=${after.desktopPids.join(',')}` },
        { source: 'observed', detail: `~/.dsh touched=${String(diff.userDshTouched)}; shared surfaces=${diff.sharedSurfaces.map(surface => `${surface.name}:${surface.touchedByAcceptance}`).join(', ')}` },
        { source: 'derived', detail: 'shared macOS bookkeeping (preferences plist, crash log, update check) is recorded, never replaced or deleted' },
      ],
    })
    report.notes.push('Limitation: shared macOS bookkeeping may be touched (~/Library/Preferences/com.deepseek.dsh.plist metadata, a 0-byte crash log under ~/Library/Logs/DeepSeek Harness, one update check); no user values are read or replaced, no log is deleted, and no user process is stopped.')
  }
}

async function runProductLayer(report, instances) {
  const client = createOwnerClient({ instance: instances[0] })
  const surface = await probeProductSurface(client)
  const installed = surfaceInstalled(surface)
  const driver = createProductDriver({ client })
  if (!installed) {
    for (const scenario of PRODUCT_SCENARIOS) {
      recordScenario(report, {
        id: scenario.id, title: scenario.title, status: 'blocked',
        reason: `owner RPC dshSync/* returned 404 on ${instances[0].hostUrl}: installable package not installed (M7 pending)`,
        evidence: [{ source: 'observed', detail: `probe of ${String(Object.keys(surface).length)} contracted endpoints: all HTTP 404` }],
      })
    }
    return { surface, installed }
  }
  const missing = recordMissingSurface(report, { surface })
  for (const { scenario, reason } of missing) {
    recordScenario(report, { id: scenario.id, title: scenario.title, status: 'blocked', reason })
  }

  if (surface.status?.present === true && surface.devices?.present === true) {
    try {
      const status = await driver.status()
      const text = JSON.stringify(status)
      const leaks = ['passphrase', 'password', 'secret', 'dsh-auth'].filter(word => text.toLowerCase().includes(word))
      recordScenario(report, {
        id: 'P1', title: 'Owner-only status and device identity', status: leaks.length === 0 ? 'pass' : 'fail',
        reason: leaks.length === 0 ? undefined : `status leaked credential-like field: ${leaks.join(', ')}`,
        evidence: [
          { source: 'observed', detail: `status returned keys ${Object.keys(status).slice(0, 12).join(', ')} through the owner transport` },
          { source: 'observed', detail: `argument shape discovered as ${String(driver.argumentShape)}` },
        ],
      })
    } catch (error) {
      recordScenario(report, { id: 'P1', title: 'Owner-only status and device identity', status: 'fail', reason: failing(error) })
    }
  }

  if (surface.preview?.present === true) {
    try {
      const beforeLocal = digestTree(instances[0].profilePath)
      const preview = await driver.preview({})
      const afterLocal = digestTree(instances[0].profilePath)
      const diff = diffTrees(beforeLocal, afterLocal)
      recordScenario(report, {
        id: 'P2', title: 'Preview is read-only on both sides', status: diff.equal ? 'pass' : 'fail',
        reason: diff.equal ? undefined : `preview changed local profile: ${[...diff.added, ...diff.changed, ...diff.removed].join(', ')}`,
        evidence: [
          { source: 'observed', detail: `preview status ${String(preview?.plan?.status)}; local files unchanged=${String(diff.equal)}` },
          { source: 'derived', detail: 'remote writes are asserted in the follow-up scenario once the DAV namespace can be attributed to the product vault' },
        ],
      })
    } catch (error) {
      recordScenario(report, { id: 'P2', title: 'Preview is read-only on both sides', status: 'fail', reason: failing(error) })
    }
  }
  return { surface, installed, driver }
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const run = createRunRoot({})
  const report = createReport({ runId: run.namespace, startedAt: Date.now() })
  report.notes.push(`run root ${run.root} (disposable; nothing under ~/.dsh or the user workspace is used)`)
  let exitCode = 0
  let dav
  try {
    if (options.layers.includes('dav')) dav = await runDavLayer(report, run)
    if (options.layers.includes('apache')) await runApacheLayer(report, run)
    if (options.layers.includes('desktop')) {
      await runDesktopLayer(report, run, { productLayer: options.layers.includes('product') })
    } else if (options.layers.includes('product')) {
      recordScenario(report, {
        id: 'S4', title: 'Owner transport over the instance credential (real rc.5 RPC)', status: 'blocked',
        reason: '--layers=product requires --layers=desktop, which owns the isolated instances',
      })
    }
  } catch (error) {
    report.notes.push(`run aborted: ${failing(error)}`)
    exitCode = 1
  } finally {
    if (dav !== undefined) await dav.stop().catch(() => {})
    writeFileSync(run.paths.report, renderJson(report))
    writeFileSync(run.paths.markdown, renderMarkdown(report))
  }
  const counts = report.scenarios.reduce((accumulator, scenario) => {
    accumulator[scenario.status] = (accumulator[scenario.status] ?? 0) + 1
    return accumulator
  }, {})
  console.log(JSON.stringify({ runRoot: run.root, report: run.paths.markdown, counts }, null, 2))
  for (const scenario of report.scenarios) {
    console.log(`${scenario.status.toUpperCase()} ${scenario.id} ${scenario.title}${scenario.reason === undefined ? '' : ` — ${scenario.reason}`}`)
  }
  if (!options.keep) {
    removeRunRoot(run)
  } else {
    console.log(`kept ${run.root}`)
  }
  process.exit(exitCode)
}

await main()
