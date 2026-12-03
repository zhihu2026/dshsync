import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delayMs } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { openAsar } from './asar.mjs'
import { installedPackageState } from './install.mjs'
import { buildManagedReplicaBundle, managedReplicaDefaults, managedReplicaModule, managedReplicaRows, managedReplicaSlot,
  runManagedReplicaPackageManager, startManagedHttpsOrigin, verifyManagedReplicaRows } from './managed-fixture.mjs'
import { assertPortableLeaf } from './policy-fixture.mjs'
import { listZipEntries, unsealEnvelope, assertNoSensitiveMarkers } from './privacy.mjs'

export const REPLICA_ENDPOINTS = [
  'status', 'connect', 'saveWebDav', 'savePassphrase', 'preview', 'apply', 'updateSettings', 'undo', 'recover',
]
const fileScope = { plugins: false, instructions: true, skills: true }
const testedCategories = ['instruction', 'skill']
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const agentRule = 'files/instruction/agents-home/AGENTS.md'
const homeRule = 'files/instruction/dsh-home/AGENTS.md'
const skill = (name, file = 'SKILL.md') => `files/skill/agents-home/${name}/${file}`
const evidence = (...details) => ({ evidence: details.map(detail => ({ source: 'observed', detail })) })

function fixturePath(host, key) {
  const [, , root, ...parts] = key.split('/')
  return join(root === 'agents-home' ? host.agents : host.home, ...(key.startsWith('files/skill/') ? ['skills'] : []), ...parts)
}

function writeFixture(host, key, bytes, mode = 0o644) {
  const path = fixturePath(host, key)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, bytes, { mode })
  chmodSync(path, mode)
  return path
}

function checkFixture(host, key, bytes, mode = 0o644) {
  const path = fixturePath(host, key)
  if (bytes === null) {
    assert.throws(() => lstatSync(path), { code: 'ENOENT' }, `${host.id} still has ${key}`)
    return
  }
  const stat = lstatSync(path)
  assert.ok(stat.isFile(), `${host.id} ${key} is not a regular file`)
  assert.equal(stat.mode & 0o777, mode, `${host.id} ${key} mode`)
  assert.equal(readFileSync(path, 'utf8'), bytes, `${host.id} ${key} bytes`)
}

function readBaseline(host) {
  const path = join(host.home, 'state', 'dshsync', 'coordinator.json')
  const state = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
  const replica = state?.replicaSync
  return {
    adopted: replica?.adopted ?? {},
    applied: replica?.appliedRevision ?? null,
    remote: replica?.remoteRevision ?? null,
    pending: Object.keys(replica?.pending ?? {}).sort(),
  }
}

export function assertBaseline(host, revision, categories = testedCategories, { permittedPending = [] } = {}) {
  const baseline = readBaseline(host)
  assert.equal(baseline.applied, revision, `${host.id} durable applied revision`)
  assert.equal(baseline.remote, revision, `${host.id} durable observed remote revision`)
  for (const category of categories) assert.equal(baseline.adopted[category], revision, `${host.id} ${category} baseline`)
  assert.deepEqual(baseline.pending.filter(category => !permittedPending.includes(category)), [], `${host.id} has unexpected pending edits`)
}

async function connect(session, host, { mode = 'bidirectional', categories = fileScope } = {}) {
  const rpc = session.rpc(host)
  await rpc.saveConnection({ ...session.connection, vaultId: 'default' })
  await rpc.savePassphrase(session.passphrase)
  await rpc.updateSettings({ mode, categories, follow: false, autoIntervalMinutes: 0 })
  const connected = await rpc.connect({})
  assert.equal(connected.vaultId, 'default', `${host.id} did not connect to default with empty input`)
  assert.equal(connected.formatVersion, 2, `${host.id} did not connect with numeric formatVersion 2`)
  const status = await rpc.status()
  assert.equal(status.sync?.connected, true, `${host.id} failed connection (${status.sync?.code ?? status.sync?.reason ?? 'no code'})`)
  assert.equal(status.mode, mode, `${host.id} persisted sync mode`)
  return status.sync.deviceId
}

function previewInput(preview, options = {}) {
  const revision = preview?.observation?.planRevision ?? preview?.plan?.revision
  assert.equal(typeof revision, 'string', `no plan revision (${preview?.status}/${preview?.code})`)
  return {
    revision,
    ...(preview.observationId === undefined ? {} : { expectedObservationId: preview.observationId }),
    ...options,
  }
}

async function settle(session, host, result, accepted) {
  if (result.status === 'pending' && result.transaction?.restartRequired === true) {
    await session.restart(host)
    result = await session.rpc(host).call('recover')
  }
  assert.ok(accepted.includes(result.status), `${host.id}: ${result.operation ?? 'sync'} ${result.status}/${result.code ?? 'no code'}`)
  return result
}

async function seed(session, host, preview = null) {
  const proposal = preview ?? await session.rpc(host).preview({})
  assert.equal(proposal.confirmation?.requiredInput, 'seed', `${host.id} did not offer initial publication`)
  return settle(session, host, await session.rpc(host).apply(previewInput(proposal, { seed: true })), ['applied'])
}

async function adopt(session, host, preview = null) {
  const proposal = preview ?? await session.rpc(host).preview({})
  const detail = JSON.stringify({ status: proposal.status, code: proposal.code, guidance: proposal.guidance?.code,
    message: proposal.message, confirmation: proposal.confirmation?.reasons, excluded: proposal.plan?.excluded?.slice(0, 8) })
  assert.equal(proposal.confirmation?.requiredInput, 'confirmFirstPull', `${host.id} did not require first-import confirmation (${detail})`)
  assert.equal(proposal.confirmation?.seedRequired, false, `${host.id} can seed an existing vault`)
  assert.equal(proposal.plan?.summary?.push ?? 0, 0, `${host.id} first import has uploads`)
  const result = await settle(session, host, await session.rpc(host).apply(previewInput(proposal, { confirmFirstPull: true })), ['applied', 'noop'])
  assert.equal(result.changed?.remote ?? 0, 0, `${host.id} first import reported a remote write`)
  return result
}

async function sync(session, host, inspectPreview) {
  const proposal = await session.rpc(host).preview({})
  assert.equal(proposal.confirmation?.required === true, false, `${host.id} lost its adopted scope`)
  inspectPreview?.(proposal)
  return settle(session, host, await session.rpc(host).apply(previewInput(proposal)), ['applied', 'noop'])
}

function unpackArchive(bytes, passphrase) {
  const entries = listZipEntries(unsealEnvelope(bytes, passphrase).plaintext)
  const byName = new Map(entries.map(entry => [entry.name, entry]))
  const manifest = JSON.parse(byName.get('snapshot.json').bytes)
  assert.equal(manifest.schema, 'dshsync/snapshot@1')
  return { entries, byName, manifest }
}

function readLegacyArchive(remote, passphrase) {
  assert.equal(remote.status, 200, `v1 head HTTP ${remote.status}`)
  assert.ok(remote.revisionBytes, `v1 archive HTTP ${remote.revisionStatus}`)
  assert.equal(sha256(remote.revisionBytes), remote.head?.revision, 'v1 head does not match the sealed bytes')
  const archive = unpackArchive(remote.revisionBytes, passphrase)
  assert.equal(archive.byName.has('replica.json'), false, 'the v1 archive contains a v2 ledger')
  return archive
}

function readArchive(remote, passphrase, { categories = testedCategories, existingMembers = [] } = {}) {
  assert.equal(remote.status, 200, `dshsync.seal HTTP ${remote.status}`)
  assert.ok(remote.bytes, 'dshsync.seal is missing its bytes')
  assert.deepEqual(remote.members, [...existingMembers, 'dshsync.seal'].sort(), 'actual backup folder members')
  assert.equal(sha256(remote.bytes), remote.revision, 'reported revision differs from dshsync.seal SHA-256')
  const archive = unpackArchive(remote.bytes, passphrase)
  const sidecarBytes = archive.byName.get('replica.json')?.bytes
  assert.ok(sidecarBytes, 'dshsync.seal is missing replica.json')
  const sidecar = JSON.parse(sidecarBytes)
  assert.equal(sidecar.formatVersion, 2, 'replica.json formatVersion')
  assert.deepEqual(sidecar.categories, categories, 'replica.json covered categories')
  assert.ok(sidecar.replica && typeof sidecar.replica === 'object', 'replica.json ledger')
  const { publication } = sidecar
  assert.deepEqual(Object.keys(publication ?? {}).sort(), ['deviceId', 'parentRevision', 'vaultId'], 'replica.json publication fields')
  assert.equal(publication.vaultId, 'default', 'dshsync.seal belongs to another vault')
  assert.match(publication.deviceId, /^[A-Za-z0-9][A-Za-z0-9._-]*$/u, 'dshsync.seal publisher device ID')
  if (publication.parentRevision !== null) assert.match(publication.parentRevision, /^[a-f0-9]{64}$/u, 'dshsync.seal parent revision')
  return { ...archive, publication }
}

