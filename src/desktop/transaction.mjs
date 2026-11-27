// Desktop profile transactions: preflight, exact staged install, anchored
// writes, load verification, rollback, durable recovery and local undo.
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { PINNED_RELEASE, TRANSACTION_SCHEMA } from './constants.mjs'
import { applyPortableWrites, planPortableWrites, portableWriteUnchanged, restorePortableWrites } from './files.mjs'
import { clearStaleDesktopLock, inspectTarget, withProfileLock } from './locks.mjs'
import { applyManifestText, parseManifest, undoManifestText } from './manifest.mjs'
import { verifyPackageAction } from './provenance.mjs'
import { stageInstall } from './stage.mjs'
import { verifyReleaseToolchain } from './toolchain.mjs'
import { buildExpectedProof, proofFromInventory, verifyInventoryProof } from './verify.mjs'
import {
  applyBuildApprovals, applyConfigRow, readRowText, removeBuildApprovals, restoreConfigRow,
  mergeLiveConfig, normalizeOrder, validatePortableConfig,
} from './yaml.mjs'
import {
  deleteJournal, readJournal, readRecord, removeRecord, transactionDirectory, writeJournal, writeRecord,
} from './journal.mjs'
import { PROFILE_FILES, cloneJson, isPlainObject, newTransactionId, optionalLstat, optionalText, writeFileAtomic } from './util.mjs'

const DEFAULT_MANAGED_LOCK_WAIT_MS = 120_000

function nowStamp(clock) {
  return clock().toISOString()
}

function refusal(code, message, extra = {}) {
  return { code, message, ...extra }
}

function filesDigest(files) {
  const hash = createHash('sha256')
  hash.update('dshsync-desktop-profile@1')
  for (const name of PROFILE_FILES) {
    const text = files[name]
    hash.update(name)
    hash.update('\u0000')
    if (text === undefined) hash.update('absent')
    else {
      const buffer = Buffer.from(text, 'utf8')
      hash.update(String(buffer.length))
      hash.update('\u0000')
      hash.update(buffer)
    }
    hash.update('\u0000')
  }
  return `sha256:${hash.digest('hex')}`
}

async function readStateFiles(profileDir) {
  const files = {}
  const modes = {}
  for (const name of PROFILE_FILES) {
    files[name] = await optionalText(join(profileDir, name))
    const info = await optionalLstat(join(profileDir, name))
    if (info !== undefined && info.isFile()) modes[name] = info.mode & 0o777
  }
  return { files, digest: filesDigest(files), modes }
}

function normalizeRequest(input) {
  if (!isPlainObject(input)) return { ok: false, message: 'the transaction request must be an object' }
  const request = { ...input }
  if (typeof request.planRevision !== 'string' || request.planRevision.length === 0) {
    return { ok: false, message: 'planRevision is required' }
  }
  if (request.expectedLocalDigest !== undefined && request.localDigest === undefined) {
    request.localDigest = request.expectedLocalDigest
  }
  if (!isPlainObject(request.packages) || !Array.isArray(request.packages.actions)) {
    return { ok: false, message: 'packages.actions must be an array' }
  }
  if (request.rows === undefined && Array.isArray(request.configs)) {
    request.rows = {
      rows: request.configs.map((entry) => ({ id: entry.id ?? entry.name, name: entry.name, config: entry.config ?? {} })),
      changes: request.configs.map((entry) => ({
        id: entry.id ?? entry.name, changed: entry.changed !== false, patch: entry.patch ?? 'update',
      })),
      blocked: false,
    }
  }
  if (!isPlainObject(request.rows) || !Array.isArray(request.rows.rows) || !Array.isArray(request.rows.changes)) {
    return { ok: false, message: 'rows must carry the projected rows and changes' }
  }
  request.order = normalizeOrder(request.order)
  if (!isPlainObject(request.approvals)) request.approvals = { builds: [] }
  if (!Array.isArray(request.approvals.builds)) return { ok: false, message: 'approvals.builds must be an array' }
  for (const key of request.approvals.builds) {
    if (typeof key !== 'string' || key.length === 0) return { ok: false, message: 'each build approval must be a non-empty key' }
    if (/https?:\/\/[^/]*@/.test(key)) return { ok: false, message: 'a build approval must not carry credentials' }
  }
  if (request.files !== undefined && request.files !== null && !Array.isArray(request.files.writes)) {
    return { ok: false, message: 'files.writes must be an array' }
  }
  request.target = isPlainObject(request.target) ? request.target : { installed: [], localMappings: [] }
  return { ok: true, request }
}

function setLeaf(target, path, value) {
  const segments = String(path).split('.')
  if (segments.some((segment) => segment === '' || segment === '__proto__' || segment === 'prototype' || segment === 'constructor')) {
    return false
  }
  let current = target
  for (const segment of segments.slice(0, -1)) {
    if (!isPlainObject(current[segment])) current[segment] = {}
    current = current[segment]
  }
  current[segments[segments.length - 1]] = cloneJson(value)
  return true
}

/**
 * Only the fields M4 reported as changed are rewritten. When the projection
 * supplies `applied` leaf entries they win over a whole row config, so private
 * target fields the projection carried are never echoed back into the patch.
 */
function changedRows(request) {
  const rowById = new Map(request.rows.rows.map((row) => [row.id, row]))
  const changeById = new Map()
  for (const change of request.rows.changes) {
    if (change === null || typeof change !== 'object') continue
    const id = change.id ?? change.rowId
    if (typeof id === 'string') changeById.set(id, change)
  }
  const appliedByRow = new Map()
  if (Array.isArray(request.rows.applied)) {
    for (const entry of request.rows.applied) {
      if (entry === null || typeof entry !== 'object' || entry.changed === false) continue
      const id = entry.rowId ?? entry.id
      if (typeof id !== 'string' || typeof entry.field !== 'string' || entry.field === 'disabled') continue
      if (!appliedByRow.has(id)) appliedByRow.set(id, {})
      if (!setLeaf(appliedByRow.get(id), entry.field, entry.value)) return { error: `applied field ${entry.field} is not a safe path` }
    }
  }
  const changes = []
  for (const change of request.rows.changes) {
    if (change === null || typeof change !== 'object') continue
    const id = change.id ?? change.rowId
    if (typeof id !== 'string' || change.changed === false) continue
    const row = rowById.get(id)
    if (row === undefined) {
      if (change.patch !== 'create') continue
      changes.push({ id, name: change.name, config: {}, disabled: undefined, patch: change.patch })
      continue
    }
    let config = isPlainObject(row.config) ? row.config : {}
    if (appliedByRow.has(id)) config = appliedByRow.get(id)
    changes.push({
      id,
      name: row.name,
      config,
      disabled: typeof row.disabled === 'boolean' ? row.disabled : undefined,
      patch: change.patch ?? 'update',
    })
  }
  if (appliedByRow.size > 0) {
    for (const [id, config] of appliedByRow) {
      if (changes.some((change) => change.id === id)) continue
      const row = rowById.get(id)
      if (row !== undefined && Object.keys(config).length > 0) {
        changes.push({ id, name: row.name, config, disabled: typeof row.disabled === 'boolean' ? row.disabled : undefined, patch: changeById.get(id)?.patch ?? 'update' })
      }
    }
  }
  return { changes }
}