function checkArchive(archive, key, bytes, mode = 0o644) {
  const entry = archive.byName.get(key)
  const logicalKey = 'file:' + key.slice('files/'.length)
  const item = archive.manifest.items.find(row => row.key === logicalKey)
  if (bytes === null) {
    assert.equal(entry, undefined, `remote contains unexpected file ${key}`)
    assert.equal(item, undefined, `remote manifest contains unexpected item ${logicalKey}`)
    return
  }
  assert.equal(entry?.bytes.toString('utf8'), bytes, `remote ${key} bytes`)
  assert.equal(entry.mode, mode, `remote ${key} archive mode`)
  assert.equal(item?.value?.mode, mode, `remote ${logicalKey} manifest mode`)
  assert.equal(item.value.contentDigest, `sha256:${sha256(entry.bytes)}`, `remote ${logicalKey} manifest digest`)
}

function assertUnchanged(before, after, detail) {
  assert.equal(after.path, before.path, `${detail}: backup URL`)
  assert.equal(after.status, before.status, `${detail}: dshsync.seal status`)
  assert.equal(after.revision, before.revision, `${detail}: dshsync.seal SHA-256`)
  assert.deepEqual(after.members, before.members, `${detail}: backup folder members`)
  assert.deepEqual(after.puts, before.puts, `${detail}: dshsync.seal PUT counts`)
}

function assertLegacyUnchanged(before, after, detail) {
  assert.equal(after.status, before.status, `${detail}: v1 head status`)
  assert.ok(before.headBytes.equals(after.headBytes), `${detail}: v1 head bytes changed`)
  assert.ok(before.revisionBytes.equals(after.revisionBytes), `${detail}: v1 sealed bytes changed`)
}

function assertPublications(before, after, count, detail) {
  assert.equal(after.path, before.path, `${detail}: publication changed the backup URL`)
  assert.equal(after.puts.succeeded - before.puts.succeeded, count, `${detail}: successful PUT count`)
  assert.notEqual(after.revision, before.revision, `${detail}: publication did not change dshsync.seal`)
}

async function verifyConvergence(session, expected, remote, hosts = session.hosts, categories = testedCategories) {
  const archive = readArchive(remote, session.passphrase, { categories })
  for (const [key, value] of Object.entries(expected)) {
    const [bytes, mode] = Array.isArray(value) ? value : [value]
    checkArchive(archive, key, bytes, mode)
    for (const host of hosts) checkFixture(host, key, bytes, mode)
  }
  for (const host of hosts) {
    assertBaseline(host, remote.revision, categories)
    const status = await session.rpc(host).status()
    assert.equal(status.sync?.syncProgress?.appliedRevision, remote.revision, `${host.id} RPC reported a different applied revision`)
    assert.equal(status.sync.syncProgress.remoteRevision, remote.revision, `${host.id} RPC reported a different remote revision`)
    const inventory = await session.inventory(host)
    assert.ok(inventory.entries.some(row => row.enabled === true
      && [row.entryId, row.moduleName].some(value => value === 'dshsync')), `${host.id} has no enabled dshsync inventory row`)
  }
  return archive
}

async function joinAll(session, initialFiles, { categories = fileScope, expectedScope = testedCategories, verifySeed } = {}) {
  const [a, b, c] = session.hosts
  for (const [key, value] of Object.entries(initialFiles)) {
    const [bytes, mode] = Array.isArray(value) ? value : [value]
    writeFixture(a, key, bytes, mode)
  }
  await connect(session, a, { categories })
  await seed(session, a)
  if (verifySeed !== undefined) await verifySeed(await session.remote())
  for (const host of [b, c]) {
    await connect(session, host, { categories })
    await adopt(session, host)
  }
  const remote = await session.remote()
  assert.equal(remote.puts.succeeded, 1, 'the first join must succeed with one PUT of dshsync.seal')
  await verifyConvergence(session, initialFiles, remote, session.hosts, expectedScope)
  return remote
}

async function checkQuietRound(session, remote) {
  for (const host of session.hosts) assert.equal((await sync(session, host)).status, 'noop', `${host.id} emitted an effect without new edits`)
  assertUnchanged(remote, await session.remote(), 'quiescent three-Host round')
}

const PERIODIC_INTERVAL_MS = 180_000

export async function waitForScheduledRevision({ before, earliestMs, timeoutMs, read,
  now = () => performance.now(), delay = delayMs, pollMs = 2_000, progress = () => {} }) {
  const start = now()
  let latest
  let nextProgress = 0
  let published = null
  for (;;) {
    const remaining = timeoutMs - (now() - start)
    latest = await read(Math.max(1, Math.min(8_000, Math.floor(remaining))))
    const elapsed = now() - start
    const details = JSON.stringify(latest)
    if (latest.revision && latest.revision !== before) {
      if (elapsed < earliestMs) throw new Error(`published before the 3-minute timer after ${Math.round(elapsed)} ms: ${details}`)
      if (published && published !== latest.revision) throw new Error(`more than one revision was published during the scheduled round: ${details}`)
      published = latest.revision
      if (latest.hosts.length === 3 && latest.hosts.every(host => host.applied === published && host.phase === 'synced')) return latest
    }
    if (elapsed >= timeoutMs) throw new Error(`scheduled round timed out after ${Math.round(elapsed)} ms: ${details}`)
    if (elapsed >= nextProgress) {
      progress(`${Math.round(elapsed / 1000)} s, ${details}`)
      nextProgress = elapsed + 30_000
    }
    await delay(Math.min(pollMs, timeoutMs - elapsed))
  }
}

async function runPeriodicReplica(session) {
  const [a, b, c] = session.hosts
  const timedSkill = skill('p26-timed')
  const firstInstruction = '# Before the automatic edit\n'
  const firstSkill = '# Before the timed skill edit\n'
  const nextInstruction = '# Saved for the real three-minute tick\n'
  const nextSkill = '# Timed skill update\n'
  const initial = await joinAll(session, { [agentRule]: firstInstruction, [timedSkill]: firstSkill })
  await session.rpc(b).updateSettings({ mode: 'follow-server' })
  await session.rpc(c).updateSettings({ categories: { skills: false } })
  const armedAt = performance.now()
  try {
    for (const host of [a, b, c]) {
      if (host === b) await delayMs(8_000)
      const { settings } = await session.rpc(host).updateSettings({ follow: true, autoIntervalMinutes: 3 })
      assert.equal(settings?.follow, true, `${host.id} did not enable the scheduler`)
      assert.equal(settings?.autoIntervalMinutes, 3, `${host.id} did not arm a real three-minute interval`)
    }
    writeFixture(a, agentRule, nextInstruction)
    writeFixture(a, timedSkill, nextSkill)
    const sinceArm = performance.now() - armedAt
    const observed = await waitForScheduledRevision({
      before: initial.revision,
      earliestMs: Math.max(0, PERIODIC_INTERVAL_MS - sinceArm - 1_000),
      timeoutMs: 2 * PERIODIC_INTERVAL_MS + 35_000 - sinceArm,
      progress: line => session.progress(`P26 ${line}`),
      read: async timeoutMs => {
        const [sealed, ...results] = await Promise.allSettled([
          session.remoteRevision(timeoutMs), ...session.hosts.map(host => session.rpc(host, timeoutMs).status()),
        ])
        return {
          revision: sealed.status === 'fulfilled' ? sealed.value : null,
          ...(sealed.status === 'rejected' ? { dav: sealed.reason?.code ?? sealed.reason?.name } : {}),
          hosts: results.map((result, index) => {
            const id = session.hosts[index].id
            if (result.status === 'rejected') return { id, readError: result.reason?.code ?? result.reason?.name }
            const { value } = result
            const progress = value.sync?.syncProgress
            return { id, mode: value.mode, applied: progress?.appliedRevision, phase: progress?.phase,
              code: progress?.code ?? value.sync?.code, lastResult: value.lastResult?.status, lastCode: value.lastResult?.code }
          }),
        }
      },
    })
    assert.equal(observed.hosts[1].mode, 'follow-server')
    const remote = await session.remote()
    assert.equal(remote.revision, observed.revision)
    assertPublications(initial, remote, 1, 'three-minute scheduler')
    const archive = await verifyConvergence(session, { [agentRule]: nextInstruction, [timedSkill]: nextSkill }, remote, [a, b])
    assert.equal(archive.publication.parentRevision, initial.revision, 'scheduled publication parent')
    assert.equal(archive.publication.deviceId, (await session.rpc(a).status()).sync?.deviceId, 'a different Host published the timed edit')
    checkFixture(c, agentRule, nextInstruction)
    checkFixture(c, timedSkill, firstSkill)
    assertBaseline(c, remote.revision, ['instruction'])
    assert.equal(readBaseline(c).adopted.skill, initial.revision, 'C advanced its disabled skill baseline')
    return evidence(`Real 3-minute scheduler published and applied ${observed.revision} on A/B/C after ${Math.round((performance.now() - armedAt) / 1000)} seconds`,
      'The observation period made only owner status calls and direct read-only DAV checks; the manual preparation and scheduler cleanup were outside that period',
      'B was configured to follow only; C received the instruction while its disabled skill bytes and adopted skill revision stayed unchanged; exactly one publication')
  } finally {
    await Promise.all(session.hosts.map(host => session.rpc(host).updateSettings({ follow: false, autoIntervalMinutes: 0 })))
  }
}