function checkRowOrder(order, request, inventory) {
  if (order.rows.length === 0) return undefined
  const names = new Map()
  for (const row of request.rows.rows) names.set(row.id, row.name)
  for (const row of inventory.rows ?? []) if (row.name !== null && row.name !== undefined) names.set(row.id, row.name)
  const sequence = order.rows.map((id) => names.get(id) ?? id)
  const seen = new Map()
  for (const [index, name] of sequence.entries()) {
    const first = seen.get(name)
    if (first === undefined) { seen.set(name, index); continue }
    for (let between = first + 1; between < index; between++) {
      if (sequence[between] !== name) {
        return refusal('order-not-expressible',
          `${name} appears in two non-adjacent row positions; a bundle list cannot express that row order`)
      }
    }
  }
  return undefined
}

async function buildPlan({ request, inventory, profileDir, transactionId, roots }) {
  const refusals = []
  const actionPlans = []
  for (const action of request.packages.actions) {
    const verified = verifyPackageAction(action, {
      inventory, target: request.target, expectedVersion: request.dshVersion,
    })
    if (verified.ok === false) refusals.push(refusal(verified.code, verified.message, { plugin: action.name }))
    else actionPlans.push(verified)
  }
  if (refusals.length > 0) return { ok: false, refusals }

  const rowProjection = changedRows(request)
  if (rowProjection.error !== undefined) return { ok: false, refusals: [refusal('invalid-config', rowProjection.error)] }
  const changes = rowProjection.changes
  for (const change of changes) {
    const validation = validatePortableConfig(change.config, `config ${change.id}`)
    if (validation.ok === false) {
      refusals.push(refusal(validation.code, validation.message, { row: change.id }))
    }
  }
  const orderError = checkRowOrder(request.order, request, inventory)
  if (orderError !== undefined) refusals.push(orderError)
  if (refusals.length > 0) return { ok: false, refusals }

  const managedNames = new Set(actionPlans.filter((plan) => plan.family !== 'built-in').map((plan) => plan.name))
  for (const name of request.order.bundles ?? []) managedNames.add(name)

  const control = await readStateFiles(profileDir)
  const manifest = applyManifestText(control.files['package.json'] ?? '', {
    installPlans: actionPlans.filter((plan) => plan.action === 'install'),
    managedNames,
    requestedOrder: request.order.bundles,
  })
  if (manifest.ok === false) return { ok: false, refusals: [refusal(manifest.code, manifest.message)] }

  let patchText = control.files['cordis.patch.yml'] ?? '[]\n'
  const rowEffects = []
  for (const change of changes) {
    const applied = applyConfigRow(patchText, { id: change.id, name: change.name }, change.config, {
      disabled: change.disabled, patch: change.patch,
    })
    if (applied.ok === false) {
      return { ok: false, refusals: [refusal(applied.code, applied.message, { row: change.id })] }
    }
    patchText = applied.text
    rowEffects.push({
      rowId: applied.rowId, name: change.name, created: applied.created === true,
      beforeRow: applied.beforeRow, afterRow: applied.afterRow,
      portableConfig: cloneJson(change.config), disabled: change.disabled,
    })
  }

  const workspace = applyBuildApprovals(control.files['pnpm-workspace.yaml'] ?? 'packages:\n  - .\n', request.approvals.builds)
  const filePlan = await planPortableWrites({
    roots,
    writes: request.files?.writes ?? [],
    blobs: request.files?.blobs,
    transactionId,
  })
  if (filePlan.ok === false) return { ok: false, refusals: [refusal(filePlan.code, filePlan.message)] }

  const expectedProof = buildExpectedProof({
    actionPlans,
    order: request.order,
    rowChanges: changes,
    expectedRelease: { version: request.dshVersion },
    managedNames,
  })

  return {
    ok: true, actionPlans, managedNames, order: request.order, changes,
    control, manifest, patch: { before: control.files['cordis.patch.yml'] ?? '[]\n', after: patchText },
    workspace, rowEffects,
    fileEffects: filePlan.effects,
    expectedProof,
    afterFiles: {
      'package.json': manifest.text,
      'pnpm-lock.yaml': control.files['pnpm-lock.yaml'],
      'pnpm-workspace.yaml': workspace.text,
      'cordis.patch.yml': patchText,
    },
  }
}

function serializeFileEffects(effects) {
  return effects.map((effect) => ({
    key: effect.key, root: effect.root, rootAbs: effect.rootAbs, abs: effect.abs, rel: effect.rel,
    mode: effect.mode, prior: effect.prior, after: effect.after,
    materialized: effect.materialized ?? [], createdParents: effect.createdParents ?? [],
    dataBase64: Buffer.from(effect.bytes).toString('base64'),
  }))
}

function hydrateFileEffects(effects) {
  return effects.map((effect) => ({ ...effect, bytes: Buffer.from(effect.dataBase64 ?? '', 'base64') }))
}

function planJournalEffects(plan) {
  return {
    dependencies: plan.manifest.effects.dependencies,
    bundles: plan.manifest.effects.bundles,
    managedBundles: plan.manifest.effects.managedBundles,
    rows: plan.rowEffects,
    builds: plan.workspace.added,
    files: serializeFileEffects(plan.fileEffects),
  }
}

async function runProfilePnpm({ runner, pnpmPath, profileDir, frozen, timeoutMs }) {
  return await runner.run({
    command: pnpmPath,
    args: frozen ? ['install', '--frozen-lockfile'] : ['install', '--config.lockfile=false'],
    cwd: profileDir,
    env: {},
    timeoutMs,
  })
}