const managedScope = ['instruction', 'plugin', 'skill']
const [inheritedRow, ownRowA, ownRowB] = managedReplicaRows
const managedFieldKey = (row, field) => `plugin-config:${row}#${managedReplicaModule}#${field}`
const managedRowKey = row => `plugin-row:${row}#${managedReplicaModule}`

function managedPatch(text, yaml) {
  const document = yaml.parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] })
  assert.equal(document.errors.length, 0, 'isolated profile patch is not valid YAML')
  assert.ok(yaml.isSeq(document.contents), 'isolated profile patch must be a sequence')
  return document
}

function readManagedPatch(host, yaml) {
  const path = join(host.profilePath, 'cordis.patch.yml')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '[]\n'
  return { path, document: managedPatch(text, yaml) }
}

function profileManagedNodes(document, yaml) {
  const inserts = document.contents.items.map(node => node?.get?.('insert', true)).filter(yaml.isSeq)
  return inserts.flatMap(list => list.items.map((node, index) => ({ node, list, index })))
    .filter(({ node }) => [ownRowA, ownRowB].includes(node?.get?.('id')))
}

async function changeManagedProfile(session, host, yaml, change) {
  await session.stop(host)
  const { path, document } = readManagedPatch(host, yaml)
  change(document, profileManagedNodes(document, yaml))
  writeFileSync(path, String(document), { mode: 0o600 })
  await session.restart(host)
}

function readManagedCommit(host) {
  const path = join(host.profilePath, '.dshsync', 'last-committed.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

async function syncManagedFollowers(session, hosts) {
  const observedOrders = new Map()
  for (const host of hosts) {
    const previousId = readManagedCommit(host)?.id
    const result = await sync(session, host)
    assert.equal(result.status, 'applied', `${host.id} did not apply the managed revision`)
    const commit = readManagedCommit(host)
    assert.equal(commit?.mode, 'live', `${host.id} managed change has no live transaction`)
    assert.equal(commit.state, 'committed', `${host.id} managed change has no committed transaction`)
    assert.equal(typeof commit.id, 'string', `${host.id} managed transaction lacks its ID`)
    assert.notEqual(commit.id, previousId, `${host.id} reused order proof from a previous transaction`)
    assert.equal(commit.verification?.ok, true, `${host.id} transaction did not verify the running Host`)
    const observed = commit.verification.actual?.rowOrder
    assert.ok(Array.isArray(observed), `${host.id} transaction did not record Loader order`)
    // rc.5's inventory RPC enumerates entry creation order. The transaction reads the composed Loader tree.
    observedOrders.set(host, observed.filter(id => managedReplicaRows.includes(id)))
  }
  return observedOrders
}

async function verifyManagedHost(session, host, yaml, { pkg, url, order, disabled, ownConfig }, observedOrder) {
  const [inventory, plugins, bundles] = await Promise.all([
    session.inventory(host), session.hostCall(host, 'pluginManager/listPlugins'), session.hostCall(host, 'pluginManager/listBundles'),
  ])
  const byEntry = new Map(plugins.filter(row => managedReplicaRows.includes(row.patchId)).map(row => [row.entryId, row.patchId]))
  const loader = inventory.entries.filter(row => byEntry.has(row.entryId)).map(row => ({ ...row, id: byEntry.get(row.entryId) }))
  assert.ok(loader.every(row => row.moduleName === managedReplicaSlot), `${host.id} Loader used the wrong module slot`)
  verifyManagedReplicaRows(host.id, loader, { order, disabled }, observedOrder)
  const bundle = bundles.find(row => row.name === managedReplicaSlot)
  assert.equal(bundle?.availability, 'profile', `${host.id} managed bundle is not from the Profile`)
  assert.equal(bundle.version, pkg.version, `${host.id} Host bundle version`)
  assert.ok(bundle.enabled && bundle.rows.some(row => byEntry.get(row.entryId) === inheritedRow), `${host.id} Host did not enable the inherited instance in its bundle`)
  const installed = installedPackageState(host.profilePath, managedReplicaSlot)
  assert.equal(installed.version, pkg.version, `${host.id} on-disk package version`)
  assert.equal(installed.dependency, url, `${host.id} on-disk source`)
  const installedDir = join(host.profilePath, 'node_modules', managedReplicaSlot)
  const manifest = JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8'))
  assert.equal(manifest.name, managedReplicaModule, `${host.id} managed slot resolved a different canonical package`)
  assert.equal(sha256(readFileSync(join(installedDir, 'lib', 'index.js'))), pkg.moduleSha256, `${host.id} module bytes differ from the packaged rc.5 module`)
  const { document } = readManagedPatch(host, yaml)
  const originals = profileManagedNodes(document, yaml)
  assert.equal(originals.length, 2, `${host.id} on-disk profile-owned instance count`)
  const expectedOrder = order.filter(id => id !== inheritedRow)
  const visibleOrder = originals.map(({ node }) => node.get('id')).filter(id => !disabled.includes(id))
  assert.deepEqual(visibleOrder, expectedOrder, `${host.id} on-disk Profile insert order`)
  for (const { node } of originals) {
    const id = node.get('id')
    const overrides = document.contents.items.filter(row => row?.get?.('id') === id)
    const config = overrides.findLast(row => row.has('config'))?.get('config', true) ?? node.get('config', true)
    const savedDisabled = overrides.findLast(row => row.has('disabled'))?.get('disabled') ?? node.get('disabled') ?? false
    assert.equal(savedDisabled, disabled.includes(id), `${host.id} persisted enablement of ${id}`)
    assert.equal(config.get('maxBytes'), ownConfig[id].maxBytes, `${host.id} persisted ${id}.maxBytes`)
    assert.equal(config.get('maxSourceBytes'), ownConfig[id].maxSourceBytes, `${host.id} persisted ${id}.maxSourceBytes`)
  }
  return bundle.source ?? null
}

function verifyManagedArchive(archive, expected) {
  const items = new Map(archive.manifest.items.map(item => [item.key, item.value]))
  const managedPackage = items.get(`plugin:${managedReplicaSlot}`)
  const observed = JSON.stringify({
    packages: [...items.keys()].filter(key => key.startsWith('plugin:')),
    omissions: archive.manifest.omissions?.filter(item => item.slot === managedReplicaSlot || item.name === managedReplicaModule),
  })
  assert.equal(managedPackage?.name, managedReplicaModule, `effective remote canonical package (${observed})`)
  assert.equal(managedPackage.version, expected.pkg.version, 'effective remote managed slot version')
  assert.equal(managedPackage.source.url, expected.url, 'effective remote managed slot source')
  assert.match(managedPackage.contentFingerprint, /^sha256:[a-f0-9]{64}$/u)
  const order = items.get('order:rows')?.filter(id => managedReplicaRows.includes(id))
  assert.deepEqual(order, expected.order, 'effective remote instance order')
  for (const id of managedReplicaRows) {
    const row = items.get(managedRowKey(id))
    assert.equal(row?.slot, managedReplicaSlot, `effective remote slot of ${id}`)
    assert.equal(row.disabled, expected.disabled.includes(id), `effective remote enablement of ${id}`)
    const fields = expected.ownConfig[id] ?? managedReplicaDefaults
    for (const [key, value] of Object.entries(fields)) assert.equal(items.get(managedFieldKey(id, key)), value, `effective remote ${id}.${key}`)
  }
}

async function verifyManagedRevision(session, remote, yaml, expected, files) {
  const archive = await verifyConvergence(session, files, remote, session.hosts, managedScope)
  verifyManagedArchive(archive, expected)
  for (const host of session.hosts) await verifyManagedHost(session, host, yaml, expected)
  return archive
}

async function runManagedReplica(session) {
  const [a, b, c] = session.hosts
  const pkgDir = join(a.profilePath, 'node_modules', 'dshsync')
  const installedModule = relative => import(pathToFileURL(join(pkgDir, relative)))
  const [snapshot, yaml] = await Promise.all([installedModule('src/snapshot/index.mjs'), installedModule('src/desktop/vendor/yaml/dist/index.js')])
  for (const [field, value] of Object.entries(managedReplicaDefaults)) {
    assertPortableLeaf({ snapshot, policy: snapshot.createPortablePolicy(), pluginName: managedReplicaModule, field, expectedType: 'integer', value })
  }
  const asar = openAsar(join(a.appPath, 'Contents', 'Resources', 'app.asar'))
  const initialPath = '/p27-initial.tgz'
  const updatedPath = '/p27-updated.tgz'
  const initial = buildManagedReplicaBundle({ asar, directory: join(session.directory, 'managed-initial'), version: '0.2.2-p27.1' })
  const updated = buildManagedReplicaBundle({ asar, directory: join(session.directory, 'managed-updated'), version: '0.2.2-p27.2' })
  const origin = await startManagedHttpsOrigin({ run: { root: session.directory }, files: [
    { path: initialPath, wrapper: initial }, { path: updatedPath, wrapper: updated },
  ] })
  const backup = new Map()
  const ownConfig = { [ownRowA]: { ...managedReplicaDefaults }, [ownRowB]: { maxBytes: 24_000, maxSourceBytes: 6_000 } }
  const initialOrder = [inheritedRow, ownRowA, ownRowB]
  const setup = async (host, fixturePath, pkg) => {
    await session.stop(host)
    host.envExtra = { ...host.envExtra, NODE_EXTRA_CA_CERTS: origin.certPath, npm_config_store_dir: join(session.directory, `store-${host.id}`) }
    const url = origin.urlFor(fixturePath)
    await runManagedReplicaPackageManager(host, ['add', `${managedReplicaSlot}@${url}`], host.envExtra)
    const installed = installedPackageState(host.profilePath, managedReplicaSlot)
    assert.equal(installed.version, pkg.version, `${host.id} pnpm installed the wrong ${pkg.name} version`)
    assert.equal(installed.dependency, url, `${host.id} managed slot source`)
    if (!installed.bundle) {
      installed.manifest.dsh.profile.bundles.push(managedReplicaSlot)
      writeFileSync(join(host.profilePath, 'package.json'), `${JSON.stringify(installed.manifest, null, 2)}\n`)
    }
  }
  const cleanup = async () => {
    const results = await Promise.allSettled([...backup].map(async ([host, prior]) => {
      await session.stop(host)
      const installed = installedPackageState(host.profilePath, managedReplicaSlot)
      if (installed.dependency !== null) {
        await runManagedReplicaPackageManager(host, ['remove', managedReplicaSlot], host.envExtra)
      }
      writeFileSync(join(host.profilePath, 'package.json'), prior.manifest)
      const patchPath = join(host.profilePath, 'cordis.patch.yml')
      if (prior.patch === null) rmSync(patchPath, { force: true })
      else writeFileSync(patchPath, prior.patch, { mode: 0o600 })
      host.envExtra = prior.env
      await session.restart(host)
    }))
    await origin.stop()
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }
  let failure
  try {
    for (const host of session.hosts) {
      const patch = join(host.profilePath, 'cordis.patch.yml')
      backup.set(host, { patch: existsSync(patch) ? readFileSync(patch) : null, env: host.envExtra,
        manifest: readFileSync(join(host.profilePath, 'package.json')) })
      await setup(host, initialPath, initial)
      const { path, document } = readManagedPatch(host, yaml)
      document.add({ insert: [ownRowA, ownRowB].map(id => ({ id, name: managedReplicaSlot, config: ownConfig[id] })) })
      writeFileSync(path, String(document), { mode: 0o600 })
      await session.restart(host)
      const source = await verifyManagedHost(session, host, yaml, { pkg: initial, url: origin.urlFor(initialPath), order: initialOrder, disabled: [], ownConfig })
      session.progress(`P27 ${host.id} loaded the inherited and two Profile-owned rows of ${managedReplicaSlot}@${initial.version}; bundle source ${JSON.stringify(source)}`)
    }
    const initialFiles = { [agentRule]: ['# Managed baseline file\n', 0o644] }
    const expected = { pkg: initial, url: origin.urlFor(initialPath), order: initialOrder, disabled: [], ownConfig }
    const seeded = await joinAll(session, initialFiles, { categories: { ...fileScope, plugins: true }, expectedScope: managedScope,
      verifySeed: remote => {
        const archive = readArchive(remote, session.passphrase, { categories: managedScope })
        verifyManagedArchive(archive, expected)
        const sharedOmissions = archive.manifest.omissions?.filter(({ category, scope }) => category === 'plugin' && scope === managedReplicaModule)
        session.progress(`P27 seed ${remote.revision} contains the managed package, ordered rows and portable fields; same-name omissions ${JSON.stringify(sharedOmissions)}`)
      },
    })
    await verifyManagedRevision(session, seeded, yaml, expected, initialFiles)

    const fieldEdits = [[a, 'maxBytes', 32_000], [b, 'maxSourceBytes', 8_000]]
    for (const [host, field, value] of fieldEdits) {
      await changeManagedProfile(session, host, yaml, (_document, rows) => {
        rows.find(({ node }) => node.get('id') === ownRowA).node.get('config', true).set(field, value)
      })
      const { document } = readManagedPatch(host, yaml)
      const rawConfig = profileManagedNodes(document, yaml).find(({ node }) => node.get('id') === ownRowA).node.get('config', true)
      assert.equal(rawConfig.get(field), value, `${host.id} local ${field} edit after restart`)
      ownConfig[ownRowA][field] = value
    }
    for (const [host, field] of fieldEdits) {
      const result = await sync(session, host, proposal => {
        const item = proposal.plan?.items?.find(entry => entry.key === managedFieldKey(ownRowA, field))
        session.progress(`P27 ${host.id} ${field} plan ${JSON.stringify({ status: proposal.status, code: proposal.code,
          categories: proposal.plan?.categories, omitted: proposal.plan?.omittedCategories, field: item?.action,
          localOnly: proposal.localOnly?.some(entry => entry.key === managedFieldKey(ownRowA, field)) })}`)
      })
      session.progress(`P27 ${host.id} ${field} result ${result.status}/${result.code ?? 'ok'} ${JSON.stringify(result.changed ?? null)}`)
    }
    await sync(session, a)
    await sync(session, c)
    const fieldsRevision = await session.remote()
    assertPublications(seeded, fieldsRevision, 2, 'independent managed fields')
    await verifyManagedRevision(session, fieldsRevision, yaml, expected, initialFiles)
    session.progress(`P27 merged both portable fields at ${fieldsRevision.revision}`)

    await changeManagedProfile(session, a, yaml, (_document, rows) => {
      assert.equal(rows[0].list, rows[1].list, 'fixture rows no longer share their orderable sequence')
      const { list } = rows[0]
      const indexA = rows.find(({ node }) => node.get('id') === ownRowA).index
      const indexB = rows.find(({ node }) => node.get('id') === ownRowB).index
      ;[list.items[indexA], list.items[indexB]] = [list.items[indexB], list.items[indexA]]
    })
    expected.order = [inheritedRow, ownRowB, ownRowA]
    for (const host of session.hosts) await sync(session, host)
    const reordered = await session.remote()
    assertPublications(fieldsRevision, reordered, 1, 'managed order')
    await verifyManagedRevision(session, reordered, yaml, expected, initialFiles)

    await changeManagedProfile(session, a, yaml, (_document, rows) => {
      rows.find(({ node }) => node.get('id') === ownRowA).node.set('disabled', true)
    })
    expected.disabled = [ownRowA]
    expected.order = [inheritedRow, ownRowB]
    for (const host of session.hosts) await sync(session, host)
    const disabled = await session.remote()
    assertPublications(reordered, disabled, 1, 'managed disable')
    await verifyManagedRevision(session, disabled, yaml, expected, initialFiles)
    session.progress(`P27 verified Loader order and disablement on A/B/C at ${disabled.revision}`)

    await setup(a, updatedPath, updated)
    await session.restart(a)
    const finalFiles = { [agentRule]: ['# File published with the managed slot upgrade\n', 0o755] }
    writeFixture(a, agentRule, ...finalFiles[agentRule])
    await sync(session, a)
    const upgraded = await session.remote()
    assertPublications(disabled, upgraded, 1, 'managed slot upgrade')
    const previousStatus = await session.rpc(c).status()
    assert.equal(previousStatus.sync?.syncProgress?.appliedRevision, disabled.revision)
    origin.refuse(updatedPath, true)
    try {
      const preview = await session.rpc(c).preview({})
      const rejected = await session.rpc(c).apply(previewInput(preview))
      const status = await session.rpc(c).status()
      assert.ok(origin.refusedRequests(updatedPath) > 0, 'C did not attempt to download the test-owned replacement')
      assert.ok(['blocked', 'failed', 'pending'].includes(rejected.status), `C install attempt ${rejected.status}/${rejected.code}`)
      assert.equal(status.sync?.syncProgress?.phase, 'install-failed', `C reported ${JSON.stringify(status.sync?.syncProgress)}`)
      assert.equal(status.sync.syncProgress.remoteRevision, upgraded.revision)
      assert.equal(status.sync.syncProgress.appliedRevision, disabled.revision)
      const baseline = readBaseline(c)
      assert.equal(baseline.applied, disabled.revision)
      for (const category of managedScope) assert.equal(baseline.adopted[category], disabled.revision)
      checkFixture(c, agentRule, ...initialFiles[agentRule])
      await verifyManagedHost(session, c, yaml, expected)
      assertUnchanged(upgraded, await session.remote(), 'failed local install')
    } finally {
      origin.refuse(updatedPath, false)
    }
    expected.pkg = updated
    expected.url = origin.urlFor(updatedPath)
    for (const host of [b, c]) await sync(session, host)
    await verifyManagedRevision(session, upgraded, yaml, expected, finalFiles)
    await session.restart(c)
    await verifyManagedHost(session, c, yaml, expected)
    assertBaseline(c, upgraded.revision, managedScope)
    await checkQuietRound(session, upgraded)
    session.progress(`P27 verified the package upgrade and recovery on A/B/C at ${upgraded.revision}`)

    await setup(a, initialPath, initial)
    await session.restart(a)
    expected.pkg = initial
    expected.url = origin.urlFor(initialPath)
    await sync(session, a)
    const downgraded = await session.remote()
    assertPublications(upgraded, downgraded, 1, 'managed slot downgrade')
    for (const host of [b, c]) await sync(session, host)
    await verifyManagedRevision(session, downgraded, yaml, expected, finalFiles)
    await checkQuietRound(session, downgraded)
    session.progress(`P27 verified the package downgrade on A/B/C at ${downgraded.revision}`)
    return evidence(`A/B/C used exact ${managedReplicaModule} module bytes from rc.5 and its default portable policy for maxBytes and maxSourceBytes`,
      `Concurrent fields, a pure Profile reorder and disabling ${ownRowA} converged. Loader and on-disk patch showed unchanged field values in the disabled row`,
      `C kept version ${initial.version}, earlier file bytes and its prior baseline when the replacement URL refused its request. Owner reported install-failed with distinct remote/applied revisions`,
      `All three later proved ${updated.version}, executable file mode and matching dshsync.seal SHA-256 ${upgraded.revision}`,
      `All three then proved the downgrade to ${initial.version} at ${downgraded.revision}, with the same row state and file mode. A further sync round left the hash and PUT counts unchanged`)
  } catch (error) {
    failure = error
    throw error
  } finally {
    try {
      await cleanup()
    } catch (error) {
      if (failure === undefined) throw error
      session.progress(`P27 owned Profile cleanup also failed (${error.code ?? error.name}): ${String(error.message).slice(0, 450)}`)
    }
  }
}

async function checkOfflineEditOrder(session, baseline, order) {
  const [a, b, c] = session.hosts
  const label = order.map(host => host.id).join(' → ')
  const fromA = `# ${label}: A saves t1\n`
  const fromC = `# ${label}: C saves t2 after adopting A\n`
  const fromB = `# ${label}: B saves t3 while offline\n`
  const home = '# A separate logical root\n'
  assertBaseline(b, baseline.revision)
  const oldPid = b.hostPid
  await session.stop(b)
  const t1 = lstatSync(writeFixture(a, agentRule, fromA)).mtimeMs
  await sync(session, a)
  const publishedA = await session.remote()
  assertPublications(baseline, publishedA, 1, `${label} A's edit`)
  await sync(session, c)
  const aArchive = await verifyConvergence(session, { [agentRule]: fromA, [homeRule]: home }, publishedA, [a, c])
  assert.equal(aArchive.publication.parentRevision, baseline.revision, `${label} A did not publish on the shared baseline`)
  assertUnchanged(publishedA, await session.remote(), `${label} C adopts A before editing`)
  const t2 = lstatSync(writeFixture(c, agentRule, fromC)).mtimeMs
  await delayMs(100)
  const t3 = lstatSync(writeFixture(b, agentRule, fromB)).mtimeMs
  assert.ok(t1 < t2 && t2 < t3, `${label} fixture times must be ordered t1 < t2 < t3`)
  assertBaseline(b, baseline.revision)
  await session.restart(b)
  assert.notEqual(b.hostPid, oldPid, `${label} B did not restart`)
  assertBaseline(b, baseline.revision, testedCategories, { permittedPending: ['instruction'] })
  await sync(session, order[0])
  const first = await session.remote()
  assertPublications(publishedA, first, 1, `${label} first catch-up`)
  checkArchive(readArchive(first, session.passphrase), agentRule, order[0] === b ? fromB : fromC)
  await sync(session, order[1])
  for (const host of [a, order[0]]) await sync(session, host)
  const result = await session.remote()
  await verifyConvergence(session, { [agentRule]: fromB, [homeRule]: home }, result)
  await checkQuietRound(session, result)
  return result
}

export const REPLICA_SCENARIO_DRIVERS = [
  { id: 'P26', title: 'Real three-minute automatic publishing and readback', run: runPeriodicReplica },
  { id: 'P27', title: 'Three Hosts converge on portable managed instances, order, and package recovery', run: runManagedReplica },
  {
    id: 'F0',
    title: 'A single Host connects without pairing, then two more join independently',
    async run(session) {
      const [a, b, c] = session.hosts
      writeFixture(a, agentRule, '# Standalone connect\n')
      const ids = [await connect(session, a)]
      const alone = await session.rpc(a).preview({})
      assert.equal(alone.confirmation?.requiredInput, 'seed', `${alone.status}/${alone.code}`)
      const initial = await session.remote()
      assert.equal(initial.status, 404)
      assert.deepEqual(initial.members, [], 'connected backup folder must be empty before the first publication')
      assert.deepEqual(initial.puts, { attempted: 0, succeeded: 0 })
      for (const host of [b, c]) ids.push(await connect(session, host))
      assert.ok(ids.every(id => typeof id === 'string' && id.length > 0))
      assert.equal(new Set(ids).size, 3)
      assertUnchanged(initial, await session.remote(), 'three connects without publication')
      return evidence('A connected and previewed a seed before B or C connected. A/B/C each used empty connect input and exposed distinct background IDs',
        'The actual backup folder stayed empty and recorded zero PUTs to dshsync.seal')
    },
  },
  {
    id: 'F1',
    title: 'First overwrite is read-only on the server, scoped and reversible',
    async run(session) {
      const [a, b, c] = session.hosts
      await connect(session, a)
      await connect(session, b)
      await connect(session, c, { mode: 'follow-server', categories: { ...fileScope, skills: false } })
      const waiting = await session.rpc(c).preview({})
      assert.equal(waiting.confirmation?.seedRequired, false)
      assert.equal(waiting.guidance?.code ?? waiting.code, 'waiting-for-initial-snapshot')
      assert.equal((await session.remote()).status, 404)
      const alpha = skill('f1-alpha')
      const alphaScript = skill('f1-alpha', 'run.sh')
      const beta = skill('f1-beta')
      const privateSkill = skill('f1-unselected')
      writeFixture(a, homeRule, 'server-only rule\n')
      writeFixture(a, agentRule, 'server agents\n')
      writeFixture(a, alpha, '# Alpha\n')
      writeFixture(a, alphaScript, '#!/bin/sh\nexit 0\n', 0o755)
      writeFixture(b, homeRule, 'before import\n')
      writeFixture(b, agentRule, 'before agents import\n')
      writeFixture(b, beta, '# Beta already local\n')
      writeFixture(c, privateSkill, '# C unselected\n')
      await seed(session, a)
      const published = await session.remote()
      assert.equal(published.puts.succeeded, 1, 'the initial backup took more than one successful PUT')
      const privateBefore = sha256(readFileSync(b.credentialsPath))
      const baselineBefore = readBaseline(b)
      const preview = await session.rpc(b).preview({})
      assert.equal(preview.plan?.summary?.deleteLocal, 1, 'preview does not count the local-only file')
      assert.ok(preview.plan?.summary?.overwritesLocal >= 1, 'preview does not count replacement of AGENTS.md')
      const refused = await session.rpc(b).apply(previewInput(preview))
      assert.equal(refused.code, 'confirmation-required')
      assert.deepEqual(readBaseline(b), baselineBefore)
      checkFixture(b, homeRule, 'before import\n')
      checkFixture(b, beta, '# Beta already local\n')
      const applied = await adopt(session, b, await session.rpc(b).preview({}))
      const archive = await verifyConvergence(session, {
        [homeRule]: 'server-only rule\n', [agentRule]: 'server agents\n', [alpha]: '# Alpha\n',
        [alphaScript]: ['#!/bin/sh\nexit 0\n', 0o755], [beta]: null,
      }, published, [a, b])
      assertNoSensitiveMarkers(archive.entries, [session.connection.password, session.passphrase, '# Beta already local'])
      await adopt(session, c)
      checkFixture(c, privateSkill, '# C unselected\n')
      checkFixture(c, alpha, null)
      checkFixture(c, homeRule, 'server-only rule\n')
      assertBaseline(c, published.revision, ['instruction'])
      assert.equal(readBaseline(c).adopted.skill, undefined)
      assert.equal(sha256(readFileSync(b.credentialsPath)), privateBefore)
      assertUnchanged(published, await session.remote(), 'first import before undo')
      const undoRevision = applied.undoRevision ?? (await session.rpc(b).status()).undoRevision
      assert.equal(typeof undoRevision, 'string', 'first import has no local undo receipt')
      await settle(session, b, await session.rpc(b).undo({ revision: undoRevision }), ['undone'])
      checkFixture(b, beta, '# Beta already local\n')
      checkFixture(b, homeRule, 'before import\n')
      checkFixture(b, alpha, null)
      checkFixture(b, agentRule, 'before agents import\n')
      assert.equal(readBaseline(b).applied, null, 'undo left restored local-only content on an adopted baseline')
      assert.deepEqual(readBaseline(b).pending, [], 'undo queued pre-import local-only content')
      assert.equal((await session.rpc(b).preview({})).confirmation?.requiredInput, 'confirmFirstPull')
      assertUnchanged(published, await session.remote(), 'first import and undo')
      return evidence(`First import replaced AGENTS.md, removed B's local-only skill, materialized A's skill and 0755 script, and recorded ${published.revision} in B's baseline`,
        `B's credential bytes stayed unchanged. C kept its unselected skill and adopted only instructions. Undo restored B's prior files`,
        'The dshsync.seal hash, backup folder members and PUT counts stayed unchanged through both imports and undo')
    },
  },
  {
    id: 'F2',
    title: 'Manual sync with automatic polling off keeps both logical-root instruction edits',
    async run(session) {
      const [a, b, c] = session.hosts
      const before = await joinAll(session, { [agentRule]: '# Initial agents rule\n', [homeRule]: '# Initial home rule\n' })
      writeFixture(a, agentRule, '# A manual agents edit\n')
      writeFixture(b, homeRule, '# B manual home edit\n')
      await sync(session, a)
      await sync(session, b)
      await sync(session, a)
      await sync(session, c)
      const after = await session.remote()
      assertPublications(before, after, 2, 'manual disjoint edits')
      await verifyConvergence(session, { [agentRule]: '# A manual agents edit\n', [homeRule]: '# B manual home edit\n' }, after)
      await checkQuietRound(session, after)
      return evidence('Automatic polling was off on A/B/C. Both AGENTS.md edits propagated through manual actions and their distinct logical roots held through readback',
        `After exactly two successful PUTs to the same URL, all three devices adopted ${after.revision}`)
    },
  },
  {
    id: 'P5',
    title: 'A later offline edit wins after C adopts A in both catch-up orders',
    async run(session) {
      const [a, b, c] = session.hosts
      await joinAll(session, { [agentRule]: '# Shared initial rule\n', [homeRule]: '# A separate logical root\n' })
      const older = writeFixture(b, agentRule, '# Older edit\n')
      await new Promise(resolve => setTimeout(resolve, 40))
      const later = writeFixture(a, agentRule, '# Later edit published first\n')
      assert.ok(lstatSync(later).mtimeMs > lstatSync(older).mtimeMs, 'fixture edits did not have distinct save times')
      await sync(session, a)
      await sync(session, b)
      await sync(session, c)
      await sync(session, a)
      const settled = await session.remote()
      await verifyConvergence(session, { [agentRule]: '# Later edit published first\n', [homeRule]: '# A separate logical root\n' }, settled)
      writeFixture(b, agentRule, '# Shared initial rule\n')
      await sync(session, b)
      await sync(session, a)
      await sync(session, c)
      const reverted = await session.remote()
      await verifyConvergence(session, { [agentRule]: '# Shared initial rule\n', [homeRule]: '# A separate logical root\n' }, reverted)
      assertPublications(settled, reverted, 1, 'reverting to old bytes is a new edit')
      await checkQuietRound(session, reverted)
      const bFirst = await checkOfflineEditOrder(session, reverted, [b, c])
      const cFirst = await checkOfflineEditOrder(session, bFirst, [c, b])
      return evidence(`The earlier text became a new edit and advanced to ${reverted.revision} after the initial two-writer comparison`,
        `C applied A's t1 revision before saving t2. B saved t3 while its Host was stopped. The orders B → C and C → B both retained B's bytes on all three Hosts and in dshsync.seal (${bFirst.revision}, ${cFirst.revision})`,
        'The second AGENTS.md root stayed independent. Both quiet rounds kept the same hash and PUT counts')
    },
  },
  {
    id: 'P6',
    title: 'Wrong passphrase and a missing used backup cannot overwrite local data or seed',
    async run(session) {
      const [a, b] = session.hosts
      await connect(session, a)
      writeFixture(a, agentRule, '# Valid server snapshot\n')
      await seed(session, a)
      const sealed = await session.remote()
      checkArchive(readArchive(sealed, session.passphrase), agentRule, '# Valid server snapshot\n')
      await connect(session, b)
      writeFixture(b, agentRule, '# Local data to protect\n')
      await session.rpc(b).savePassphrase(`${session.passphrase}-wrong`)
      const baseline = readBaseline(b)
      const wrong = await session.rpc(b).preview({})
      assert.equal(wrong.status, 'blocked')
      assert.equal(wrong.code, 'passphrase')
      assert.deepEqual(readBaseline(b), baseline)
      checkFixture(b, agentRule, '# Local data to protect\n')
      assertUnchanged(sealed, await session.remote(), 'wrong-passphrase preview')
      const removed = await session.request({ method: 'DELETE', path: sealed.path })
      assert.equal(removed.status, 204, 'could not remove the owned dshsync.seal fixture')
      const missing = await session.remote()
      assert.equal(missing.status, 404)
      assert.deepEqual(missing.members, [], 'the backup folder contained extra product files')
      const preview = await session.rpc(a).preview({})
      assert.equal(preview.status, 'blocked')
      assert.equal(preview.code, 'remote-snapshot-missing')
      assert.notEqual(preview.confirmation?.seedRequired, true)
      assertBaseline(a, sealed.revision)
      checkFixture(a, agentRule, '# Valid server snapshot\n')
      assertUnchanged(missing, await session.remote(), 'used vault with a missing backup')
      return evidence('Wrong-passphrase preview kept local bytes and baseline untouched',
        'After removing dshsync.seal from its owned test folder, the already joined device reported a missing backup. It kept its local revision and made no PUT')
    },
  },
  {
    id: 'P7',
    title: 'A real lower Desktop release is refused against the source snapshot until upgraded',
    async run(session) {
      if (session.lowerApp === null) return { status: 'blocked', reason: 'a real 0.2.2-rc.4 application is required through --lower-app' }
      const [a, b, c] = session.hosts
      writeFixture(a, agentRule, '# Snapshot from rc.5\n')
      await connect(session, a)
      await seed(session, a)
      const published = await session.remote()
      await session.restart(b, { appPath: session.lowerApp })
      try {
        assert.equal(b.appVersion, '0.2.2-rc.4', 'the lower application must identify itself as 0.2.2-rc.4')
        writeFixture(b, agentRule, '# rc.4 local bytes\n')
        const prior = readBaseline(b)
        await assert.rejects(connect(session, b), { code: 'dshsync/snapshot-version-mismatch' })
        checkFixture(b, agentRule, '# rc.4 local bytes\n')
        assert.deepEqual(readBaseline(b), prior)
      } finally {
        await session.restart(b, { appPath: a.appPath })
      }
      await connect(session, b)
      await adopt(session, b)
      await connect(session, c)
      await adopt(session, c)
      await verifyConvergence(session, { [agentRule]: '# Snapshot from rc.5\n' }, published)
      assertUnchanged(published, await session.remote(), 'lower version refusal and upgrade on the same roots')
      return evidence('Authentic rc.4 was denied by the rc.5 snapshot version gate and retained local bytes and baseline',
        'B restarted on the same data roots with rc.5 and adopted the current revision without a remote write')
    },
  },
  {
    id: 'P23',
    title: 'Two initializations race, one wins, and all three adopt subsequent additions',
    async run(session) {
      const [a, b, c] = session.hosts
      const deviceIds = new Map()
      for (const host of [a, b]) {
        writeFixture(host, agentRule, `# Seed by ${host.id}\n`)
        writeFixture(host, skill(`p23-seed-${host.id.toLowerCase()}`), `# Initial skill by ${host.id}\n`)
        deviceIds.set(host, await connect(session, host))
      }
      const [aPreview, bPreview] = await Promise.all([session.rpc(a).preview({}), session.rpc(b).preview({})])
      for (const preview of [aPreview, bPreview]) assert.equal(preview.confirmation?.requiredInput, 'seed', 'A/B must both have observed an empty vault')
      const empty = await session.remote()
      assert.equal(empty.status, 404)
      assert.deepEqual(empty.members, [], 'the actual backup folder was not empty')
      assert.deepEqual(empty.puts, { attempted: 0, succeeded: 0 })
      const attempts = await Promise.allSettled([
        session.rpc(a).apply(previewInput(aPreview, { seed: true })),
        session.rpc(b).apply(previewInput(bPreview, { seed: true })),
      ])
      const won = await session.remote()
      const statuses = await Promise.allSettled([a, b].map(host => session.rpc(host, 8_000).status()))
      const outcomes = attempts.map(attempt => attempt.value)
      const applied = outcomes.map(result => result?.status === 'applied')
      const diagnostics = JSON.stringify({
        bothOfferedSeed: [aPreview, bPreview].every(preview => preview.confirmation?.requiredInput === 'seed'),
        initiallyEmpty: empty.status === 404 && empty.members.length === 0,
        backupReadable: won.status === 200,
        exactlyOneMember: won.members.length === 1 && won.members[0] === 'dshsync.seal',
        puts: won.puts,
        attempts: [a, b].map((host, index) => ({
          host: host.id, rpcFulfilled: attempts[index].status === 'fulfilled', applied: applied[index],
          status: outcomes[index]?.status ?? 'rpc-rejected',
          code: outcomes[index]?.code ?? attempts[index].reason?.code ?? null,
          reasons: outcomes[index]?.reasons ?? outcomes[index]?.details?.reasons ?? [],
          writeStrategy: statuses[index].value?.sync?.writeStrategy ?? null,
          syncCode: statuses[index].value?.sync?.code ?? statuses[index].reason?.code ?? null,
        })),
      })
      assert.equal(applied.filter(Boolean).length, 1, diagnostics)
      assert.ok(outcomes.every(Boolean), diagnostics)
      const winnerIndex = applied.indexOf(true)
      const [winner, loser] = winnerIndex === 0 ? [a, b] : [b, a]
      const writeStrategy = statuses[winnerIndex].value?.sync?.writeStrategy
      assert.equal(writeStrategy, session.mode === 'lock' ? 'lock' : 'etag', diagnostics)
      const loserOutcome = outcomes[1 - winnerIndex]
      assert.ok(['stale-preview', 'blocked', 'conflict'].includes(loserOutcome.status), diagnostics)
      assertPublications(empty, won, 1, 'concurrent creation')
      const winningSkill = skill(`p23-seed-${winner.id.toLowerCase()}`)
      const losingSkill = skill(`p23-seed-${loser.id.toLowerCase()}`)
      assert.equal(readBaseline(loser).applied, null)
      checkFixture(loser, losingSkill, `# Initial skill by ${loser.id}\n`)
      await adopt(session, loser)
      const cRpc = session.rpc(c)
      await cRpc.saveConnection({ ...session.connection, vaultId: 'alternate-space' })
      await cRpc.savePassphrase(session.passphrase)
      await assert.rejects(cRpc.connect({}), { code: 'dshsync/snapshot-vault-mismatch' })
      assertUnchanged(won, await session.remote(), 'a second vault ID at the same URL')
      await connect(session, c)
      await adopt(session, c)
      const seedFiles = { [agentRule]: `# Seed by ${winner.id}\n`, [winningSkill]: `# Initial skill by ${winner.id}\n`, [losingSkill]: null }
      const initialArchive = await verifyConvergence(session, seedFiles, won)
      assert.equal(initialArchive.publication.parentRevision, null, 'the seed names a prior publication')
      assert.equal(initialArchive.publication.deviceId, deviceIds.get(winner), 'the archive names the wrong seed winner')
      assertUnchanged(won, await session.remote(), 'seed race loser and third Host adoption')
      const aAdded = skill('p23-added-a')
      const bAdded = skill('p23-added-b')
      writeFixture(a, aAdded, '# New A skill\n')
      writeFixture(b, bAdded, '# New B skill\n')
      await sync(session, a)
      const editedByA = await session.remote()
      assertPublications(won, editedByA, 1, 'A overwrites the backup')
      const firstEdit = readArchive(editedByA, session.passphrase)
      checkArchive(firstEdit, aAdded, '# New A skill\n')
      checkArchive(firstEdit, bAdded, null)
      assert.equal(firstEdit.publication.parentRevision, won.revision)
      assert.equal(firstEdit.publication.deviceId, deviceIds.get(a))
      await sync(session, b)
      const converged = await session.remote()
      assertPublications(editedByA, converged, 1, 'B overwrites the backup')
      await sync(session, a)
      await sync(session, c)
      const lastEdit = await verifyConvergence(session, { ...seedFiles, [aAdded]: '# New A skill\n', [bAdded]: '# New B skill\n' }, converged)
      assert.equal(lastEdit.publication.parentRevision, editedByA.revision)
      assert.equal(lastEdit.publication.deviceId, deviceIds.get(b))
      await checkQuietRound(session, converged)
      return evidence(`${winner.id} won concurrent creation with one successful PUT. The loser kept its files until explicit overwrite. An alternate vault ID at the same URL was refused`,
        `PROPFIND listed only dshsync.seal. A and B each overwrote that same file once, and each result independently decrypted. A/B/C adopted ${converged.revision} and the quiet round left its hash and PUT counts unchanged`,
        `Concurrent initialization observations ${diagnostics}`)
    },
  },
  {
    id: 'P24',
    title: 'Skill deletion beats offline child edits; a rebuilt name survives restart catch-up',
    async run(session) {
      const [a, b, c] = session.hosts
      const name = 'p24-recreated'
      const marker = skill(name)
      const script = skill(name, 'run.sh')
      const lateChild = skill(name, 'late.sh')
      const olderChild = skill(name, 'only-old-c.txt')
      const stableScript = '#!/bin/sh\nexit 0\n'
      const rebuiltScript = '#!/bin/sh\nexit 1\n'
      const first = await joinAll(session, { [marker]: '# Old generation\n', [script]: [stableScript, 0o755] })
      const beforeStop = await session.rpc(c).status()
      const oldPid = c.hostPid
      await session.stop(c)
      writeFixture(c, olderChild, 'C added this in the old generation\n')
      writeFixture(b, script, '#!/bin/sh\nexit 2\n', 0o755)
      writeFixture(b, lateChild, '#!/bin/sh\nexit 3\n', 0o755)
      rmSync(dirname(fixturePath(a, marker)), { recursive: true })
      await sync(session, a)
      const deleted = await session.remote()
      assertPublications(first, deleted, 1, 'skill deletion')
      await sync(session, b)
      await sync(session, a)
      const settledDelete = await session.remote()
      await verifyConvergence(session, { [marker]: null, [script]: null, [lateChild]: null }, settledDelete, [a, b])
      assert.equal(readBaseline(c).applied, first.revision, 'offline Host advanced its baseline')
      writeFixture(a, marker, '# Recreated generation\n')
      writeFixture(a, script, rebuiltScript, 0o755)
      const aNew = skill('p24-new-a')
      const bNew = skill('p24-new-b')
      writeFixture(a, aNew, '# A adds an independent skill\n')
      writeFixture(b, bNew, '# B adds an independent skill\n')
      await sync(session, a)
      await sync(session, b)
      await sync(session, a)
      const beforeRestart = await session.remote()
      await session.restart(c)
      const reopened = await session.rpc(c).status()
      assert.notEqual(c.hostPid, oldPid, 'C did not start a new Host process')
      assert.equal(reopened.sync?.deviceId, beforeStop.sync?.deviceId, 'restart changed the background device ID')
      assert.equal(readBaseline(c).applied, first.revision, 'restart discarded the prior adopted revision')
      await sync(session, c)
      await sync(session, a)
      await sync(session, b)
      const final = await session.remote()
      assert.ok(final.puts.succeeded - beforeRestart.puts.succeeded <= 1, 'one offline change caused repeated PUTs')
      await verifyConvergence(session, { [marker]: '# Recreated generation\n', [script]: [rebuiltScript, 0o755],
        [lateChild]: null, [olderChild]: null, [aNew]: '# A adds an independent skill\n', [bNew]: '# B adds an independent skill\n' }, final)
      await checkQuietRound(session, final)
      return evidence(`A's deletion removed B's modified script and newly added descendant. C kept ${first.revision} while offline`,
        `After restart C retained its identity, its late old-generation child did not reappear and A/B/C adopted ${final.revision}`,
        'The new generation, independent additions and executable mode matched on disk and in dshsync.seal. A further round kept the hash and PUT counts unchanged')
    },
  },
  {
    id: 'P19',
    title: 'A category imports once, then catches up from its retained selection baseline',
    async run(session) {
      const [a, b, c] = session.hosts
      const shared = skill('p19-shared')
      const local = skill('p19-local')
      const newer = skill('p19-new')
      await connect(session, a)
      writeFixture(a, agentRule, '# Selected instruction\n')
      writeFixture(a, shared, '# Server skill\n')
      await seed(session, a)
      const seeded = await session.remote()
      writeFixture(b, local, '# Unadopted category local item\n')
      await connect(session, b, { categories: { ...fileScope, skills: false } })
      await adopt(session, b)
      checkFixture(b, local, '# Unadopted category local item\n')
      assert.equal(readBaseline(b).adopted.skill, undefined)
      await session.rpc(b).updateSettings({ categories: { skills: true } })
      await adopt(session, b)
      checkFixture(b, local, null)
      checkFixture(b, shared, '# Server skill\n')
      assertBaseline(b, seeded.revision)
      assertUnchanged(seeded, await session.remote(), 'first adoption of a re-enabled category')
      await session.rpc(b).updateSettings({ categories: { skills: false } })
      rmSync(dirname(fixturePath(a, shared)), { recursive: true })
      writeFixture(a, newer, '# Server skill created during pause\n')
      await sync(session, a)
      const advanced = await session.remote()
      await sync(session, b)
      assert.equal(readBaseline(b).adopted.skill, seeded.revision, 'disabled skill baseline moved')
      checkFixture(b, shared, '# Server skill\n')
      checkFixture(b, newer, null)
      await session.rpc(b).updateSettings({ categories: { skills: true } })
      await sync(session, b)
      await connect(session, c)
      await adopt(session, c)
      await verifyConvergence(session, { [shared]: null, [local]: null, [newer]: '# Server skill created during pause\n' }, advanced)
      await checkQuietRound(session, advanced)
      return evidence('An unadopted skill category required a read-only first import and removed its local-only skill',
        'After a second pause its durable skill baseline remained pinned until re-enabled, then caught up without first-import confirmation or remote publication')
    },
  },
  {
    id: 'P25',
    title: 'The exact v1 package migrates to a fixed backup and preserves unrelated files',
    async run(session) {
      if (session.legacyArtifact === null) return { status: 'blocked', reason: 'provide the shipped dshsync-0.1.3.tgz with --legacy-tarball' }
      const [a, b, c] = session.hosts
      const legacy = session.legacyArtifact
      try {
        await session.install(a, legacy)
        await session.install(b, legacy)
        const oldRule = '# Rule published by 0.1.3\n'
        const offlineRule = '# C offline local file\n'
        const backupDirectory = join(session.directory, 'v1-backups')
        mkdirSync(backupDirectory, { mode: 0o700 })
        const backupPrefix = new URL(session.connection.baseUrl).pathname.replace(/\/+$/u, '')
        const { status: userFolderStatus } = await session.request({ method: 'MKCOL', path: `${backupPrefix}/personal` })
        assert.equal(userFolderStatus, 201, 'could not create pre-existing user folder')
        const userFiles = {
          [`${backupPrefix}/user-notes.txt`]: Buffer.from('unrelated user notes\n'),
          [`${backupPrefix}/personal/keep.txt`]: Buffer.from('unrelated nested user data\n'),
        }
        for (const [path, bytes] of Object.entries(userFiles)) {
          const created = await session.request({ method: 'PUT', path, body: bytes, headers: { 'if-none-match': '*' } })
          assert.equal(created.status, 201, `could not prepare pre-existing user file ${path}`)
        }
        const checkUserFiles = async () => {
          for (const [path, bytes] of Object.entries(userFiles)) {
            const read = await session.request({ method: 'GET', path })
            assert.equal(read.status, 200, `missing user file ${path}`)
            assert.deepEqual(read.bytes, bytes, `user file ${path} changed`)
          }
        }
        const ids = []
        for (const [index, host] of [a, b].entries()) {
          writeFixture(host, agentRule, index === 0 ? '# First 0.1.3 revision\n' : '# Before the old follower joins\n')
          const rpc = session.rpc(host)
          await rpc.saveConnection(session.connection)
          await rpc.savePassphrase(session.passphrase)
          await rpc.updateSettings({ mode: index === 0 ? 'bidirectional' : 'follow-server', categories: { ...fileScope, plugins: true }, follow: false, autoIntervalMinutes: 0 })
          ids.push((await rpc.status()).sync.deviceId)
        }
        for (const host of [a, b]) await session.rpc(host).connect({ pairWith: ids })
        for (const host of [a, b]) {
          const connection = await session.rpc(host).connect({ pairWith: ids })
          assert.equal(connection.paired, true, `${host.id} legacy pairing returned ${String(connection.paired)} (live format ${connection.formatVersion ?? 1}, status ${connection.status ?? 'ready'})`)
        }
        await seed(session, a)
        const firstV1 = await session.remoteLegacy()
        writeFixture(a, agentRule, oldRule)
        await sync(session, a)
        await adopt(session, b)
        const oldRpc = session.rpc(a)
        await oldRpc.call('backupSetDirectory', { path: backupDirectory })
        await oldRpc.call('backupSavePassphrase', { passphrase: session.passphrase })
        assert.equal((await oldRpc.call('backupNow')).run?.durable, true, 'legacy Host did not write a durable local backup')
        const [oldBackup] = readdirSync(backupDirectory).filter(name => name.endsWith('.dshbackup'))
        assert.ok(oldBackup, 'no .dshbackup was written by the 0.1.3 Host')
        const v1 = await session.remoteLegacy()
        const oldArchive = readLegacyArchive(v1, session.passphrase)
        checkArchive(oldArchive, agentRule, oldRule)
        const beforeMigration = await session.remote()
        assert.equal(beforeMigration.status, 404, '0.1.3 created dshsync.seal')
        assert.deepEqual(beforeMigration.members, ['dshsync/', 'personal/', 'user-notes.txt'])
        assert.deepEqual(beforeMigration.puts, { attempted: 0, succeeded: 0 })
        await checkUserFiles()
        const downloaded = join(session.directory, 'v1-download.seal')
        writeFileSync(downloaded, v1.revisionBytes, { mode: 0o600 })
        const legacyHistory = `${v1.paths.base}/snapshots/history/${sha256(v1.headBytes)}.json`
        const legacySeal = `${v1.paths.revisions}${v1.head.revision}.seal`
        const history = await session.request({ method: 'GET', path: legacyHistory })
        assert.equal(history.status, 200, '0.1.3 did not write the expected history record')
        assert.deepEqual(history.bytes, v1.headBytes, 'the v1 history record differs from the observed v1 head')
        assert.equal(v1.head.parent, firstV1.head.revision, 'old library must contain two committed revisions')
        const legacyFiles = [v1.paths.head, legacySeal, legacyHistory,
          `${v1.paths.revisions}${firstV1.head.revision}.seal`, `${v1.paths.base}/snapshots/history/${sha256(firstV1.headBytes)}.json`]
        for (const id of ids) {
          assert.match(id, /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/u, 'unsafe fixture peer ID')
          const peerPath = `${v1.paths.peers}${id}.json`
          assert.equal((await session.request({ method: 'GET', path: peerPath })).status, 200, 'legacy pairing record missing')
          legacyFiles.push(peerPath)
        }
        await session.install(a, session.artifact)
        await session.stop(b)
        const priorLocal = skill('p25-never-upload')
        writeFixture(a, agentRule, '# Modified before upgrading\n')
        writeFixture(a, priorLocal, '# Pre-upgrade local only\n')
        await connect(session, a)
        await adopt(session, a)
        assertUnchanged(beforeMigration, await session.remote(), 'initial legacy import')
        assertLegacyUnchanged(v1, await session.remoteLegacy(), '0.1.4 initial adoption of 0.1.3')
        checkFixture(a, agentRule, oldRule)
        checkFixture(a, priorLocal, null)
        assert.equal(readBaseline(a).applied, v1.head.revision)
        await sync(session, a)
        const v2 = await session.remote()
        await checkUserFiles()
        const existingMembers = beforeMigration.members.filter(name => name !== 'dshsync/' || v2.members.includes(name))
        const converted = readArchive(v2, session.passphrase, { categories: ['instruction', 'plugin', 'skill'], existingMembers })
        assertPublications(beforeMigration, v2, 1, 'first migrated backup')
        assert.equal(converted.publication.parentRevision, null, 'the first fixed-file publication has a parent')
        checkArchive(converted, agentRule, oldRule)
        checkArchive(converted, priorLocal, null)
        assertBaseline(a, v2.revision)
        const cleanupStatus = (await session.rpc(a).status()).sync?.code ?? null
        for (const path of legacyFiles) {
          assert.equal((await session.request({ method: 'GET', path })).status, 404, `migration left ${path} (${cleanupStatus})`)
        }
        for (const revision of [firstV1, v1]) {
          const retained = join(a.home, 'state', 'dshsync', 'legacy-archives', `${revision.head.revision}.seal`)
          assert.deepEqual(readFileSync(retained), revision.revisionBytes, 'a retired v1 backup was not retained locally byte for byte')
        }
        const rpc = session.rpc(c)
        await rpc.forgetConnection()
        await rpc.forgetPassphrase()
        await rpc.updateSettings({ follow: false, autoIntervalMinutes: 0, categories: { ...fileScope, skills: false } })
        const offline = await rpc.status()
        assert.equal(offline.secrets?.webdav?.configured, false, 'offline file test has a configured WebDAV connection')
        assert.equal((await rpc.call('backupStatus')).directoryConfigured, false, 'offline file test has a configured local backup directory')
        writeFixture(c, agentRule, offlineRule)
        const baseline = readBaseline(c)
        const wrong = await rpc.call('backupImportPreview', { path: downloaded, passphrase: `${session.passphrase}-wrong` })
        assert.equal(wrong.code, 'WRONG_PASSPHRASE')
        checkFixture(c, agentRule, offlineRule)
        const approved = await rpc.call('backupImportPreview', { path: downloaded, passphrase: session.passphrase })
        assert.equal(approved.ok, true)
        writeFileSync(downloaded, v2.bytes)
        const swapped = await rpc.call('backupImportApply', { confirmationTag: approved.confirmationTag })
        assert.equal(swapped.code, 'import-file-changed')
        checkFixture(c, agentRule, offlineRule)
        writeFileSync(downloaded, v1.revisionBytes)
        const modernDownload = join(session.directory, 'dshsync.seal')
        writeFileSync(modernDownload, v2.bytes, { mode: 0o600 })
        for (const path of [downloaded, modernDownload, join(backupDirectory, oldBackup)]) {
          const preview = await rpc.call('backupImportPreview', { path, passphrase: session.passphrase })
          assert.equal(preview.ok, true, `offline file preview ${preview.code}`)
          const result = await settle(session, c, await session.rpc(c).call('backupImportApply', { confirmationTag: preview.confirmationTag }), ['applied'])
          checkFixture(c, agentRule, oldRule)
          const undoTag = result.undoTag ?? (await session.rpc(c).call('backupStatus')).import?.undoTag
          assert.equal(typeof undoTag, 'string')
          await settle(session, c, await session.rpc(c).call('backupImportUndo', { undoTag }), ['undone'])
          checkFixture(c, agentRule, offlineRule)
        }
        assert.deepEqual(readBaseline(c), baseline, 'offline restore advanced online state')
        assertUnchanged(v2, await session.remote(), 'offline restore')
        await checkUserFiles()
        return evidence(`Installed dshsync@${legacy.version} (SHA-256 ${legacy.packageSha256}) created real v1 .seal and .dshbackup fixtures`,
          `A first adopted v1 ${v1.head.revision} and then wrote dshsync.seal once (SHA-256 ${v2.revision}). The pre-existing root and nested user files retained their original bytes`,
          session.mode === 'strong' ? 'GET returned 404 for the v1 head, seal and history. The locally retired seal matched the original bytes' : 'The weak-validator server retained the legacy head, seal and history byte for byte and reported safe retention',
          'C restored and undid the standalone dshsync.seal, the v1 .seal and the legacy .dshbackup without a DAV connection or backup folder. Wrong key and replaced file left local bytes and baseline intact')
      } finally {
        await session.install(a, session.artifact)
        await session.install(b, session.artifact)
      }
    },
  },
]