async function repairInstall({ journal, profileDir, runner, pnpmPath, timeoutMs }) {
  const hadLockfile = journal.before.files['pnpm-lock.yaml'] !== undefined
  const run = await runProfilePnpm({ runner, pnpmPath, profileDir, frozen: hadLockfile, timeoutMs })
  if (run.exitCode === 0) return { ok: true }
  const fallback = await runProfilePnpm({ runner, pnpmPath, profileDir, frozen: false, timeoutMs })
  return fallback.exitCode === 0
    ? { ok: true, fallback: true }
    : { ok: false, message: (fallback.stderr ?? fallback.stdout ?? '').trim().split('\n').slice(-3).join(' | ') }
}

async function writeProfileFiles(profileDir, files, modes = {}) {
  for (const name of PROFILE_FILES) {
    const path = join(profileDir, name)
    if (files[name] === undefined) await rm(path, { force: true })
    else await writeFileAtomic(path, files[name], { mode: modes[name] ?? 0o600 })
  }
}

async function rollbackTo({ journal, profileDir, runner, pnpmPath, timeoutMs, readInventory, reason }) {
  await writeJournal(profileDir, { ...journal, state: 'rolling-back', rollbackReason: reason })
  try {
    await writeProfileFiles(profileDir, journal.before.files, journal.before.modes)
    await restorePortableWrites(hydrateFileEffects(journal.effects.files ?? []))
    const repair = await repairInstall({ journal, profileDir, runner, pnpmPath, timeoutMs })
    if (repair.ok === false) {
      await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackReason: reason })
      return {
        ok: false, status: 'rollback-failed', code: 'rollback-failed',
        message: `the profile files were restored but the previous package tree could not be reinstalled: ${repair.message}`,
        previousUsable: false,
      }
    }
    const inventory = await readInventory()
    const verification = verifyInventoryProof(journal.before.inventory, inventory)
    const record = { ...journal, state: 'rolled-back', rolledBackAt: new Date().toISOString(), verification }
    await writeRecord(profileDir, 'rollback', record)
    await deleteJournal(profileDir)
    return {
      ok: verification.ok, status: 'rolled-back', code: verification.ok ? undefined : 'previous-state-mismatch',
      previousUsable: verification.ok, verification,
    }
  } catch (error) {
    await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackError: String(error.message ?? error) }).catch(() => undefined)
    return { ok: false, status: 'rollback-failed', code: 'rollback-failed', message: String(error.message ?? error), previousUsable: false }
  }
}

export function createDesktopTransaction(options = {}) {
  const {
    profileDir, roots, release, stageRoot, runner, readInventory, fingerprintPackage, host,
    now = () => new Date(), newId = newTransactionId, isProcessAlive = defaultIsProcessAlive,
    timeoutMs, lockWaitMs = DEFAULT_MANAGED_LOCK_WAIT_MS, testHooks = {},
  } = options
  if (typeof profileDir !== 'string' || profileDir.length === 0) throw new TypeError('profileDir is required')
  if (!isPlainObject(roots) || typeof roots['dsh-home'] !== 'string' || typeof roots['agents-home'] !== 'string') {
    throw new TypeError('roots must map dsh-home and agents-home to absolute directories')
  }
  if (!isPlainObject(release) || !isPlainObject(release.expected)) throw new TypeError('release.expected is required')
  if (typeof runner?.run !== 'function') throw new TypeError('a command runner is required')
  if (typeof readInventory !== 'function') throw new TypeError('readInventory is required')
  if (typeof fingerprintPackage !== 'function') throw new TypeError('fingerprintPackage is required so staged bytes compare with M4')
  if (typeof stageRoot !== 'string' || stageRoot.length === 0) throw new TypeError('stageRoot is required')
  const expected = release.expected
  if (expected.version !== PINNED_RELEASE.version || expected.commit !== PINNED_RELEASE.commit) {
    throw new TypeError(`the transaction is release-pinned to ${PINNED_RELEASE.version} (${PINNED_RELEASE.commit})`)
  }
  const product = { clock: now }
  const ctx = { profileDir, roots, release, stageRoot, runner, readInventory, fingerprintPackage, host, now, newId, isProcessAlive, timeoutMs, lockWaitMs }

  async function inventoryNow() {
    return host !== undefined ? await host.inventory() : await readInventory()
  }

  async function localDigest() {
    return (await readStateFiles(profileDir)).digest
  }

  async function preflight(input) {
    const normalized = normalizeRequest(input)
    if (normalized.ok === false) {
      return { ok: false, code: 'invalid-request', refusals: [refusal('invalid-request', normalized.message)], evidence: { mode: host !== undefined ? 'live' : 'offline' } }
    }
    const request = normalized.request
    const refusals = []
    const mode = host !== undefined ? 'live' : 'offline'
    const evidence = { mode }
    let inventory
    try {
      inventory = await inventoryNow()
    } catch (error) {
      return {
        ok: false, code: 'inventory-unavailable',
        refusals: [refusal('inventory-unavailable', `the trusted Desktop inventory could not be read: ${String(error.message ?? error)}`)],
        evidence,
      }
    }
    evidence.inventory = { dshVersion: inventory.dshVersion, plugins: (inventory.plugins ?? []).length }

    if (mode === 'offline') {
      const toolchain = await verifyReleaseToolchain({ release, runner })
      if (toolchain.ok === false) {
        return { ok: false, code: toolchain.code, refusals: [refusal(toolchain.code, toolchain.message, { expected: toolchain.expected, actual: toolchain.actual })], evidence }
      }
      evidence.toolchain = toolchain.evidence
      const idle = await inspectTarget(profileDir, { isProcessAlive })
      if (idle.ok === false) {
        return { ok: false, code: idle.code, refusals: [refusal(idle.code, idle.message)], evidence }
      }
      evidence.target = { staleBootLock: idle.staleBootLock, staleRunRecord: idle.staleRunRecord }
    } else {
      const services = []
      if (isPlainObject(host.pluginManager) && typeof host.pluginManager.installBundle === 'function') services.push('pluginManager')
      if (isPlainObject(host.configEditor) && typeof host.configEditor.edit === 'function') services.push('configEditor')
      if (services.length !== 2) {
        return { ok: false, code: 'live-unsupported', refusals: [refusal('live-unsupported', 'the running Host does not expose pluginManager and configEditor')], evidence: { ...evidence, host: { services } } }
      }
      evidence.host = { dshVersion: inventory.dshVersion, services, hmr: host.hmr === true }
      const projected = changedRows(request)
      const needsRecomposition = (projected.changes ?? []).length > 0 || request.order.rows.length > 0
      if (needsRecomposition && host.hmr !== true) {
        return {
          ok: false, code: 'live-hmr-required',
          refusals: [refusal('live-hmr-required', 'this Host profile has no HMR; configuration and row enablement changes would need a restart')],
          evidence,
        }
      }
    }

    if (request.dshVersion !== expected.version) {
      return {
        ok: false, code: 'version-mismatch',
        refusals: [refusal('version-mismatch', `the plan expects DSH ${request.dshVersion}, the pinned target is ${expected.version}`)],
        evidence,
      }
    }
    if (inventory.dshVersion !== undefined && inventory.dshVersion !== expected.version) {
      return {
        ok: false, code: 'version-mismatch',
        refusals: [refusal('version-mismatch', `the target runs DSH ${inventory.dshVersion}, not the pinned ${expected.version}`)],
        evidence,
      }
    }
    if (request.packages.blocked === true || request.rows.blocked === true) {
      const blocked = request.packages.actions.find((action) => action.action === 'blocked')
      return {
        ok: false, code: 'projection-blocked',
        refusals: [refusal('projection-blocked', `the projection blocked ${blocked?.name ?? 'a requested item'}: ${String(blocked?.reason ?? 'no reason')}`)],
        evidence,
      }
    }
    if (mode === 'offline' && (await optionalText(join(profileDir, 'package.json'))) === undefined) {
      return { ok: false, code: 'profile-missing', refusals: [refusal('profile-missing', 'the Desktop profile has no package.json; open DeepSeek Harness once')], evidence }
    }
    if (typeof request.localDigest === 'string' && request.localDigest !== (await localDigest())) {
      return {
        ok: false, code: 'plan-mismatch',
        refusals: [refusal('plan-mismatch', 'the local profile changed after the preview')],
        evidence,
      }
    }
    const planned = await buildPlan({ request, inventory, profileDir, transactionId: 'preflight', roots })
    if (planned.ok === false) {
      return { ok: false, code: planned.refusals[0].code, refusals: planned.refusals, evidence }
    }
    return { ok: true, evidence, refusals: [], request, inventory, plan: planned }
  }

  async function apply(input) {
    const pre = await preflight(input)
    if (pre.ok === false) {
      return { ok: false, status: 'rejected', code: pre.code, refusals: pre.refusals, targetUntouched: true, evidence: pre.evidence }
    }
    return host !== undefined
      ? liveApply(pre.request, pre.inventory, pre.evidence)
      : offlineApply(pre.request, pre.inventory, pre.evidence)
  }

  async function offlineApply(request, inventory, evidence) {
    const transactionId = newId()
    return await withProfileLock(profileDir, { isProcessAlive, waitMs: lockWaitMs }, async () => {
      const idle = await inspectTarget(profileDir, { isProcessAlive })
      if (idle.ok === false) {
        return { ok: false, status: 'rejected', code: idle.code, refusals: [refusal(idle.code, idle.message)], targetUntouched: true }
      }
      if (idle.staleBootLock) await clearStaleDesktopLock(profileDir)
      if (idle.staleRunRecord) await rm(join(profileDir, '.plugin-manager', 'run.json'), { force: true })
      if (typeof request.localDigest === 'string' && request.localDigest !== (await localDigest())) {
        return { ok: false, status: 'rejected', code: 'plan-mismatch', refusals: [refusal('plan-mismatch', 'the local profile changed after the preview')], targetUntouched: true }
      }
      const plan = await buildPlan({ request, inventory, profileDir, transactionId, roots })
      if (plan.ok === false) {
        return { ok: false, status: 'rejected', code: plan.refusals[0].code, refusals: plan.refusals, targetUntouched: true }
      }
      const staging = await stageInstall({
        profileDir, stageRoot, pnpmPath: release.pnpmPath, runner, fingerprintPackage, timeoutMs,
        installPlans: plan.actionPlans.filter((action) => action.action === 'install'),
        manifestText: plan.manifest.text,
        requestedApprovals: request.approvals.builds,
      })
      if (staging.ok === false) {
        return {
          ok: false, status: 'failed', code: staging.code, message: staging.message,
          pendingBuilds: staging.pendingBuilds, detail: staging.detail,
          targetUntouched: true, evidence,
        }
      }
      const afterFiles = { ...plan.afterFiles }
      if (staging.ok === true && staging.lockfileText !== undefined) afterFiles['pnpm-lock.yaml'] = staging.lockfileText
      const targetState = {
        files: afterFiles,
        digest: filesDigest(afterFiles),
        inventory: plan.expectedProof,
      }
      const journal = {
        schema: TRANSACTION_SCHEMA,
        id: transactionId, direction: 'apply', state: 'applying', createdAt: nowStamp(now),
        planRevision: request.planRevision, dshVersion: request.dshVersion, mode: 'offline',
        release: { version: expected.version, hostProtocolVersion: expected.hostProtocolVersion, pnpm: expected.pnpm },
        before: { files: plan.control.files, digest: plan.control.digest, modes: plan.control.modes, inventory: proofFromInventory(inventory, plan.managedNames) },
        after: targetState,
        effects: null,
        requestSummary: { planRevision: request.planRevision, actions: request.packages.actions, order: request.order, rows: plan.rowEffects },
      }
      journal.effects = planJournalEffects(plan)
      journal.effects.rows = journal.effects.rows.map((row) => ({
        rowId: row.rowId, name: row.name, created: row.created,
        beforeRow: row.beforeRow, afterRow: row.afterRow,
      }))
      await writeJournal(profileDir, journal)

      try {
        await writeProfileFiles(profileDir, afterFiles)
        const appliedFiles = await applyPortableWrites(plan.fileEffects)
        journal.effects.files = serializeFileEffects(appliedFiles.applied)
      } catch (error) {
        const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, reason: 'write-failed' })
        return { ok: false, status: 'failed', code: 'write-failed', message: String(error.message ?? error), rollback: rolled, evidence }
      }
      if (testHooks.interruptAfter === 'files') {
        return { ok: false, status: 'failed', code: 'interrupted', targetUntouched: false, transactionId, evidence }
      }
      await writeJournal(profileDir, { ...journal, state: 'applied' })

      const install = await runProfilePnpm({ runner, pnpmPath: release.pnpmPath, profileDir, frozen: true, timeoutMs })
      if (install.exitCode !== 0) {
        const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, reason: 'install-failed' })
        return {
          ok: false, status: 'failed', code: 'install-failed',
          message: `the exact install failed: ${(install.stderr ?? install.stdout ?? '').trim().split('\n').slice(-3).join(' | ')}`,
          rollback: rolled, evidence,
        }
      }
      if (testHooks.interruptAfter === 'install') {
        await writeJournal(profileDir, { ...journal, state: 'applied' })
        return { ok: false, status: 'failed', code: 'interrupted', targetUntouched: false, transactionId, evidence }
      }
      if (typeof options.verifyNow === 'function') {
        const inventoryNowValue = await options.verifyNow()
        const verification = verifyInventoryProof(plan.expectedProof, inventoryNowValue)
        if (verification.ok === false) {
          const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, reason: 'verify-failed' })
          return { ok: false, status: 'failed', code: 'verify-failed', verification, rollback: rolled, evidence }
        }
        const committed = { ...journal, state: 'committed', committedAt: nowStamp(now), verification }
        await writeRecord(profileDir, 'committed', committed)
        await deleteJournal(profileDir)
        return { ok: true, status: 'committed', transactionId, verification, application: { application: 'applied' }, evidence }
      }
      const pending = { ...journal, state: 'restart-pending', pendingAt: nowStamp(now), reason: 'packaged-no-restart' }
      await writeJournal(profileDir, pending)
      return {
        ok: true, status: 'restart-pending', transactionId,
        application: { application: 'restart-required', restartReason: 'packaged-no-restart' },
        evidence,
      }
    })
  }

  async function liveApply(request, inventory, evidence) {
    if (typeof request.localDigest === 'string' && request.localDigest !== (await localDigest())) {
      return { ok: false, status: 'rejected', code: 'plan-mismatch', refusals: [refusal('plan-mismatch', 'the local profile changed after the preview')], targetUntouched: true }
    }
    const transactionId = newId()
    const plan = await buildPlan({ request, inventory, profileDir, transactionId, roots })
    if (plan.ok === false) {
      return { ok: false, status: 'rejected', code: plan.refusals[0].code, refusals: plan.refusals, targetUntouched: true }
    }
    const staging = await stageInstall({
      profileDir, stageRoot, pnpmPath: release.pnpmPath, runner, fingerprintPackage, timeoutMs,
      installPlans: plan.actionPlans.filter((action) => action.action === 'install'),
      manifestText: plan.manifest.text, requestedApprovals: request.approvals.builds,
    })
    if (staging.ok === false) {
      return { ok: false, status: 'failed', code: staging.code, message: staging.message, pendingBuilds: staging.pendingBuilds, targetUntouched: true, evidence }
    }
    const beforeInventory = inventory
    const journal = {
      schema: TRANSACTION_SCHEMA,
      id: transactionId, direction: 'apply', state: 'applying', createdAt: nowStamp(now),
      planRevision: request.planRevision, dshVersion: request.dshVersion, mode: 'live',
      release: { version: expected.version, hostProtocolVersion: expected.hostProtocolVersion, pnpm: expected.pnpm },
      before: { files: plan.control.files, digest: plan.control.digest, modes: plan.control.modes, inventory: proofFromInventory(beforeInventory, plan.managedNames) },
      after: { files: null, digest: null, inventory: plan.expectedProof },
      effects: null,
      requestSummary: { planRevision: request.planRevision, actions: request.packages.actions, order: request.order, rows: plan.rowEffects },
    }
    journal.effects = planJournalEffects(plan)
    journal.effects.rows = []
    await writeJournal(profileDir, journal)
    const restarted = []
    let touched = false
    try {
      for (const planAction of plan.actionPlans.filter((action) => action.action === 'install')) {
        const existing = beforeInventory.plugins?.find((plugin) => plugin.name === planAction.name)
        const beforeSpec = existing === undefined ? undefined : specOfInventoryRecord(existing, request.target)
        let result
        if (existing !== undefined && existing.version !== null && existing.version !== planAction.version) {
          result = await host.pluginManager.updateBundle(planAction.name, planAction.version, { registry: undefined })
        } else if (existing !== undefined && existing.version !== null && existing.version === planAction.version) {
          // Exact reinstall at the same version: rc.5 refuses installBundle for an
          // already-installed package, so the copy is removed first.
          const removal = await host.pluginManager.removeBundle(planAction.name)
          if (removal?.application === 'failed' || removal?.application === 'cancelled') {
            if (!touched) {
              await deleteJournal(profileDir)
              return { ok: false, status: 'failed', code: 'install-failed', message: String(removal?.error?.diagnostic ?? removal?.error?.code ?? 'the Host refused to replace the package'), targetUntouched: true, evidence }
            }
            const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'install-failed' })
            return { ok: false, status: 'failed', code: 'install-failed', rollback: rolled, evidence }
          }
          touched = true
          result = await host.pluginManager.installBundle(planAction.spec, {
            saveExact: true, expected: { name: planAction.name, version: planAction.version },
            ...(request.approvals.builds.length === 0 ? {} : { approvedBuilds: request.approvals.builds }),
          })
        } else {
          result = await host.pluginManager.installBundle(planAction.spec, {
            saveExact: true, expected: { name: planAction.name, version: planAction.version },
            ...(request.approvals.builds.length === 0 ? {} : { approvedBuilds: request.approvals.builds }),
          })
        }
        if (result?.application === 'failed' || result?.application === 'cancelled') {
          if (!touched) {
            await deleteJournal(profileDir)
            return { ok: false, status: 'failed', code: 'install-failed', message: String(result?.error?.diagnostic ?? result?.error?.code ?? 'the Host refused the install'), targetUntouched: true, evidence }
          }
          const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'install-failed' })
          return { ok: false, status: 'failed', code: 'install-failed', rollback: rolled, evidence }
        }
        touched = true
        journal.effects.dependencies.push({
          name: planAction.name,
          before: existing?.version ?? undefined,
          beforeSpec,
          after: planAction.version,
          afterSpec: planAction.spec,
        })
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        if (result?.application === 'restart-required') restarted.push({ name: planAction.name, reason: result.restartReason ?? 'host-module' })
      }
      for (const change of plan.changes) {
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === change.id)
        if (entry === undefined) {
          await writeJournal(profileDir, { ...journal, state: 'restart-pending', pendingAt: nowStamp(now), reason: 'live-row-unavailable' })
          return {
            ok: false, status: 'activation-deferred', code: 'live-row-unavailable', transactionId,
            message: `row ${change.id} is not addressable in the running Host; quit and reopen to finish`,
          }
        }
        const beforeConfig = cloneJson(entry.options.config ?? {})
        await host.configEditor.edit(entry, (current) => mergeLiveConfig(current, change.config))
        journal.effects.rows.push({
          rowId: change.id, name: change.name, created: false,
          liveBeforeConfig: beforeConfig, portableConfig: cloneJson(change.config),
        })
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        touched = true
      }
      for (const change of plan.changes) {
        if (typeof change.disabled !== 'boolean') continue
        const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.patchId === change.id
          || candidate.entryId === change.id)
        if (plugin !== undefined && plugin.enabled !== !change.disabled) {
          await host.pluginManager.setPluginEnabled(plugin.entryId, !change.disabled)
          touched = true
        }
      }
      if (request.order.rows.length > 0) {
        for (const rowId of request.order.rows) {
          const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.patchId === rowId)
          if (plugin !== undefined && plugin.enabled === false) {
            await host.pluginManager.setPluginEnabled(plugin.entryId, true)
            touched = true
          }
        }
      }
      if (plan.fileEffects.length > 0) {
        const appliedFiles = await applyPortableWrites(plan.fileEffects)
        journal.effects.files = serializeFileEffects(appliedFiles.applied)
        touched = true
      }
    } catch (error) {
      const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'live-write-failed' })
      return { ok: false, status: 'failed', code: 'live-write-failed', message: String(error.message ?? error), rollback: rolled, evidence }
    }
    const actualInventory = await host.inventory()
    const afterControl = await readStateFiles(profileDir)
    journal.after = { files: afterControl.files, digest: afterControl.digest, inventory: plan.expectedProof }
    const verification = verifyInventoryProof(plan.expectedProof, actualInventory)
    if (verification.ok === false) {
      const orderOnly = verification.mismatches.every((mismatch) => mismatch.code === 'order-mismatch' && mismatch.scope === 'bundles')
      if (orderOnly) {
        const reordered = await tryLiveBundleOrder({ request, expectedOrder: plan.order.bundles })
        if (reordered.ok === true) {
          const afterReorderInventory = await host.inventory()
          const reorderedVerification = verifyInventoryProof(plan.expectedProof, afterReorderInventory)
          if (reorderedVerification.ok) {
            const committed = { ...journal, state: 'committed', committedAt: nowStamp(now), verification: reorderedVerification, after: { ...(journal.after ?? {}), inventory: plan.expectedProof } }
            await writeRecord(profileDir, 'committed', committed)
            await deleteJournal(profileDir)
            return { ok: true, status: 'committed', transactionId, verification: reorderedVerification, application: { application: 'applied' }, evidence }
          }
        }
        await writeJournal(profileDir, {
          ...journal, state: 'restart-pending', pendingAt: nowStamp(now), reason: 'bundle-order-requires-restart', verification,
        })
        return {
          ok: false, status: 'activation-deferred', code: 'bundle-order-requires-restart', transactionId, verification,
          message: 'the installed packages are exact, but bundle-layer order needs a quit and relaunch or an explicit managed reorder',
        }
      }
      const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'verify-failed' })
      return { ok: false, status: 'failed', code: 'verify-failed', verification, rollback: rolled, evidence }
    }
    await writeJournal(profileDir, { ...journal, state: 'applied', verification })
    if (restarted.length > 0) {
      const pending = {
        ...journal, state: 'restart-pending', pendingAt: nowStamp(now), verification,
        reason: restarted[0].reason,
      }
      await writeJournal(profileDir, pending)
      return {
        ok: true, status: 'restart-pending', transactionId, verification,
        application: { application: 'restart-required', restartReason: restarted[0].reason }, evidence,
      }
    }
    const committed = { ...journal, state: 'committed', committedAt: nowStamp(now), verification }
    await writeRecord(profileDir, 'committed', committed)
    await deleteJournal(profileDir)
    return { ok: true, status: 'committed', transactionId, verification, application: { application: 'applied' }, evidence }
  }

  async function liveRollback({ journal, plan, beforeInventory, evidence, reason }) {
    const rollbackJournal = { ...journal, state: 'rolling-back', rollbackReason: reason }
    await writeJournal(profileDir, rollbackJournal)
    try {
      for (const effect of [...(journal.effects.dependencies ?? [])].reverse()) {
        if (effect.before === undefined) {
          await host.pluginManager.removeBundle(effect.name)
          continue
        }
        if (effect.beforeSpec === undefined) continue
        await host.pluginManager.removeBundle(effect.name).catch(() => undefined)
        const restored = await host.pluginManager.installBundle(effect.beforeSpec, { saveExact: true })
        if (restored?.application === 'failed' || restored?.application === 'cancelled') {
          throw new Error(`the previous ${effect.name} could not be reinstalled`)
        }
      }
      for (const row of [...(journal.effects.rows ?? [])].reverse()) {
        if (row.liveBeforeConfig === undefined) continue
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === row.rowId)
        if (entry === undefined) continue
        await host.configEditor.edit(entry, () => cloneJson(row.liveBeforeConfig))
      }
      for (const change of [...(plan.changes ?? [])].reverse()) {
        if (typeof change.disabled !== 'boolean') continue
        const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.patchId === change.id)
        if (plugin !== undefined) await host.pluginManager.setPluginEnabled(plugin.entryId, change.disabled)
      }
      if ((journal.effects.files ?? []).length > 0) await restorePortableWrites(hydrateFileEffects(journal.effects.files))
      const inventory = await host.inventory()
      const verification = verifyInventoryProof(journal.before.inventory, inventory)
      const record = { ...journal, state: 'rolled-back', rolledBackAt: nowStamp(now), verification }
      await writeRecord(profileDir, 'rollback', record)
      await deleteJournal(profileDir)
      return { ok: verification.ok, status: 'rolled-back', previousUsable: verification.ok, verification }
    } catch (error) {
      const message = String(error.message ?? error)
      await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackError: message }).catch(() => undefined)
      return { ok: false, status: 'rollback-failed', code: 'rollback-failed', message, previousUsable: false }
    }
  }

  async function recover() {
    const { journal, invalid } = await readJournal(profileDir)
    if (invalid) {
      return { ok: false, status: 'invalid-journal', code: 'recovery-invalid-journal', message: 'the durable transaction journal is unreadable; no profile write was attempted' }
    }
    if (journal === null) return { ok: true, status: 'nothing' }
    if (journal.state === 'rollback-failed') {
      return { ok: false, status: 'needs-attention', code: 'rollback-failed', transaction: { state: journal.state } }
    }
    let inventory
    try { inventory = await inventoryNow() } catch (error) {
      return { ok: false, status: 'unknown', code: 'inventory-unavailable', message: String(error.message ?? error), transaction: { state: journal.state } }
    }
    const targetInventory = verifyInventoryProof(journal.after.inventory, inventory)
    const targetFiles = journal.after.files !== null && journal.after.files !== undefined
      ? filesDigest(journal.after.files) === (await localDigest())
      : true
    if (journal.state !== 'applying' && targetInventory.ok && targetFiles) {
      if (journal.direction === 'apply') {
        const committed = { ...journal, state: 'committed', committedAt: nowStamp(now), verification: targetInventory }
        await writeRecord(profileDir, 'committed', committed)
        await deleteJournal(profileDir)
        return { ok: true, status: 'committed', verification: targetInventory }
      }
      const undone = { ...journal, state: 'committed', committedAt: nowStamp(now), verification: targetInventory }
      await writeRecord(profileDir, 'undo', undone)
      await deleteJournal(profileDir)
      await removeRecord(profileDir, 'committed')
      return { ok: true, status: 'committed', verification: targetInventory }
    }
    // The target did not become usable: return to the state before this transaction.
    if (journal.mode === 'offline' && host !== undefined) {
      return {
        ok: false, status: 'needs-attention', code: 'target-busy',
        message: 'this offline transaction needs the Desktop quit before it can roll back; the durable journal was kept',
        verification: { ...targetInventory, previousUsable: false },
        transaction: { state: journal.state },
      }
    }
    if (journal.mode === 'live' && host !== undefined) {
      const rolled = await liveRollback({ journal, plan: { changes: journal.requestSummary?.rows ?? [] }, beforeInventory: inventory, evidence: { mode: 'live' }, reason: 'recovery-mismatch' })
      return { ok: rolled.ok, status: 'rolled-back', verification: { ...targetInventory, previousUsable: rolled.previousUsable }, rollback: rolled }
    }
    const rolled = await rollbackTo({
      journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, reason: 'recovery-mismatch',
    })
    const incompleteTransaction = journal.state === 'applying'
    return {
      ok: rolled.previousUsable === true && incompleteTransaction,
      status: 'rolled-back',
      verification: incompleteTransaction
        ? { ...(rolled.verification ?? {}), targetVerification: targetInventory, previousUsable: rolled.previousUsable }
        : { ...targetInventory, previousUsable: rolled.previousUsable },
      rollback: rolled,
    }
  }

  async function undo() {
    const record = await readRecord(profileDir, 'committed')
    if (record === null) return { ok: false, status: 'blocked', code: 'nothing-to-undo', message: 'no committed transaction is available to undo' }
    const blocked = await affectedStateChanged(record)
    if (blocked !== undefined) return { ok: false, status: 'blocked', code: 'newer-local-edits', message: blocked }
    if (host !== undefined) return await liveUndo(record)
    const transactionId = newId()
    return await withProfileLock(profileDir, { isProcessAlive, waitMs: lockWaitMs }, async () => {
      const idle = await inspectTarget(profileDir, { isProcessAlive })
      if (idle.ok === false) return { ok: false, status: 'blocked', code: idle.code, message: idle.message, targetUntouched: true }
      const recheck = await affectedStateChanged(record)
      if (recheck !== undefined) return { ok: false, status: 'blocked', code: 'newer-local-edits', message: recheck, targetUntouched: true }
      const current = await readStateFiles(profileDir)
      const inventory = await inventoryNow()
      if (record.after.inventory.dshVersion !== null && inventory.dshVersion !== record.after.inventory.dshVersion) {
        return { ok: false, status: 'blocked', code: 'version-mismatch', message: `the target runs ${String(inventory.dshVersion)}` }
      }
      const manifestUndo = undoManifestText(current.files['package.json'] ?? '', record.effects)
      if (manifestUndo.ok === false) return { ok: false, status: 'blocked', code: manifestUndo.code, message: manifestUndo.message }
      let patchText = current.files['cordis.patch.yml'] ?? '[]\n'
      for (const row of [...record.effects.rows].reverse()) {
        const restored = restoreConfigRow(patchText, row)
        if (restored.ok === false) return { ok: false, status: 'blocked', code: restored.code, message: restored.message }
        patchText = restored.text
      }
      const workspace = removeBuildApprovals(current.files['pnpm-workspace.yaml'] ?? '', record.effects.builds ?? [])
      const targetFiles = {
        'package.json': manifestUndo.text,
        'pnpm-lock.yaml': current.files['pnpm-lock.yaml'],
        'pnpm-workspace.yaml': workspace.text,
        'cordis.patch.yml': patchText,
      }
      const lockfileChanged = record.effects.dependencies.length > 0
      const manifestWasUnchanged = current.files['package.json'] === record.after.files['package.json']
      if (lockfileChanged && manifestWasUnchanged) targetFiles['pnpm-lock.yaml'] = record.before.files['pnpm-lock.yaml']
      const targetDigest = filesDigest(targetFiles)
      const journal = {
        schema: TRANSACTION_SCHEMA,
        id: transactionId, direction: 'undo', state: 'applying', createdAt: nowStamp(now),
        planRevision: record.planRevision, dshVersion: record.dshVersion, mode: 'offline',
        release: record.release,
        before: { files: current.files, digest: current.digest, modes: current.modes, inventory: proofFromInventory(inventory, new Set(record.effects.managedBundles)) },
        after: { files: targetFiles, digest: targetDigest, inventory: record.before.inventory },
        effects: { ...record.effects, undoTarget: { before: record.before, after: record.after } },
        requestSummary: { undoOf: record.id },
      }
      await writeJournal(profileDir, journal)
      try {
        await writeProfileFiles(profileDir, targetFiles, record.before.modes)
        await restorePortableWrites(hydrateFileEffects(record.effects.files ?? []))
      } catch (error) {
        await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, reason: 'undo-write-failed' })
        return { ok: false, status: 'blocked', code: 'undo-write-failed', message: String(error.message ?? error) }
      }
      const install = await runProfilePnpm({
        runner, pnpmPath: release.pnpmPath, profileDir, frozen: manifestWasUnchanged, timeoutMs,
      })
      if (install.exitCode !== 0) {
        const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, reason: 'undo-install-failed' })
        return { ok: false, status: 'blocked', code: 'undo-install-failed', rollback: rolled }
      }
      if (typeof options.verifyNow === 'function') {
        const inventoryNowValue = await options.verifyNow()
        const verification = verifyInventoryProof(record.before.inventory, inventoryNowValue)
        if (verification.ok === false) {
          const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, reason: 'undo-verify-failed' })
          return { ok: false, status: 'blocked', code: 'undo-verify-failed', verification, rollback: rolled }
        }
        await writeRecord(profileDir, 'undo', { ...journal, state: 'committed', committedAt: nowStamp(now), verification })
        await deleteJournal(profileDir)
        await removeRecord(profileDir, 'committed')
        return { ok: true, status: 'undo-committed', verification }
      }
      await writeJournal(profileDir, { ...journal, state: 'restart-pending', pendingAt: nowStamp(now), reason: 'packaged-no-restart' })
      return { ok: true, status: 'undo-pending', application: { application: 'restart-required', restartReason: 'packaged-no-restart' } }
    })
  }

  async function liveUndo(record) {
    try {
      for (const effect of [...record.effects.dependencies].reverse()) {
        const before = record.before.inventory.plugins.find((plugin) => plugin.name === effect.name)
        if (effect.before === undefined) await host.pluginManager.removeBundle(effect.name)
        else if (before !== undefined && before.version !== null && before.version !== undefined) {
          await host.pluginManager.updateBundle(effect.name, before.version)
        }
      }
      for (const row of [...record.effects.rows].reverse()) {
        if (row.liveBeforeConfig === undefined) continue
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === row.rowId)
        if (entry !== undefined) await host.configEditor.edit(entry, () => cloneJson(row.liveBeforeConfig))
      }
      await restorePortableWrites(hydrateFileEffects(record.effects.files ?? []))
      const inventory = await host.inventory()
      const verification = verifyInventoryProof(record.before.inventory, inventory)
      if (verification.ok === false) {
        return { ok: false, status: 'blocked', code: 'verify-failed', verification }
      }
      await writeRecord(profileDir, 'undo', { ...record, state: 'committed', committedAt: nowStamp(now), verification })
      await removeRecord(profileDir, 'committed')
      return { ok: true, status: 'undo-committed', verification }
    } catch (error) {
      return { ok: false, status: 'blocked', code: 'undo-failed', message: String(error.message ?? error) }
    }
  }

  async function affectedStateChanged(record) {
    const manifestText = await optionalText(join(profileDir, 'package.json'))
    if (manifestText === undefined) return 'the profile manifest disappeared'
    let manifest
    try { manifest = parseManifest(manifestText) } catch { return 'the profile manifest is unreadable' }
    if (manifest.ok === false) return manifest.message
    for (const effect of record.effects.dependencies) {
      const current = manifest.manifest.dependencies[effect.name]
      const expected = effect.after
      if ((current ?? undefined) !== (expected ?? undefined)) return `${effect.name} changed after the transaction`
    }
    const currentBundles = Array.isArray(manifest.manifest.dsh?.profile?.bundles) ? manifest.manifest.dsh.profile.bundles : []
    const expectedBundles = record.effects.bundles.after
    const managed = new Set(record.effects.managedBundles)
    const currentManaged = currentBundles.filter((name) => managed.has(name))
    const expectedManaged = expectedBundles.filter((name) => managed.has(name))
    if (JSON.stringify(currentManaged) !== JSON.stringify(expectedManaged)) return 'the managed bundle order changed after the transaction'
    const patchText = await optionalText(join(profileDir, 'cordis.patch.yml'))
    if (patchText === undefined) return 'the profile patch disappeared'
    for (const row of record.effects.rows) {
      if (row.created) {
        const read = readRowText(patchText, { id: row.rowId })
        if (read.ok === false || read.text !== row.afterRow) return `row ${row.rowId} changed after the transaction`
        continue
      }
      const read = readRowText(patchText, { id: row.rowId })
      if (read.ok === false || read.text !== row.afterRow) return `row ${row.rowId} changed after the transaction`
    }
    const workspaceText = await optionalText(join(profileDir, 'pnpm-workspace.yaml')) ?? ''
    for (const key of record.effects.builds ?? []) {
      const pattern = new RegExp(`^\\s{2}${escapeRegExp(key)}:\\s*true\\s*$`, 'm')
      if (!pattern.test(workspaceText)) return `build approval ${key} changed after the transaction`
    }
    for (const effect of record.effects.files ?? []) {
      if (!(await portableWriteUnchanged(hydrateFileEffects([effect])[0]))) return `${effect.rel} changed after the transaction`
    }
    return undefined
  }

  async function tryLiveBundleOrder({ request, expectedOrder }) {
    if (expectedOrder === null || expectedOrder === undefined) return { ok: false }
    if (typeof host?.pluginManager?.setBundleEnabled !== 'function') return { ok: false }
    const managed = new Set(expectedOrder)
    try {
      const current = (await host.inventory()).bundleOrder ?? []
      const currentManaged = current.filter((name) => managed.has(name))
      if (JSON.stringify(currentManaged) === JSON.stringify(expectedOrder)) return { ok: true, already: true }
      // rc.5's selectBundle only appends, so a managed reorder is expressible by
      // deselecting the managed layers, then selecting them in the planned order.
      for (const name of currentManaged) {
        const result = await host.pluginManager.setBundleEnabled(name, false)
        if (result?.application === 'failed' || result?.application === 'cancelled') return { ok: false, code: 'bundle-order-refused' }
        if (result?.application === 'restart-required') return { ok: false, code: 'bundle-order-requires-restart' }
      }
      for (const name of expectedOrder) {
        if (name === undefined) continue
        const result = await host.pluginManager.setBundleEnabled(name, true)
        if (result?.application === 'failed' || result?.application === 'cancelled') return { ok: false, code: 'bundle-order-refused' }
        if (result?.application === 'restart-required') return { ok: false, code: 'bundle-order-requires-restart' }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'bundle-order-refused', message: String(error.message ?? error) }
    }
  }

  async function status() {
    const { journal, invalid } = await readJournal(profileDir)
    const committed = await readRecord(profileDir, 'committed')
    const undoRecord = await readRecord(profileDir, 'undo')
    return {
      transaction: journal === null
        ? null
        : { state: invalid ? 'invalid-journal' : journal.state, direction: journal.direction, reason: journal.reason ?? null },
      undoAvailable: committed !== null,
      lastCommitted: committed === null ? null : { state: committed.state, transactionId: committed.id, committedAt: committed.committedAt ?? null },
      lastUndo: undoRecord === null ? null : { state: undoRecord.state, transactionId: undoRecord.id },
      transactionDirectory: transactionDirectory(profileDir),
    }
  }

  return { preflight, apply, recover, undo, status, localDigest }
}

function specOfInventoryRecord(plugin, target) {
  const source = plugin.source
  if (source?.kind === 'registry' && plugin.version !== null && plugin.version !== undefined) return `${plugin.name}@${plugin.version}`
  if (source?.kind === 'git' && typeof source.url === 'string' && typeof source.commit === 'string') return `git+${source.url}#${source.commit}`
  if (source?.kind === 'tarball' && typeof source.url === 'string') return source.url
  if (source?.kind === 'local') {
    const mapping = target?.localMappings?.find((entry) => entry.name === plugin.name)
    return mapping?.spec
  }
  return undefined
}

function defaultIsProcessAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
