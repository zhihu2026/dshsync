// Desktop profile transactions: preflight, exact staged install, anchored
// writes, load verification, rollback, durable recovery and local undo.
import { createHash, randomUUID } from 'node:crypto'
import { chmod, cp, mkdir, readFile, readlink, realpath, rm } from 'node:fs/promises'
import { join, normalize, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { PINNED_RELEASE, TRANSACTION_SCHEMA } from './constants.mjs'
import { applyPortableWrites, planPortableDeletes, planPortableWrites, portableWriteUnchanged, portableWritesApplied, portableWritesRestored, precheckPortableAfterRestoration, precheckPortableRestoration, restorePortableWrites, restorePortableWritesAfter } from './files.mjs'
import { clearStaleDesktopLock, inspectTarget, withProfileLock } from './locks.mjs'
import { applyManifestText, parseManifest, undoManifestText } from './manifest.mjs'
import { isAlias, isMap, isScalar, isSeq, parseAllDocuments, Parser } from './vendor/yaml/dist/index.js'
import { normalizeSource, verifyPackageAction } from './provenance.mjs'
import { planProfileRows } from './profile-rows.mjs'
import { stageInstall } from './stage.mjs'
import { verifyReleaseToolchain } from './toolchain.mjs'
import { buildExpectedProof, proofFromInventory, verifyInventoryProof } from './verify.mjs'
import {
  applyBuildApprovals, applyConfigRow, readRowConfigValues, readRowText, removeBuildApprovals, restoreConfigRow, unsetConfigField,
  mergeLiveConfig, normalizeOrder, validatePortableConfig, parseAllowBuildsPolicy, pendingBuildKeys,
} from './yaml.mjs'
import {
  beginJournal, deleteJournal, readJournal, readRecord, readRecordEvidence, readSyncAttempt, removeRecord, transactionDirectory, writeJournal as writeJournalRecord, writeRecord, writeSyncAttempt,
} from './journal.mjs'
import { PROFILE_FILES, cloneJson, isPlainObject, newTransactionId, optionalLstat, optionalText, sha256, writeFileAtomic } from './util.mjs'

const DEFAULT_MANAGED_LOCK_WAIT_MS = 120_000
const ORDINARY_PROOF_PROTOCOL = 'dshsync/desktop-ordinary-proof@2'
const LEGACY_ORDINARY_PROOF_PROTOCOL = 'dshsync/desktop-ordinary-proof@1'
const SYNC_SEMANTIC_FIELDS = ['approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest']
const secretFieldNames = new Set([
  'apikey', 'apikeyvalue', 'password', 'passphrase', 'token', 'accesstoken', 'refreshtoken',
  'secret', 'clientsecret', 'credentials', 'authorization', 'bearer', 'privatekey', 'cookie',
  'sessionkey', 'secretkey', 'accesskey', 'webdavpassword', 'loginpassword', 'headers',
])

function manifestDependencySpec(text, slot) {
  try {
    const parsed = parseManifest(text)
    if (parsed.ok === false) return undefined
    return isPlainObject(parsed.manifest?.dependencies) ? parsed.manifest.dependencies[slot] : undefined
  } catch { return undefined }
}

function pluginIdentity(plugin) {
  if (plugin === undefined || plugin === null || plugin.version === undefined || plugin.version === null) return undefined
  return {
    version: plugin.version,
    fingerprint: plugin.contentFingerprint,
    source: plugin.source ?? null,
  }
}

function identityMatches(actual, expected) {
  if (expected === undefined) return actual === undefined
  if (actual === undefined) return false
  if (actual.version !== expected.version) return false
  if (expected.fingerprint !== undefined && actual.fingerprint !== expected.fingerprint) return false
  if (expected.source !== undefined && actual.source !== undefined
    && JSON.stringify(actual.source) !== JSON.stringify(expected.source)) return false
  return true
}

function approvalLinePattern(key) {
  return new RegExp(`^  (?:${escapeRegExp(key)}|${escapeRegExp(JSON.stringify(key))}):\\s*(.*)$`)
}

function approvalValueFor(text, key) {
  const lines = text.split('\n')
  let inBlock = false
  const matches = []
  for (const line of lines) {
    if (/^allowBuilds:\s*$/.test(line)) { inBlock = true; continue }
    if (inBlock && line.length > 0 && !/^\s/.test(line) && !/^\s*#/.test(line)) break
    if (!inBlock) continue
    const match = approvalLinePattern(key).exec(line)
    if (match !== null) matches.push({ value: match[1].trim(), line })
  }
  if (matches.length > 1) return { present: true, value: matches[0].value, line: matches[0].line, duplicates: matches.length }
  if (matches.length === 1) return { present: true, value: matches[0].value, line: matches[0].line, duplicates: 1 }
  return { present: false, value: null, line: null, duplicates: 0 }
}

function splitApprovalLine(line) {
  const indent = /^\s+/.exec(line)?.[0] ?? '  '
  const pair = splitAllowLine(line.slice(indent.length))
  return { indent, key: pair.key, value: pair.value }
}

function splitAllowLine(line) {
  let inSingle = false
  let inDouble = false
  for (let index = 0; index < line.length; index++) {
    const character = line[index]
    if (character === "'" && !inDouble) inSingle = !inSingle
    else if (character === '"' && !inSingle && (index === 0 || line[index - 1] !== '\\')) inDouble = !inDouble
    else if (character === ':' && !inSingle && !inDouble) return { key: line.slice(0, index).trim(), value: line.slice(index + 1).trim() }
  }
  return { key: line.trim(), value: '' }
}

function yamlPolicyKeyText(raw) {
  let value = raw.trim()
  if (/^".*"$/.test(value)) { try { value = JSON.parse(value) } catch { value = value.slice(1, -1) } }
  else if (/^'.*'$/.test(value)) value = value.slice(1, -1)
  return value
}

function restoreBuildApprovalLines(current, before, keys) {
  const priorPolicy = parseAllowBuildsPolicy(before)
  const currentPolicy = parseAllowBuildsPolicy(current)
  if (currentPolicy.duplicates) return { ok: false, message: 'allowBuilds contains duplicate keys' }
  let text = current
  for (const key of keys) {
    const prior = priorPolicy.entries.find((entry) => entry.key === key)
    const currentEntry = currentPolicy.entries.find((entry) => entry.key === key)
    if (currentEntry !== undefined) {
      if (currentEntry.value !== 'true' && (prior === undefined || currentEntry.value !== prior.value)) {
        return { ok: false, message: `build approval ${key} holds a newer value (${String(currentEntry.value)})` }
      }
      const lines = text.split('\n')
      if (currentEntry.style === 'block' && currentEntry.index < lines.length) {
        const line = lines[currentEntry.index]
        const pair = splitApprovalLine(line)
        if (prior !== undefined) {
          lines[currentEntry.index] = `${pair.indent}${prior.keyToken ?? pair.key}: ${prior.valueRaw}${prior.comment === undefined || prior.comment === '' ? '' : ` ${prior.comment}`}`
        } else {
          lines.splice(currentEntry.index, 1)
        }
        text = lines.join('\n')
      } else if (currentEntry.style === 'flow') {
        const replaced = prior === undefined ? 'null' : prior.valueRaw
        text = text.replace(/(["']?allowBuilds["']?)\s*:\s*\{[^}]*\}/, (_line, prefix) => {
          const flow = _line
          const body = flow.slice(flow.indexOf('{') + 1, flow.lastIndexOf('}'))
          const items = body.length === 0 ? [] : body.split(',')
          const next = items.map((item) => {
            const match = /^\s*(.+?)\s*:\s*.*$/.exec(item)
            return match !== null && yamlPolicyKeyText(match[1]) === key ? ` ${prior?.keyToken ?? match[1]}: ${replaced}` : item
          }).filter((item) => !/:\s*null\s*$/.test(item))
          return `${prefix}: {${next.join(',')}}`
        })
      }
      continue
    }
    if (prior === undefined) continue
    const lines = text.split('\n')
    const header = lines.findIndex((line) => /^["']?allowBuilds["']?\s*:\s*(?:#.*)?$/.test(line))
    const priorLine = `${prior.indent}${prior.keyToken ?? prior.key}: ${prior.valueRaw}${prior.comment === undefined || prior.comment === '' ? '' : ` ${prior.comment}`}`
    if (header === -1) text = `${text.replace(/\n*$/, '')}\nallowBuilds:\n${priorLine}\n`
    else text = [...lines.slice(0, header + 1), priorLine, ...lines.slice(header + 1)].join('\n')
  }
  const restored = parseAllowBuildsPolicy(text)
  if (restored.duplicates) return { ok: false, message: 'the restored allowBuilds policy has duplicate keys' }
  for (const key of keys) {
    const prior = priorPolicy.entries.find((entry) => entry.key === key)
    const actual = restored.entries.find((entry) => entry.key === key)
    if ((prior === undefined) !== (actual === undefined)) return { ok: false, message: 'the prior build-approval presence could not be restored exactly' }
    if (prior !== undefined && actual.value !== prior.value) return { ok: false, message: 'the prior build-approval value could not be restored exactly' }
  }
  return { ok: true, text }
}

function rowDisabledState(text, id) {
  const read = readRowText(text, { id })
  if (read.ok === false) return undefined
  const match = /^\s{2}disabled:\s*(true|false)\s*$/m.exec(read.text)
  return match === null ? undefined : match[1] === 'true'
}

function unsetPolicyRefusal(unset, request, inventory) {
  if (!isPlainObject(unset) || typeof unset.rowId !== 'string' || typeof unset.field !== 'string') {
    return refusal('invalid-config', 'each rows.unset entry needs rowId and field')
  }
  const segments = decodeConfigFieldPath(unset.field)
  if (segments === undefined) return refusal('invalid-config', `unset field ${unset.field} is not a safe typed path`)
  const normalized = segments.map((segment) => segment.toLowerCase().replaceAll(/[_\-.]/g, ''))
  const secret = segments.find((segment) => normalized.includes(segment.toLowerCase().replaceAll(/[_\-.]/g, ''))
    && secretFieldNames.has(segment.toLowerCase().replaceAll(/[_\-.]/g, '')))
  if (secret !== undefined) return refusal('privacy-violation', `unset field ${secret} is secret/device-local`)
  const protectedIds = [
    ...(request.target?.protectedRowIds ?? []),
    ...(request.rows?.protectedRowIds ?? []),
    ...(inventory?.protectedRowIds ?? []),
  ]
  if (protectedIds.includes(unset.rowId)) return refusal('row-protected', `row ${unset.rowId} is protected/device-local and cannot be unset`)
  const rows = [
    ...(request.rows?.rows ?? []),
    ...(request.target?.rows ?? []),
    ...(inventory?.rows ?? []),
  ]
  const blocked = rows.find((row) => row.id === unset.rowId
    && (row.protected === true || row.deviceLocal === true || row.device_local === true || row.managed === false))
  if (blocked !== undefined) return refusal('row-protected', `row ${unset.rowId} is protected/device-local and cannot be unset`)
  return undefined
}

function nowStamp(clock) {
  return clock().toISOString()
}

function liveByteBackupRoot(profileDir, transactionId) {
  return join(profileDir, '.dshsync-backups', transactionId, 'live')
}

async function backupLiveSlot(profileDir, transactionId, slot) {
  const root = liveByteBackupRoot(profileDir, transactionId)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const slotPath = join(profileDir, 'node_modules', slot)
  const info = await optionalLstat(slotPath)
  if (info === undefined) throw new Error(`cannot back up missing slot ${slot}`)
  const linkText = info.isSymbolicLink() ? await readlink(slotPath) : undefined
  let payloadDir = slotPath
  let profileReal = profileDir
  try {
    payloadDir = await realpath(slotPath)
    profileReal = await realpath(profileDir)
  } catch { throw new Error(`cannot resolve installed payload of ${slot}`) }
  if (!payloadDir.startsWith(`${profileReal}/`)) {
    throw new Error(`the installed payload of ${slot} is outside this profile and cannot be preserved safely`)
  }
  const destination = join(root, slot.replaceAll('/', '_'))
  await cp(payloadDir, destination, { recursive: true, force: true, verbatimSymlinks: true })
  return { dir: destination, payloadDir, ...(linkText === undefined ? {} : { linkText }) }
}

async function restoreLiveSlotBytes(profileDir, backup, slot) {
  const slotPath = join(profileDir, 'node_modules', slot)
  if (typeof backup === 'string') {
    await rm(slotPath, { recursive: true, force: true })
    await cp(backup, slotPath, { recursive: true, force: true, verbatimSymlinks: true })
    return
  }
  const payloadDir = backup.payloadDir
  let profileReal = profileDir
  try { profileReal = await realpath(profileDir) } catch { /* profile must exist */ }
  if (!payloadDir.startsWith(`${profileReal}/`)) throw new Error(`refusing to restore payload outside the profile for ${slot}`)
  await rm(payloadDir, { recursive: true, force: true })
  await cp(backup.dir, payloadDir, { recursive: true, force: true, verbatimSymlinks: true })
  if (backup.linkText !== undefined) {
    await rm(slotPath, { recursive: true, force: true })
    const { symlink } = await import('node:fs/promises')
    await symlink(backup.linkText, slotPath)
  }
}

async function clearTransactionBackups(profileDir, transactionId) {
  if (typeof transactionId !== 'string') return
  await rm(join(profileDir, '.dshsync-backups', transactionId), { recursive: true, force: true }).catch(() => undefined)
}

function refusal(code, message, extra = {}) {
  return { code, message, ...extra }
}

async function committedCompletionEvidence(profileDir, journal, afterFiles) {
  const currentControl = await readStateFiles(profileDir)
  const filesOk = filesDigest(currentControl.files) === filesDigest(afterFiles)
  const modesOk = PROFILE_FILES.every((name) => currentControl.modes[name] === journal.after?.modes?.[name])
  const portableOk = await portableWritesApplied(hydrateFileEffects(journal.effects.files ?? []))
  return { filesOk, modesOk, portableOk, ok: filesOk && modesOk && portableOk }
}

function failedCompletionVerification(verification, code) {
  verification.ok = false
  verification.mismatches.push({ code })
  return verification
}

function ordinaryApprovedDependencySpecs(request, plan) {
  const allowed = {}
  for (const action of request.packages.actions) {
    if (action?.source?.kind !== 'git') continue
    const slot = action.slot ?? action.name
    const planned = plan.actionPlans.find((candidate) => (candidate.slot ?? candidate.name) === slot)
    allowed[slot] = [action.version, planned?.installSpec].filter((value) => typeof value === 'string')
  }
  return allowed
}

function ordinaryExpectedControlFiles(request, plan, changes) {
  const expected = { ...plan.control.files }
  expected['package.json'] = plan.afterFiles['package.json']
  if (request.approvals.builds.length > 0 && expected['pnpm-workspace.yaml'] !== undefined) {
    const approved = applyBuildApprovals(expected['pnpm-workspace.yaml'], request.approvals.builds, { allowAdd: true })
    if (approved.ok === true) expected['pnpm-workspace.yaml'] = [expected['pnpm-workspace.yaml'], approved.text]
  }
  if (plan.profileRows?.effect !== undefined) {
    expected['cordis.patch.yml'] = plan.profileRows.effect.after.text ?? undefined
  } else if ((request.rows.changes.length > 0 || (request.rows.unset ?? []).length > 0)
    && typeof expected['cordis.patch.yml'] === 'string') {
    let patchText = expected['cordis.patch.yml']
    for (const change of changes) {
      const applied = applyConfigRow(patchText, { id: change.id, name: change.name }, change.config, {
        ...(change.disabled === undefined ? {} : { disabled: change.disabled }),
        patch: change.patch ?? 'update',
      })
      if (applied.ok === true) patchText = applied.text
    }
    for (const unset of request.rows.unset ?? []) {
      const segments = decodeConfigFieldPath(unset.field)
      if (segments === undefined) continue
      const applied = unsetConfigField(patchText, { id: unset.rowId }, segments)
      if (applied.ok === true) patchText = applied.text
    }
    expected['cordis.patch.yml'] = [expected['cordis.patch.yml'], patchText]
  }
  if (plan.installPlans.length > 0 || plan.removePlans.length > 0) {
    if (typeof plan.stagedLockfileText === 'string') expected['pnpm-lock.yaml'] = plan.stagedLockfileText
  }
  return expected
}

function normalizeLockfileFileReferences(text, baseDir) {
  if (typeof baseDir !== 'string' || baseDir.length === 0) return text
  const resolveReference = (reference) => {
    try {
      const decoded = decodeURIComponent(reference)
      if (decoded.startsWith('/')) return normalize(decoded)
      return normalize(resolve(baseDir, decoded))
    } catch { return reference }
  }
  // A reference ends at the scalar it belongs to. Parentheses close a peer
  // suffix, not a path; a path may contain spaces, so whitespace does not end
  // it either.
  return text.replace(/file:[^()'"[\]{},]+/g, (match) => {
    const body = match.slice('file:'.length)
    const trimmed = body.trimEnd()
    const trailing = body.slice(trimmed.length)
    if (trimmed === '') return match
    return `file:${resolveReference(trimmed)}${trailing}`
  })
}

/**
 * Parse a pnpm lockfile into the structure the comparison needs. The vendored
 * `yaml` parser decides what a document means: a tab in the indentation, an
 * outdented sequence entry, a duplicate key or a second document makes the
 * document invalid, and an invalid document never matches.
 */
function parseLockfileTree(text, baseDir) {
  return parseLockfileEvidence(text, baseDir)?.tree
}

function lockfileCommentTokens(text) {
  if (typeof text !== 'string') return undefined
  const tokens = []
  const visit = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (typeof node !== 'object') return
    if (node.type === 'comment') {
      tokens.push({ offset: node.offset, source: String(node.source ?? '') })
      return
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'type' || key === 'source' || key === 'offset') continue
      visit(child)
    }
  }
  try {
    for (const document of new Parser().parse(text)) visit(document)
  } catch { return undefined }
  return tokens.sort((left, right) => left.offset - right.offset)
}

/**
 * Build the typed lockfile tree directly from the parsed YAML nodes. No
 * object conversion happens, so nothing can merge or drop a key: every
 * mapping key is kept exactly as the parser read it. Only the shapes genuine
 * pnpm output uses are supported; aliases, explicit tags, merge keys,
 * non-string keys and schema directives are refused.
 */
function lockfileTreeFromYaml(node, baseDir, stack = new Set()) {
  if (node === null || node === undefined) return undefined
  // An explicit tag changes the meaning of a node, including collections that
  // inherit from a map. Genuine pnpm output carries no tags, so any tagged
  // node is refused before its shape is classified.
  if (node.tag !== undefined && node.tag !== null) return undefined
  if (isAlias(node)) return undefined
  if (isScalar(node)) {
    const value = node.value
    if (value === null) return { kind: 'scalar', type: 'null', value: null }
    if (typeof value === 'string') return { kind: 'scalar', type: 'string', value: normalizeLockfileFileReferences(value, baseDir) }
    if (typeof value === 'number') return { kind: 'scalar', type: 'number', value }
    if (typeof value === 'boolean') return { kind: 'scalar', type: 'boolean', value }
    return undefined
  }
  if (isSeq(node)) {
    if (stack.has(node)) return undefined
    stack.add(node)
    const items = []
    for (const item of node.items) {
      const child = lockfileTreeFromYaml(item, baseDir, stack)
      if (child === undefined) { stack.delete(node); return undefined }
      items.push(child)
    }
    stack.delete(node)
    return { kind: 'seq', items }
  }
  if (isMap(node)) {
    if (stack.has(node)) return undefined
    stack.add(node)
    const children = new Map()
    for (const pair of node.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') { stack.delete(node); return undefined }
      if (pair.key.tag !== undefined && pair.key.tag !== null) { stack.delete(node); return undefined }
      if (pair.key.value === '<<') { stack.delete(node); return undefined }
      const key = normalizeLockfileFileReferences(pair.key.value, baseDir)
      if (children.has(key)) { stack.delete(node); return undefined }
      const child = lockfileTreeFromYaml(pair.value, baseDir, stack)
      if (child === undefined) { stack.delete(node); return undefined }
      children.set(key, child)
    }
    stack.delete(node)
    return { kind: 'map', children }
  }
  return undefined
}

function parsePlainYamlDocument(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  try {
    const [document, ...rest] = parseAllDocuments(text, { strict: true, uniqueKeys: true, keepSourceTokens: true })
    if (document === undefined || rest.length > 0 || document.errors.length > 0 || document.warnings.length > 0
      || document.directives?.yaml?.explicit === true) return undefined
    return document
  } catch { return undefined }
}

function parseLockfileEvidence(text, baseDir) {
  const document = parsePlainYamlDocument(text)
  if (document === undefined) return undefined
  let tree
  try { tree = lockfileTreeFromYaml(document.contents, baseDir) } catch { return undefined }
  const comments = lockfileCommentTokens(text)
  if (tree === undefined || comments === undefined) return undefined
  return { tree, comments }
}

/**
 * Remove YAML comments using the parser's own token offsets. The canonical
 * base given to pnpm must keep the approved structure byte-for-byte; only the
 * comment tokens the parser identified are cut out.
 */
function stripLockfileComments(text) {
  const tokens = lockfileCommentTokens(text)
  if (tokens === undefined || tokens.length === 0) return text
  let stripped = text
  for (const token of [...tokens].sort((left, right) => right.offset - left.offset)) {
    stripped = `${stripped.slice(0, token.offset)}${stripped.slice(token.offset + token.source.length)}`
  }
  return stripped
}


function lockfileTreesMatch(left, right) {
  if (left.kind !== right.kind) return false
  if (left.kind === 'scalar') return left.type === right.type && left.value === right.value
  if (left.kind === 'seq') {
    if (left.items.length !== right.items.length) return false
    const items = [...left.items].sort((a, b) => lockfileNodeKey(a).localeCompare(lockfileNodeKey(b)))
    const others = [...right.items].sort((a, b) => lockfileNodeKey(a).localeCompare(lockfileNodeKey(b)))
    return items.every((item, index) => lockfileTreesMatch(item, others[index]))
  }
  if (left.children.size !== right.children.size) return false
  for (const [key, node] of left.children) {
    const other = right.children.get(key)
    if (other === undefined) return false
    if (!lockfileTreesMatch(node, other)) return false
  }
  return true
}

function lockfileNodeKey(node) {
  if (node.kind === 'scalar') return `${node.type}:${String(node.value)}`
  if (node.kind === 'seq') return `seq(${node.items.map(lockfileNodeKey).join(',')})`
  return `map(${[...node.children.keys()].sort().join(',')})`
}

function lockfileEvidenceMatches(actualText, expectedText, { actualBaseDir, expectedBaseDir } = {}) {
  if (typeof actualText !== 'string' || typeof expectedText !== 'string') return false
  const actual = parseLockfileEvidence(actualText, actualBaseDir)
  const expected = parseLockfileEvidence(expectedText, expectedBaseDir)
  if (actual === undefined || expected === undefined) return false
  // Any comment makes structural tolerance unsafe. Exact bytes are checked by
  // the caller first; canonical comment-free pnpm output is compared here.
  if (actual.comments.length > 0 || expected.comments.length > 0) return false
  return lockfileTreesMatch(actual.tree, expected.tree)
}

/**
 * Compare the live lockfile with the approved expected lockfile. Without an
 * approved dependency transition the lockfile bytes must be identical; with
 * one, the two documents are compared by their full YAML path so pnpm's own
 * ordering cannot hide an independent association change. A lockfile that is
 * not a well-formed document never matches.
 */
export function desktopLockfileMatches(actualText, expectedText, { actualBaseDir, expectedBaseDir, dependencyTransitionApproved = false } = {}) {
  if (typeof actualText !== 'string' || typeof expectedText !== 'string') return false
  if (!dependencyTransitionApproved) return actualText === expectedText
  const actual = parseLockfileEvidence(actualText, actualBaseDir)
  const expected = parseLockfileEvidence(expectedText, expectedBaseDir)
  if (actual === undefined || expected === undefined) return false
  if (actualText === expectedText) return true
  if (actual.comments.length > 0 || expected.comments.length > 0) return false
  return lockfileTreesMatch(actual.tree, expected.tree)
}

function readPlainProfilePatch(text) {
  const document = parsePlainYamlDocument(text)
  if (document === undefined || !isSeq(document.contents) || lockfileTreeFromYaml(document.contents) === undefined) return undefined
  const comments = lockfileCommentTokens(text)
  if (comments === undefined) return undefined
  return { rows: document.toJS({ maxAliasCount: 0 }), comments: comments.map(({ source }) => source) }
}

function hostPatchMatches(actualText, beforeText, changes, unsets) {
  try {
    const actual = readPlainProfilePatch(actualText)
    const expected = readPlainProfilePatch(beforeText)
    if (actual === undefined || expected === undefined) return false
    for (const change of changes) {
      const matches = expected.rows.filter((row) => isPlainObject(row) && row.id === change.id)
      if (matches.length > 1) return false
      const [existing] = matches
      if (existing?.name !== undefined && existing.name !== change.name) return false
      const row = existing ?? { id: change.id, ...(change.patch === 'create' ? { name: change.name } : {}) }
      if (existing === undefined) expected.rows.push(row)
      if (Object.keys(change.config ?? {}).length > 0) {
        const config = Object.hasOwn(row, 'config') ? row.config : {}
        if (!isPlainObject(config)) return false
        const checked = leavesForChangeChecked(change.config, config)
        if (checked.ok === false) return false
        row.config = transformRowLeaves(config, checked.leaves, { from: 'before', to: 'after' })
      }
      if (change.disabled !== undefined) {
        if (Object.hasOwn(row, 'disabled') && typeof row.disabled !== 'boolean') return false
        row.disabled = change.disabled
      }
    }
    for (const unset of unsets) {
      const rows = expected.rows.filter((row) => isPlainObject(row) && row.id === unset.rowId)
      const segments = decodeConfigFieldPath(unset.field)
      if (rows.length > 1 || segments === undefined) return false
      if (isPlainObject(rows[0]?.config)) deleteAtPath(rows[0].config, segments)
    }
    return isDeepStrictEqual(actual, expected)
  } catch { return false }
}

function ordinaryControlMatches(actualFiles, request, plan, profileDir, enablement) {
  const toggled = new Map(enablement.map((entry) => [entry.patchId, !entry.after]))
  const changes = plan.changes.map((change) => ({ ...change, disabled: toggled.get(change.id) }))
  for (const [id, disabled] of toggled) {
    if (!changes.some((change) => change.id === id)) changes.push({ id, disabled, patch: 'update' })
  }
  const expected = ordinaryExpectedControlFiles(request, plan, changes)
  const expectedPatch = expected['cordis.patch.yml']
  const actualPatch = actualFiles['cordis.patch.yml']
  const matchesHostPatch = Array.isArray(expectedPatch) && !expectedPatch.includes(actualPatch)
    && hostPatchMatches(actualPatch, plan.control.files['cordis.patch.yml'], changes, request.rows.unset ?? [])
  return controlFilesMatchExpected(actualFiles, expected, {
    exactBundleOrder: true,
    allowedDependencySpecs: ordinaryApprovedDependencySpecs(request, plan),
    controlBaseDir: profileDir,
    expectedLockBaseDir: profileDir,
    dependencyTransitionApproved: plan.installPlans.length > 0 || plan.removePlans.length > 0,
    matchesHostPatch,
  })
}

function controlFilesMatchExpected(actualFiles, expectedFiles, { exactBundleOrder = false, allowedDependencySpecs = {}, controlBaseDir, expectedLockBaseDir, dependencyTransitionApproved = false, matchesHostPatch = false } = {}) {
  for (const name of PROFILE_FILES) {
    if (name === 'package.json' || name === 'pnpm-lock.yaml' || (name === 'cordis.patch.yml' && matchesHostPatch)) continue
    const expectedValue = expectedFiles[name]
    if (Array.isArray(expectedValue) ? !expectedValue.includes(actualFiles[name]) : actualFiles[name] !== expectedValue) {
      return false
    }
  }
  try {
    const actualManifest = JSON.parse(actualFiles['package.json'])
    const expectedManifest = JSON.parse(expectedFiles['package.json'])
    if (!exactBundleOrder) {
      const actualOrder = actualManifest.dsh?.profile?.bundles
      const expectedOrder = expectedManifest.dsh?.profile?.bundles
      if (Array.isArray(actualOrder) && Array.isArray(expectedOrder)) {
        actualManifest.dsh.profile.bundles = [...actualOrder].sort()
        expectedManifest.dsh.profile.bundles = [...expectedOrder].sort()
      }
    }
    // A dependency spec the request approved may be written in its exact
    // recorded form; only an approved dependency transition can carry that
    // tolerance, an untouched lockfile is compared byte for byte.
    if (dependencyTransitionApproved) {
      for (const [slot, allowed] of Object.entries(allowedDependencySpecs)) {
        if (allowed.includes(actualManifest.dependencies?.[slot])) {
          expectedManifest.dependencies[slot] = actualManifest.dependencies[slot]
          const expectedLock = expectedFiles['pnpm-lock.yaml']
          const actualLock = actualFiles['pnpm-lock.yaml']
          if (typeof expectedLock === 'string' && typeof actualLock === 'string') {
            expectedFiles['pnpm-lock.yaml'] = expectedLock.replace(
              new RegExp(`( {8}specifier: )${allowed.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}`),
              `$1${actualManifest.dependencies[slot]}`,
            )
          }
        }
      }
    }
    for (const manifest of [actualManifest, expectedManifest]) {
      if (isPlainObject(manifest.dependencies)) {
        manifest.dependencies = Object.fromEntries(Object.entries(manifest.dependencies).sort(([left], [right]) => left.localeCompare(right)))
      }
    }
    if (!isDeepStrictEqual(actualManifest, expectedManifest)) {
      return false
    }
    const expectedLock = expectedFiles['pnpm-lock.yaml']
    if (typeof expectedLock === 'string') {
      return desktopLockfileMatches(actualFiles['pnpm-lock.yaml'], expectedLock, {
        actualBaseDir: controlBaseDir, expectedBaseDir: expectedLockBaseDir,
        dependencyTransitionApproved,
      })
    }
    return actualFiles['pnpm-lock.yaml'] === expectedLock
  } catch { return false }
}

function plannedControlModes(plan) {
  const patch = plan.profileRows?.effect
  return patch === undefined ? plan.control.modes : { ...plan.control.modes, 'cordis.patch.yml': patch.after.mode }
}

function controlModesMatch(actualModes, expectedModes, { allowLockfile = false, createdLockfileMode } = {}) {
  return PROFILE_FILES.every((name) => {
    if (!allowLockfile || name !== 'pnpm-lock.yaml') return actualModes[name] === expectedModes[name]
    // An existing lockfile keeps its mode; one the transaction created carries
    // the mode the approved write produced.
    if (expectedModes[name] === undefined) {
      if (actualModes[name] === undefined) return true
      return createdLockfileMode === undefined || actualModes[name] === createdLockfileMode
    }
    return actualModes[name] === expectedModes[name]
  })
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
  if (request.rows.unset !== undefined && !Array.isArray(request.rows.unset)) return { ok: false, message: 'rows.unset must be an array' }
  if (request.rows.deletes !== undefined && (!Array.isArray(request.rows.deletes)
    || request.rows.deletes.some((entry) => !isPlainObject(entry) || typeof entry.id !== 'string'
      || typeof entry.name !== 'string' || typeof entry.slot !== 'string')
    || new Set(request.rows.deletes.map((entry) => entry.id)).size !== request.rows.deletes.length)) {
    return { ok: false, code: 'row-deletion-unsupported', message: 'whole-row deletion requires a unique stable row, plugin and slot' }
  }
  for (const change of request.rows.changes) {
    if (change?.patch === 'delete' || change?.patch === 'remove') {
      return { ok: false, code: 'row-deletion-unsupported', message: `row ${String(change.id)} asks for whole-row deletion, which M5 does not write` }
    }
  }
  request.rows.unset = request.rows.unset ?? []
  request.order = normalizeOrder(request.order)
  if (request.order.effectiveRows !== undefined && !stringList(request.order.effectiveRows)) {
    return { ok: false, message: 'order.effectiveRows must contain stable row IDs' }
  }
  if (request.order.managedSlots !== undefined && !Array.isArray(request.order.managedSlots)) {
    return { ok: false, message: 'order.managedSlots must be an array' }
  }
  if (!isPlainObject(request.approvals)) request.approvals = { builds: [] }
  if (!Array.isArray(request.approvals.builds)) return { ok: false, message: 'approvals.builds must be an array' }
  for (const key of request.approvals.builds) {
    if (typeof key !== 'string' || key.length === 0) return { ok: false, message: 'each build approval must be a non-empty key' }
    if (/[*?]/.test(key)) return { ok: false, message: 'build approvals must name exact packages, not wildcard patterns' }
    if (/https?:\/\/[^/]*@/.test(key)) return { ok: false, message: 'a build approval must not carry credentials' }
  }
  if (request.files !== undefined && request.files !== null) {
    if (!Array.isArray(request.files.writes)) return { ok: false, message: 'files.writes must be an array' }
    if (request.files.deletes !== undefined && request.files.deletes !== null && !Array.isArray(request.files.deletes)) {
      return { ok: false, message: 'files.deletes must be an array' }
    }
  }
  if (request.affected !== undefined && !Array.isArray(request.affected)) return { ok: false, message: 'affected must be an array' }
  if (request.semanticIdentity !== undefined) {
    if (!isPlainObject(request.semanticIdentity)) return { ok: false, message: 'semanticIdentity must be an object' }
    for (const field of ['approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest']) {
      if (request.semanticIdentity[field] !== undefined && typeof request.semanticIdentity[field] !== 'string') {
        return { ok: false, message: `semanticIdentity.${field} must be a string` }
      }
    }
  }
  request.target = isPlainObject(request.target) ? request.target : { installed: [], localMappings: [] }
  return { ok: true, request }
}

function getAtPath(value, segments) {
  let cursor = value
  for (const segment of segments) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, segment)) return undefined
    cursor = cursor[segment]
  }
  return { present: true, value: cursor }
}

function setAtPath(target, segments, value) {
  let cursor = target
  for (const segment of segments.slice(0, -1)) {
    if (!isPlainObject(cursor[segment])) cursor[segment] = {}
    cursor = cursor[segment]
  }
  cursor[segments[segments.length - 1]] = cloneJson(value)
}

function sameLeaf(left, right) {
  const actual = right ?? { present: false }
  if (left?.present !== actual.present) return false
  return left?.present !== true || JSON.stringify(left.value) === JSON.stringify(actual.value)
}

function typedJournalProof(journal, inventoryProof, side = 'before') {
  const proof = cloneJson(inventoryProof)
  proof.rowConfigs = []
  proof.rowLeaves = (journal.effects.rows ?? []).flatMap((effect) => (effect.leaves ?? []).map((leaf) => ({
    id: effect.rowId,
    segments: leaf.segments,
    expected: leaf[side],
  })))
  if (Array.isArray(proof.rowsDisabled)) {
    const changed = new Set((journal.effects.enablement ?? []).map((effect) => effect.patchId))
    proof.rowsDisabled = proof.rowsDisabled.filter((row) => changed.has(row.id))
  }
  return withProfileRowProof(proof, inventoryProof, journal.effects.profilePatch, side)
}

function withProfileRowProof(proof, inventoryProof, effect, side) {
  if (effect === undefined) return proof
  const touched = new Set(effect.touched)
  const previous = (inventoryProof.rowsDisabled ?? []).filter((row) => touched.has(row.id))
  proof.rowsDisabled = [...(proof.rowsDisabled ?? []).filter((row) => !touched.has(row.id)), ...previous]
  proof.rowConfigs = (inventoryProof.rowConfigs ?? []).filter((row) => touched.has(row.id))
  proof.rowsAbsent = [...(inventoryProof.rowsAbsent ?? []), ...(proof.rowsAbsent ?? [])]
  if (side === 'before') proof.rowsAbsent.push(...(effect.created ?? []).map((id) => ({ id })))
  return proof
}

function typedUndoProof(record, inventoryProof, phase = 'before') {
  const proof = cloneJson(inventoryProof)
  proof.rowConfigs = []
  proof.rowLeaves = (record.effects.rows ?? []).flatMap((effect) => (effect.leaves ?? []).map((leaf) => ({
    id: effect.rowId,
    segments: leaf.segments,
    expected: phase === 'after' ? leaf.after : leaf.before,
  })))
  // A transaction-created row must be wholly gone after the inverse: leaf
  // absence alone cannot distinguish a removed row from a still-reported row
  // whose remaining config happens not to collide with the owned leaves. The
  // absence expectation belongs to the undo target only; the compensation
  // ('after') proof expects the created rows present.
  proof.rowsAbsent = phase === 'after'
    ? []
    : (record.effects.rows ?? []).filter((effect) => effect.created === true)
      .map((effect) => ({ id: effect.rowId }))
  if (Array.isArray(proof.rowsDisabled)) {
    const changed = new Set([
      ...(record.effects.enablement ?? []).map((effect) => effect.patchId),
      ...(record.effects.rows ?? []).filter((effect) => effect.afterDisabled !== undefined).map((effect) => effect.rowId),
    ])
    proof.rowsDisabled = proof.rowsDisabled.filter((row) => changed.has(row.id))
  }
  return withProfileRowProof(proof, inventoryProof, record.effects.profilePatch, phase)
}

function flattenLeafSegments(value, prefix = []) {
  const leaves = []
  for (const [key, child] of Object.entries(value ?? {})) {
    const segments = [...prefix, key]
    if (isPlainObject(child)) leaves.push(...flattenLeafSegments(child, segments))
    else leaves.push({ segments, value: child })
  }
  return leaves
}

function encodePathSegments(segments) {
  return segments.map((segment) => String(segment).replaceAll('%', '%25').replaceAll('.', '%2E')).join('.')
}

function flattenLeaves(value) {
  return flattenLeafSegments(value).map(({ segments, value: leafValue }) => ({ path: encodePathSegments(segments), value: leafValue }))
}

function presenceAt(value, segments) {
  const actual = getAtPath(value ?? {}, segments)
  return actual?.present === true ? { present: true, value: actual.value } : { present: false }
}

function leafDescriptor(segments, value) {
  return { segments, before: presenceAt(value, segments), after: { present: true, value: getAtPath(value, segments)?.value } }
}

function leafShapeCollision(config, segments) {
  let cursor = config
  for (const segment of segments.slice(0, -1)) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor) || !Object.hasOwn(cursor, segment)) return false
    cursor = cursor[segment]
    if (cursor !== null && typeof cursor === 'object' && !Array.isArray(cursor)) continue
    return true
  }
  return false
}

function leavesForChangeChecked(config, beforeConfig) {
  const leaves = leavesForChange(config, beforeConfig)
  for (const leaf of leaves) {
    if (leafShapeCollision(beforeConfig, leaf.segments)) {
      return { ok: false, code: 'invalid-config', message: `typed leaf ${encodePathSegments(leaf.segments)} would displace an existing container` }
    }
  }
  return { ok: true, leaves }
}

function leavesForChange(config, beforeConfig) {
  return flattenLeafSegments(config).map(({ segments, value: leafValue }) => ({
    segments,
    before: presenceAt(beforeConfig, segments),
    after: { present: true, value: leafValue },
  }))
}

function leavesForUnset(segments, beforeConfig) {
  return [{ segments, before: presenceAt(beforeConfig, segments), after: { present: false } }]
}

function rowLeavesMatchBefore(current, leaves) {
  return leaves.every((leaf) => !leafShapeCollision(current, leaf.segments)
    && sameLeaf(leaf.before, getAtPath(current, leaf.segments)))
}

function transformRowLeaves(current, leaves, { from, to, allowOpposite = false } = {}) {
  const opposite = from === 'after' ? 'before' : 'after'
  let next
  for (const leaf of leaves) {
    const expected = leaf[from]
    const fallback = leaf[opposite]
    if (leafShapeCollision(current ?? {}, leaf.segments)) {
      throw new Error(`row leaf ${encodePathSegments(leaf.segments)} would displace a container inside the writer`)
    }
    const actual = getAtPath(current ?? {}, leaf.segments)
    if (!sameLeaf(expected, actual)) {
      if (!(allowOpposite && sameLeaf(fallback, actual))) {
        throw new Error(`row leaf ${encodePathSegments(leaf.segments)} is a newer third state`)
      }
    }
    next = next ?? cloneJson(current ?? {})
    if (leaf[to].present === true) setAtPath(next, leaf.segments, cloneJson(leaf[to].value))
    else deleteAtPath(next, leaf.segments)
  }
  return next ?? cloneJson(current ?? {})
}

function rowLeafMatches(row, current, target, { allowOpposite = false } = {}) {
  const opposite = target === 'after' ? 'before' : 'after'
  return (row.leaves ?? []).every((leaf) => {
    const actual = getAtPath(current ?? {}, leaf.segments)
    if (sameLeaf(leaf[target], actual)) return true
    return allowOpposite && sameLeaf(leaf[opposite], actual)
  })
}

function deleteAtPath(target, segments) {
  let cursor = target
  for (const segment of segments.slice(0, -1)) {
    if (!isPlainObject(cursor[segment])) return
    cursor = cursor[segment]
  }
  if (isPlainObject(cursor)) delete cursor[segments[segments.length - 1]]
}

function decodeConfigFieldPath(path) {
  if (typeof path !== 'string' || path.length === 0) return undefined
  const segments = []
  for (const raw of path.split('.')) {
    let output = ''
    for (let index = 0; index < raw.length; index++) {
      const char = raw[index]
      if (char !== '%') { output += char; continue }
      const hex = raw.slice(index + 1, index + 3).toUpperCase()
      if (hex === '2E') { output += '.'; index += 2 }
      else if (hex === '25') { output += '%'; index += 2 }
      else return undefined
    }
    if (output.length === 0 || output === '__proto__' || output === 'constructor' || output === 'prototype') return undefined
    segments.push(output)
  }
  return segments.length === 0 ? undefined : segments
}

function setLeaf(target, path, value) {
  const segments = decodeConfigFieldPath(path)
  if (segments === undefined) return false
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
    let config = {}
    const hasProjectedConfig = isPlainObject(row.config) && Object.keys(row.config).length > 0
    if (appliedByRow.has(id)) config = appliedByRow.get(id)
    else if (hasProjectedConfig) {
      const onlyEnablement = typeof row.disabled === 'boolean'
      if (!onlyEnablement) {
        return { error: `row ${id} carries projected config without M4 applied leaf fields; refusing to guess portable fields` }
      }
    }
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
  for (const row of inventory.rows ?? []) {
    if (row.name !== null && row.name !== undefined && !names.has(row.id)) names.set(row.id, row.name)
  }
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

function restorationPlan(order, touchedSlots, { protectedNames = new Set(), builtIn = new Set(), self = /dshsync/i } = {}) {
  const managed = new Set()
  let minimum = -1
  for (const slot of touchedSlots) {
    const index = order.indexOf(slot)
    if (index === -1) continue
    minimum = minimum === -1 ? index : Math.min(minimum, index)
  }
  if (minimum === -1) return { ok: true, managedSlots: [] }
  if (minimum === order.length - 1) return { ok: true, managedSlots: [] }
  for (let index = minimum; index < order.length; index++) {
    const name = order[index]
    if (builtIn.has(name) || protectedNames.has(name) || self.test(name)) continue
    managed.add(name)
  }
  // A selected slot can only be re-appended, so every protected/built-in layer
  // after the touched position would block recovery of the actual order.
  const after = order.slice(minimum + 1)
  const blocked = after.find((name) => builtIn.has(name) || protectedNames.has(name) || self.test(name))
  if (blocked !== undefined) return { ok: false, blocked }
  return { ok: true, managedSlots: [...managed] }
}

async function buildPlan({ request, inventory, profileDir, transactionId, roots, profilePatch, applyRows = true, activationMode = 'disk' }) {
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
  const orderError = request.order.effectiveRows === undefined ? checkRowOrder(request.order, request, inventory) : undefined
  if (orderError !== undefined) refusals.push(orderError)
  if (refusals.length > 0) return { ok: false, refusals }


function expectedBundleOrderAfter({ inventory, order, managedNames, installPlans, removePlans = [] }) {
  const current = Array.isArray(inventory.bundleOrder) ? [...inventory.bundleOrder] : []
  const removeNames = new Set(removePlans.map((plan) => plan.slot ?? plan.name))
  const managed = new Set([...managedNames].filter((name) => !removeNames.has(name)))
  const requested = order.bundles === null ? null : order.bundles.filter((name) => managed.has(name))
  const targetManaged = requested === null
    ? [
      ...current.filter((name) => managed.has(name)),
      ...installPlans.map((plan) => plan.slot ?? plan.name).filter((name) => managed.has(name) && !current.includes(name)),
    ]
    : requested
  const ordered = []
  const seen = new Set()
  for (const name of targetManaged) {
    if (seen.has(name)) continue
    seen.add(name)
    ordered.push(name)
  }
  let cursor = 0
  const next = []
  for (const name of current) {
    if (removeNames.has(name)) continue
    if (!managed.has(name)) { next.push(name); continue }
    if (cursor < ordered.length) { next.push(ordered[cursor]); cursor += 1 }
  }
  while (cursor < ordered.length) { next.push(ordered[cursor]); cursor += 1 }
  return next
}
  const installPlans = actionPlans.filter((plan) => plan.action === 'install')
  const removePlans = actionPlans.filter((plan) => plan.action === 'remove')
  const protectedNames = new Set((request.target.protectedPackages ?? []).map((entry) => entry?.slot ?? entry).filter((entry) => typeof entry === 'string'))
  const managedNames = new Set(actionPlans
    .filter((plan) => plan.family !== 'built-in' && !protectedNames.has(plan.slot ?? plan.name))
    .map((plan) => plan.slot ?? plan.name))
  for (const name of request.order.managedSlots ?? request.order.bundles ?? []) {
    if (!protectedNames.has(name) && !/dshsync/i.test(name)) managedNames.add(name)
  }

  const control = await readStateFiles(profileDir)
  let profileRows
  const explicitStructure = (request.rows.deletes ?? []).length > 0 || request.order.effectiveRows !== undefined
  if (explicitStructure && profilePatch === undefined) {
    const code = (request.rows.deletes ?? []).length > 0 ? 'row-deletion-unsupported' : 'row-order-unsupported'
    return { ok: false, refusals: [refusal(code, 'the running Host cannot write and verify this Profile structure')] }
  }
  if (profilePatch !== undefined && (explicitStructure || changes.length > 0 || request.rows.unset.length > 0 || removePlans.length > 0)) {
    let state
    try { state = await profilePatch.read() } catch {
      return { ok: false, refusals: [refusal('profile-patch-unsupported', 'the Host Profile patch or overlay could not be read safely')] }
    }
    if ((state.image.text ?? undefined) !== control.files['cordis.patch.yml']
      || (state.image.mode ?? undefined) !== control.modes['cordis.patch.yml']) {
      return { ok: false, refusals: [refusal('plan-mismatch', 'the Profile patch changed while preparing the effects')] }
    }
    profileRows = planProfileRows({ state, inventory, request, changes, installPlans, removePlans })
    if (profileRows.ok === false) return { ok: false, refusals: [refusal(profileRows.code, profileRows.message)] }
  }
  const liveChanges = changes.filter((change) => !profileRows?.handledChanges.has(change.id))
  const liveUnsets = request.rows.unset.filter((unset) => !profileRows?.handledUnsets.has(unset))
  if (profileRows?.effect && (liveChanges.length > 0 || liveUnsets.length > 0)) {
    return { ok: false, refusals: [refusal('profile-patch-unsupported', 'some of the approved rows cannot join the guarded Profile write')] }
  }
  const manifest = applyManifestText(control.files['package.json'] ?? '', {
    installPlans,
    removePlans,
    managedNames,
    requestedOrder: request.order.bundles === null ? null : request.order.bundles.filter((name) => managedNames.has(name)),
  })
  if (manifest.ok === false) return { ok: false, refusals: [refusal(manifest.code, manifest.message)] }

  let patchText = control.files['cordis.patch.yml'] ?? '[]\n'
  const rowEffects = []
  for (const unset of applyRows ? (request.rows.unset ?? []) : []) {
    if (!isPlainObject(unset) || typeof unset.rowId !== 'string' || typeof unset.field !== 'string') {
      return { ok: false, refusals: [refusal('invalid-config', 'each rows.unset entry needs rowId and field')] }
    }
    const segments = decodeConfigFieldPath(unset.field)
    if (segments === undefined) return { ok: false, refusals: [refusal('invalid-config', `unset field ${unset.field} is not a safe typed path`)] }
    const policy = unsetPolicyRefusal(unset, request, inventory)
    if (policy !== undefined) return { ok: false, refusals: [policy] }
    const beforeRead = readRowText(patchText, { id: unset.rowId })
    if (beforeRead.ok === false) return { ok: false, refusals: [refusal(beforeRead.code, beforeRead.message, { row: unset.rowId })] }
    const unsetResult = unsetConfigField(patchText, { id: unset.rowId }, segments)
    if (unsetResult.ok === false) return { ok: false, refusals: [refusal(unsetResult.code, unsetResult.message, { row: unset.rowId })] }
    if (unsetResult.changed === true) {
      patchText = unsetResult.text
      const afterRead = readRowText(patchText, { id: unset.rowId })
      if (afterRead.ok === false) return { ok: false, refusals: [refusal(afterRead.code, afterRead.message, { row: unset.rowId })] }
      rowEffects.push({
        rowId: unset.rowId, name: (request.rows.rows.find((row) => row.id === unset.rowId)?.name) ?? unset.rowId,
        created: false, beforeRow: beforeRead.text, afterRow: afterRead.text,
        unset: [unset.field],
        leaves: leavesForUnset(segments, readRowConfigValues(beforeRead.text, { id: unset.rowId }) ?? {}),
      })
    }
  }
  for (const change of applyRows ? changes : []) {
    const patchTextBeforeChange = patchText
    const rowBeforeConfig = readRowConfigValues(patchText, { id: change.id }) ?? {}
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
      beforeDisabled: change.disabled === undefined ? undefined : (rowDisabledState(patchTextBeforeChange, change.id) ?? false),
      afterDisabled: change.disabled === undefined ? undefined : (rowDisabledState(patchText, change.id) ?? false),
      leaves: leavesForChange(change.config, rowBeforeConfig),
    })
  }

  const workspace = { ok: true, text: control.files['pnpm-workspace.yaml'] ?? 'packages:\n  - .\n', added: [] }
  const filePlan = await planPortableWrites({
    roots,
    writes: request.files?.writes ?? [],
    blobs: request.files?.blobs,
    transactionId,
  })
  if (filePlan.ok === false) return { ok: false, refusals: [refusal(filePlan.code, filePlan.message)] }
  const deletePlan = await planPortableDeletes({
    roots,
    deletes: request.files?.deletes ?? [],
    affected: request.affected ?? [],
  })
  if (deletePlan.ok === false) return { ok: false, refusals: [refusal(deletePlan.code, deletePlan.message)] }
  const allFileEffects = [...filePlan.effects, ...deletePlan.effects]
  const destinations = new Set()
  for (const effect of allFileEffects) {
    if (destinations.has(effect.abs)) return { ok: false, refusals: [refusal('path-collision', `duplicate portable destination: ${effect.rel}`)] }
    destinations.add(effect.abs)
  }
  const affectedGuard = verifyAffectedFileState(request.affected ?? [], allFileEffects)
  if (affectedGuard !== undefined) return { ok: false, refusals: [refusal('local-changed-after-approval', affectedGuard)] }

  const expectedProof = buildExpectedProof({
    actionPlans,
    order: request.order,
    rowChanges: changes,
    rowUnsets: (request.rows.unset ?? []).map((unset) => ({ id: unset.rowId, field: unset.field })),
    expectedRelease: { version: request.dshVersion },
    managedNames,
    inventory,
    activationMode,
    profileRows,
    expectedBundleOrder: expectedBundleOrderAfter({ inventory, order: request.order, managedNames, installPlans, removePlans }),
  })

  return {
    ok: true, actionPlans, installPlans, removePlans, managedNames,
    order: {
      ...request.order,
      bundles: request.order.bundles === null ? null : request.order.bundles.filter((name) => managedNames.has(name)),
    },
    changes, liveChanges, liveUnsets, profileRows,
    control, manifest, patch: { before: control.files['cordis.patch.yml'] ?? '[]\n', after: patchText },
    workspace, rowEffects,
    fileEffects: allFileEffects,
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
    mode: effect.mode, prior: effect.prior, after: effect.after, operation: effect.operation ?? 'write',
    inflight: effect.inflight === true, applied: effect.applied === true,
    materialized: effect.materialized ?? [], createdParents: effect.createdParents ?? [],
    ...(effect.bytes === undefined ? {} : { dataBase64: Buffer.from(effect.bytes).toString('base64') }),
  }))
}

function hydrateFileEffects(effects) {
  return effects.map((effect) => effect.dataBase64 === undefined
    ? { ...effect }
    : { ...effect, bytes: Buffer.from(effect.dataBase64, 'base64') })
}

function digestOfBase64(base64) {
  return sha256(Buffer.from(base64 ?? '', 'base64'))
}

/** Compare the planned file effects with M6's approved affected items before writing. */
function affectedState(entry, side) {
  const nested = entry?.[side]
  if (nested !== undefined && nested !== null) return nested
  return {
    digest: entry?.[`${side}Digest`] ?? entry?.[`${side}RawDigest`],
    mode: entry?.[`${side}Mode`],
    absent: entry?.[`${side}Absent`] === true,
  }
}

function verifyAffectedFileState(affected, effects) {
  const byKey = new Map(affected.filter((entry) => typeof entry?.key === 'string').map((entry) => [entry.key, entry]))
  for (const effect of effects) {
    const approved = byKey.get(effect.key)
    if (approved === undefined) continue
    const before = affectedState(approved, 'before')
    const after = affectedState(approved, 'after')
    // Legacy semantic `beforeFingerprint`/`afterFingerprint` from M4 item
    // identities are NOT raw file digests and are deliberately ignored here.
    if (before.absent === true) {
      if (effect.prior.kind !== 'absent') return `${effect.rel} was approved as absent but currently exists`
    } else if (typeof before.digest === 'string') {
      const current = effect.prior.kind === 'file' ? digestOfBase64(effect.prior.base64) : null
      if (current !== before.digest) return `${effect.rel} changed after the approved preview`
      if (typeof before.mode === 'number' && effect.prior.kind === 'file' && (effect.prior.mode & 0o777) !== before.mode) {
        return `${effect.rel} mode changed after the approved preview`
      }
    }
    if (effect.operation === 'delete') {
      if (after.absent !== true && after.digest !== undefined) return `${effect.rel} was approved as present after a delete`
      continue
    }
    if (after.absent === true) return `${effect.rel} was approved as absent after a write`
    if (typeof after.digest === 'string') {
      if (effect.bytes === undefined) return `${effect.rel} has no planned bytes for the approved after state`
      if (digestOfBase64(effect.bytes.toString('base64')) !== after.digest) return `${effect.rel} does not match the approved replacement content`
      if (typeof after.mode === 'number' && (effect.mode ?? 0) !== after.mode) return `${effect.rel} mode does not match the approved replacement mode`
    }
  }
  return undefined
}

function journalIdentity(journal) {
  if (journal === null || journal === undefined) return null
  const envelope = {
    id: journal.id ?? null,
    direction: journal.direction ?? null,
    planRevision: journal.planRevision ?? null,
    dshVersion: journal.dshVersion ?? null,
    mode: journal.mode ?? null,
    reason: journal.reason ?? null,
    before: journal.before?.digest ?? null,
    after: journal.after?.digest ?? null,
  }
  const digest = sha256(JSON.stringify(envelope))
  return {
    identityVersion: 1,
    id: journal.id ?? null,
    direction: journal.direction ?? null,
    state: journal.state ?? null,
    planRevision: journal.planRevision ?? null,
    dshVersion: journal.dshVersion ?? null,
    mode: journal.mode ?? null,
    reason: journal.reason ?? null,
    approvedSnapshotDigest: journal.requestSummary?.semanticIdentity?.approvedSnapshotDigest ?? null,
    approvedLocalDigest: journal.requestSummary?.semanticIdentity?.approvedLocalDigest ?? null,
    expectedAfterSnapshotDigest: journal.requestSummary?.semanticIdentity?.expectedAfterSnapshotDigest ?? null,
    rawBeforeDigest: journal.before?.digest ?? null,
    rawAfterDigest: journal.after?.digest ?? null,
    startedAt: journal.createdAt ?? null,
    envelopeDigest: digest,
    legacyEnvelopeDigest: `sha256:${digest}`,
  }
}

function stringList(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function receiptTargetProof(proof, dshVersion) {
  if (!isPlainObject(proof) || proof.dshVersion !== dshVersion) return false
  const packageIdentity = (entry) => isPlainObject(entry) && typeof entry.slot === 'string' && typeof entry.name === 'string'
  const rowIdentity = (entry) => isPlainObject(entry) && typeof entry.id === 'string'
  return (proof.managedBundleOrder === null || stringList(proof.managedBundleOrder))
    && (proof.bundleOrder === null || stringList(proof.bundleOrder))
    && stringList(proof.managedNames) && stringList(proof.rowOrder)
    && Array.isArray(proof.plugins) && proof.plugins.every((entry) => packageIdentity(entry)
      && typeof entry.version === 'string' && typeof entry.family === 'string' && typeof entry.fingerprint === 'string'
      && typeof entry.enabled === 'boolean' && typeof entry.active === 'boolean'
      && (entry.source === undefined || entry.source === null || (isPlainObject(entry.source) && normalizeSource(entry.source, entry).ok === true))
      && (entry.activationBaseline === undefined || Array.isArray(entry.activationBaseline))
      && (entry.generationRequired === undefined || typeof entry.generationRequired === 'boolean'))
    && Array.isArray(proof.pluginsAbsent) && proof.pluginsAbsent.every(packageIdentity)
    && Array.isArray(proof.rowsDisabled) && proof.rowsDisabled.every((entry) => rowIdentity(entry) && typeof entry.disabled === 'boolean')
    && Array.isArray(proof.rowConfigs) && proof.rowConfigs.every((entry) => rowIdentity(entry) && isPlainObject(entry.config))
    && Array.isArray(proof.rowUnsets) && proof.rowUnsets.every((entry) => rowIdentity(entry) && typeof entry.field === 'string')
}

function receiptInstalledSources(record) {
  const actions = record.requestSummary?.actions
  const dependencies = record.effects?.dependencies
  if (!Array.isArray(actions) || !actions.every(isPlainObject)
    || !Array.isArray(dependencies) || !dependencies.every(isPlainObject)) return false
  const installs = actions.filter((action) => action.action === 'install')
  const installEffects = dependencies.filter((effect) => effect.afterVersion !== undefined
    || effect.afterSource !== undefined || effect.afterFingerprint !== undefined
    || effect.afterSpec !== undefined || effect.afterRecorded !== undefined)
  if (installs.length === 0 || installEffects.length !== installs.length) return false
  const seen = new Set()
  for (const action of installs) {
    const slot = typeof action.slot === 'string' && action.slot.length > 0 ? action.slot : action.name
    const name = action.name ?? slot
    if (typeof slot !== 'string' || slot.length === 0 || typeof name !== 'string' || seen.has(slot)) return false
    seen.add(slot)
    const targets = record.after.inventory.plugins.filter((entry) => entry.slot === slot)
    const effects = installEffects.filter((entry) => entry.slot === slot)
    if (targets.length !== 1 || effects.length !== 1) return false
    const target = targets[0]
    const effect = effects[0]
    const source = normalizeSource(action.source, { ...action, slot, name })
    if (source.ok !== true || target.name !== name || target.version !== action.version
      || target.family !== source.family || target.fingerprint !== action.contentFingerprint
      || !isDeepStrictEqual(target.source, source.source)
      || effect.name !== name || effect.after !== target.version || effect.afterVersion !== target.version
      || effect.afterFingerprint !== target.fingerprint || effect.afterSpec !== source.installSpec
      || effect.afterRecorded !== source.recorded || !isDeepStrictEqual(effect.afterSource, source.source)) return false
  }
  return true
}

function receiptVerifiedInventory(inventory, dshVersion, proof) {
  if (!isPlainObject(inventory) || inventory.dshVersion !== dshVersion
    || !Array.isArray(inventory.plugins) || !inventory.plugins.every(isPlainObject)
    || !stringList(inventory.bundleOrder) || !stringList(inventory.rowOrder)
    || !Array.isArray(inventory.rows) || !inventory.rows.every(isPlainObject)) return false

  // The persisted verification retains the source kind and fingerprint, but
  // not the full source descriptor. Its original ok result remains required.
  const projectedProof = {
    ...proof,
    plugins: proof.plugins.map(({ source, ...entry }) => ({
      ...entry,
      ...(source === undefined ? {} : { source: source === null ? null : { kind: source.kind } }),
    })),
  }
  const projectedInventory = {
    ...inventory,
    plugins: inventory.plugins.map((entry) => ({
      ...entry,
      source: entry.family === undefined ? undefined : { kind: entry.family },
      contentFingerprint: entry.fingerprint,
    })),
  }
  try {
    return verifyInventoryProof(projectedProof, projectedInventory, { requireLoadedOrigin: true, activationMode: 'loaded' }).ok === true
  } catch { return false }
}

function receiptAfterImage(after) {
  if (!isPlainObject(after) || !isPlainObject(after.files) || !isPlainObject(after.modes)) return false
  const entries = Object.entries(after.files)
  if (!entries.every(([name, text]) => PROFILE_FILES.includes(name) && (text === undefined || typeof text === 'string'))) return false
  const present = entries.filter(([, text]) => text !== undefined)
  if (present.length === 0 || Object.keys(after.modes).length !== present.length) return false
  return present.every(([name]) => Object.hasOwn(after.modes, name)
    && Number.isInteger(after.modes[name]) && after.modes[name] >= 0 && after.modes[name] <= 0o777)
}

function receiptCandidate(record) {
  if (!isPlainObject(record) || !isPlainObject(record.receiptApproval)
    || record.receiptApproval.version !== 2 || typeof record.receiptApproval.digest !== 'string'
    || !/^sha256:[0-9a-f]{64}$/.test(record.receiptApproval.digest)
    || !isPlainObject(record.receiptReplay) || record.receiptReplay.version !== 1
    || record.receiptReplay.state !== 'complete'
    || ![record.receiptReplay.planDigest, record.receiptReplay.filesDigest].every((digest) => typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest))
    || record.receiptApproval.digest !== receiptApprovalDigest(record)
    || record.state !== 'committed' || record.direction !== 'apply'
    || record.mode !== 'live' || record.reason !== 'row-not-yet-addressable'
    || !isPlainObject(record.effects) || record.effects.deferredPlan !== undefined
    || !Array.isArray(record.effects.files) || !record.effects.files.every((effect) => effect?.applied === true)
    || receiptFilesDigest(record.effects.files) !== record.receiptReplay.filesDigest
    || !receiptRowsCovered(record.receiptReplay.rows, record.effects.rows)
    || !receiptAfterImage(record.after) || !receiptTargetProof(record.after.inventory, record.dshVersion)
    || !receiptInstalledSources(record)
    || !isPlainObject(record.verification) || record.verification.ok !== true
    || !Array.isArray(record.verification.mismatches) || record.verification.mismatches.length !== 0
    || !receiptVerifiedInventory(record.verification.actual, record.dshVersion, record.after.inventory)) return undefined

  const identity = journalIdentity(record)
  const digest = /^sha256:[0-9a-f]{64}$/
  if (![identity.id, identity.planRevision, identity.dshVersion].every((value) => typeof value === 'string' && value.length > 0)
    || ![identity.approvedSnapshotDigest, identity.approvedLocalDigest, identity.expectedAfterSnapshotDigest, identity.rawAfterDigest]
      .every((value) => typeof value === 'string' && digest.test(value))
    || filesDigest(record.after.files) !== identity.rawAfterDigest) return undefined

  return {
    identityVersion: identity.identityVersion,
    id: identity.id,
    direction: identity.direction,
    planRevision: identity.planRevision,
    dshVersion: identity.dshVersion,
    approvedSnapshotDigest: identity.approvedSnapshotDigest,
    approvedLocalDigest: identity.approvedLocalDigest,
    expectedAfterSnapshotDigest: identity.expectedAfterSnapshotDigest,
    rawAfterDigest: identity.rawAfterDigest,
    verificationState: 'verified',
  }
}

function receiptDigest(material) {
  return sha256(JSON.stringify(material, (_key, value) => isPlainObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value))
}

function receiptFileExpectations(effects) {
  if (!Array.isArray(effects)) return undefined
  const result = []
  for (const effect of effects) {
    if (!isPlainObject(effect) || effect.key === undefined || effect.key === null
      || !['root', 'rootAbs', 'abs', 'rel'].every((field) => typeof effect[field] === 'string' && effect[field].length > 0)
      || !isPlainObject(effect.prior) || !isPlainObject(effect.after)) return undefined
    let prior
    if (effect.prior.kind === 'absent') prior = { kind: 'absent' }
    else if (effect.prior.kind === 'file' && typeof effect.prior.base64 === 'string' && typeof effect.prior.mode === 'number') {
      const bytes = Buffer.from(effect.prior.base64, 'base64')
      if (bytes.toString('base64') !== effect.prior.base64) return undefined
      prior = { kind: 'file', digest: sha256(bytes), mode: effect.prior.mode }
    } else if (effect.prior.kind === 'symlink' && typeof effect.prior.target === 'string') {
      prior = { kind: 'symlink', target: effect.prior.target }
    } else return undefined
    let after
    if (effect.operation === 'write' && typeof effect.dataBase64 === 'string' && [0o644, 0o755].includes(effect.mode)) {
      const bytes = Buffer.from(effect.dataBase64, 'base64')
      if (bytes.toString('base64') !== effect.dataBase64) return undefined
      const digest = sha256(bytes)
      if (effect.after.digest !== digest || effect.after.mode !== effect.mode) return undefined
      after = { digest, mode: effect.mode }
    } else if (effect.operation === 'delete' && effect.after.kind === 'absent' && effect.dataBase64 === undefined) {
      after = { kind: 'absent' }
    } else return undefined
    result.push({ key: effect.key, root: effect.root, rootAbs: effect.rootAbs, abs: effect.abs, rel: effect.rel, operation: effect.operation, prior, after })
  }
  return result
}

function receiptFilesDigest(effects) {
  const files = receiptFileExpectations(effects)
  return files === undefined ? undefined : receiptDigest({ format: 'dshsync/desktop-receipt-files@1', files })
}

function receiptLeafDigest(leaves) {
  if (!Array.isArray(leaves) || !leaves.every((leaf) => isPlainObject(leaf) && stringList(leaf.segments) && isPlainObject(leaf.after))) return undefined
  return receiptDigest({ format: 'dshsync/desktop-receipt-leaves@1', leaves: leaves.map(({ segments, after }) => ({ segments, after })) })
}

function receiptRowExpectations(deferred) {
  try {
    if (!Array.isArray(deferred?.rows) || !Array.isArray(deferred?.unset)) return undefined
    const rows = deferred.rows.map((change) => ({
      action: 'row', id: change.id, name: change.name, created: change.patch === 'create',
      leavesDigest: receiptLeafDigest(leavesForChange(change.config, {})),
    }))
    const unsets = deferred.unset.map((unset) => ({
      action: 'unset', id: unset.rowId, field: unset.field, leavesDigest: receiptLeafDigest(unset.beforeLeaves),
    }))
    const result = [...rows, ...unsets]
    if (!result.every((item) => typeof item.id === 'string' && typeof item.leavesDigest === 'string'
      && (item.action !== 'unset' || typeof item.field === 'string'))) return undefined
    return result
  } catch { return undefined }
}

function receiptRowsCovered(expected, effects) {
  if (!Array.isArray(expected) || !Array.isArray(effects)) return false
  const used = new Set()
  for (const item of expected) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || typeof item.leavesDigest !== 'string') return false
    const index = effects.findIndex((effect, position) => !used.has(position) && isPlainObject(effect)
      && effect.applied === true && effect.rowId === item.id && receiptLeafDigest(effect.leaves) === item.leavesDigest
      && (item.action === 'row'
        ? effect.unset === undefined && effect.name === item.name && effect.created === item.created
        : item.action === 'unset' && typeof item.field === 'string' && isDeepStrictEqual(effect.unset, [item.field])))
    if (index === -1) return false
    used.add(index)
  }
  return true
}

function receiptReplayDigest(deferred) {
  if (!isPlainObject(deferred) || !Array.isArray(deferred.rows) || !deferred.rows.every(isPlainObject)
    || !Array.isArray(deferred.unset) || !deferred.unset.every(isPlainObject)
    || !Array.isArray(deferred.enablement) || !deferred.enablement.every(isPlainObject)
    || !(deferred.expectedOrder === null || stringList(deferred.expectedOrder))) return undefined
  const files = receiptFileExpectations(deferred.files)
  if (files === undefined) return undefined
  return receiptDigest({
    format: 'dshsync/desktop-receipt-replay@1', rows: deferred.rows, unset: deferred.unset,
    enablement: deferred.enablement, expectedOrder: deferred.expectedOrder, files,
  })
}

function receiptApprovalDigest(record) {
  return receiptDigest({
    format: 'dshsync/desktop-receipt-approval@2',
    schema: record.schema,
    id: record.id,
    direction: record.direction,
    planRevision: record.planRevision,
    dshVersion: record.dshVersion,
    mode: record.mode,
    reason: record.reason,
    createdAt: record.createdAt,
    bootId: record.bootId,
    release: record.release,
    beforeDigest: record.before?.digest,
    requestSummary: record.requestSummary,
    targetProof: record.after?.inventory,
    replay: {
      version: record.receiptReplay?.version,
      planDigest: record.receiptReplay?.planDigest,
      filesDigest: record.receiptReplay?.filesDigest,
      rows: record.receiptReplay?.rows,
    },
  })
}

function receiptBindingDigest(record) {
  const material = {
    format: 'dshsync/desktop-receipt-binding@1',
    schema: record.schema,
    identity: journalIdentity(record),
    committedAt: record.committedAt ?? null,
    bootId: record.bootId ?? null,
    release: record.release ?? null,
    requestSummary: record.requestSummary,
    effects: record.effects,
    targetProof: record.after?.inventory,
    receiptApproval: record.receiptApproval,
    receiptReplay: record.receiptReplay,
    afterDigest: record.after?.digest,
    afterModes: record.after?.modes,
    verification: record.verification,
  }
  return receiptDigest(material)
}

function verifiedReceiptBinding(record) {
  try {
    if (receiptCandidate(record) === undefined) return undefined
    return { version: 1, digest: receiptBindingDigest(record) }
  } catch { return undefined }
}

function ordinaryProofMaterial(record) {
  return {
    format: 'dshsync/desktop-ordinary-proof@1',
    schema: record.schema,
    id: record.id,
    direction: record.direction,
    planRevision: record.planRevision,
    dshVersion: record.dshVersion,
    mode: record.mode,
    reason: record.reason ?? null,
    createdAt: record.createdAt,
    committedAt: record.committedAt ?? null,
    bootId: record.bootId ?? null,
    release: record.release ?? null,
    before: record.before,
    after: record.after,
    effects: record.effects,
    requestSummary: record.requestSummary,
    verification: record.verification,
    state: record.state,
  }
}

function ordinaryLegacyProofMaterial(record) {
  const { state, ...material } = ordinaryProofMaterial(record)
  return material
}

function ordinaryProofDigest(record) {
  return receiptDigest(ordinaryProofMaterial(record))
}

function ordinaryLegacyProofDigest(record) {
  return receiptDigest(ordinaryLegacyProofMaterial(record))
}

function ordinaryPlanBinding(record) {
  try {
    if (record.direction !== 'apply'
      || !isPlainObject(record.requestSummary?.semanticIdentity)
      || record.reason === 'row-not-yet-addressable'
      || record.receiptApproval !== undefined || record.receiptReplay !== undefined
      || record.effects?.deferredPlan !== undefined) return undefined
    return { version: 2, digest: ordinaryProofDigest(record) }
  } catch { return undefined }
}

function ordinaryProofBinding(record) {
  try {
    if (record.state !== 'committed' || record.direction !== 'apply'
      || record.ordinaryProofProtocol !== ORDINARY_PROOF_PROTOCOL
      || record.reason === 'row-not-yet-addressable'
      || record.receiptBinding !== undefined || record.receiptApproval !== undefined || record.receiptReplay !== undefined
      || record.effects?.deferredPlan !== undefined
      || !isPlainObject(record.requestSummary?.semanticIdentity)
      || record.verification?.ok !== true) return undefined
    return { version: 2, digest: ordinaryProofDigest(record) }
  } catch { return undefined }
}

function ordinaryPlanContinuous(journal) {
  const marked = journal?.ordinaryProofProtocol !== undefined || journal?.ordinaryPlanBinding !== undefined
  if (!marked) return true
  if (journal.ordinaryProofProtocol !== ORDINARY_PROOF_PROTOCOL) return false
  return ordinaryPlanContinuityDigest(journal)
}

function ordinaryPlanContinuityDigest(journal) {
  const binding = journal?.ordinaryPlanBinding
  if (!isPlainObject(binding) || binding.version !== 2 || typeof binding.digest !== 'string') return false
  try { return binding.digest === ordinaryProofDigest(journal) } catch { return false }
}

function strictDeferredJournal(journal) {
  return journal?.reason === 'row-not-yet-addressable' && !ordinaryMarked(journal)
}

function ordinaryContinuityRefusal(journal) {
  const markedOrdinary = ordinaryMarked(journal)
  if (markedOrdinary && hasDeferredEvidence(journal)) {
    return {
      ok: false,
      status: 'needs-attention',
      code: 'operation-record-invalid',
      message: 'the pending transaction mixes ordinary and deferred evidence; its journal and current files were preserved',
      transaction: journalIdentity(journal),
    }
  }
  if (strictDeferredJournal(journal)) return undefined
  if (ordinaryMarked(journal) && !ordinaryPlanContinuous(journal)) {
    return {
      ok: false,
      status: 'needs-attention',
      code: 'operation-record-invalid',
      message: 'the pending ordinary transaction carries residual proof evidence that does not match its approved plan; its journal and current files were preserved',
      transaction: journalIdentity(journal),
    }
  }
  if (ordinaryPlanContinuous(journal)) return undefined
  return {
    ok: false,
    status: 'needs-attention',
    code: 'operation-record-invalid',
    message: 'the pending ordinary transaction no longer matches its approved plan; its journal and current files were preserved',
    transaction: journalIdentity(journal),
  }
}

function withOrdinaryPlanBinding(journal) {
  const bound = ordinaryPlanBinding(journal)
  if (bound === undefined) return journal
  return { ...journal, ordinaryProofProtocol: ORDINARY_PROOF_PROTOCOL, ordinaryPlanBinding: bound }
}

async function writeJournal(profileDir, journal) {
  const marked = journal?.ordinaryProofProtocol !== undefined || journal?.ordinaryPlanBinding !== undefined
  await writeJournalRecord(profileDir, marked ? withOrdinaryPlanBinding(journal) : journal)
}

async function beginBoundJournal(profileDir, journal) {
  const bound = withOrdinaryPlanBinding(journal)
  Object.assign(journal, bound)
  await beginJournal(profileDir, journal)
}

function withOrdinaryProofBinding(committed) {
  const binding = ordinaryProofBinding(committed)
  return binding === undefined ? committed : { ...committed, ordinaryProofBinding: binding }
}

function committedReceipt(record) {
  const binding = record?.receiptBinding
  if (!isPlainObject(binding) || binding.version !== 1 || typeof binding.digest !== 'string') return undefined
  try {
    if (binding.digest !== receiptBindingDigest(record)) return undefined
    return receiptCandidate(record)
  } catch { return undefined }
}

function ordinaryEvidenceFields(record) {
  return {
    protocol: record?.ordinaryProofProtocol !== undefined,
    plan: record?.ordinaryPlanBinding !== undefined,
    proof: record?.ordinaryProofBinding !== undefined,
  }
}

function ordinaryMarked(record) {
  const fields = ordinaryEvidenceFields(record)
  return fields.protocol || fields.plan || fields.proof
}

function deferredEvidenceFields(record) {
  return {
    reason: record?.reason === 'row-not-yet-addressable',
    binding: record?.receiptBinding !== undefined,
    approval: record?.receiptApproval !== undefined,
    replay: record?.receiptReplay !== undefined,
    plan: record?.effects?.deferredPlan !== undefined,
  }
}

function hasDeferredEvidence(record) {
  const fields = deferredEvidenceFields(record)
  return fields.reason || fields.binding || fields.approval || fields.replay || fields.plan
}

async function ordinaryCommittedProof(profileDir, record, validReceipt = false) {
  if (!isPlainObject(record)) return undefined
  if (record.reason === 'row-not-yet-addressable' && validReceipt) return undefined
  const protocol = record.ordinaryProofProtocol
  const mixedResidue = hasDeferredEvidence(record)
  if (protocol === undefined) {
    if (record.reason === 'row-not-yet-addressable' && record.ordinaryProofBinding === undefined) return undefined
    return ordinaryMarked(record) || mixedResidue
      ? { verificationState: 'unverified' }
      : undefined
  }
  const unverified = { verificationState: 'unverified' }
  if (mixedResidue) return unverified
  const legacyBound = protocol === LEGACY_ORDINARY_PROOF_PROTOCOL
  if (!legacyBound && protocol !== ORDINARY_PROOF_PROTOCOL) return unverified
  const binding = record.ordinaryProofBinding
  const bindingVersion = legacyBound ? 1 : 2
  if (!isPlainObject(binding) || binding.version !== bindingVersion || typeof binding.digest !== 'string') return unverified
  if (record.state !== 'committed' || record.direction !== 'apply') return unverified
  try {
    const identity = journalIdentity(record)
    const digest = /^sha256:[0-9a-f]{64}$/
    const semantic = record.requestSummary?.semanticIdentity
    const expectedBindingDigest = legacyBound ? ordinaryLegacyProofDigest(record) : ordinaryProofDigest(record)
    if (binding.digest !== expectedBindingDigest
      || !digest.test(binding.digest)
      || ![identity.id, identity.planRevision, identity.dshVersion, identity.direction].every((value) => typeof value === 'string' && value.length > 0)
      || record.requestSummary?.planRevision !== identity.planRevision
      || !isPlainObject(semantic)
      || ![identity.approvedSnapshotDigest, identity.approvedLocalDigest, identity.expectedAfterSnapshotDigest]
        .every((value) => typeof value === 'string' && digest.test(value))
      || !digest.test(identity.rawBeforeDigest) || !digest.test(identity.rawAfterDigest)
      || !isPlainObject(record.before) || !ordinaryImage(record.before)
      || !isPlainObject(record.after) || !ordinaryImage(record.after)
      || filesDigest(record.before.files) !== identity.rawBeforeDigest
      || record.before.digest !== identity.rawBeforeDigest
      || filesDigest(record.after.files) !== identity.rawAfterDigest
      || record.after.digest !== identity.rawAfterDigest
      || !isPlainObject(record.verification) || record.verification.ok !== true
      || !Array.isArray(record.verification.mismatches) || record.verification.mismatches.length !== 0) return unverified
    if (!(await ordinaryProofCurrentState(profileDir, record))) return unverified
    return {
      identityVersion: identity.identityVersion,
      id: identity.id,
      direction: identity.direction,
      planRevision: identity.planRevision,
      dshVersion: identity.dshVersion,
      approvedSnapshotDigest: identity.approvedSnapshotDigest,
      approvedLocalDigest: identity.approvedLocalDigest,
      expectedAfterSnapshotDigest: identity.expectedAfterSnapshotDigest,
      rawBeforeDigest: identity.rawBeforeDigest,
      rawAfterDigest: identity.rawAfterDigest,
      verificationState: 'verified',
    }
  } catch { return unverified }
}

async function ordinaryProofCurrentState(profileDir, record) {
  try {
    const current = await readStateFiles(profileDir)
    if (!isPlainObject(record.after?.modes) || filesDigest(current.files) !== record.after.digest) return false
    for (const name of PROFILE_FILES) {
      if (current.modes[name] !== record.after.modes[name]) return false
    }
    const effects = hydrateFileEffects(record.effects?.files ?? [])
    for (const effect of effects) {
      if (!(await portableWriteUnchanged(effect))) return false
    }
    return true
  } catch { return false }
}

function ordinaryImage(image) {
  return !Array.isArray(image.files) && isPlainObject(image.files)
    && Object.keys(image.files).every((name) => PROFILE_FILES.includes(name)
      && (image.files[name] === undefined || typeof image.files[name] === 'string'))
    && !Array.isArray(image.modes) && isPlainObject(image.modes)
    && Object.keys(image.modes).every((name) => PROFILE_FILES.includes(name)
      && Number.isInteger(image.modes[name]) && image.modes[name] >= 0 && image.modes[name] <= 0o777)
    && Object.entries(image.files).every(([name, text]) => text === undefined
      ? !Object.hasOwn(image.modes, name)
      : Object.hasOwn(image.modes, name))
}

function expectedTransactionRefusal(journal, expected) {
  if (expected === null || expected === undefined) return undefined
  if (typeof expected !== 'object') return refusal('invalid-request', 'expectedTransaction must be an object')
  const current = journalIdentity(journal)
  if (current === null) return refusal('desktop-transaction-mismatch', 'there is no pending transaction to bind')
  for (const field of ['id', 'direction', 'planRevision', 'dshVersion', 'state', 'startedAt', 'envelopeDigest', 'approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest', 'rawBeforeDigest', 'rawAfterDigest', 'mode', 'reason']) {
    if (expected[field] === undefined) continue
    if (current[field] === null && expected[field] !== null) {
      return refusal('desktop-transaction-unverified', `the journal has no ${field}; an older unbound record cannot be recovered under a caller identity`)
    }
    if (field === 'envelopeDigest') {
      // Identity version 0 callers persisted the legacy double-prefix digest;
      // both representations of the same journal keep their binding valid.
      if (expected[field] === current[field]
        || expected[field] === current.legacyEnvelopeDigest) continue
      return refusal('desktop-transaction-mismatch', "the pending transaction envelopeDigest does not match the caller's expected identity")
    }
    if (expected[field] !== current[field]) {
      return refusal('desktop-transaction-mismatch', `the pending transaction ${field} does not match the caller's expected identity`)
    }
  }
  return undefined
}

function planJournalEffects(plan) {
  return {
    dependencies: plan.manifest.effects.dependencies,
    bundles: plan.manifest.effects.bundles,
    managedBundles: plan.manifest.effects.managedBundles,
    rows: plan.rowEffects,
    builds: plan.workspace.added,
    files: serializeFileEffects(plan.fileEffects),
    ...(plan.profileRows?.effect === undefined ? {} : { profilePatch: plan.profileRows.effect }),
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
  // Only the exact restored lockfile (or a lockfile-free manifest) may rebuild
  // the previous tree; an unfrozen fallback would silently resolve new bytes.
  const run = await runProfilePnpm({ runner, pnpmPath, profileDir, frozen: hadLockfile, timeoutMs })
  if (run.exitCode === 0) return { ok: true }
  return { ok: false, message: (run.stderr ?? run.stdout ?? '').trim().split('\n').slice(-3).join(' | ') }
}

async function writeProfileFiles(profileDir, files, modes = {}) {
  for (const name of PROFILE_FILES) {
    const path = join(profileDir, name)
    if (files[name] === undefined) await rm(path, { force: true })
    else await writeFileAtomic(path, files[name], { mode: modes[name] ?? 0o600 })
  }
}

/**
 * Proves the actual on-disk slot before any inverse mutation. `expected`
 * describes the physical identity recorded for one side of the effect; an
 * expected absence must also be physically absent, not merely missing from the
 * inventory, so an untracked occupant under the slot path refuses the inverse.
 */
async function slotMatchesEffect(slot, expected, { inventory, profileDir, fingerprintPackage }) {
  const slotPath = join(profileDir, 'node_modules', slot)
  let manifest
  try { manifest = JSON.parse(await readFile(join(slotPath, 'package.json'), 'utf8')) } catch {
    // Physically absent only when the whole slot path is gone; a manifest-less
    // directory is an occupant the inventory may not report. A historical
    // byte backup is NOT evidence of current ownership: an unexpected
    // manifest-less occupant refuses the inverse.
    return (await optionalLstat(slotPath)) === undefined && expected === undefined
  }
  if (expected === undefined || typeof expected.fingerprint !== 'string') return false
  let fingerprint
  try { fingerprint = await fingerprintPackage(await realpath(slotPath)) } catch { fingerprint = undefined }
  const plugin = (inventory?.plugins ?? []).find((candidate) => (candidate.slot ?? candidate.name) === slot)
  const actual = {
    version: manifest.version,
    fingerprint,
    ...(plugin?.version === manifest.version && plugin?.source !== undefined ? { source: plugin.source } : {}),
  }
  return identityMatches(actual, expected)
}

/** Match physical absence or the fingerprinted before image at an interrupted removal boundary. */
async function slotMatchesOwnResidue(slot, afterExpected, { inventory, profileDir, fingerprintPackage, beforeExpected }) {
  const slotPath = join(profileDir, 'node_modules', slot)
  let manifest
  try { manifest = JSON.parse(await readFile(join(slotPath, 'package.json'), 'utf8')) } catch {
    // Only physical absence is transaction-owned: a manifest-less directory
    // can be a legitimate local folder populated after the interruption.
    return (await optionalLstat(slotPath)) === undefined
  }
  if (afterExpected !== undefined && manifest.version === afterExpected.version) return false
  let fingerprint
  try { fingerprint = await fingerprintPackage(await realpath(slotPath)) } catch { fingerprint = undefined }
  if (afterExpected !== undefined && fingerprint === afterExpected.fingerprint) return false
  if (beforeExpected !== undefined) {
    return manifest.version === beforeExpected.version && typeof beforeExpected.fingerprint === 'string' && fingerprint === beforeExpected.fingerprint
  }
  return false
}

async function rollbackTo({ journal, profileDir, runner, pnpmPath, timeoutMs, readInventory, reason, requireLoadedOrigin = true, fingerprintPackage = undefined }) {
  const loadedOriginRequired = journal.mode === 'live' ? requireLoadedOrigin : false
  try {
    const packageInventory = await readInventory()
    for (const effect of journal.effects.dependencies ?? []) {
      const slot = effect.slot ?? effect.name
      const afterExpected = effect.afterVersion === undefined ? undefined
        : { version: effect.afterVersion, fingerprint: effect.afterFingerprint, source: effect.afterSource }
      const beforeExpected = effect.beforeVersion === undefined ? undefined
        : { version: effect.beforeVersion, fingerprint: effect.beforeFingerprint, source: effect.beforeSource }
      const proof = { inventory: packageInventory, profileDir, fingerprintPackage }
      let matches
      if (journal.direction === 'undo') {
        // Compensation restores the committed after image. It can start from
        // either that image or the exact undo target before image (including
        // physical absence for a clean-install undo); a third state refuses.
        matches = await slotMatchesEffect(slot, afterExpected, proof)
          || await slotMatchesEffect(slot, beforeExpected, proof)
      } else {
        const afterOk = await slotMatchesEffect(slot, afterExpected, proof)
        const ownBoundary = journal.state === 'applying'
          && effect.removalBoundary === true
        const beforeOk = ownBoundary
          && await slotMatchesOwnResidue(slot, afterExpected, { inventory: packageInventory, profileDir, fingerprintPackage, beforeExpected })
          || await slotMatchesEffect(slot, beforeExpected, proof)
        const ownedOk = effect.installerImage?.fingerprint !== undefined
          && await slotMatchesEffect(slot, effect.installerImage, proof)
        matches = afterOk || beforeOk || ownedOk
      }
      if (!matches) {
        return {
          ok: false, status: 'rollback-failed', code: 'package-third-state',
          message: `slot ${slot} is a newer state; rollback refused before mutation`,
          previousUsable: false,
        }
      }
    }
  } catch (error) {
    return {
      ok: false, status: 'rollback-failed', code: 'rollback-failed',
      message: `the rollback could not prove the actual package state: ${String(error.message ?? error)}`,
      previousUsable: false,
    }
  }
  try {
    const currentControl = await readStateFiles(profileDir)
    let controlConflict = false
    for (const name of PROFILE_FILES) {
      const beforeText = journal.before.files?.[name]
      const beforeMode = journal.before.modes?.[name] ?? 0o600
      const currentText = currentControl.files?.[name]
      const currentMode = currentControl.modes?.[name]
      if (currentText === beforeText && (beforeText === undefined || currentMode === beforeMode)) continue
      const afterText = journal.after?.files?.[name]
      const afterMode = journal.after?.modes?.[name]
      if (afterText === undefined || currentText !== afterText
        || (afterMode !== undefined && currentMode !== afterMode)) { controlConflict = true; break }
    }
    if (controlConflict) {
      return {
        ok: false, status: 'rollback-failed', code: 'control-file-third-state',
        message: 'a profile control file was edited after this transaction; the newer file was preserved',
        previousUsable: false,
      }
    }
    const fileEffects = hydrateFileEffects(journal.effects.files ?? [])
      .filter((effect) => effect.inflight === true || effect.applied === true || effect.applied === undefined)
    try {
      if (journal.direction === 'undo') await precheckPortableAfterRestoration(fileEffects)
      else await precheckPortableRestoration(fileEffects)
    } catch (error) {
      return { ok: false, status: 'rollback-failed', code: 'rollback-failed', message: String(error.message ?? error), previousUsable: false }
    }
    await writeJournal(profileDir, { ...journal, state: 'rolling-back', rollbackReason: reason })
    for (const name of PROFILE_FILES) {
      const beforeText = journal.before.files?.[name]
      const beforeMode = journal.before.modes?.[name] ?? 0o600
      if (currentControl.files?.[name] === beforeText && (beforeText === undefined || currentControl.modes?.[name] === beforeMode)) continue
      const path = join(profileDir, name)
      if (beforeText === undefined) await rm(path, { force: true })
      else await writeFileAtomic(path, beforeText, { mode: beforeMode })
    }
    if (journal.direction === 'undo') {
      await restorePortableWritesAfter(fileEffects)
    } else {
      await restorePortableWrites(fileEffects)
    }
    const filesRestored = journal.direction === 'undo'
      ? await portableWritesApplied(fileEffects)
      : await portableWritesRestored(fileEffects)
    const repair = await repairInstall({ journal, profileDir, runner, pnpmPath, timeoutMs })
    if (repair.ok === false || !filesRestored) {
      await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackReason: reason })
      return {
        ok: false, status: 'rollback-failed', code: 'rollback-failed',
        message: repair.ok === false
          ? `the profile files were restored but the previous package tree could not be reinstalled: ${repair.message}`
          : 'the portable files did not return to their prior state',
        previousUsable: false,
      }
    }
    let inventory = await readInventory()
    let bytesRestored = false
    for (const effect of journal.effects.dependencies ?? []) {
      if (journal.direction !== 'apply') break
      if (effect.byteBackup === undefined || effect.beforeFingerprint === undefined) continue
      const slot = effect.slot ?? effect.name
      const plugin = (inventory.plugins ?? []).find((candidate) => (candidate.slot ?? candidate.name) === slot)
      if (plugin?.contentFingerprint !== effect.beforeFingerprint) {
        await restoreLiveSlotBytes(profileDir, effect.byteBackup, slot)
        bytesRestored = true
      }
    }
    if (bytesRestored) inventory = await readInventory()
    const verification = verifyInventoryProof(journal.before.inventory, inventory, { requireLoadedOrigin: loadedOriginRequired })
    if (verification.ok === false) {
      await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackReason: reason, verification })
      return {
        ok: false, status: 'rollback-failed', code: 'previous-state-mismatch',
        previousUsable: false, verification,
      }
    }
    const record = { ...journal, state: 'rolled-back', rolledBackAt: new Date().toISOString(), verification }
    await writeRecord(profileDir, 'rollback', record)
    await deleteJournal(profileDir)
    return { ok: true, status: 'rolled-back', previousUsable: true, verification, transactionId: journal.id }
  } catch (error) {
    await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackError: String(error.message ?? error) }).catch(() => undefined)
    return { ok: false, status: 'rollback-failed', code: 'rollback-failed', message: String(error.message ?? error), previousUsable: false }
  }
}

export function createDesktopTransaction(options = {}) {
  const {
    profileDir, roots, release, stageRoot, runner, readInventory, fingerprintPackage, host,
    now = () => new Date(), newId = newTransactionId, isProcessAlive = defaultIsProcessAlive,
    isProcessGroupAlive = defaultIsProcessGroupAlive, scanProcesses = defaultScanProcesses, bootId,
    timeoutMs, lockWaitMs = DEFAULT_MANAGED_LOCK_WAIT_MS, testHooks = {}, runningHostProvider,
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
  const ctx = { profileDir, roots, release, stageRoot, runner, readInventory, fingerprintPackage, host, now, newId, isProcessAlive, isProcessGroupAlive, scanProcesses, bootId, timeoutMs, lockWaitMs, runningHostProvider }

  async function inventoryNow() {
    return host !== undefined ? await host.inventory() : await readInventory()
  }

  async function localDigest() {
    return (await readStateFiles(profileDir)).digest
  }

  async function diskSlotIdentity(slot, inventory) {
    const slotPath = join(profileDir, 'node_modules', slot)
    let manifest
    try { manifest = JSON.parse(await readFile(join(slotPath, 'package.json'), 'utf8')) } catch { return undefined }
    let fingerprint
    try { fingerprint = await fingerprintPackage(await realpath(slotPath)) } catch { fingerprint = undefined }
    const plugin = (inventory?.plugins ?? []).find((candidate) => (candidate.slot ?? candidate.name) === slot)
    return {
      version: manifest.version,
      fingerprint,
      ...(plugin?.version === manifest.version && plugin?.source !== undefined ? { source: plugin.source } : {}),
    }
  }

  async function withOwnership(operation) {
    await mkdir(join(profileDir, '.dshsync'), { recursive: true, mode: 0o700 })
    return await withProfileLock(join(profileDir, '.dshsync'), {
      isProcessAlive, isProcessGroupAlive, waitMs: lockWaitMs,
    }, operation)
  }

  async function exclusive(status, operation) {
    try {
      return await withOwnership(operation)
    } catch (error) {
      if (error?.code !== 'lock-timeout') throw error
      return {
        ok: false, status, code: 'lock-timeout',
        refusals: [refusal('lock-timeout', String(error.message ?? error))], targetUntouched: true,
      }
    }
  }

  function attemptMatches(attempt, input) {
    return isPlainObject(input) && typeof input.planRevision === 'string'
      && typeof input.token === 'string' && attempt?.planRevision === input.planRevision
      && attempt.token === input.token
  }

  function syncSemanticIdentity(value) {
    if (!isPlainObject(value) || SYNC_SEMANTIC_FIELDS.some((field) => typeof value[field] !== 'string'
      || !/^sha256:[0-9a-f]{64}$/.test(value[field]))) return undefined
    return Object.fromEntries(SYNC_SEMANTIC_FIELDS.map((field) => [field, value[field]]))
  }

  async function beginSyncAttempt(input) {
    return await exclusive('unknown', async () => {
      if (!isPlainObject(input) || typeof input.planRevision !== 'string'
        || input.planRevision.length === 0 || input.planRevision.length > 512) {
        return { status: 'rejected', code: 'sync-attempt-invalid' }
      }
      const { attempt, invalid } = await readSyncAttempt(profileDir)
      if (invalid) return { status: 'unknown', code: 'sync-attempt-unreadable' }
      if (attempt?.state === 'authorized' && attempt.planRevision === input.planRevision) {
        return { status: 'authorized', token: attempt.token }
      }
      if (attempt !== null && attempt.state !== 'acknowledged') {
        return { status: 'rejected', code: 'sync-attempt-pending' }
      }
      if (attempt?.planRevision === input.planRevision) {
        return { status: 'rejected', code: 'sync-attempt-retired' }
      }
      const token = randomUUID()
      await writeSyncAttempt(profileDir, { planRevision: input.planRevision, token, state: 'authorized' })
      return { status: 'authorized', token }
    })
  }

  async function verifiedSyncRollback(attempt) {
    if (!['running', 'rolled-back'].includes(attempt?.state)
      || typeof attempt.executionId !== 'string' || typeof attempt.dshVersion !== 'string' || attempt.dshVersion.length === 0
      || !['live', 'offline'].includes(attempt.mode)
      || !/^sha256:[0-9a-f]{64}$/.test(attempt.expectedLocalDigest ?? '')
      || !isPlainObject(attempt.semanticIdentity)) return null
    if (!syncSemanticIdentity(attempt.semanticIdentity)) return null
    const { journal, invalid: journalInvalid } = await readJournal(profileDir)
    if (journalInvalid || journal !== null) return null
    const { record, invalid } = await readRecordEvidence(profileDir, 'rollback')
    if (invalid || !record || record.state !== 'rolled-back' || record.direction !== 'apply'
      || typeof record.id !== 'string' || record.id.length === 0
      || record.planRevision !== attempt.planRevision || record.requestSummary?.planRevision !== attempt.planRevision
      || record.dshVersion !== attempt.dshVersion || record.mode !== attempt.mode
      || record.syncAttemptExecutionId !== attempt.executionId
      || record.before?.digest !== attempt.expectedLocalDigest || record.verification?.ok !== true
      || !Array.isArray(record.verification.mismatches) || record.verification.mismatches.length !== 0
      || SYNC_SEMANTIC_FIELDS.some((field) => record.requestSummary?.semanticIdentity?.[field] !== attempt.semanticIdentity[field])
      || (attempt.state === 'rolled-back' && attempt.rollbackTransactionId !== record.id)
      || !isPlainObject(record.before?.files)) return null
    try { if (filesDigest(record.before.files) !== attempt.expectedLocalDigest) return null } catch { return null }
    const { record: committed, invalid: commitInvalid } = await readRecordEvidence(profileDir, 'committed')
    if (commitInvalid) return null
    if (committed && ![committed.planRevision, committed.requestSummary?.planRevision]
      .some((revision) => typeof revision === 'string' && revision.length > 0)) return null
    if (committed?.planRevision === attempt.planRevision || committed?.requestSummary?.planRevision === attempt.planRevision) return null
    return record
  }

  async function retireSyncAttempt(input) {
    return await exclusive('unknown', async () => {
      let { attempt, invalid } = await readSyncAttempt(profileDir)
      if (invalid) return { status: 'unknown', code: 'sync-attempt-unreadable' }
      if (!attemptMatches(attempt, input)) return { status: 'unknown', code: 'sync-attempt-mismatch' }
      if (attempt.state === 'running' || attempt.state === 'rolled-back') {
        const rollback = await verifiedSyncRollback(attempt)
        if (!rollback) return { status: 'effect-possible', code: 'sync-attempt-unverified' }
        if (attempt.state === 'running') {
          attempt = { ...attempt, state: 'rolled-back', rollbackTransactionId: rollback.id }
          await writeSyncAttempt(profileDir, attempt)
        }
      }
      if (!['authorized', 'rolled-back', 'retired'].includes(attempt.state)) return { status: 'effect-possible', code: 'sync-attempt-unverified' }
      if (await pendingJournalRefusal() !== undefined) return { status: 'effect-possible', code: 'transaction-pending' }
      const { record: committed, invalid: commitInvalid } = await readRecordEvidence(profileDir, 'committed')
      if (commitInvalid) return { status: 'unknown', code: 'desktop-commit-unreadable' }
      if (committed && ![committed.planRevision, committed.requestSummary?.planRevision]
        .some((revision) => typeof revision === 'string' && revision.length > 0)) {
        return { status: 'unknown', code: 'desktop-commit-unverified' }
      }
      if (committed?.planRevision === attempt.planRevision || committed?.requestSummary?.planRevision === attempt.planRevision) {
        return { status: 'effect-possible', code: 'sync-attempt-committed' }
      }
      if (attempt.state !== 'retired') await writeSyncAttempt(profileDir, { ...attempt, state: 'retired' })
      return { status: 'retired', planRevision: attempt.planRevision, token: attempt.token }
    })
  }

  async function acknowledgeSyncAttempt(input) {
    return await exclusive('unknown', async () => {
      let { attempt, invalid } = await readSyncAttempt(profileDir)
      if (invalid) return { status: 'unknown', code: 'sync-attempt-unreadable' }
      if (!attemptMatches(attempt, input)) return { status: 'unknown', code: 'sync-attempt-mismatch' }
      if (attempt.state !== 'acknowledged' && await pendingJournalRefusal() !== undefined) {
        return { status: 'unknown', code: 'sync-attempt-unverified' }
      }
      if (attempt.state === 'running' || attempt.state === 'rolled-back') {
        const rollback = await verifiedSyncRollback(attempt)
        if (rollback) {
          if (attempt.state === 'running') {
            attempt = { ...attempt, state: 'rolled-back', rollbackTransactionId: rollback.id }
            await writeSyncAttempt(profileDir, attempt)
          }
        } else {
          if (attempt.state === 'rolled-back') return { status: 'unknown', code: 'sync-attempt-unverified' }
          const committed = await readRecord(profileDir, 'committed')
          if (committed?.state !== 'committed'
            || (committed.planRevision !== attempt.planRevision && committed.requestSummary?.planRevision !== attempt.planRevision)
            || (typeof attempt.executionId === 'string'
              && (committed.planRevision !== attempt.planRevision || committed.requestSummary?.planRevision !== attempt.planRevision
                || committed.syncAttemptExecutionId !== attempt.executionId || committed.dshVersion !== attempt.dshVersion
                || committed.mode !== attempt.mode))) {
            return { status: 'unknown', code: 'sync-attempt-unverified' }
          }
        }
      }
      await writeSyncAttempt(profileDir, { ...attempt, state: 'acknowledged' })
      return { status: 'acknowledged' }
    })
  }

  async function pendingJournalRefusal() {
    const { journal, invalid } = await readJournal(profileDir)
    if (journal === null && !invalid) return undefined
    return refusal('transaction-pending',
      invalid ? 'an unreadable transaction journal must be recovered before another apply'
        : `the pending ${journal.direction} transaction ${String(journal.id)} must be completed or recovered first`)
  }

  function currentBootId() {
    return host?.bootId ?? bootId
  }


  const requireLoadedOrigin = options.runtimeProof !== 'disk'
  let observedLoadedActivation = false
  const verifyProof = (proof, inventory, activationMode = 'advance') => verifyInventoryProof(proof, inventory, {
    requireLoadedOrigin: requireLoadedOrigin || observedLoadedActivation, activationMode,
  })

  async function preflight(input) {
    const normalized = normalizeRequest(input)
    if (normalized.ok === false) {
      const code = normalized.code ?? 'invalid-request'
      return { ok: false, code, refusals: [refusal(code, normalized.message)], evidence: { mode: host !== undefined ? 'live' : 'offline' } }
    }
    const request = normalized.request
    const refusals = []
    const mode = host !== undefined ? 'live' : 'offline'
    const evidence = { mode }
    if (refusals.length > 0) {
      return { ok: false, code: refusals[0].code, refusals, evidence }
    }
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
    for (const unset of request.rows.unset) {
      const blocked = unsetPolicyRefusal(unset, request, inventory)
      if (blocked !== undefined) refusals.push(blocked)
    }
    const rowConfigById = new Map([
      ...(request.rows.rows ?? []).map((row) => [row.id, row.config]),
      ...(inventory.rows ?? []).map((row) => [row.id, row.config]),
    ])
    for (const change of request.rows.changes ?? []) {
      if (change?.changed === false || !isPlainObject(change.config)) continue
      const checked = leavesForChangeChecked(change.config, rowConfigById.get(change.id) ?? {})
      if (checked.ok === false) refusals.push(refusal(checked.code, checked.message))
    }
    if (refusals.length > 0) return { ok: false, code: refusals[0].code, refusals, evidence }

    if (mode === 'offline') {
      const toolchain = await verifyReleaseToolchain({ release, runner })
      if (toolchain.ok === false) {
        return { ok: false, code: toolchain.code, refusals: [refusal(toolchain.code, toolchain.message, { expected: toolchain.expected, actual: toolchain.actual })], evidence }
      }
      evidence.toolchain = toolchain.evidence
      const idle = await inspectTarget(profileDir, { isProcessAlive, isProcessGroupAlive, scanProcesses, hostPaths: [profileDir, roots['dsh-home']] })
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
      if (typeof currentBootId() !== 'string' || currentBootId().length === 0) {
        return {
          ok: false, code: 'boot-proof-unavailable',
          refusals: [refusal('boot-proof-unavailable', 'the running Host supplied no validated boot identity')],
          evidence,
        }
      }
      const projected = changedRows(request)
      if (projected.error !== undefined) {
        return { ok: false, code: 'invalid-config', refusals: [refusal('invalid-config', projected.error)], evidence }
      }
      const needsRecomposition = (projected.changes ?? []).length > 0
        || (request.rows.unset ?? []).length > 0
        || (request.rows.deletes ?? []).length > 0
        || request.order.effectiveRows !== undefined || request.order.rows.length > 0
      if (needsRecomposition && host.hmr !== true) {
        return {
          ok: false, code: 'live-hmr-required',
          refusals: [refusal('live-hmr-required', 'this Host profile has no HMR; configuration and row enablement changes would need a restart')],
          evidence,
        }
      }
      if ((projected.changes ?? []).length > 0) {
        const conditional = (projected.changes ?? []).filter((change) => {
          if (typeof change.disabled !== 'boolean') return false
          const row = (inventory.rows ?? []).find((candidate) => candidate.id === change.id)
          return row !== undefined && (row.disabledRaw !== undefined || row.rawDisabled !== undefined
            || row.disabledExpression !== undefined || row.condition !== undefined
            || (row.disabled !== undefined && typeof row.disabled !== 'boolean'))
        })
        if (conditional.length > 0) {
          return {
            ok: false, code: 'row-conditional',
            refusals: conditional.map((change) => refusal('row-conditional', `row ${change.id} has a raw Cordis disabled condition; projected writes must not flatten it`)),
            evidence,
          }
        }
      }
      if ((projected.changes ?? []).length > 0 || (request.rows.unset ?? []).length > 0) {
        const addressable = typeof host.configEditor.entries === 'function' ? host.configEditor.entries() : []
        const ids = new Set(addressable.map((entry) => entry?.options?.id))
        const missing = [...(projected.changes ?? []), ...(request.rows.unset ?? [])]
          .filter((change) => !ids.has(change.id ?? change.rowId)
          && !(change.patch === 'create' && (host.profilePatch !== undefined
            || request.packages.actions.some((action) => action.action === 'install'))))
          .map((change) => ({ id: change.id ?? change.rowId }))
        if (missing.length > 0) {
          return {
            ok: false, code: 'live-row-unavailable',
            refusals: missing.map((change) => refusal('live-row-unavailable', `row ${change.id} is not addressable in the running Host; quit and reopen to apply it`)),
            evidence,
          }
        }
      }
      for (const change of projected.changes ?? []) {
        if (typeof change.disabled === 'boolean' && change.config === undefined) continue
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === change.id)
        if (entry === undefined || change.config === undefined) continue
        const checked = leavesForChangeChecked(change.config, entry.options?.config ?? {})
        if (checked.ok === false) {
          return { ok: false, code: checked.code, refusals: [refusal(checked.code, checked.message)], evidence }
        }
      }
      if (request.order.bundles !== null) {
        const managed = new Set([...request.order.bundles, ...(projected.changes ?? []).map((change) => change.slot).filter(Boolean)])
        const currentOrder = (inventory.bundleOrder ?? []).filter((name) => managed.has(name))
        if (JSON.stringify(currentOrder) !== JSON.stringify(request.order.bundles)
          && typeof host.pluginManager.setBundleEnabled !== 'function') {
          return {
            ok: false, code: 'unsupported-bundle-order-live',
            refusals: [refusal('unsupported-bundle-order-live', 'this Host cannot reorder managed bundle layers live; apply while fully quit instead')],
            evidence,
          }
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
    const planned = await buildPlan({ request, inventory, profileDir, transactionId: 'preflight', roots,
      profilePatch: host?.profilePatch, applyRows: mode !== 'live', activationMode: mode === 'live' ? 'advance' : 'disk' })
    if (planned.ok === false) {
      return { ok: false, code: planned.refusals[0].code, refusals: planned.refusals, evidence }
    }
    if (mode === 'live' && planned.installPlans.length === 0 && planned.liveChanges.some((change) => change.patch === 'create'
      && !host.configEditor.entries().some((entry) => entry?.options?.id === change.id))) {
      return { ok: false, code: 'live-row-unavailable', refusals: [refusal('live-row-unavailable', 'a new row has no uniquely verified installed package slot')], evidence }
    }
    if (request.order.bundles !== null) {
      const current = inventory.bundleOrder ?? []
      const managed = planned.managedNames
      const unmanaged = current.filter((name) => !managed.has(name))
      const requested = request.order.bundles.filter((name) => managed.has(name))
      // Offline can replace managed slots in place; the live Host only disables
      // managed layers and appends them in order, so protected/unmanaged layers
      // must already precede every managed slot for the same effective order.
      let cursor = 0
      const effective = []
      for (const name of current) {
        if (!managed.has(name)) { effective.push(name); continue }
        if (cursor < requested.length) { effective.push(requested[cursor]); cursor += 1 }
      }
      while (cursor < requested.length) { effective.push(requested[cursor]); cursor += 1 }
      const liveAchievable = [...unmanaged, ...requested]
      const hasUnmanagedRequested = request.order.bundles.some((name) => !managed.has(name))
      if (hasUnmanagedRequested && JSON.stringify(request.order.bundles) !== JSON.stringify(effective)) {
        return {
          ok: false, code: 'order-not-expressible',
          refusals: [refusal('order-not-expressible', 'the requested order moves preserved/protected bundle layers away from their target positions')],
          evidence,
        }
      }
      if (mode === 'live' && JSON.stringify(effective) !== JSON.stringify(liveAchievable)) {
        return {
          ok: false, code: 'order-not-expressible',
          refusals: [refusal('order-not-expressible', 'the live Host cannot reach the effective order without moving unmanaged/protected bundle layers')],
          evidence,
        }
      }
    }
    if (mode === 'live' && request.order.bundles === null) {
      const builtIn = new Set((inventory.plugins ?? []).filter((plugin) => plugin.source?.kind === 'built-in').map((plugin) => plugin.slot ?? plugin.name))
      for (const plan of [...planned.installPlans, ...planned.removePlans]) {
        const slot = plan.slot ?? plan.name
        if (plan.action !== 'remove' && (plan.previous === undefined || plan.previous === null)) continue
        const order = inventory.bundleOrder ?? []
        if (!order.includes(slot)) continue
        const protectedNames = new Set((request.target.protectedPackages ?? []).map((entry) => entry?.slot ?? entry))
        const restoration = restorationPlan(order, [slot], { protectedNames, builtIn })
        if (restoration.ok === false) {
          return {
            ok: false, code: 'bundle-order-unrecoverable',
            refusals: [refusal('bundle-order-unrecoverable', `${slot} cannot be restored to its protected-order position on this Host (${restoration.blocked} blocks appending)`)],
            evidence,
          }
        }
        if (restoration.managedSlots.length > 0 && typeof host.pluginManager.setBundleEnabled !== 'function') {
          return {
            ok: false, code: 'bundle-order-unrecoverable',
            refusals: [refusal('bundle-order-unrecoverable', 'this Host cannot toggle the bundles needed to restore the prior enabled order')],
            evidence,
          }
        }
      }
    }
    return { ok: true, evidence, refusals: [], request, inventory, plan: planned }
  }

  async function apply(input) {
    return await exclusive('rejected', async () => {
      const authorization = input?.syncAttempt
      let { attempt, invalid } = await readSyncAttempt(profileDir)
      if (authorization === undefined) {
        if (!invalid && attempt?.planRevision === input?.planRevision) {
          return { status: 'rejected', code: 'sync-attempt-mismatch', targetUntouched: true }
        }
        return await applyUnlocked(input)
      }
      if (invalid) return { status: 'rejected', code: 'sync-attempt-unreadable', targetUntouched: true }
      if (!attemptMatches(attempt, authorization) || input.planRevision !== attempt?.planRevision) {
        return { status: 'rejected', code: 'sync-attempt-mismatch', targetUntouched: true }
      }
      if (attempt.state === 'running' || attempt.state === 'rolled-back') {
        const rollback = await verifiedSyncRollback(attempt)
        if (!rollback) return { status: 'rejected', code: 'sync-attempt-unverified', targetUntouched: true }
        if (input.dshVersion !== attempt.dshVersion || (input.expectedLocalDigest ?? input.localDigest) !== attempt.expectedLocalDigest
          || SYNC_SEMANTIC_FIELDS.some((field) => input.semanticIdentity?.[field] !== attempt.semanticIdentity[field])) {
          return { status: 'rejected', code: 'sync-attempt-mismatch', targetUntouched: true }
        }
        if (attempt.state === 'running') {
          attempt = { ...attempt, state: 'rolled-back', rollbackTransactionId: rollback.id }
          await writeSyncAttempt(profileDir, attempt)
        }
      }
      if (attempt.state !== 'authorized' && attempt.state !== 'rolled-back') {
        return { status: 'rejected', code: attempt.state === 'retired' || attempt.state === 'acknowledged' ? 'sync-attempt-retired' : 'sync-attempt-unverified', targetUntouched: true }
      }
      const localDigest = input.expectedLocalDigest ?? input.localDigest
      const running = {
        ...attempt, state: 'running', executionId: randomUUID(),
        dshVersion: typeof input.dshVersion === 'string' && input.dshVersion.length <= 128 ? input.dshVersion : undefined,
        mode: host === undefined ? 'offline' : 'live',
        expectedLocalDigest: typeof localDigest === 'string' && /^sha256:[0-9a-f]{64}$/.test(localDigest) ? localDigest : undefined,
        semanticIdentity: syncSemanticIdentity(input.semanticIdentity),
      }
      delete running.rollbackTransactionId
      await writeSyncAttempt(profileDir, running)
      const result = await applyUnlocked(input, running.executionId)
      const untouched = result?.status === 'rejected' && result.targetUntouched === true
      let finished = { ...running, state: untouched ? 'authorized' : 'effect-possible' }
      if (result?.rollback?.status === 'rolled-back' && result.rollback.ok === true && result.rollback.previousUsable === true) {
        const rollback = await verifiedSyncRollback(running)
        if (rollback && result.rollback.transactionId === rollback.id) {
          finished = { ...running, state: 'rolled-back', rollbackTransactionId: rollback.id }
        }
      }
      await writeSyncAttempt(profileDir, finished)
      return result
    })
  }

  async function applyUnlocked(input, syncAttemptExecutionId = null) {
    const pending = await pendingJournalRefusal()
    if (pending !== undefined) {
      return { ok: false, status: 'rejected', code: pending.code, refusals: [pending], targetUntouched: true }
    }
    const pre = await preflight(input)
    if (pre.ok === false) {
      return { ok: false, status: 'rejected', code: pre.code, refusals: pre.refusals, targetUntouched: true, evidence: pre.evidence }
    }
    return host !== undefined
      ? liveApply(pre.request, pre.inventory, pre.evidence, syncAttemptExecutionId)
      : offlineApply(pre.request, pre.inventory, pre.evidence, syncAttemptExecutionId)
  }

  async function offlineApply(request, inventory, evidence, syncAttemptExecutionId = null) {
    const transactionId = newId()
    return await withProfileLock(profileDir, { isProcessAlive, waitMs: lockWaitMs }, async () => {
      const idle = await inspectTarget(profileDir, { isProcessAlive, isProcessGroupAlive, scanProcesses, hostPaths: [profileDir, roots['dsh-home']] })
      if (idle.ok === false) {
        return { ok: false, status: 'rejected', code: idle.code, refusals: [refusal(idle.code, idle.message)], targetUntouched: true }
      }
      if (idle.staleBootLock) await clearStaleDesktopLock(profileDir)
      if (idle.staleRunRecord) await rm(join(profileDir, '.plugin-manager', 'run.json'), { force: true })
      if (typeof request.localDigest === 'string' && request.localDigest !== (await localDigest())) {
        return { ok: false, status: 'rejected', code: 'plan-mismatch', refusals: [refusal('plan-mismatch', 'the local profile changed after the preview')], targetUntouched: true }
      }
      const freshInventory = await inventoryNow()
      const plan = await buildPlan({ request, inventory: freshInventory, profileDir, transactionId, roots })
      if (plan.ok === false) {
        return { ok: false, status: 'rejected', code: plan.refusals[0].code, refusals: plan.refusals, targetUntouched: true }
      }
      if (typeof request.localDigest === 'string' && request.localDigest !== (await localDigest())) {
        return { ok: false, status: 'rejected', code: 'plan-mismatch', refusals: [refusal('plan-mismatch', 'the local profile changed after the preview')], targetUntouched: true }
      }
      const staging = await stageInstall({
        profileDir, stageRoot, pnpmPath: release.pnpmPath, runner, fingerprintPackage, timeoutMs,
        installPlans: plan.installPlans,
        removePlans: plan.removePlans,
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
      const stagedState = await readStateFiles(profileDir)
      if (stagedState.digest !== plan.control.digest) {
        return { ok: false, status: 'rejected', code: 'plan-mismatch', refusals: [refusal('plan-mismatch', 'the local profile changed during staging')], targetUntouched: true }
      }
      const workspaceWithApprovals = applyBuildApprovals(
        plan.control.files['pnpm-workspace.yaml'] ?? 'packages:\n  - .\n',
        staging.approvals ?? [],
        { allowAdd: true },
      )
      if (workspaceWithApprovals.ok === false) {
        return { ok: false, status: 'failed', code: workspaceWithApprovals.code, message: workspaceWithApprovals.message, targetUntouched: true, evidence }
      }
      plan.workspace = { text: workspaceWithApprovals.text, added: workspaceWithApprovals.added }
      const afterFiles = { ...plan.afterFiles, 'pnpm-workspace.yaml': workspaceWithApprovals.text }
      if (staging.ok === true && staging.lockfileText !== undefined) {
        afterFiles['pnpm-lock.yaml'] = staging.lockfileText
        plan.stagedLockfileText = staging.lockfileText
      }
      const targetState = {
        files: afterFiles,
        digest: filesDigest(afterFiles),
        modes: plan.control.modes,
        inventory: plan.expectedProof,
      }
      const journal = {
        schema: TRANSACTION_SCHEMA,
        id: transactionId, direction: 'apply', state: 'applying', createdAt: nowStamp(now),
        planRevision: request.planRevision, dshVersion: request.dshVersion, mode: 'offline',
        ...(syncAttemptExecutionId === null ? {} : { syncAttemptExecutionId }),
        bootId,
        release: { version: expected.version, hostProtocolVersion: expected.hostProtocolVersion, pnpm: expected.pnpm },
        before: { files: plan.control.files, digest: plan.control.digest, modes: plan.control.modes, inventory: proofFromInventory(inventory, plan.managedNames) },
        after: targetState,
        effects: null,
        requestSummary: { planRevision: request.planRevision, actions: request.packages.actions, order: request.order, rows: plan.rowEffects, ...(request.semanticIdentity === undefined ? {} : { semanticIdentity: request.semanticIdentity }) },
      }
      journal.effects = planJournalEffects(plan)
      journal.effects.rows = journal.effects.rows.map((row) => ({
        rowId: row.rowId, name: row.name, created: row.created,
        beforeRow: row.beforeRow, afterRow: row.afterRow,
        ...(row.afterDisabled === undefined ? {} : { beforeDisabled: row.beforeDisabled, afterDisabled: row.afterDisabled }),
        ...(row.leaves === undefined ? {} : { leaves: row.leaves }),
      }))
      journal.effects.buildPolicyBefore = plan.control.files?.['pnpm-workspace.yaml']
      if (typeof testHooks.beforeControlWrite === 'function') await testHooks.beforeControlWrite({ profileDir })
      const writerState = await readStateFiles(profileDir)
      const modesChanged = PROFILE_FILES.some((name) => writerState.modes[name] !== plan.control.modes[name])
      if (modesChanged || writerState.digest !== plan.control.digest) {
        return {
          ok: false, status: 'rejected', code: 'plan-mismatch', targetUntouched: true,
          refusals: [refusal('plan-mismatch', 'the profile control files or their modes changed at the writer boundary')], evidence,
        }
      }
      try {
        await beginBoundJournal(profileDir, journal)
      } catch (error) {
        if (error.code === 'EEXIST') return { ok: false, status: 'rejected', code: 'transaction-pending', refusals: [refusal('transaction-pending', 'another transaction journal exists')], targetUntouched: true }
        throw error
      }

      try {
        await writeProfileFiles(profileDir, afterFiles, plan.control.modes)
        const observedControl = await readStateFiles(profileDir)
        journal.after.modes = observedControl.modes
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        const fileState = plan.fileEffects.map((effect) => ({ ...effect, after: effect.after ?? (effect.operation === 'delete' ? { kind: 'absent' } : { digest: effect.digest, mode: effect.mode }), inflight: false, applied: false }))
        journal.effects.files = serializeFileEffects(fileState)
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        for (const [index, effect] of plan.fileEffects.entries()) {
          fileState[index].inflight = true
          journal.effects.files = serializeFileEffects(fileState)
          await writeJournal(profileDir, { ...journal, state: 'applying' })
          if (testHooks.interruptDuring === 'file-inflight') {
            return { ok: false, status: 'failed', code: 'interrupted', targetUntouched: false, transactionId, evidence }
          }
          const applied = await applyPortableWrites([effect])
          fileState[index] = { ...applied.applied[0], inflight: false, applied: true }
          journal.effects.files = serializeFileEffects(fileState)
          await writeJournal(profileDir, { ...journal, state: 'applying' })
        }
      } catch (error) {
        const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, requireLoadedOrigin, fingerprintPackage, reason: 'write-failed' })
        return { ok: false, status: 'failed', code: 'write-failed', message: String(error.message ?? error), rollback: rolled, evidence }
      }
      if (testHooks.interruptAfter === 'files') {
        return { ok: false, status: 'failed', code: 'interrupted', targetUntouched: false, transactionId, evidence }
      }
      await writeJournal(profileDir, { ...journal, state: 'applied' })
      for (const planAction of [...plan.installPlans, ...plan.removePlans]) {
        const slot = planAction.slot ?? planAction.name
        const existing = inventory.plugins?.find((plugin) => (plugin.slot ?? plugin.name) === slot)
        let effect = (journal.effects.dependencies ?? []).find((candidate) => (candidate.slot ?? candidate.name) === slot)
        if (effect === undefined) {
          effect = {
            slot, name: planAction.name,
            before: manifestDependencySpec(journal.before.files?.['package.json'] ?? '', slot),
            after: planAction.action === 'install' ? planAction.recorded : undefined,
          }
          journal.effects.dependencies.push(effect)
        }
        if (planAction.action === 'install') {
          effect.afterVersion = planAction.version
          effect.afterFingerprint = planAction.fingerprint
          effect.afterSource = planAction.source
        }
        effect.beforeAbsent = existing === undefined
        effect.beforeVersion = existing?.version
        effect.beforeFingerprint = existing?.contentFingerprint
        effect.beforeSource = existing?.source
        if (existing !== undefined && existing.contentFingerprint !== undefined) {
          effect.byteBackup = await backupLiveSlot(profileDir, transactionId, slot)
        }
        await writeJournal(profileDir, { ...journal, state: 'applying' })
      }
      await writeJournal(profileDir, { ...journal, state: 'applied' })

      // A frozen install alone may keep an already-linked same-version copy.
      // Remove the staged slots so pnpm relinks exactly the verified lockfile
      // entry; a failure still rolls back through the recorded inverse.
      // Durable mutation boundary: the removals and the frozen relink below
      // are the transaction's own work, so an interruption between them must
      // not read the temporarily empty slots as third states.
      for (const effect of journal.effects.dependencies ?? []) {
        const planAction = [...plan.installPlans, ...plan.removePlans]
          .find((candidate) => (candidate.slot ?? candidate.name) === (effect.slot ?? effect.name))
        if (planAction !== undefined) effect.removalBoundary = true
      }
      await writeJournal(profileDir, { ...journal, state: 'applying' })
      for (const planAction of [...plan.installPlans, ...plan.removePlans]) {
        await rm(join(profileDir, 'node_modules', planAction.slot ?? planAction.name), { recursive: true, force: true })
      }
      journal.frozenInstallStarted = true
      await writeJournal(profileDir, { ...journal, state: 'applying' })
      if (testHooks.interruptDuring === 'frozen-install') {
        return { ok: false, status: 'failed', code: 'interrupted', targetUntouched: false, transactionId, evidence }
      }
      const install = await runProfilePnpm({ runner, pnpmPath: release.pnpmPath, profileDir, frozen: true, timeoutMs })
      if (install.exitCode !== 0) {
        const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, requireLoadedOrigin, fingerprintPackage, reason: 'install-failed' })
        return {
          ok: false, status: 'failed', code: 'install-failed',
          message: `the exact install failed: ${(install.stderr ?? install.stdout ?? '').trim().split('\n').slice(-3).join(' | ')}`,
          rollback: rolled, targetUntouched: rolled.ok === true && rolled.previousUsable === true, evidence,
        }
      }
      const installedInventory = await inventoryNow()
      for (const effect of journal.effects.dependencies ?? []) {
        const image = await diskSlotIdentity(effect.slot ?? effect.name, installedInventory)
        if (image?.fingerprint !== undefined) effect.installerImage = image
      }
      await writeJournal(profileDir, { ...journal, state: 'applied' })
      if (testHooks.interruptAfter === 'install') {
        await writeJournal(profileDir, { ...journal, state: 'applied' })
        return { ok: false, status: 'failed', code: 'interrupted', targetUntouched: false, transactionId, evidence }
      }
      if (typeof options.verifyNow === 'function') {
        const inventoryNowValue = await options.verifyNow()
        const verification = verifyProof(plan.expectedProof, inventoryNowValue)
        const completion = await committedCompletionEvidence(profileDir, journal, afterFiles)
        verification.filesOk = completion.filesOk
        verification.modesOk = completion.modesOk
        verification.portableOk = completion.portableOk
        if (!completion.ok) {
          if (!completion.filesOk) failedCompletionVerification(verification, 'control-files-mismatch')
          if (!completion.modesOk) failedCompletionVerification(verification, 'control-modes-mismatch')
          if (!completion.portableOk) failedCompletionVerification(verification, 'portable-file-mismatch')
        }
        if (verification.ok === false) {
          const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, requireLoadedOrigin, fingerprintPackage, reason: 'verify-failed' })
          return { ok: false, status: 'failed', code: 'verify-failed', verification, rollback: rolled, targetUntouched: rolled.ok === true && rolled.previousUsable === true, evidence }
        }
        const committed = withOrdinaryProofBinding({ ...journal, state: 'committed', committedAt: nowStamp(now), verification })
        await writeRecord(profileDir, 'committed', committed)
        await deleteJournal(profileDir)
        return { ok: true, status: 'committed', transactionId, verification, application: { application: 'applied' }, evidence }
      }
      const pending = withOrdinaryPlanBinding({ ...journal, state: 'restart-pending', pendingAt: nowStamp(now), reason: 'packaged-no-restart' })
      await writeJournal(profileDir, pending)
      return {
        ok: true, status: 'restart-pending', transactionId,
        application: { application: 'restart-required', restartReason: 'packaged-no-restart' },
        evidence,
      }
    })
  }

  function approvalOwner(key) {
    if (typeof key !== 'string' || key.length === 0) return undefined
    const at = key.startsWith('@') ? key.indexOf('@', 1) : key.indexOf('@')
    return at > 0 ? key.slice(0, at) : key
  }

  function bindBuildApprovals(installPlans, approved) {
    const bindings = new Map()
    for (const key of approved) {
      const owner = approvalOwner(key)
      const matches = installPlans.filter((plan) => plan.slot === owner || plan.name === owner)
      if (matches.length !== 1) return { ok: false, key, owner, matches: matches.length }
      const slot = matches[0].slot ?? matches[0].name
      if (!bindings.has(slot)) bindings.set(slot, [])
      bindings.get(slot).push(key)
    }
    return { ok: true, bindings }
  }

  async function clearCommittedBackups(exceptId) {
    const previous = await readRecord(profileDir, 'committed')
    if (previous !== null && previous.id !== exceptId) await clearTransactionBackups(profileDir, previous.id)
  }

  async function liveApply(request, inventory, evidence, syncAttemptExecutionId = null) {
    if (request.approvals.builds.length > 0) {
      const workspace = await optionalText(join(profileDir, 'pnpm-workspace.yaml')) ?? ''
      const pending = pendingBuildKeys(workspace)
      const notPending = request.approvals.builds.filter((key) => !pending.includes(key))
      if (notPending.length > 0) {
        return {
          ok: false, status: 'rejected', code: 'build-approval-not-pending',
          refusals: [refusal('build-approval-not-pending', `these approvals are not pending in the target profile: ${notPending.join(', ')}`)],
          pendingBuilds: notPending, targetUntouched: true,
        }
      }
    }
    if (typeof request.localDigest === 'string' && request.localDigest !== (await localDigest())) {
      return { ok: false, status: 'rejected', code: 'plan-mismatch', refusals: [refusal('plan-mismatch', 'the local profile changed after the preview')], targetUntouched: true }
    }
    const transactionId = newId()
    const plan = await buildPlan({ request, inventory, profileDir, transactionId, roots, profilePatch: host.profilePatch, applyRows: false })
    if (plan.ok === false) {
      return { ok: false, status: 'rejected', code: plan.refusals[0].code, refusals: plan.refusals, targetUntouched: true }
    }
    const approvalBindings = bindBuildApprovals(plan.installPlans, request.approvals.builds)
    if (approvalBindings.ok === false) {
      return {
        ok: false, status: 'rejected', code: 'build-approval-ambiguous', targetUntouched: true,
        refusals: [refusal('build-approval-ambiguous', `approval key ${approvalBindings.key} does not bind to exactly one planned install`)],
        evidence,
      }
    }
    const staging = await stageInstall({
      profileDir, stageRoot, pnpmPath: release.pnpmPath, runner, fingerprintPackage, timeoutMs,
      installPlans: plan.installPlans,
      removePlans: plan.removePlans,
      manifestText: plan.manifest.text, requestedApprovals: request.approvals.builds,
    })
    if (staging.ok === false) {
      return { ok: false, status: 'failed', code: staging.code, message: staging.message, pendingBuilds: staging.pendingBuilds, targetUntouched: true, evidence }
    }
    if (typeof request.localDigest === 'string' && request.localDigest !== (await localDigest())) {
      return { ok: false, status: 'rejected', code: 'plan-mismatch', refusals: [refusal('plan-mismatch', 'the local profile changed during staging')], targetUntouched: true }
    }
    if (typeof staging.lockfileText === 'string') plan.stagedLockfileText = staging.lockfileText
    if (typeof staging.lockfileMode === 'number') plan.stagedLockfileMode = staging.lockfileMode
    const freshInventory = await host.inventory()
    for (const action of request.packages.actions) {
      const fresh = verifyPackageAction(action, { inventory: freshInventory, target: request.target, expectedVersion: request.dshVersion })
      if (fresh.ok === false) {
        return { ok: false, status: 'rejected', code: fresh.code, refusals: [refusal(fresh.code, fresh.message, { plugin: action.name })], targetUntouched: true }
      }
    }
    plan.expectedProof = buildExpectedProof({
      actionPlans: plan.actionPlans,
      order: plan.order,
      rowChanges: plan.changes,
      rowUnsets: (request.rows.unset ?? []).map((unset) => ({ id: unset.rowId, field: unset.field })),
      expectedRelease: { version: request.dshVersion },
      managedNames: plan.managedNames,
      inventory: freshInventory,
      activationMode: 'advance',
      profileRows: plan.profileRows,
      expectedBundleOrder: plan.expectedProof.bundleOrder,
    })
    for (const unset of request.rows.unset) {
      const blocked = unsetPolicyRefusal(unset, request, freshInventory)
      if (blocked !== undefined) {
        return { ok: false, status: 'rejected', code: blocked.code, refusals: [blocked], targetUntouched: true, evidence }
      }
    }
    if (plan.profileRows?.effect && (!isDeepStrictEqual(inventory.rowOrder, freshInventory.rowOrder)
      || !isDeepStrictEqual(inventory.rows, freshInventory.rows))) {
      return { ok: false, status: 'rejected', code: 'plan-mismatch', targetUntouched: true,
        refusals: [refusal('plan-mismatch', 'the Host row inventory changed during staging')] }
    }
    const beforeInventory = freshInventory
    const beforeProof = proofFromInventory(beforeInventory, plan.managedNames)
    if (plan.expectedProof.exactRowOrder === true) beforeProof.exactRowOrder = true
    const journal = {
      schema: TRANSACTION_SCHEMA,
      id: transactionId, direction: 'apply', state: 'applying', createdAt: nowStamp(now),
      planRevision: request.planRevision, dshVersion: request.dshVersion, mode: 'live',
      ...(syncAttemptExecutionId === null ? {} : { syncAttemptExecutionId }),
      release: { version: expected.version, hostProtocolVersion: expected.hostProtocolVersion, pnpm: expected.pnpm },
      before: { files: plan.control.files, digest: plan.control.digest, modes: plan.control.modes, inventory: beforeProof },
      after: { files: null, digest: null, inventory: plan.expectedProof },
      effects: null,
      requestSummary: { planRevision: request.planRevision, actions: request.packages.actions, order: request.order, rows: plan.rowEffects, ...(request.semanticIdentity === undefined ? {} : { semanticIdentity: request.semanticIdentity }) },
    }
    journal.effects = planJournalEffects(plan)
    // Live package changes are Host-managed: only the per-package effects below
    // describe them. Manifest-only dependency effects would look like package
    // removals to the rollback pass and would demand an impossible beforeSpec.
    journal.effects.dependencies = []
    journal.effects.rows = []
    journal.effects.enablement = []
    journal.effects.approvalKeys = []
    journal.effects.buildPolicyBefore = plan.control.files?.['pnpm-workspace.yaml']
    journal.effects.order = null
    journal.bootId = currentBootId()
    try {
      await beginBoundJournal(profileDir, journal)
    } catch (error) {
      if (error.code === 'EEXIST') return { ok: false, status: 'rejected', code: 'transaction-pending', refusals: [refusal('transaction-pending', 'another transaction journal exists')], targetUntouched: true }
      throw error
    }
    if (typeof request.localDigest === 'string' && request.localDigest !== (await localDigest())) {
      await deleteJournal(profileDir)
      return { ok: false, status: 'rejected', code: 'plan-mismatch', refusals: [refusal('plan-mismatch', 'the local profile changed before the Host write')], targetUntouched: true }
    }
    const touchedExisting = [...plan.installPlans, ...plan.removePlans]
      .map((planAction) => planAction.slot ?? planAction.name)
      .filter((slot) => (beforeInventory.bundleOrder ?? []).includes(slot))
    if (plan.order.bundles !== null || touchedExisting.length > 0) {
      const builtIn = new Set((beforeInventory.plugins ?? []).filter((plugin) => plugin.source?.kind === 'built-in').map((plugin) => plugin.slot ?? plugin.name))
      const protectedNames = new Set((request.target.protectedPackages ?? []).map((entry) => entry?.slot ?? entry))
      const restoration = restorationPlan(beforeInventory.bundleOrder ?? [], touchedExisting, { protectedNames, builtIn })
      const newlyInstalled = plan.installPlans
        .map((plan) => plan.slot ?? plan.name)
        .filter((name) => !(beforeInventory.bundleOrder ?? []).includes(name) && !builtIn.has(name) && !protectedNames.has(name) && !/dshsync/i.test(name))
      const previousOrderManaged = plan.order.bundles === null && restoration.managedSlots.length > 0
        ? [...restoration.managedSlots, ...newlyInstalled]
        : []
      const explicitManaged = plan.order.bundles === null ? previousOrderManaged : [...(request.order.managedSlots ?? []), ...plan.order.bundles]
      journal.effects.order = {
        before: [...(beforeInventory.bundleOrder ?? [])],
        after: plan.order.bundles === null
          ? [...(plan.expectedProof.bundleOrder ?? beforeInventory.bundleOrder ?? [])]
          : [...plan.order.bundles],
        managedSlots: [...new Set(explicitManaged)]
          .filter((name) => typeof name === 'string' && !/dshsync/i.test(name)),
        performedToggles: [],
      }
      await writeJournal(profileDir, { ...journal, state: 'applying' })
    }
    const restarted = []
    let touched = false
    let controlBeforeVerify
    try {
      if (journal.effects.profilePatch !== undefined) {
        const patch = journal.effects.profilePatch
        const result = await host.profilePatch.replace(patch.before, patch.after, patch.requiredIds)
        if (result.restartReason !== undefined) restarted.push({ reason: result.restartReason })
        touched = true
      }
      for (const planAction of plan.installPlans) {
        const slot = planAction.slot ?? planAction.name
        const existing = beforeInventory.plugins?.find((plugin) => (plugin.slot ?? plugin.name) === slot)
        const restore = existing === undefined ? undefined : restoreSpecOfInventoryRecord(existing, request.target)
        if (existing !== undefined && restore === undefined) {
          await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackError: `no exact restoration spec for ${slot}` })
          return { ok: false, status: 'failed', code: 'rollback-failed', targetUntouched: false, evidence }
        }
        // Write the complete inverse, including the exact prior bytes and a
        // durable byte backup, before any destructive call.
        const byteBackup = existing === undefined || existing.contentFingerprint === undefined
          ? undefined : await backupLiveSlot(profileDir, transactionId, slot)
        const effect = {
          slot, name: planAction.name,
          before: existing?.version ?? undefined,
          beforeVersion: existing?.version,
          beforeFingerprint: existing?.contentFingerprint,
          beforeSource: existing?.source,
          beforeAbsent: existing === undefined,
          beforeSpec: restore?.installSpec, beforeRecorded: restore?.recorded,
          after: planAction.version, afterVersion: planAction.version,
          afterSpec: planAction.installSpec, afterRecorded: planAction.recorded,
          afterFingerprint: planAction.fingerprint, afterSource: planAction.source,
          removed: existing !== undefined,
          ...(byteBackup === undefined ? {} : { byteBackup }),
        }
        effect.approvedBuilds = approvalBindings.bindings.get(slot) ?? []
        journal.effects.dependencies.push(effect)
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        touched = true
        if (existing !== undefined) {
          const removal = await host.pluginManager.removeBundle(slot)
          if (removal?.application === 'failed' || removal?.application === 'cancelled' || removal?.application === 'overridden') {
            const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'replace-remove-failed' })
            return liveFailure('install-failed', rolled, { targetUntouched: rolled.ok === true && rolled.previousUsable === true, evidence })
          }
          if (removal?.application === 'restart-required') restarted.push({ slot, reason: removal.restartReason ?? 'host-module' })
        }
        const approvedBuilds = approvalBindings.bindings.get(slot) ?? []
        if (approvedBuilds.length > 0) {
          journal.effects.approvalKeys = [...new Set([...(journal.effects.approvalKeys ?? []), ...approvedBuilds])]
          await writeJournal(profileDir, { ...journal, state: 'applying' })
        }
        const result = await host.pluginManager.installBundle(planAction.installSpec, {
          saveExact: true, expected: { name: slot, version: planAction.version },
          ...(approvedBuilds.length === 0 ? {} : { approvedBuilds }),
        })
        effect.result = result?.application ?? 'unknown'
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        if (result?.application === 'failed' || result?.application === 'cancelled' || result?.application === 'overridden') {
          const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'install-failed' })
          return liveFailure('install-failed', rolled, { targetUntouched: rolled.ok === true && rolled.previousUsable === true, evidence })
        }
        if (result?.application === 'restart-required') restarted.push({ slot, reason: result.restartReason ?? 'host-module' })
      }
      for (const planAction of plan.removePlans) {
        const slot = planAction.slot ?? planAction.name
        const existing = beforeInventory.plugins?.find((plugin) => (plugin.slot ?? plugin.name) === slot)
        if (existing === undefined || existing.version === null || existing.version === undefined) continue
        const restore = restoreSpecOfInventoryRecord(existing, request.target)
        if (restore === undefined) throw new Error(`no exact restoration spec for removing ${slot}`)
        const byteBackup = existing.contentFingerprint === undefined
          ? undefined : await backupLiveSlot(profileDir, transactionId, slot)
        journal.effects.dependencies.push({
          slot, name: planAction.name,
          before: existing.version, beforeVersion: existing.version,
          beforeFingerprint: existing.contentFingerprint, beforeSource: existing.source,
          beforeAbsent: false,
          beforeSpec: restore.installSpec, beforeRecorded: restore.recorded,
          after: undefined,
          ...(byteBackup === undefined ? {} : { byteBackup }),
        })
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        touched = true
        const removal = await host.pluginManager.removeBundle(slot)
        if (removal?.application === 'failed' || removal?.application === 'cancelled' || removal?.application === 'overridden') {
          let stillPresent = true
          try {
            const inventory = await host.inventory()
            stillPresent = (inventory.plugins ?? []).some((plugin) => (plugin.slot ?? plugin.name) === slot && plugin.version !== null)
          } catch { stillPresent = true }
          if (stillPresent) {
            const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'remove-failed' })
            return liveFailure('install-failed', rolled, { targetUntouched: rolled.ok === true, evidence })
          }
        }
      }
      const addingRows = plan.liveChanges.filter((change) => change.patch === 'create')
      if (host.profilePatch !== undefined && addingRows.length > 0 && restarted.length === 0
        && plan.installPlans.length > 0 && plan.installPlans.every((entry) => entry.previous === undefined)
        && journal.effects.profilePatch === undefined && plan.liveUnsets.length === 0
        && plan.liveChanges.length === addingRows.length) {
        const state = await host.profilePatch.read()
        if ((state.image.text ?? undefined) !== plan.control.files['cordis.patch.yml']
          || (state.image.mode ?? undefined) !== plan.control.modes['cordis.patch.yml']) {
          return await preserveControlConflict(journal, 'the Profile patch changed during package activation')
        }
        const afterInstall = await host.inventory()
        const followup = planProfileRows({ state, inventory: afterInstall, request, changes: addingRows, installPlans: [], removePlans: [] })
        if (followup.ok === false || followup.handledChanges.size !== addingRows.length) {
          const code = followup.code ?? 'live-row-unavailable'
          const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: code })
          return liveFailure(code, rolled, { message: followup.message, evidence })
        }
        if (followup.effect !== undefined) {
          const patch = { ...followup.effect, afterPackageInstall: true }
          journal.effects.profilePatch = patch
          plan.profileRows = { ...plan.profileRows, effect: patch }
          await writeJournal(profileDir, journal)
          const result = await host.profilePatch.replace(patch.before, patch.after, patch.requiredIds)
          if (result.restartReason !== undefined) restarted.push({ reason: result.restartReason })
          touched = true
        }
        plan.liveChanges = []
      }
      for (const change of plan.liveChanges) {
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === change.id)
        if (entry === undefined) {
          if (change.patch === 'create') {
            journal.effects.deferredPlan = {
              rows: plan.changes.map((entry) => {
                const liveEntry = host.configEditor.entries().find((candidate) => candidate.options?.id === entry.id)
                return {
                  id: entry.id, name: entry.name, config: cloneJson(entry.config), disabled: entry.disabled, patch: entry.patch,
                  // Approved before-image persisted at deferral; replay must
                  // recheck it instead of adopting newer local values.
                  beforeConfig: cloneJson(liveEntry?.options?.config ?? {}),
                }
              }),
              unset: (request.rows.unset ?? []).map((entry) => {
                const liveEntry = host.configEditor.entries().find((candidate) => candidate.options?.id === entry.rowId)
                const segments = decodeConfigFieldPath(entry.field)
                return {
                  rowId: entry.rowId, field: entry.field,
                  beforeLeaves: segments === undefined ? undefined : leavesForUnset(segments, liveEntry?.options?.config ?? {}),
                }
              }),
              enablement: plan.changes.filter((entry) => typeof entry.disabled === 'boolean').map((entry) => ({ id: entry.id, disabled: entry.disabled })),
              files: serializeFileEffects(plan.fileEffects.map((effect) => ({ ...effect,
                after: effect.after ?? (effect.operation === 'delete' ? { kind: 'absent' } : { digest: effect.digest, mode: effect.mode }) }))),
              expectedOrder: plan.expectedProof.bundleOrder ?? null,
              progress: { rowIndex: 0, unsetIndex: 0, fileIndex: 0, orderDone: false, enablementDone: false },
            }
            const { ordinaryPlanBinding, ordinaryProofProtocol, ...deferredJournal } = journal
            const pending = { ...deferredJournal, state: 'restart-pending', pendingAt: nowStamp(now), reason: 'row-not-yet-addressable' }
            pending.receiptReplay = {
              version: 1, state: 'pending',
              planDigest: receiptReplayDigest(pending.effects.deferredPlan),
              filesDigest: receiptFilesDigest(pending.effects.deferredPlan.files),
              rows: receiptRowExpectations(pending.effects.deferredPlan),
            }
            pending.receiptApproval = { version: 2, digest: receiptApprovalDigest(pending) }
            await writeJournal(profileDir, pending)
            return {
              ok: true, status: 'activation-deferred', transactionId,
              application: { application: 'restart-required', restartReason: 'row-not-yet-addressable' },
              evidence,
            }
          }
          const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'live-row-unavailable' })
          return liveFailure('live-row-unavailable', rolled, { targetUntouched: rolled.ok === true, evidence })
        }
        if (plan.profileRows !== undefined && Object.keys(change.config).length === 0) continue
        const beforeConfig = cloneJson(entry.options.config ?? {})
        const checked = leavesForChangeChecked(change.config, beforeConfig)
        if (checked.ok === false) {
          const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'leaf-shape-collision' })
          return liveFailure(checked.code, rolled, { message: checked.message, targetUntouched: false, evidence })
        }
        const rowEffect = {
          rowId: change.id, name: change.name, created: false,
          leaves: checked.leaves,
          liveBeforeConfig: beforeConfig,
          inflight: true, applied: false,
        }
        journal.effects.rows.push(rowEffect)
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        touched = true
        // The same presence-aware leaf transform is used for apply, undo and
        // both rollback directions; only the approved leaves are touched.
        await host.configEditor.edit(entry, (current) => {
          try {
            return transformRowLeaves(current, rowEffect.leaves, { from: 'before', to: 'after' })
          } catch (error) {
            rowEffect.notApplied = true
            throw error
          }
        })
        const effectiveAfter = typeof host.configEditor.configuration === 'function'
          ? host.configEditor.configuration().find((candidate) => candidate.entry === entry)
          : undefined
        if (effectiveAfter !== undefined) {
          const merged = { ...cloneJson(effectiveAfter.inherited ?? {}), ...cloneJson(effectiveAfter.override ?? {}) }
          for (const [key, value] of Object.entries(change.config)) {
            if (JSON.stringify(merged[key]) !== JSON.stringify(mergeLiveConfig(merged, { [key]: value })[key])) {
              const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'config-verify-failed' })
              return liveFailure('verify-failed', rolled, { targetUntouched: rolled.ok === true, evidence })
            }
          }
        }
        const currentEntry = host.configEditor.entries().find((candidate) => candidate.options?.id === change.id)
        rowEffect.liveAfterConfig = cloneJson(currentEntry?.options?.config ?? beforeConfig)
        rowEffect.inflight = false
        rowEffect.applied = true
        await writeJournal(profileDir, { ...journal, state: 'applying' })
      }
      for (const unset of plan.liveUnsets) {
        const blocked = unsetPolicyRefusal(unset, request, await host.inventory())
        if (blocked !== undefined) {
          const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'row-policy-changed' })
          return liveFailure(blocked.code, rolled, { refusals: [blocked], targetUntouched: false, evidence })
        }
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === unset.rowId)
        if (entry === undefined) {
          const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'live-row-unavailable' })
          return liveFailure('live-row-unavailable', rolled, { targetUntouched: rolled.ok === true, evidence })
        }
        const segments = decodeConfigFieldPath(unset.field)
        if (segments === undefined) return { ok: false, status: 'rejected', code: 'invalid-config', targetUntouched: true }
        const beforeConfig = cloneJson(entry.options.config ?? {})
        const rowEffect = {
          rowId: unset.rowId, name: unset.rowId, created: false,
          leaves: leavesForUnset(segments, beforeConfig),
          liveBeforeConfig: beforeConfig, inflight: true, applied: false,
        }
        journal.effects.rows.push(rowEffect)
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        await host.configEditor.edit(entry, (current) => {
          try {
            return transformRowLeaves(current, rowEffect.leaves, { from: 'before', to: 'after' })
          } catch (error) {
            rowEffect.notApplied = true
            throw error
          }
        })
        rowEffect.inflight = false
        rowEffect.applied = true
        const currentEntry = host.configEditor.entries().find((candidate) => candidate.options?.id === unset.rowId)
        rowEffect.liveAfterConfig = cloneJson(currentEntry?.options?.config ?? beforeConfig)
        await writeJournal(profileDir, { ...journal, state: 'applying' })
      }
      for (const change of plan.liveChanges) {
        if (typeof change.disabled !== 'boolean') continue
        const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.patchId === change.id
          || candidate.entryId === change.id)
        if (plugin !== undefined && plugin.enabled !== !change.disabled) {
          journal.effects.enablement.push({ entryId: plugin.entryId, patchId: plugin.patchId ?? change.id, before: plugin.enabled, after: !change.disabled })
          await writeJournal(profileDir, { ...journal, state: 'applying' })
          const enabledResult = await host.pluginManager.setPluginEnabled(plugin.entryId, !change.disabled)
          if (enabledResult?.application === 'failed' || enabledResult?.application === 'cancelled') {
            const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'enable-failed' })
            return liveFailure('install-failed', rolled, { targetUntouched: rolled.ok === true, evidence })
          }
          touched = true
        }
      }
      if (request.order.effectiveRows === undefined && request.order.rows.length > 0) {
        for (const rowId of request.order.rows) {
          const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.patchId === rowId)
          if (plugin !== undefined && plugin.enabled === false) {
            journal.effects.enablement.push({ entryId: plugin.entryId, patchId: plugin.patchId ?? rowId, before: false, after: true })
            await writeJournal(profileDir, { ...journal, state: 'applying' })
            const enabledResult = await host.pluginManager.setPluginEnabled(plugin.entryId, true)
            if (enabledResult?.application === 'failed' || enabledResult?.application === 'cancelled' || enabledResult?.application === 'overridden') {
              const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'enable-failed' })
              return liveFailure('install-failed', rolled, { targetUntouched: rolled.ok === true, evidence })
            }
            touched = true
          }
        }
      }
      const controlBeforePortable = await readStateFiles(profileDir)
      controlBeforeVerify = controlBeforePortable
      journal.after = { files: controlBeforePortable.files, digest: controlBeforePortable.digest, modes: controlBeforePortable.modes, inventory: plan.expectedProof }
      if (plan.fileEffects.length > 0) {
        const fileState = plan.fileEffects.map((effect) => ({ ...effect, after: effect.after ?? (effect.operation === 'delete' ? { kind: 'absent' } : { digest: effect.digest, mode: effect.mode }), inflight: false, applied: false }))
        journal.effects.files = serializeFileEffects(fileState)
        await writeJournal(profileDir, { ...journal, state: 'applying' })
        for (const [index, effect] of plan.fileEffects.entries()) {
          fileState[index].inflight = true
          journal.effects.files = serializeFileEffects(fileState)
          await writeJournal(profileDir, { ...journal, state: 'applying' })
          if (testHooks.interruptDuring === 'file-inflight') {
            return { ok: false, status: 'failed', code: 'interrupted', targetUntouched: false, transactionId, evidence }
          }
          const applied = await applyPortableWrites([effect])
          fileState[index] = { ...applied.applied[0], inflight: false, applied: true }
          journal.effects.files = serializeFileEffects(fileState)
          await writeJournal(profileDir, { ...journal, state: 'applying' })
        }
        touched = true
        if (typeof testHooks.afterLiveFiles === 'function') await testHooks.afterLiveFiles({ profileDir })
        const controlAfterPortable = await readStateFiles(profileDir)
        if (filesDigest(controlAfterPortable.files) !== controlBeforePortable.digest
          || PROFILE_FILES.some((name) => controlAfterPortable.modes[name] !== controlBeforePortable.modes[name])) {
          throw new Error('a control file changed outside the approved live transaction')
        }
      }
      if (journal.effects.order !== null && journal.effects.order !== undefined
        && Array.isArray(plan.expectedProof.bundleOrder)) {
        const managedSlots = journal.effects.order.managedSlots ?? []
        const desired = plan.expectedProof.bundleOrder.filter((name) => managedSlots.includes(name))
        const currentOrder = (await host.inventory()).bundleOrder ?? []
        const currentManaged = currentOrder.filter((name) => managedSlots.includes(name))
        if (JSON.stringify(currentManaged) !== JSON.stringify(desired)) {
          const reordered = await tryLiveBundleOrder({
            expectedOrder: desired,
            managedSlots,
            onBeforeToggle: async (toggle) => {
              journal.effects.order.performedToggles.push({ ...toggle, inflight: true })
              await writeJournal(profileDir, { ...journal, state: 'applying' })
            },
            onToggle: async (toggle) => {
              const recorded = [...journal.effects.order.performedToggles].reverse().find((entry) => entry.name === toggle.name && entry.after === toggle.after && entry.inflight === true)
              if (recorded !== undefined) recorded.inflight = false
              await writeJournal(profileDir, { ...journal, state: 'applying' })
            },
          })
          if (reordered.ok !== true) {
            const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'bundle-order-unrecoverable' })
            return liveFailure('bundle-order-unrecoverable', rolled, { targetUntouched: rolled.ok === true, evidence })
          }
          const controlAfterOrder = await readStateFiles(profileDir)
          journal.after = { files: controlAfterOrder.files, digest: controlAfterOrder.digest, modes: controlAfterOrder.modes, inventory: plan.expectedProof }
        }
      }
    } catch (error) {
      const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'live-write-failed' })
      return liveFailure('live-write-failed', rolled, { message: String(error.message ?? error), evidence })
    }
    if (restarted.length > 0) {
      const restartControl = await readStateFiles(profileDir)
      if (!ordinaryControlMatches(restartControl.files, request, plan, profileDir, journal.effects.enablement)
        || !controlModesMatch(restartControl.modes, plannedControlModes(plan), { allowLockfile: plan.installPlans.length > 0 || plan.removePlans.length > 0, createdLockfileMode: plan.stagedLockfileMode })) {
        return await preserveControlConflict(journal, 'an independent lockfile/control edit was detected before restart; the Host inverse was not invoked')
      }
      journal.after = { ...(journal.after ?? {}), files: restartControl.files, digest: restartControl.digest, modes: restartControl.modes, inventory: plan.expectedProof }
      const pending = withOrdinaryPlanBinding({
        ...journal, state: 'restart-pending', pendingAt: nowStamp(now),
        reason: restarted[0].reason,
      })
      await writeJournal(profileDir, pending)
      return {
        ok: true, status: 'restart-pending', transactionId,
        application: { application: 'restart-required', restartReason: restarted[0].reason }, evidence,
      }
    }
    const actualInventory = await host.inventory()
    const verification = verifyProof(plan.expectedProof, actualInventory)
    if (verification.ok === false) {
      const orderOnly = verification.mismatches.every((mismatch) => mismatch.code === 'order-mismatch')
      if (orderOnly) {
        const reordered = await tryLiveBundleOrder({
          expectedOrder: plan.order.bundles,
          managedSlots: journal.effects.order?.managedSlots,
          onBeforeToggle: async (toggle) => {
            journal.effects.order.performedToggles.push({ ...toggle, inflight: true })
            await writeJournal(profileDir, { ...journal, state: 'applying' })
          },
          onToggle: async (toggle) => {
            const recorded = [...journal.effects.order.performedToggles].reverse()
              .find((entry) => entry.name === toggle.name && entry.after === toggle.after && entry.inflight === true)
            if (recorded !== undefined) recorded.inflight = false
            await writeJournal(profileDir, { ...journal, state: 'applying' })
          },
        })
        if (reordered.ok === true) {
          const afterReorderInventory = await host.inventory()
          const reorderedVerification = verifyProof(plan.expectedProof, afterReorderInventory)
          if (reorderedVerification.ok) {
            const finalControl = await readStateFiles(profileDir)
            if (!ordinaryControlMatches(finalControl.files, request, plan, profileDir, journal.effects.enablement)
              || !controlModesMatch(finalControl.modes, plannedControlModes(plan), { allowLockfile: plan.installPlans.length > 0 || plan.removePlans.length > 0, createdLockfileMode: plan.stagedLockfileMode })) {
              failedCompletionVerification(reorderedVerification, 'control-independent-edit')
              return await preserveControlConflict(journal, 'an independent lockfile/control edit was detected after reorder; the Host inverse was not invoked')
            }
            journal.after = { ...(journal.after ?? {}), files: finalControl.files, digest: finalControl.digest, modes: finalControl.modes, inventory: plan.expectedProof }
            const completion = await committedCompletionEvidence(profileDir, journal, journal.after.files)
            if (completion.ok) {
              const committed = withOrdinaryProofBinding({ ...journal, state: 'committed', committedAt: nowStamp(now), verification: reorderedVerification })
              await writeRecord(profileDir, 'committed', committed)
              await deleteJournal(profileDir)
              await clearCommittedBackups(transactionId)
              return { ok: true, status: 'committed', transactionId, verification: reorderedVerification, application: { application: 'applied' }, evidence }
            }
            failedCompletionVerification(reorderedVerification, completion.filesOk ? completion.modesOk ? 'portable-file-mismatch' : 'control-modes-mismatch' : 'control-files-mismatch')
          }
        }
        const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'bundle-order-requires-restart' })
        return liveFailure('unsupported-bundle-order-live', rolled, { targetUntouched: rolled.ok === true, verification, evidence })
      }
      const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'verify-failed' })
      return liveFailure('verify-failed', rolled, { verification, evidence })
    }
    for (const effect of journal.effects.dependencies ?? []) {
      if (effect.afterVersion === undefined) continue
      const plugin = (actualInventory.plugins ?? []).find((candidate) => (candidate.slot ?? candidate.name) === (effect.slot ?? effect.name))
      if (plugin !== undefined) {
        effect.afterFingerprint = plugin.contentFingerprint
        effect.afterSource = plugin.source ?? null
      }
    }
    const finalControl = await readStateFiles(profileDir)
    const finalControlMatches = ordinaryControlMatches(finalControl.files, request, plan, profileDir, journal.effects.enablement)
    const finalModesMatch = controlModesMatch(finalControl.modes, plannedControlModes(plan), { allowLockfile: plan.installPlans.length > 0 || plan.removePlans.length > 0, createdLockfileMode: plan.stagedLockfileMode })
    if (!finalControlMatches || !finalModesMatch) {
      failedCompletionVerification(verification, 'control-independent-edit')
      return await preserveControlConflict(journal, 'an independent lockfile/control edit was detected; the Host inverse was not invoked')
    }
    journal.after = { ...(journal.after ?? {}), files: finalControl.files, digest: finalControl.digest, modes: finalControl.modes, inventory: plan.expectedProof }
    const completion = await committedCompletionEvidence(profileDir, journal, journal.after.files)
    if (!completion.ok) {
      failedCompletionVerification(verification, completion.filesOk ? completion.modesOk ? 'portable-file-mismatch' : 'control-modes-mismatch' : 'control-files-mismatch')
      const rolled = await liveRollback({ journal, plan, beforeInventory, evidence, reason: 'verify-failed' })
      return liveFailure('verify-failed', rolled, { verification, targetUntouched: rolled.ok === true, evidence })
    }
    await writeJournal(profileDir, { ...journal, state: 'applied', verification })
    const committed = withOrdinaryProofBinding({ ...journal, state: 'committed', committedAt: nowStamp(now), verification })
    await writeRecord(profileDir, 'committed', committed)
    await deleteJournal(profileDir)
    await clearCommittedBackups(transactionId)
    return { ok: true, status: 'committed', transactionId, verification, application: { application: 'applied' }, evidence }
  }

  async function holdInverse(journal, message) {
    await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackError: message })
    return {
      ok: false, status: 'rollback-failed', code: 'control-file-independent-edit', message,
      previousUsable: false, preserved: true,
    }
  }

  function liveFailure(code, rolled, extra = {}) {
    if (rolled?.code === 'control-file-independent-edit') {
      return {
        ok: false, ...extra, status: 'needs-attention', code: 'control-file-independent-edit',
        message: rolled.message, targetUntouched: false, rollback: rolled,
      }
    }
    return { ok: false, ...extra, status: 'failed', code, rollback: rolled }
  }

  async function preserveControlConflict(journal, message = 'an independent control edit was detected; the transaction journal and current files were preserved') {
    await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackError: message })
    return {
      ok: false, status: 'needs-attention', code: 'control-file-independent-edit', message,
      targetUntouched: false, rollback: { ok: false, status: 'rollback-failed', previousUsable: false },
      transaction: journalIdentity(journal),
    }
  }

  function lockfileBase(journal, plan) {
    const beforeLock = journal.before?.files?.['pnpm-lock.yaml']
    const beforeMode = journal.before?.modes?.['pnpm-lock.yaml']
    // pnpm preserves the mode of an existing lockfile and creates a new one
    // with the mode the package manager produced during staging.
    const existingMode = beforeLock === undefined ? plan?.stagedLockfileMode : beforeMode
    return { beforeLock, beforeMode, existingMode }
  }

  /**
   * The lockfile states the approved transaction can have written. The inverse
   * runs the package manager again and pnpm rewrites the whole lockfile, so
   * the bytes on disk must still be one of those states.
   */
  function approvedLockfileStates(journal, plan) {
    const { beforeLock, beforeMode, existingMode } = lockfileBase(journal, plan)
    const states = []
    if (beforeLock !== undefined) {
      states.push({ bytes: beforeLock, mode: beforeMode })
    } else {
      // The lockfile did not exist; its absence is a recorded state too.
      states.push({ bytes: undefined, mode: undefined })
    }
    if (typeof plan?.stagedLockfileText === 'string') {
      states.push({ bytes: plan.stagedLockfileText, mode: existingMode })
    }
    const afterLock = journal.after?.files?.['pnpm-lock.yaml']
    if (typeof afterLock === 'string') {
      states.push({ bytes: afterLock, mode: journal.after?.modes?.['pnpm-lock.yaml'] ?? existingMode })
    }
    return states
  }

  function forwardDependencySteps(journal) {
    const steps = []
    let installs = []
    let removals = []
    let approvals = []
    for (const effect of journal.effects?.dependencies ?? []) {
      if (effect.afterVersion !== undefined) {
        if (effect.beforeVersion !== undefined) {
          removals = [...removals, { slot: effect.slot, name: effect.name }]
          steps.push({ installs: [...installs], removals: [...removals], approvals: [...approvals] })
        }
        installs = [...installs, {
          spec: effect.afterSpec, slot: effect.slot, name: effect.name,
          version: effect.afterVersion, recorded: effect.afterRecorded, family: effect.family,
          fingerprint: effect.afterFingerprint, source: effect.afterSource,
        }]
        approvals = [...new Set([...approvals, ...(effect.approvedBuilds ?? [])])]
        steps.push({ installs: [...installs], removals: [...removals], approvals: [...approvals] })
        continue
      }
      removals = [...removals, { slot: effect.slot, name: effect.name }]
      steps.push({ installs: [...installs], removals: [...removals], approvals: [...approvals] })
    }
    return steps
  }

  async function stageApprovedStep(journal, plan, step, baseLockfileText, manifestText) {
    const beforeWorkspace = journal.before?.files?.['pnpm-workspace.yaml']
    return await stageInstall({
      profileDir, stageRoot, pnpmPath: release.pnpmPath, runner, fingerprintPackage, timeoutMs,
      installPlans: step.installs, removePlans: step.removals, manifestText,
      requestedApprovals: step.approvals,
      // The stage inputs are frozen approved images, including an explicit
      // absence: the live profile is never read back here.
      baseLockfileText, baseLockfileProvided: true,
      baseWorkspaceText: beforeWorkspace, baseWorkspaceProvided: true,
    })
  }

  /**
   * The approved plan may have written only a prefix of its steps before it
   * failed. Every intermediate lockfile comes from the same isolated package
   * manager, staged the way the full plan is staged.
   */
  async function stagedIntermediateLockfiles(journal, plan) {
    const steps = forwardDependencySteps(journal)
    if (steps.length === 0) return []
    const { beforeLock, existingMode } = lockfileBase(journal, plan)
    const beforeManifest = journal.before?.files?.['package.json'] ?? ''
    const states = []
    for (const step of steps) {
      const manifest = applyManifestText(beforeManifest, {
        installPlans: step.installs, removePlans: step.removals, managedNames: [], requestedOrder: null,
      })
      if (manifest.ok === false) continue
      let staged
      try {
        staged = await stageApprovedStep(journal, plan, step, beforeLock, manifest.text)
      } catch (error) {
        return { failed: `the intermediate lockfile evidence could not be staged: ${String(error.message ?? error)}` }
      }
      if (staged.ok === false) return { failed: staged.message ?? 'the intermediate lockfile evidence could not be staged' }
      if (typeof staged.lockfileText !== 'string') continue
      states.push({ bytes: staged.lockfileText, mode: existingMode ?? staged.lockfileMode })
    }
    return states
  }

  /**
   * A Host inverse runs pnpm from the approved after/prefix image, so its
   * output is pnpm's canonical form of an already approved manifest: the same
   * dependency graph without comments the user may have kept in the before
   * image. These states are derived only from frozen inputs (the before
   * manifest and the approved plan), never from the observed live lockfile.
   */
  async function canonicalLockfileStates(journal, plan) {
    const steps = forwardDependencySteps(journal)
    if (steps.length === 0) return []
    const { beforeLock, beforeMode, existingMode } = lockfileBase(journal, plan)
    const beforeManifest = journal.before?.files?.['package.json'] ?? ''
    let baseLockfile = typeof beforeLock === 'string' ? stripLockfileComments(beforeLock) : beforeLock
    const states = []
    let refreshed
    try {
      refreshed = await stageInstall({
        profileDir, stageRoot, pnpmPath: release.pnpmPath, runner, fingerprintPackage, timeoutMs,
        installPlans: [], removePlans: [], manifestText: beforeManifest, requestedApprovals: [],
        baseLockfileText: baseLockfile, baseLockfileProvided: true,
        baseWorkspaceText: journal.before?.files?.['pnpm-workspace.yaml'], baseWorkspaceProvided: true,
        refreshInstall: true,
      })
    } catch (error) {
      return { failed: `the canonical lockfile evidence could not be staged: ${String(error.message ?? error)}` }
    }
    if (refreshed.ok === false) return { failed: refreshed.message ?? 'the canonical lockfile evidence could not be staged' }
    if (typeof refreshed.lockfileText === 'string') {
      baseLockfile = refreshed.lockfileText
      states.push({ bytes: refreshed.lockfileText, mode: beforeLock === undefined ? refreshed.lockfileMode : beforeMode })
    }
    let manifestText = beforeManifest
    for (const step of steps) {
      const manifest = applyManifestText(manifestText, {
        installPlans: step.installs, removePlans: step.removals, managedNames: [], requestedOrder: null,
      })
      if (manifest.ok === false) break
      manifestText = manifest.text
      let staged
      try {
        staged = await stageApprovedStep(journal, plan, step, baseLockfile, manifestText)
      } catch (error) {
        return { failed: `the canonical lockfile evidence could not be staged: ${String(error.message ?? error)}` }
      }
      if (staged.ok === false) return { failed: staged.message ?? 'the canonical lockfile evidence could not be staged' }
      if (typeof staged.lockfileText !== 'string') continue
      baseLockfile = staged.lockfileText
      states.push({ bytes: staged.lockfileText, mode: beforeLock === undefined ? staged.lockfileMode : beforeMode })
    }
    return states
  }

  function lockfileContentMatches(actual, expected, baseDir) {
    if (typeof actual !== 'string' || typeof expected !== 'string') return false
    // Raw equality first: nothing may be normalized across commented text,
    // because a comment could hide a file: reference change.
    if (actual === expected) return true
    if (actual.replaceAll('\r\n', '\n') === expected.replaceAll('\r\n', '\n')) return false
    // Structural tolerance is already limited to comment-free images; the same
    // typed comparison also carries approved file-reference normalization.
    return lockfileEvidenceMatches(actual, expected, { actualBaseDir: baseDir, expectedBaseDir: baseDir })
  }

  function lockfileStateMatches(actual, actualMode, state, baseDir) {
    if (state.bytes === undefined) return actual === undefined
    if (typeof actual !== 'string') return false
    return lockfileContentMatches(actual, state.bytes, baseDir)
      && (state.mode === undefined || actualMode === state.mode)
  }

  async function inverseEvidenceStates(journal, plan) {
    const approved = approvedLockfileStates(journal, plan)
    const intermediate = await stagedIntermediateLockfiles(journal, plan)
    if (intermediate.failed !== undefined) return { failed: intermediate.failed }
    const canonical = await canonicalLockfileStates(journal, plan)
    if (canonical.failed !== undefined) return { failed: canonical.failed }
    return { approved, intermediate, canonical }
  }

  /**
   * True when the lockfile on disk still carries a state the approved
   * transaction or its Host inverse can legitimately have written. An
   * independent edit, a missing lockfile the transaction created, or a
   * changed mode all block the destructive inverse.
   */
  async function independentLockfileEdit(journal, plan, evidenceStates) {
    const evidence = evidenceStates ?? await inverseEvidenceStates(journal, plan)
    if (evidence.failed !== undefined) {
      return 'the intermediate lockfile evidence could not be staged; the inverse was not invoked'
    }
    let current
    try { current = await readStateFiles(profileDir) } catch { return undefined }
    const currentLock = current.files['pnpm-lock.yaml']
    const currentMode = current.modes?.['pnpm-lock.yaml']
    const observed = currentLock
    for (const state of [...evidence.approved, ...evidence.intermediate, ...evidence.canonical]) {
      if (state.bytes === undefined) {
        if (currentLock === undefined) return undefined
        continue
      }
      if (!lockfileContentMatches(currentLock, state.bytes, profileDir)) continue
      if (state.mode !== undefined && currentMode !== state.mode) {
        return 'the lockfile permissions changed outside the approved transaction; the inverse was not invoked'
      }
      return undefined
    }
    // Staging the intermediate states runs the package manager; the lockfile
    // must not have moved while that evidence was prepared.
    let reread
    try { reread = await readStateFiles(profileDir) } catch { return undefined }
    if (reread.files['pnpm-lock.yaml'] !== observed) {
      return 'the lockfile changed while the rollback evidence was prepared; the inverse was not invoked'
    }
    return 'the lockfile carries an edit the approved transaction did not write; the inverse was not invoked'
  }

  async function profileImageIs(image) {
    if (host?.profilePatch === undefined) return false
    try { return isDeepStrictEqual((await host.profilePatch.read()).image, image) } catch { return false }
  }

  async function replaceProfileImage(effect, from, to) {
    if (effect === undefined || await profileImageIs(effect[to])) return undefined
    if (!(await profileImageIs(effect[from]))) throw new Error('the Profile patch carries a newer local edit')
    const result = await host.profilePatch.replace(effect[from], effect[to], to === 'after' ? effect.requiredIds : [])
    return result.restartReason
  }

  async function liveRollback({ journal, plan, beforeInventory, evidence, reason }) {
    const patch = journal.effects.profilePatch
    if (patch !== undefined && !(await profileImageIs(patch.before)) && !(await profileImageIs(patch.after))) {
      return await holdInverse(journal, 'the Profile patch changed independently; the newer local edit was preserved')
    }
    let rollbackEvidence
    try { rollbackEvidence = await inverseEvidenceStates(journal, plan) } catch (error) { return await holdInverse(journal, `the lockfile evidence could not be read before the inverse: ${String(error.message ?? error)}`) }
    if (rollbackEvidence.failed !== undefined) return await holdInverse(journal, rollbackEvidence.failed)
    const conflict = await independentLockfileEdit(journal, plan, rollbackEvidence)
    if (conflict !== undefined) return await holdInverse(journal, conflict)
    const approvedStates = [
      ...rollbackEvidence.approved,
      ...rollbackEvidence.intermediate,
      ...rollbackEvidence.canonical,
    ]
    // The evidence the inverse is allowed to use is independently derived
    // from frozen approved inputs. A live snapshot is never authorization.
    const stillApproved = async () => {
      try {
        const current = await readStateFiles(profileDir)
        const currentLock = current.files['pnpm-lock.yaml']
        const currentMode = current.modes?.['pnpm-lock.yaml']
        return approvedStates.some((state) => lockfileStateMatches(currentLock, currentMode, state, profileDir))
      } catch { return false }
    }
    const hold = async () => await holdInverse(journal, 'the lockfile changed before the inverse was invoked')
    const rollbackJournal = { ...journal, state: 'rolling-back', rollbackReason: reason }
    await writeJournal(profileDir, rollbackJournal)
    try {
      if (patch?.afterPackageInstall === true) await replaceProfileImage(patch, 'after', 'before')
      for (const effect of [...(journal.effects.dependencies ?? [])].reverse()) {
        const slot = effect.slot ?? effect.name
        // Before every destructive Host call the lockfile must still carry the
        // approved bytes or the bytes this inverse wrote itself.
        if (!(await stillApproved())) return await hold()
        let rollbackInventory
        try { rollbackInventory = await host.inventory() } catch { rollbackInventory = undefined }
        const currentIdentity = await diskSlotIdentity(slot, rollbackInventory)
        const afterIdentity = effect.afterVersion === undefined ? undefined
          : { version: effect.afterVersion, fingerprint: effect.afterFingerprint, source: effect.afterSource }
        const beforeIdentity = effect.beforeVersion === undefined ? undefined
          : { version: effect.beforeVersion, fingerprint: effect.beforeFingerprint, source: effect.beforeSource }
        if (currentIdentity !== undefined
          && !identityMatches(currentIdentity, afterIdentity) && !identityMatches(currentIdentity, beforeIdentity)) {
          throw new Error(`${slot} is a newer third state before rollback`)
        }
        if (effect.beforeAbsent === true || effect.beforeVersion === undefined) {
          const inventory = await host.inventory()
          const present = (inventory.plugins ?? []).some((plugin) => (plugin.slot ?? plugin.name) === slot && plugin.version !== null)
          if (!present) continue
          if (!(await stillApproved())) return await hold()
          const removal = await host.pluginManager.removeBundle(slot)
          if (!(await stillApproved())) return await hold()
          if (removal?.application === 'failed' || removal?.application === 'cancelled' || removal?.application === 'overridden') {
            let stillPresent = true
            try {
              const after = await host.inventory()
              stillPresent = (after.plugins ?? []).some((plugin) => (plugin.slot ?? plugin.name) === slot && plugin.version !== null)
            } catch { stillPresent = true }
            if (stillPresent) throw new Error(`the previous ${slot} could not be removed`)
          }
          continue
        }
        if (effect.beforeSpec === undefined) throw new Error(`no exact restoration spec for ${slot}`)
        // A failed install may already have removed the slot (rc.5 restores the
        // manifest on install failure). Only a slot that is still present needs
        // removal before the exact prior package can be reinstalled.
        let present = true
        try {
          const inventory = await host.inventory()
          present = (inventory.plugins ?? []).some((plugin) => (plugin.slot ?? plugin.name) === slot && plugin.version !== null)
        } catch { present = true }
        if (present) {
          if (!(await stillApproved())) return await hold()
          const removal = await host.pluginManager.removeBundle(slot)
          if (!(await stillApproved())) return await hold()
          if (removal?.application === 'failed' || removal?.application === 'cancelled' || removal?.application === 'overridden') {
            let stillPresent = true
            try {
              const inventory = await host.inventory()
              stillPresent = (inventory.plugins ?? []).some((plugin) => (plugin.slot ?? plugin.name) === slot && plugin.version !== null)
            } catch { stillPresent = true }
            if (stillPresent) throw new Error(`the previous ${slot} could not be removed before reinstalling`)
          }
        }
        if (!(await stillApproved())) return await hold()
        let reinstalled = true
        try {
          const restored = await host.pluginManager.installBundle(effect.beforeSpec, {
            saveExact: true, expected: { name: slot, version: effect.beforeVersion },
          })
          if (restored?.application === 'failed' || restored?.application === 'cancelled') reinstalled = false
        } catch {
          reinstalled = false
        }
        if (!(await stillApproved())) return await hold()
        if (!reinstalled && effect.byteBackup === undefined) {
          throw new Error(`the previous ${slot} could not be reinstalled`)
        }
        if (effect.byteBackup !== undefined) {
          // Restore the exact prior bytes only when the reinstall did not
          // reproduce them; this covers locally modified but loadable content.
          const afterInstall = await host.inventory()
          const restoredEntry = (afterInstall.plugins ?? []).find((plugin) => (plugin.slot ?? plugin.name) === slot)
          if (!reinstalled || restoredEntry === undefined
            || (effect.beforeFingerprint !== undefined && restoredEntry.contentFingerprint !== effect.beforeFingerprint)) {
            await restoreLiveSlotBytes(profileDir, effect.byteBackup, slot)
          }
        }
        const afterInstall = await host.inventory()
        const restoredEntry = (afterInstall.plugins ?? []).find((plugin) => (plugin.slot ?? plugin.name) === slot)
        if (restoredEntry === undefined || restoredEntry.version !== effect.beforeVersion
          || (effect.beforeFingerprint !== undefined && restoredEntry.contentFingerprint !== effect.beforeFingerprint)) {
          throw new Error(`the previous ${slot} is not byte-identical at ${String(effect.beforeVersion)} after restoration`)
        }
      }
      if (patch?.afterPackageInstall !== true) await replaceProfileImage(patch, 'after', 'before')
      for (const row of [...(journal.effects.rows ?? [])].reverse()) {
        if (row.notApplied === true) continue
        if (row.liveBeforeConfig === undefined) continue
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === row.rowId)
        if (entry === undefined) continue
        await host.configEditor.edit(entry, (current) => transformRowLeaves(current, row.leaves ?? [], {
          from: 'after', to: 'before', allowOpposite: row.applied !== true,
        }))
      }
      for (const effect of [...(journal.effects.enablement ?? [])].reverse()) {
        const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.entryId === effect.entryId)
        if (plugin !== undefined) {
          const result = await host.pluginManager.setPluginEnabled(effect.entryId, effect.before)
          if (result?.application === 'failed' || result?.application === 'cancelled') {
            throw new Error(`enablement of ${effect.patchId} could not be restored`)
          }
        }
      }
      if (journal.effects.order !== null && journal.effects.order !== undefined) {
        const restored = await inverseOrderToggles(journal.effects.order)
        if (restored.ok !== true) throw new Error('the managed bundle order could not be restored')
      }
      const approvalKeys = journal.effects.approvalKeys ?? []
      if (approvalKeys.length > 0) {
        const workspacePath = join(profileDir, 'pnpm-workspace.yaml')
        const beforeWorkspace = journal.before.files?.['pnpm-workspace.yaml'] ?? ''
        await withProfileLock(profileDir, { isProcessAlive, waitMs: lockWaitMs }, async () => {
          const current = await optionalText(workspacePath) ?? ''
          const restoredApprovals = restoreBuildApprovalLines(current, beforeWorkspace, approvalKeys)
          if (restoredApprovals.ok === false) throw new Error(restoredApprovals.message)
          if (restoredApprovals.text !== current) {
            await writeFileAtomic(workspacePath, restoredApprovals.text, { mode: journal.before.modes?.['pnpm-workspace.yaml'] ?? 0o600 })
          }
        })
      }
      // pnpm rewrites the whole lockfile while it undoes the install. The
      // approved before-image is the exact state to return to, comments and
      // line endings included. Only that image authorizes this last write: the
      // inverse's own intermediate states must not overwrite an edit that
      // landed after the final Host call.
      const beforeLockfile = journal.before?.files?.['pnpm-lock.yaml']
      const beforeLockfileMode = journal.before?.modes?.['pnpm-lock.yaml']
      const lockfilePath = join(profileDir, 'pnpm-lock.yaml')
      if (typeof beforeLockfile === 'string') {
        const beforeMode = beforeLockfileMode ?? 0o600
        const currentLockfile = await optionalText(lockfilePath)
        const currentMode = (await optionalLstat(lockfilePath))?.mode & 0o777
        if (!(await stillApproved())) return await hold()
        if (currentLockfile !== beforeLockfile || currentMode !== beforeMode) {
          await writeFileAtomic(lockfilePath, beforeLockfile, { mode: beforeMode })
          await chmod(lockfilePath, beforeMode)
        }
        const restoredText = await optionalText(lockfilePath)
        const restoredMode = (await optionalLstat(lockfilePath))?.mode & 0o777
        if (restoredText !== beforeLockfile || restoredMode !== beforeMode) {
          throw new Error('the restored lockfile does not match the approved before-image')
        }
      } else {
        if (await optionalText(lockfilePath) !== undefined) {
          if (!(await stillApproved())) return await hold()
          await rm(lockfilePath, { force: true })
        }
        if (await optionalText(lockfilePath) !== undefined) {
          throw new Error('the removed lockfile returned after the inverse')
        }
      }
      if ((journal.effects.files ?? []).length > 0) await restorePortableWrites(hydrateFileEffects(journal.effects.files))
      if ((journal.effects.files ?? []).length > 0
        && !(await portableWritesRestored(hydrateFileEffects(journal.effects.files ?? [])) )) {
        throw new Error('portable files did not verify as restored')
      }
      const inventory = await host.inventory()
      const verification = verifyProof(typedJournalProof(journal, journal.before.inventory, 'before'), inventory, 'loaded')
      if (verification.ok !== true) {
        const failed = { ...journal, state: 'rollback-failed', rollbackError: 'the previous state did not verify after rollback', verification }
        await writeJournal(profileDir, failed)
        return { ok: false, status: 'rollback-failed', code: 'rollback-failed', previousUsable: false, verification }
      }
      const record = { ...journal, state: 'rolled-back', rolledBackAt: nowStamp(now), verification }
      await writeRecord(profileDir, 'rollback', record)
      await deleteJournal(profileDir)
      await clearTransactionBackups(profileDir, journal.id)
      return { ok: true, status: 'rolled-back', previousUsable: true, verification, transactionId: journal.id }
    } catch (error) {
      const message = String(error.message ?? error)
      await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackError: message }).catch(() => undefined)
      return { ok: false, status: 'rollback-failed', code: 'rollback-failed', message, previousUsable: false }
    }
  }

  async function recover(input = {}) {
    return await exclusive('needs-attention', () => recoverUnlocked(input))
  }

  async function validateRunningHostObservation(journal, observed) {
    if (observed === null || typeof observed !== 'object'
      || typeof observed.bootId !== 'string' || observed.bootId.length === 0
      || !Number.isSafeInteger(observed.pid) || observed.pid <= 0
      || !(observed.pid === process.pid || await isProcessAlive(observed.pid))
      || observed.inventory === null || typeof observed.inventory !== 'object'
      || typeof observed.profileDir !== 'string') {
      return { ok: false, status: 'needs-attention', code: 'restart-not-observed', message: 'restart-pending offline activation needs a trusted observation from the running Host for this profile', transaction: { state: journal.state } }
    }
    try {
      if (await realpath(observed.profileDir) !== await realpath(profileDir)) {
        return { ok: false, status: 'needs-attention', code: 'restart-not-observed', message: 'the observed Host belongs to another profile', transaction: { state: journal.state } }
      }
    } catch { return { ok: false, status: 'needs-attention', code: 'restart-not-observed', message: 'the observed Host profile cannot be resolved', transaction: { state: journal.state } } }
    if (observed.inventory.dshVersion !== journal.release.version) {
      return { ok: false, status: 'needs-attention', code: 'version-mismatch', message: `restart-pending activation requires the pinned running Host ${journal.release.version}; it reports ${String(observed.inventory.dshVersion)}`, verification: { ok: false, mismatches: [{ code: 'version-mismatch', expected: journal.release.version, actual: observed.inventory.dshVersion ?? null }] }, transaction: { state: journal.state } }
    }
    if (typeof journal.bootId === 'string' && journal.bootId.length > 0 && observed.bootId === journal.bootId) {
      return { ok: false, status: 'needs-attention', code: 'restart-not-observed', message: 'the running Host boot matches the transaction; restart the Host first', transaction: { state: journal.state } }
    }
    const loadedPlugins = (observed.inventory.plugins ?? []).filter((plugin) => plugin.loadedOriginVerified === true)
    const activeBuiltIns = (observed.inventory.plugins ?? []).filter((plugin) => plugin.source?.kind === 'built-in'
      && plugin.loadedEvidence === 'built-in' && plugin.active === true && plugin.enabled === true)
    if (loadedPlugins.length === 0 && activeBuiltIns.length === 0) {
      return { ok: false, status: 'needs-attention', code: 'restart-not-observed', message: 'the observation carries no Host-loaded evidence; a disk-only inventory cannot pass as a running Host', transaction: { state: journal.state } }
    }
    const loadedBy = new Set(loadedPlugins.map((plugin) => plugin.slot ?? plugin.name))
    for (const expected of journal.after?.inventory?.plugins ?? []) {
      if (expected.active !== true || expected.slot === undefined) continue
      if (!loadedBy.has(expected.slot)) {
        return { ok: false, status: 'needs-attention', code: 'restart-not-observed', message: `the observed Host has not loaded the activated slot ${expected.slot}; a disk-only inventory cannot pass as a running Host`, transaction: { state: journal.state } }
      }
    }
    return { ok: true, observed }
  }

  async function journalTargetState(journal, providedInventory) {
    let inventory = providedInventory
    if (inventory === undefined) {
      try { inventory = await inventoryNow() } catch (error) {
        return { complete: false, error: { ok: false, status: 'unknown', code: 'inventory-unavailable', message: String(error.message ?? error), transaction: { state: journal.state } } }
      }
    }
    if (typeof inventory.dshVersion !== 'string' || inventory.dshVersion !== journal.release.version) {
      return {
        complete: false, inventory,
        version: { ok: false, status: 'needs-attention', code: 'version-mismatch',
          message: `recovery requires pinned DSH ${journal.release.version}; the target reports ${String(inventory.dshVersion)}`,
          verification: { ok: false, mismatches: [{ code: 'version-mismatch', expected: journal.release.version, actual: inventory.dshVersion ?? null }] },
          transaction: { state: journal.state } },
      }
    }
    if (journal.mode === 'live' && host !== undefined && journal.effects.deferredPlan !== undefined) {
      const deferred = journal.effects.deferredPlan
      if (isPlainObject(journal.receiptReplay) && journal.receiptReplay.state !== 'invalid'
        && (journal.receiptReplay.state !== 'pending' || journal.receiptReplay.version !== 1
          || typeof journal.receiptReplay.planDigest !== 'string'
          || journal.receiptReplay.planDigest !== receiptReplayDigest(deferred))) {
        journal.receiptReplay.state = 'invalid'
        await writeJournal(profileDir, journal)
      }
      const appliedJournal = { ...journal, state: 'applying' }
      deferred.progress ??= { rowIndex: 0, unsetIndex: 0, fileIndex: 0, orderDone: false, enablementDone: false }
      for (let index = deferred.progress.rowIndex; index < deferred.rows.length; index++) {
        const change = deferred.rows[index]
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === change.id)
        if (entry === undefined) {
          return {
            ok: true, deferredPending: true, status: 'restart-pending', code: 'row-not-yet-addressable',
            message: `row ${change.id} is still not addressable after the Host restart`,
            transaction: { state: journal.state },
          }
        }
        if (change.beforeConfig !== undefined && change.patch !== 'create') {
          // The approved before-image from apply time must still hold: a newer
          // local edit to an owned leaf is a resume conflict, not a baseline.
          const beforeLeaves = leavesForChange(change.config, change.beforeConfig)
          const currentConfig = cloneJson(entry.options?.config ?? {})
          if (!rowLeavesMatchBefore(currentConfig, beforeLeaves)) {
            return { deferredConflict: true, ok: false, status: 'needs-attention', code: 'deferred-conflict', phase: 'rows', rel: change.id, message: `row ${change.id} carries a newer local edit than the approved preview`, transaction: { state: journal.state } }
          }
        }
        const rowEffect = {
          rowId: change.id, name: change.name, created: change.patch === 'create',
          leaves: leavesForChange(change.config, entry.options?.config ?? {}),
          liveBeforeConfig: cloneJson(entry.options?.config ?? {}),
          inflight: true, applied: false,
        }
        appliedJournal.effects.rows.push(rowEffect)
        await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
        await host.configEditor.edit(entry, (current) => transformRowLeaves(current, rowEffect.leaves, { from: 'before', to: 'after' }))
        rowEffect.inflight = false
        rowEffect.applied = true
        deferred.progress.rowIndex = index + 1
        await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
      }
      for (let index = deferred.progress.unsetIndex; index < deferred.unset.length; index++) {
        const unset = deferred.unset[index]
        // The current inventory decides policy again: a row that became
        // protected/device-local since apply must not be unset by recovery.
        const blocked = unsetPolicyRefusal(unset, journal.requestSummary ?? {}, inventory)
        if (blocked !== undefined) {
          // The journal stays restart-pending: a policy refusal is not a
          // rollback, and the persisted progress remains resumable/inspectable.
          return { deferredRefused: true, ok: false, status: 'needs-attention', code: 'row-policy-changed', refusals: [blocked], transaction: { state: journal.state } }
        }
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === unset.rowId)
        if (entry === undefined) return { ok: true, deferredPending: true, status: 'restart-pending', code: 'row-not-yet-addressable', message: `row ${unset.rowId} is still not addressable`, transaction: { state: journal.state } }
        const segments = decodeConfigFieldPath(unset.field)
        if (segments === undefined) throw new Error(`invalid deferred unset ${unset.field}`)
        if (unset.beforeLeaves === undefined) {
          // A legacy deferred unset has no approved before-image, so it cannot
          // safely adopt the current value as a new baseline.
          return { deferredConflict: true, ok: false, status: 'needs-attention', code: 'deferred-conflict', phase: 'unset', rel: unset.rowId, message: `row ${unset.rowId} has no persisted approved unset before-image`, transaction: { state: journal.state } }
        }
        const currentConfig = cloneJson(entry.options?.config ?? {})
        const matches = rowLeavesMatchBefore(currentConfig, unset.beforeLeaves)
        if (!matches) {
          return { deferredConflict: true, ok: false, status: 'needs-attention', code: 'deferred-conflict', phase: 'unset', rel: unset.rowId, message: `row ${unset.rowId} carries a newer local unset leaf than the approved preview`, transaction: { state: journal.state } }
        }
        const rowEffect = { rowId: unset.rowId, name: unset.rowId, created: false, leaves: unset.beforeLeaves, liveBeforeConfig: currentConfig, unset: [unset.field], inflight: true, applied: false }
        appliedJournal.effects.rows.push(rowEffect)
        await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
        await host.configEditor.edit(entry, (current) => transformRowLeaves(current, rowEffect.leaves, { from: 'before', to: 'after' }))
        rowEffect.inflight = false
        rowEffect.applied = true
        deferred.progress.unsetIndex = index + 1
        await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
      }
      if (!deferred.progress.enablementDone) {
        for (const change of deferred.enablement) {
          const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.patchId === change.id || candidate.entryId === change.id)
          if (plugin !== undefined && plugin.enabled !== !change.disabled) {
            appliedJournal.effects.enablement.push({ entryId: plugin.entryId, patchId: plugin.patchId ?? change.id, before: plugin.enabled, after: !change.disabled })
            await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
            const result = await host.pluginManager.setPluginEnabled(plugin.entryId, !change.disabled)
            if (result?.application === 'failed' || result?.application === 'cancelled') {
              await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
              return { deferredConflict: true, ok: false, status: 'needs-attention', code: 'deferred-conflict', phase: 'enablement', rel: change.id, message: `deferred enablement of ${change.id} failed`, transaction: { state: journal.state } }
            }
          }
        }
        deferred.progress.enablementDone = true
        await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
      }
      if (deferred.files.length > 0) {
        const fileEffects = hydrateFileEffects(deferred.files)
        for (let index = deferred.progress.fileIndex; index < fileEffects.length; index++) {
          const effect = fileEffects[index]
          appliedJournal.effects.files = serializeFileEffects(fileEffects.map((candidate, position) => ({
            ...candidate, inflight: position === index, applied: position < index,
          })))
          await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
          try {
            await applyPortableWrites([effect])
          } catch (error) {
            // A legitimate local change at a planned destination is a resume
            // conflict, not an apply failure: the journal keeps its pending
            // identity and progress, and the caller gets a structured result.
            await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
            return { deferredConflict: true, ok: false, status: 'needs-attention', code: 'deferred-conflict', phase: 'files', rel: effect.rel, message: String(error.message ?? error), transaction: { state: journal.state } }
          }
          deferred.progress.fileIndex = index + 1
          appliedJournal.effects.files = serializeFileEffects(fileEffects.map((candidate, position) => ({
            ...candidate, inflight: false, applied: position <= index,
          })))
          await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
        }
      }
      if (deferred.expectedOrder !== null && !deferred.progress.orderDone) {
        const managedSlots = journal.effects.order?.managedSlots ?? []
        const desired = deferred.expectedOrder.filter((name) => managedSlots.includes(name))
        const currentOrder = (await host.inventory()).bundleOrder ?? []
        const currentManaged = currentOrder.filter((name) => managedSlots.includes(name))
        if (JSON.stringify(currentManaged) !== JSON.stringify(desired)) {
          const reordered = await tryLiveBundleOrder({
            expectedOrder: desired,
            managedSlots,
            onBeforeToggle: async (toggle) => {
              journal.effects.order ??= { before: currentOrder, after: desired, managedSlots, performedToggles: [] }
              journal.effects.order.performedToggles.push({ ...toggle, inflight: true })
              await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
            },
            onToggle: async (toggle) => {
              const recorded = [...(journal.effects.order?.performedToggles ?? [])].reverse().find((entry) => entry.name === toggle.name && entry.after === toggle.after)
              if (recorded !== undefined) recorded.inflight = false
              await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
            },
          })
          if (reordered.ok !== true) {
            await writeJournal(profileDir, { ...appliedJournal, state: journal.state })
            return { deferredConflict: true, ok: false, status: 'needs-attention', code: 'deferred-conflict', phase: 'order', rel: null, message: 'the deferred managed order could not be restored', transaction: { state: journal.state } }
          }
        }
        deferred.progress.orderDone = true
        await writeJournal(profileDir, appliedJournal)
      }
      if (appliedJournal.receiptReplay?.state === 'pending') appliedJournal.receiptReplay.state = 'complete'
      delete appliedJournal.effects.deferredPlan
      // The replayed units are durable now: persist the verified control image
      // so the committed record carries a real raw digest for M6's binding.
      const verifiedControl = await readStateFiles(profileDir)
      appliedJournal.after = {
        files: verifiedControl.files,
        digest: filesDigest(verifiedControl.files),
        modes: verifiedControl.modes,
        inventory: appliedJournal.after.inventory,
      }
      appliedJournal.state = 'applied'
      await writeJournal(profileDir, appliedJournal)
      journal.effects = appliedJournal.effects
      journal.after = appliedJournal.after
      journal.state = 'applied'
      inventory = await inventoryNow()
    }
    const targetInventory = verifyProof(journal.after.inventory, inventory, 'loaded')
    const targetFiles = journal.after.files !== null && journal.after.files !== undefined
      ? filesDigest(journal.after.files) === (await localDigest())
      : true
    let targetModes = true
    if (journal.after.modes !== undefined) {
      const current = await readStateFiles(profileDir)
      const currentModes = current.modes ?? {}
      targetModes = PROFILE_FILES.every((name) => {
        // A control file the after image does not carry must be locally
        // absent as well (an undo that removed a created patch file).
        if (currentModes[name] === undefined && current.files[name] === undefined) {
          return journal.after.files?.[name] === undefined
        }
        return currentModes[name] === journal.after.modes[name]
      })
    }
    const allFilesApplied = (journal.effects.files ?? []).every((effect) => effect.applied === true)
    const portableOk = journal.direction === 'apply'
      ? allFilesApplied && await portableWritesApplied(hydrateFileEffects(journal.effects.files ?? []))
      : await portableWritesRestored(hydrateFileEffects(journal.effects.files ?? []))
    return {
      complete: journal.state !== 'applying' && targetInventory.ok && targetFiles && targetModes && portableOk,
      inventory, targetInventory, targetFiles, targetModes, portableOk,
    }
  }

  async function commitVerifiedJournal(journal, targetInventory, inventory) {
    if (journal.direction === 'apply') {
      const committed = withOrdinaryProofBinding({ ...journal, state: 'committed', committedAt: nowStamp(now), verification: targetInventory })
      await writeRecord(profileDir, 'committed', committed)
      await deleteJournal(profileDir)
      await clearCommittedBackups(journal.id)
      return { ok: true, status: 'committed', verification: targetInventory }
    }
    // A pending undo must re-prove what the immediate undo proved, including
    // whole-row absence for transaction-created rows. The proof is the undo
    // target image: the committed after-state for packages the undo keeps,
    // and absence for packages the undo removes (they were clean installs).
    const undoTarget = journal.effects?.undoTarget
    const record = undoTarget !== undefined
      ? { ...journal, before: undoTarget.before, after: undoTarget.after, effects: { ...journal.effects } }
      : { ...journal, effects: { ...journal.effects } }
    const undoInventoryProof = cloneJson(record.before.inventory ?? journal.after.inventory)
    // Packages the undo removed (clean installs) must be PROVEN absent, not
    // merely unlisted: an inactive leftover occupant refuses the commit.
    const removedSlots = (journal.effects?.dependencies ?? [])
      .filter((effect) => effect.afterVersion !== undefined && effect.beforeVersion === undefined)
      .map((effect) => effect.slot ?? effect.name)
    undoInventoryProof.plugins = (undoInventoryProof.plugins ?? []).filter((plugin) => {
      const effect = (journal.effects?.dependencies ?? []).find((candidate) => (candidate.slot ?? candidate.name) === (plugin.slot ?? plugin.name))
      return effect === undefined || effect.beforeVersion !== undefined
    })
    undoInventoryProof.pluginsAbsent = removedSlots.map((slot) => ({ slot, name: slot }))
    const undoProof = typedUndoProof(record, undoInventoryProof, 'before')
    const undoVerification = verifyInventoryProof(undoProof, inventory, { requireLoadedOrigin: requireLoadedOrigin })
    if (undoVerification.ok === false) {
      return { ok: false, status: 'blocked', code: 'undo-verify-failed', verification: undoVerification }
    }
    const undone = { ...journal, state: 'committed', committedAt: nowStamp(now), verification: undoVerification }
    const priorCommitted = await readRecord(profileDir, 'committed')
    await writeRecord(profileDir, 'undo', undone)
    await deleteJournal(profileDir)
    await clearTransactionBackups(profileDir, priorCommitted?.id ?? journal.id)
    await removeRecord(profileDir, 'committed')
    return { ok: true, status: 'committed', verification: undoVerification }
  }

  async function recoverUnlocked(input = {}) {
    const { journal, invalid } = await readJournal(profileDir)
    if (invalid) {
      return { ok: false, status: 'invalid-journal', code: 'recovery-invalid-journal', message: 'the durable transaction journal is unreadable; no profile write was attempted' }
    }
    if (journal === null) return { ok: true, status: 'nothing' }
    if (journal.mode !== 'live') {
      const continuity = ordinaryContinuityRefusal(journal)
      if (continuity !== undefined) return continuity
    }
    const expectedMismatch = expectedTransactionRefusal(journal, input.expectedTransaction)
    if (expectedMismatch !== undefined) {
      return { ok: false, status: 'rejected', code: expectedMismatch.code, refusals: [expectedMismatch], targetUntouched: true, transaction: journalIdentity(journal) }
    }
    if (journal.mode === 'live' && host === undefined) {
      return {
        ok: false, status: 'needs-attention', code: 'host-mode-mismatch',
        message: 'this live journal must be recovered through the running Host adapter, not the stop-the-app offline path',
        transaction: journalIdentity(journal),
      }
    }
    if (journal.state === 'rollback-failed') {
      return { ok: false, status: 'needs-attention', code: 'rollback-failed', transaction: { state: journal.state } }
    }
    if (journal.mode === 'offline') {
      if (journal.state === 'restart-pending' && input.rollbackAfterQuit !== true) {
        try {
          return await withProfileLock(profileDir, { isProcessAlive, isProcessGroupAlive, waitMs: lockWaitMs }, async () => {
            const fresh = await readJournal(profileDir)
            if (fresh.invalid || fresh.journal === null || fresh.journal.id !== journal.id || fresh.journal.state !== journal.state) {
              return { ok: false, status: 'needs-attention', code: 'transaction-changed', message: 'the transaction journal changed while waiting for the profile lock' }
            }
            const freshContinuity = ordinaryContinuityRefusal(fresh.journal)
            if (freshContinuity !== undefined) return freshContinuity
            const expectedMismatch = expectedTransactionRefusal(fresh.journal, input.expectedTransaction)
            if (expectedMismatch !== undefined) {
              return { ok: false, status: 'rejected', code: expectedMismatch.code, refusals: [expectedMismatch], targetUntouched: true, transaction: journalIdentity(fresh.journal) }
            }
            const observationSource = typeof input.runningHostProvider === 'function' ? input.runningHostProvider
              : isPlainObject(input.runningHost) ? input.runningHost
              : runningHostProvider
            const observed = typeof observationSource === 'function'
              ? await observationSource().catch(() => undefined) : observationSource
            const validated = await validateRunningHostObservation(fresh.journal, observed)
            if (validated.ok !== true) return validated
            // A live observation is activation evidence: verify with loaded
            // proof even when the transaction was written under disk-only
            // runtime proof.
            observedLoadedActivation = true
            const target = await journalTargetState(fresh.journal, validated.observed.inventory)
            if (target.deferredRefused === true) {
              return { ok: false, status: 'needs-attention', code: target.code, refusals: target.refusals, transaction: journalIdentity(fresh.journal) }
            }
            if (target.deferredConflict === true) {
              return { ok: false, status: 'needs-attention', code: target.code, phase: target.phase, rel: target.rel, message: target.message, transaction: journalIdentity(fresh.journal) }
            }
            if (target.complete !== true) {
              // Pending undo may use a stricter typed proof than the plain
              // after-inventory, but it must never bypass the independently
              // verified controls bytes/modes or portable inverse state.
              if (fresh.journal.direction !== 'undo' || target.targetFiles !== true || target.targetModes !== true || target.portableOk !== true) {
                return {
                  ok: false, status: 'needs-attention', code: 'transaction-changed',
                  message: 'the observed Host state changed while waiting for the writer lock; the newer state was preserved',
                  transaction: journalIdentity(fresh.journal),
                }
              }
            }
            if (fresh.journal.direction === 'undo') {
              for (const effect of fresh.journal.effects.dependencies ?? []) {
                const slot = effect.slot ?? effect.name
                const expected = effect.beforeVersion === undefined ? undefined
                  : { version: effect.beforeVersion, fingerprint: effect.beforeFingerprint, source: effect.beforeSource }
                const physical = await slotMatchesEffect(slot, expected, { inventory: validated.observed.inventory, profileDir, fingerprintPackage })
                if (!physical) {
                  return { ok: false, status: 'needs-attention', code: 'package-third-state', message: `slot ${slot} changed after undo; the journal was kept`, transaction: journalIdentity(fresh.journal) }
                }
              }
            }
            const undoCommit = await commitVerifiedJournal(fresh.journal, target.targetInventory, validated.observed.inventory)
            if (undoCommit.ok === false) return undoCommit
            return undoCommit
          })
        } catch (error) {
          return { ok: false, status: 'needs-attention', code: 'lock-timeout', message: String(error.message ?? error), transaction: { state: journal.state } }
        }
      }
      const toolchain = await verifyReleaseToolchain({ release, runner })
      if (toolchain.ok === false) {
        return { ok: false, status: 'needs-attention', code: toolchain.code, message: toolchain.message, transaction: { state: journal.state } }
      }
      try {
        return await withProfileLock(profileDir, { isProcessAlive, isProcessGroupAlive, waitMs: lockWaitMs }, async () => {
          const fresh = await readJournal(profileDir)
          if (fresh.invalid || fresh.journal === null || fresh.journal.id !== journal.id || fresh.journal.state !== journal.state) {
            return { ok: false, status: 'needs-attention', code: 'transaction-changed', message: 'the transaction journal changed while waiting for the profile lock' }
          }
          const freshContinuity = ordinaryContinuityRefusal(fresh.journal)
          if (freshContinuity !== undefined) return freshContinuity
          const expectedMismatch = expectedTransactionRefusal(fresh.journal, input.expectedTransaction)
          if (expectedMismatch !== undefined) {
            return { ok: false, status: 'rejected', code: expectedMismatch.code, refusals: [expectedMismatch], targetUntouched: true, transaction: journalIdentity(fresh.journal) }
          }
          const idle = await inspectTarget(profileDir, { isProcessAlive, isProcessGroupAlive, scanProcesses, hostPaths: [profileDir, roots['dsh-home']] })
          if (idle.ok === false) {
            return { ok: false, status: 'needs-attention', code: idle.code, message: idle.message, transaction: { state: journal.state } }
          }
          return await recoverJournal(fresh.journal, input)
        })
      } catch (error) {
        return { ok: false, status: 'needs-attention', code: 'lock-timeout', message: String(error.message ?? error), transaction: { state: journal.state } }
      }
    }
    return await recoverJournal(journal, input)}

  async function recoverInterruptedUndo(journal) {
    const patch = journal.effects.profilePatch
    if (patch !== undefined && !(await profileImageIs(patch.before)) && !(await profileImageIs(patch.after))) {
      return await holdInverse(journal, 'the Profile patch changed independently; the newer local edit was preserved')
    }
    const rollbackJournal = { ...journal, state: 'rolling-back', rollbackReason: 'recovery-direction-undo' }
    await writeJournal(profileDir, rollbackJournal)
    try {
      if (patch?.afterPackageInstall !== true) await replaceProfileImage(patch, 'before', 'after')
      for (const effect of [...(journal.effects.dependencies ?? [])]) {
        const slot = effect.slot ?? effect.name
        let present = false
        let currentIdentity
        try {
          const inventory = await host.inventory()
          currentIdentity = await diskSlotIdentity(slot, inventory)
          present = currentIdentity !== undefined
        } catch { present = true }
        const expectedAfter = effect.afterVersion === undefined ? undefined
          : { version: effect.afterVersion, fingerprint: effect.afterFingerprint, source: effect.afterSource }
        const expectedBefore = effect.beforeVersion === undefined ? undefined
          : { version: effect.beforeVersion, fingerprint: effect.beforeFingerprint, source: effect.beforeSource }
        if (currentIdentity !== undefined
          && !identityMatches(currentIdentity, expectedAfter) && !identityMatches(currentIdentity, expectedBefore)) {
          throw new Error(`${slot} is a newer third state and cannot be recovered`)
        }
        if (effect.afterVersion === undefined) {
          if (present) {
            const removal = await host.pluginManager.removeBundle(slot)
            if (removal?.application === 'failed' || removal?.application === 'cancelled') throw new Error(`could not remove ${slot}`)
          }
          continue
        }
        if (effect.afterSpec === undefined) throw new Error(`no exact post-apply spec for ${slot}`)
        if (present) {
          const removal = await host.pluginManager.removeBundle(slot)
          if (removal?.application === 'failed' || removal?.application === 'cancelled') throw new Error(`could not replace ${slot}`)
        }
        const restored = await host.pluginManager.installBundle(effect.afterSpec, {
          saveExact: true, expected: { name: slot, version: effect.afterVersion },
        })
        if (restored?.application === 'failed' || restored?.application === 'cancelled') throw new Error(`could not restore ${slot}`)
      }
      if (patch?.afterPackageInstall === true) await replaceProfileImage(patch, 'before', 'after')
      for (const row of [...(journal.effects.rows ?? [])].reverse()) {
        if (row.liveAfterConfig === undefined) continue
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === row.rowId)
        if (entry === undefined) throw new Error(`row ${row.rowId} is not addressable`)
        await host.configEditor.edit(entry, (current) => transformRowLeaves(current, row.leaves ?? [], { from: 'after', to: 'after', allowOpposite: true }))      }
      for (const effect of [...(journal.effects.enablement ?? [])].reverse()) {
        const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.entryId === effect.entryId)
        if (plugin !== undefined) {
          const result = await host.pluginManager.setPluginEnabled(effect.entryId, effect.after)
          if (result?.application === 'failed' || result?.application === 'cancelled') throw new Error(`enablement of ${effect.patchId} could not be restored`)
        }
      }
      const order = await inverseOrderToggles(journal.effects.order)
      if (order.ok !== true) throw new Error('the managed bundle order could not be restored')
      if ((journal.effects.files ?? []).length > 0) await restorePortableWritesAfter(hydrateFileEffects(journal.effects.files))
      if ((journal.effects.files ?? []).length > 0
        && !(await portableWritesApplied(hydrateFileEffects(journal.effects.files ?? [])) )) {
        throw new Error('portable files did not verify as restored')
      }
      const inventory = await host.inventory()
      const verification = verifyProof(journal.before.inventory, inventory, 'loaded')
      if (verification.ok !== true) throw new Error('the committed state did not verify after recovery')
      await deleteJournal(profileDir)
      await clearTransactionBackups(profileDir, journal.id)
      return { ok: true, status: 'rolled-back', verification, direction: 'undo' }
    } catch (error) {
      const message = String(error.message ?? error)
      await writeJournal(profileDir, { ...journal, state: 'rollback-failed', rollbackError: message }).catch(() => undefined)
      return { ok: false, status: 'rollback-failed', code: 'rollback-failed', message, previousUsable: false }
    }
  }

  async function recoverJournal(journal, input = {}) {
    if (journal.mode === 'live') {
      const stored = typeof journal.bootId === 'string' && journal.bootId.length > 0 ? journal.bootId : undefined
      const current = host?.bootId ?? input.bootId ?? bootId
      if (stored === undefined) {
        return {
          ok: false, status: 'needs-attention', code: 'boot-proof-unavailable',
          message: 'this live journal has no recorded Host boot identity; restart the Host and start a new transaction',
          transaction: { state: journal.state },
        }
      }
      if (typeof current !== 'string' || current.length === 0) {
        return {
          ok: false, status: 'needs-attention', code: 'boot-proof-unavailable',
          message: 'recovery needs the current Host boot identity before it can claim activation',
          transaction: { state: journal.state },
        }
      }
      if (journal.state === 'restart-pending' && current === stored) {
        return {
          ok: true, status: 'restart-pending', code: 'restart-not-observed',
          message: 'the Host has not restarted since this transaction was written; verification waits for a new boot',
          transaction: { state: journal.state },
        }
      }
    }
    // Reject mixed ordinary/deferred evidence before any inventory read or
    // deferred replay. Recovery must preserve the exact journal bytes when the
    // durable record is not a coherent operation identity.
    const continuity = ordinaryContinuityRefusal(journal)
    if (continuity !== undefined) return continuity
    let inventory
    try { inventory = await inventoryNow() } catch (error) {
      return { ok: false, status: 'unknown', code: 'inventory-unavailable', message: String(error.message ?? error), transaction: { state: journal.state } }
    }
    if (typeof inventory.dshVersion !== 'string' || inventory.dshVersion !== journal.release.version) {
      return {
        ok: false, status: 'needs-attention', code: 'version-mismatch',
        message: `recovery requires pinned DSH ${journal.release.version}; the target reports ${String(inventory.dshVersion)}`,
        verification: { ok: false, mismatches: [{ code: 'version-mismatch', expected: journal.release.version, actual: inventory.dshVersion ?? null }] },
        transaction: { state: journal.state },
      }
    }
    const targetInventory = verifyProof(journal.after.inventory, inventory, 'loaded')
    const targetFiles = journal.after.files !== null && journal.after.files !== undefined
      ? filesDigest(journal.after.files) === (await localDigest())
      : true
    const allFilesApplied = (journal.effects.files ?? []).every((effect) => effect.applied === true)
    const portableOk = journal.direction === 'apply'
      ? allFilesApplied && await portableWritesApplied(hydrateFileEffects(journal.effects.files ?? []))
      : await portableWritesRestored(hydrateFileEffects(journal.effects.files ?? []))
    const completeState = await journalTargetState(journal, inventory)
    if (completeState.deferredRefused === true) {
      return {
        ok: false, status: 'needs-attention', code: completeState.code,
        refusals: completeState.refusals, transaction: completeState.transaction,
      }
    }
    if (completeState.deferredConflict === true) {
      return {
        ok: false, status: 'needs-attention', code: completeState.code,
        phase: completeState.phase, rel: completeState.rel, message: completeState.message,
        transaction: completeState.transaction,
      }
    }
    if (completeState.deferredPending === true) {
      return {
        ok: true, status: 'restart-pending', code: completeState.code,
        message: completeState.message, transaction: completeState.transaction,
      }
    }
    if (journal.state !== 'applying' && completeState.complete && input.rollbackAfterQuit !== true) {
      if (journal.direction === 'apply') {
        const committed = withOrdinaryProofBinding({ ...journal, state: 'committed', committedAt: nowStamp(now), verification: completeState.targetInventory })
        const binding = verifiedReceiptBinding(committed)
        if (binding !== undefined) committed.receiptBinding = binding
        await writeRecord(profileDir, 'committed', committed)
        await deleteJournal(profileDir)
        await clearCommittedBackups(journal.id)
        return { ok: true, status: 'committed', verification: completeState.targetInventory }
      }
      // A pending undo must re-prove its target image (including clean-slot
      // absence) before committing, exactly like the in-lock route.
      const undoCommit = await commitVerifiedJournal(journal, completeState.targetInventory, inventory)
      if (undoCommit.ok === false) return undoCommit
      return undoCommit
    }
    if (journal.mode === 'offline' && host !== undefined) {
      return {
        ok: false, status: 'needs-attention', code: 'target-busy',
        message: 'this offline transaction needs the Desktop quit before it can roll back; the durable journal was kept',
        verification: { ...targetInventory, previousUsable: false },
        transaction: { state: journal.state },
      }
    }
    if (journal.mode === 'live' && host !== undefined) {
      if (journal.direction === 'undo') {
        const restored = await recoverInterruptedUndo(journal)
        return {
          ok: restored.ok, status: restored.status, ...(restored.code === undefined ? {} : { code: restored.code }),
          verification: restored.verification ?? { ...targetInventory, previousUsable: restored.previousUsable === true },
          rollback: restored,
        }
      }
      const rolled = await liveRollback({ journal, plan: { changes: journal.requestSummary?.rows ?? [] }, beforeInventory: inventory, evidence: { mode: 'live' }, reason: 'recovery-mismatch' })
      if (rolled.code === 'control-file-independent-edit') {
        return {
          ok: false, status: 'needs-attention', code: 'control-file-independent-edit', message: rolled.message,
          verification: { ...targetInventory, previousUsable: false }, rollback: rolled, transaction: journalIdentity(journal),
        }
      }
      return { ok: rolled.ok, status: 'rolled-back', verification: { ...targetInventory, previousUsable: rolled.previousUsable }, rollback: rolled }
    }
    const rolled = await rollbackTo({
      journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, requireLoadedOrigin,
      fingerprintPackage,
      reason: 'recovery-mismatch',
    })
    const incompleteTransaction = journal.state === 'applying'
    return {
      ok: rolled.previousUsable === true && (incompleteTransaction || input.rollbackAfterQuit === true),
      status: rolled.ok === false ? 'rollback-failed' : 'rolled-back',
      ...(rolled.code === undefined ? {} : { code: rolled.code }),
      verification: incompleteTransaction
        ? { ...(rolled.verification ?? {}), targetVerification: targetInventory, previousUsable: rolled.previousUsable }
        : { ...targetInventory, previousUsable: rolled.previousUsable },
      rollback: rolled,
    }
  }

  async function undo(input = {}) {
    return await exclusive('blocked', () => undoUnlocked(input))
  }

  async function undoUnlocked(input) {
    const pending = await pendingJournalRefusal()
    if (pending !== undefined) return { ok: false, status: 'blocked', code: pending.code, message: pending.message, targetUntouched: true }
    const record = await readRecord(profileDir, 'committed')
    if (record === null) return { ok: false, status: 'blocked', code: 'nothing-to-undo', message: 'no committed transaction is available to undo' }
    const mismatch = expectedTransactionRefusal(record, input?.expectedTransaction)
    if (mismatch !== undefined) return { ok: false, status: 'blocked', code: mismatch.code, message: mismatch.message, targetUntouched: true }
    if (record.mode === 'live' && host === undefined) {
      return { ok: false, status: 'blocked', code: 'host-mode-mismatch', message: 'the committed live transaction requires the running Host', targetUntouched: true }
    }
    const blocked = await affectedStateChanged(record)
    if (blocked !== undefined) return { ok: false, status: 'blocked', code: 'newer-local-edits', message: blocked }
    if (host !== undefined) return await liveUndo(record)
    const transactionId = newId()
    return await withProfileLock(profileDir, { isProcessAlive, waitMs: lockWaitMs }, async () => {
      const idle = await inspectTarget(profileDir, { isProcessAlive, isProcessGroupAlive, scanProcesses, hostPaths: [profileDir, roots['dsh-home']] })
      if (idle.ok === false) return { ok: false, status: 'blocked', code: idle.code, message: idle.message, targetUntouched: true }
      const recheck = await affectedStateChanged(record)
      if (recheck !== undefined) return { ok: false, status: 'blocked', code: 'newer-local-edits', message: recheck, targetUntouched: true }
      try {
        await precheckPortableRestoration(hydrateFileEffects(record.effects.files ?? []))
      } catch (error) {
        return { ok: false, status: 'blocked', code: 'newer-local-edits', message: String(error.message ?? error), targetUntouched: true }
      }
      const current = await readStateFiles(profileDir)
      const inventory = await inventoryNow()
      for (const effect of record.effects.dependencies ?? []) {
        const slot = effect.slot ?? effect.name
        const afterExpected = effect.afterVersion === undefined ? undefined
          : { version: effect.afterVersion, fingerprint: effect.afterFingerprint, source: effect.afterSource }
        const actual = await diskSlotIdentity(slot, inventory)
        const matchesAfter = afterExpected === undefined
          ? actual === undefined
          : actual !== undefined && identityMatches(actual, afterExpected)
        if (!matchesAfter) {
          return { ok: false, status: 'blocked', code: 'package-third-state', message: `${slot} changed after the transaction and cannot be undone`, targetUntouched: true }
        }
      }
      if (record.after.inventory.dshVersion !== null && inventory.dshVersion !== record.after.inventory.dshVersion) {
        return { ok: false, status: 'blocked', code: 'version-mismatch', message: `the target runs ${String(inventory.dshVersion)}` }
      }
      const manifestUndo = undoManifestText(current.files['package.json'] ?? '', record.effects)
      if (manifestUndo.ok === false) return { ok: false, status: 'blocked', code: manifestUndo.code, message: manifestUndo.message }
      let patchText = current.files['cordis.patch.yml'] ?? '[]\n'
      for (const row of [...record.effects.rows].reverse()) {
        if (row.leaves !== undefined && row.created !== true) {
          const currentConfig = readRowConfigValues(patchText, { id: row.rowId }) ?? {}
          if (!rowLeafMatches(row, currentConfig, 'after')) {
            return { ok: false, status: 'blocked', code: 'newer-local-edits', message: `row ${row.rowId} was edited locally after the transaction` }
          }
          for (const leaf of row.leaves) {
            if (leaf.before.present === true) {
              const config = {}
              setAtPath(config, leaf.segments, leaf.before.value)
              const applied = applyConfigRow(patchText, { id: row.rowId }, config, { patch: 'update' })
              if (applied.ok === false) return { ok: false, status: 'blocked', code: applied.code, message: applied.message }
              patchText = applied.text
            } else {
              const unset = unsetConfigField(patchText, { id: row.rowId }, leaf.segments)
              if (unset.ok === false) return { ok: false, status: 'blocked', code: unset.code, message: unset.message }
              patchText = unset.text
            }
          }
          if (row.afterDisabled !== undefined && row.beforeDisabled !== row.afterDisabled) {
            const applied = applyConfigRow(patchText, { id: row.rowId }, {}, { disabled: row.beforeDisabled, patch: 'update' })
            if (applied.ok === false) return { ok: false, status: 'blocked', code: applied.code, message: applied.message }
            patchText = applied.text
          }
          continue
        }
        const restored = restoreConfigRow(patchText, row)
        if (restored.ok === false) return { ok: false, status: 'blocked', code: restored.code, message: restored.message }
        patchText = restored.text
      }
      const workspaceText = current.files['pnpm-workspace.yaml'] ?? ''
      const workspace = record.effects.builds?.length > 0
        ? restoreBuildApprovalLines(workspaceText, record.effects.buildPolicyBefore ?? '', record.effects.builds)
        : { ok: true, text: workspaceText }
      if (workspace.ok === false) return { ok: false, status: 'blocked', code: 'build-approval-mismatch', message: workspace.message }
      const targetFiles = {
        'package.json': manifestUndo.text,
        'pnpm-lock.yaml': current.files['pnpm-lock.yaml'],
        'pnpm-workspace.yaml': workspace.text,
        'cordis.patch.yml': patchText,
      }
      if (record.before.files?.['cordis.patch.yml'] === undefined
        && (patchText.trim() === '' || patchText.trim() === '[]')) {
        delete targetFiles['cordis.patch.yml']
      }
      const lockfileChanged = record.effects.dependencies.length > 0
      const manifestWasUnchanged = current.files['package.json'] === record.after.files['package.json']
      if (lockfileChanged && manifestWasUnchanged) targetFiles['pnpm-lock.yaml'] = record.before.files['pnpm-lock.yaml']
      const targetDigest = filesDigest(targetFiles)
      const undoModes = {}
      for (const name of PROFILE_FILES) {
        const currentMode = current.modes[name]
        const afterMode = record.after.modes?.[name]
        undoModes[name] = currentMode !== undefined && afterMode !== undefined && currentMode !== afterMode
          ? currentMode
          : record.before.modes?.[name] ?? 0o600
      }
      const journal = {
        schema: TRANSACTION_SCHEMA,
        id: transactionId, direction: 'undo', state: 'applying', createdAt: nowStamp(now),
        planRevision: record.planRevision, dshVersion: record.dshVersion, mode: 'offline',
        bootId,
        release: record.release,
        before: { files: current.files, digest: current.digest, modes: current.modes, inventory: proofFromInventory(inventory, new Set(record.effects.managedBundles)) },
        after: { files: targetFiles, digest: targetDigest, modes: undoModes, inventory: record.before.inventory },
        effects: { ...record.effects, undoTarget: { before: record.before, after: record.after } },
        requestSummary: { undoOf: record.id },
      }
      try {
        await beginJournal(profileDir, withOrdinaryPlanBinding(journal))
      } catch (error) {
        if (error.code === 'EEXIST') return { ok: false, status: 'blocked', code: 'transaction-pending', message: 'another transaction journal exists' }
        throw error
      }
      try {
        await writeProfileFiles(profileDir, targetFiles, undoModes)
        await restorePortableWrites(hydrateFileEffects(record.effects.files ?? []))
        if ((record.effects.files ?? []).length > 0
          && !(await portableWritesRestored(hydrateFileEffects(record.effects.files ?? [])) )) {
          throw new Error('portable files did not verify as restored')
        }
      } catch (error) {
        await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, requireLoadedOrigin, fingerprintPackage, reason: 'undo-write-failed' })
        return { ok: false, status: 'blocked', code: 'undo-write-failed', message: String(error.message ?? error) }
      }
      const install = await runProfilePnpm({
        runner, pnpmPath: release.pnpmPath, profileDir, frozen: manifestWasUnchanged, timeoutMs,
      })
      if (install.exitCode !== 0) {
        const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, requireLoadedOrigin, fingerprintPackage, reason: 'undo-install-failed' })
        return { ok: false, status: 'blocked', code: 'undo-install-failed', rollback: rolled }
      }
      let undoInventory = await inventoryNow()
      for (const effect of record.effects.dependencies ?? []) {
        if (effect.byteBackup === undefined || effect.beforeFingerprint === undefined) continue
        const slot = effect.slot ?? effect.name
        const plugin = (undoInventory.plugins ?? []).find((candidate) => (candidate.slot ?? candidate.name) === slot)
        if (plugin?.contentFingerprint !== effect.beforeFingerprint) await restoreLiveSlotBytes(profileDir, effect.byteBackup, slot)
      }
      undoInventory = await inventoryNow()
      if (typeof options.verifyNow === 'function') {
        const inventoryNowValue = await options.verifyNow()
        const verification = verifyProof(typedUndoProof(record, record.before.inventory, 'before'), inventoryNowValue)
        if (verification.ok === false) {
          const rolled = await rollbackTo({ journal, profileDir, runner, pnpmPath: release.pnpmPath, timeoutMs, readInventory: inventoryNow, requireLoadedOrigin, fingerprintPackage, reason: 'undo-verify-failed' })
          return { ok: false, status: 'blocked', code: 'undo-verify-failed', verification, rollback: rolled }
        }
        await writeRecord(profileDir, 'undo', { ...journal, state: 'committed', committedAt: nowStamp(now), verification })
        await deleteJournal(profileDir)
        await removeRecord(profileDir, 'committed')
        return { ok: true, status: 'undo-committed', transactionId, undoOf: record.id, verification }
      }
      await writeJournal(profileDir, withOrdinaryPlanBinding({ ...journal, state: 'restart-pending', pendingAt: nowStamp(now), reason: 'packaged-no-restart' }))
      return { ok: true, status: 'undo-pending', transactionId, undoOf: record.id, application: { application: 'restart-required', restartReason: 'packaged-no-restart' } }
    })
  }

  async function liveUndo(record) {
    const transactionId = newId()
    if (typeof currentBootId() !== 'string' || currentBootId().length === 0) {
      return { ok: false, status: 'blocked', code: 'boot-proof-unavailable', message: 'undo needs the current Host boot identity' }
    }
    let undoInventory
    try { undoInventory = await host.inventory() } catch (error) {
      return { ok: false, status: 'blocked', code: 'inventory-unavailable', message: String(error.message ?? error) }
    }
    if (undoInventory.dshVersion !== record.release.version) {
      return {
        ok: false, status: 'blocked', code: 'version-mismatch',
        message: `undo requires pinned DSH ${record.release.version}; the target reports ${String(undoInventory.dshVersion)}`,
      }
    }
    const { journal } = await readJournal(profileDir)
    if (journal !== null) return { ok: false, status: 'blocked', code: 'transaction-pending', message: 'recover the pending transaction before undo' }
    if (record.effects.profilePatch?.afterPackageInstall === true) {
      for (const effect of record.effects.dependencies) {
        const slot = effect.slot ?? effect.name
        const expectedIdentity = effect.afterVersion === undefined ? undefined
          : { version: effect.afterVersion, fingerprint: effect.afterFingerprint, source: effect.afterSource }
        if (!identityMatches(await diskSlotIdentity(slot, undoInventory), expectedIdentity)) {
          return { ok: false, status: 'blocked', code: 'package-third-state', message: `${slot} changed after the transaction`, targetUntouched: true }
        }
      }
    }
    const undoEffects = cloneJson(record.effects)
    if (undoEffects.profilePatch !== undefined) undoEffects.undoTarget = { before: record.before, after: record.after }
    if (undoEffects.order !== null && undoEffects.order !== undefined) {
      undoEffects.order = {
        before: undoEffects.order.after, after: undoEffects.order.before,
        managedSlots: undoEffects.order.managedSlots ?? [],
        performedToggles: [],
      }
    }
    const undoJournal = {
      schema: TRANSACTION_SCHEMA, id: transactionId, direction: 'undo', state: 'applying',
      createdAt: nowStamp(now), mode: 'live', planRevision: record.planRevision, dshVersion: record.dshVersion,
      release: record.release, bootId: currentBootId(),
      before: { files: null, digest: null, inventory: record.after.inventory },
      after: { files: null, digest: null, inventory: typedUndoProof(record, record.before.inventory, 'before') },
      effects: undoEffects, requestSummary: { undoOf: record.id },
    }
    try { await beginJournal(profileDir, undoJournal) } catch (error) {
      if (error.code === 'EEXIST') return { ok: false, status: 'blocked', code: 'transaction-pending', message: 'another transaction journal exists' }
      throw error
    }
    try {
      const patch = undoEffects.profilePatch
      let restartReason = patch?.afterPackageInstall === true ? await replaceProfileImage(patch, 'after', 'before') : undefined
      for (const effect of [...record.effects.dependencies].reverse()) {
        const slot = effect.slot ?? effect.name
        let undoInventory
        try { undoInventory = await host.inventory() } catch { undoInventory = undefined }
        const currentPlugin = (undoInventory?.plugins ?? []).find((plugin) => (plugin.slot ?? plugin.name) === slot)
        const currentIdentity = await diskSlotIdentity(slot, undoInventory)
        if (effect.afterVersion === undefined) {
          if (currentIdentity !== undefined) {
            if (patch?.afterPackageInstall === true) return await holdInverse(undoJournal, `${slot} changed during undo`)
            return { ok: false, status: 'blocked', code: 'package-third-state', message: `${slot} is present although the committed transaction removed it` }
          }
        } else if (!identityMatches(currentIdentity, { version: effect.afterVersion, fingerprint: effect.afterFingerprint, source: effect.afterSource })) {
          if (patch?.afterPackageInstall === true) return await holdInverse(undoJournal, `${slot} changed during undo`)
          return { ok: false, status: 'blocked', code: 'package-third-state', message: `${slot} changed after the transaction; its exact bytes cannot be proven` }
        }
        const mirror = undoEffects.dependencies.find((candidate) => (candidate.slot ?? candidate.name) === slot)
        if (mirror !== undefined) { mirror.undoState = 'removing'; await writeJournal(profileDir, { ...undoJournal, state: 'applying' }) }
        const present = currentIdentity !== undefined
        if (present) {
          const removal = await host.pluginManager.removeBundle(slot)
          if (removal?.application === 'failed' || removal?.application === 'cancelled') {
            let still = true
            try {
              const inventory = await host.inventory()
              still = (inventory.plugins ?? []).some((plugin) => (plugin.slot ?? plugin.name) === slot && plugin.version !== null)
            } catch { still = true }
            if (still) return await rollbackLiveUndo(record, `undo could not remove ${slot}`, undoEffects)
          }
        }
        const undoMirror = undoEffects.dependencies.find((candidate) => (candidate.slot ?? candidate.name) === slot)
        if (undoMirror !== undefined) { undoMirror.undoState = 'restoring'; await writeJournal(profileDir, { ...undoJournal, state: 'applying' }) }
        if (effect.beforeSpec !== undefined) {
          let restored = true
          try {
            const result = await host.pluginManager.installBundle(effect.beforeSpec, {
              saveExact: true, expected: { name: slot, version: effect.beforeVersion },
            })
            if (result?.application === 'failed' || result?.application === 'cancelled') restored = false
          } catch { restored = false }
          const inventory = await host.inventory()
          let entry = (inventory.plugins ?? []).find((plugin) => (plugin.slot ?? plugin.name) === slot)
          const fingerprintOk = effect.beforeFingerprint === undefined || entry?.contentFingerprint === effect.beforeFingerprint
          if (!restored || entry === undefined || entry.version !== effect.beforeVersion || !fingerprintOk) {
            if (effect.byteBackup === undefined) return await rollbackLiveUndo(record, `undo could not restore ${slot}`, undoEffects)
            await restoreLiveSlotBytes(profileDir, effect.byteBackup, slot)
            const afterBytes = await host.inventory()
            entry = (afterBytes.plugins ?? []).find((plugin) => (plugin.slot ?? plugin.name) === slot)
          }
          if (entry === undefined || entry.version !== effect.beforeVersion
            || (effect.beforeFingerprint !== undefined && entry.contentFingerprint !== effect.beforeFingerprint)) {
            return await rollbackLiveUndo(record, `undo did not restore the exact prior bytes of ${slot}`, undoEffects)
          }
        }
        if (undoMirror !== undefined) { undoMirror.undoState = 'restored'; await writeJournal(profileDir, { ...undoJournal, state: 'applying' }) }
      }
      for (const row of [...record.effects.rows].reverse()) {
        if (row.liveBeforeConfig === undefined) continue
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === row.rowId)
        if (entry === undefined) continue
        await host.configEditor.edit(entry, (current) => transformRowLeaves(current, row.leaves ?? [], { from: 'after', to: 'before' }))      }
      if (testHooks.interruptUndoAfter === 'rows') {
        return { ok: false, status: 'failed', code: 'interrupted', transactionId, evidence: { mode: 'live' } }
      }
      for (const effect of [...(record.effects.enablement ?? [])].reverse()) {
        const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.entryId === effect.entryId)
        if (plugin !== undefined) {
          const result = await host.pluginManager.setPluginEnabled(effect.entryId, effect.before)
          if (result?.application === 'failed' || result?.application === 'cancelled') return await rollbackLiveUndo(record, 'undo could not restore row enablement', undoEffects)
        }
      }
      if (undoEffects.order !== null && undoEffects.order !== undefined) {
        const managedSlots = undoEffects.order.managedSlots ?? []
        const desired = (record.effects.order?.before ?? []).filter((name) => managedSlots.includes(name))
        const restored = await tryLiveBundleOrder({
          expectedOrder: desired,
          managedSlots,
          onBeforeToggle: async (toggle) => {
            undoEffects.order.performedToggles.push({ ...toggle, inflight: true })
            await writeJournal(profileDir, { ...undoJournal, state: 'applying' })
          },
          onToggle: async (toggle) => {
            const recorded = [...undoEffects.order.performedToggles].reverse()
              .find((entry) => entry.name === toggle.name && entry.after === toggle.after && entry.inflight === true)
            if (recorded !== undefined) recorded.inflight = false
            await writeJournal(profileDir, { ...undoJournal, state: 'applying' })
          },
        })
        if (restored.ok !== true) return await rollbackLiveUndo(record, 'undo could not restore bundle order', undoEffects)
      }
      if (patch?.afterPackageInstall !== true) restartReason = await replaceProfileImage(patch, 'after', 'before')
      await restorePortableWrites(hydrateFileEffects(record.effects.files ?? []))
      if ((record.effects.files ?? []).length > 0
        && !(await portableWritesRestored(hydrateFileEffects(record.effects.files ?? []))) ) {
        return await rollbackLiveUndo(record, 'portable files did not verify as restored', undoEffects)
      }
      if (restartReason !== undefined) {
        const after = await readStateFiles(profileDir)
        await writeJournal(profileDir, { ...undoJournal, after: { ...after, inventory: undoJournal.after.inventory },
          state: 'restart-pending', pendingAt: nowStamp(now), reason: restartReason })
        return { ok: true, status: 'undo-pending', transactionId, undoOf: record.id,
          application: { application: 'restart-required', restartReason } }
      }
      const inventory = await host.inventory()
      const verification = verifyProof(typedUndoProof(record, record.before.inventory, 'before'), inventory, 'loaded')
      if (verification.ok === false) return await rollbackLiveUndo(record, 'undo verification failed', undoEffects)
      const approvalKeys = record.effects.approvalKeys ?? []
      if (approvalKeys.length > 0) {
        const workspacePath = join(profileDir, 'pnpm-workspace.yaml')
        const restoredApprovals = await withProfileLock(profileDir, { isProcessAlive, waitMs: lockWaitMs }, async () => {
          const current = await optionalText(workspacePath) ?? ''
          const result = restoreBuildApprovalLines(current, record.effects.buildPolicyBefore ?? '', approvalKeys)
          if (result.ok === false) return result
          if (result.text !== current) await writeFileAtomic(workspacePath, result.text, { mode: record.before.modes?.['pnpm-workspace.yaml'] ?? 0o600 })
          return result
        })
        if (restoredApprovals.ok === false) return await rollbackLiveUndo(record, restoredApprovals.message, undoEffects)
      }
      await writeRecord(profileDir, 'undo', { ...undoJournal, state: 'committed', committedAt: nowStamp(now), verification })
      await deleteJournal(profileDir)
      await clearTransactionBackups(profileDir, record.id)
      await removeRecord(profileDir, 'committed')
      return { ok: true, status: 'undo-committed', transactionId, undoOf: record.id, verification }
    } catch (error) {
      return await rollbackLiveUndo(record, String(error.message ?? error), undoEffects)
    }
  }

  async function rollbackLiveUndo(record, reason, undoEffects = undefined) {
    try {
      const patch = record.effects.profilePatch
      if (patch?.afterPackageInstall !== true) await replaceProfileImage(patch, 'before', 'after')
      for (const effect of [...record.effects.dependencies].reverse()) {
        const slot = effect.slot ?? effect.name
        let rollbackInventory
        try { rollbackInventory = await host.inventory() } catch { rollbackInventory = undefined }
        const currentIdentity = await diskSlotIdentity(slot, rollbackInventory)
        const afterIdentity = effect.afterVersion === undefined ? undefined
          : { version: effect.afterVersion, fingerprint: effect.afterFingerprint, source: effect.afterSource }
        const beforeIdentity = effect.beforeVersion === undefined ? undefined
          : { version: effect.beforeVersion, fingerprint: effect.beforeFingerprint, source: effect.beforeSource }
        if (currentIdentity !== undefined
          && !identityMatches(currentIdentity, afterIdentity) && !identityMatches(currentIdentity, beforeIdentity)) {
          throw new Error(`${slot} is a newer third state before undo rollback`)
        }
        await host.pluginManager.removeBundle(slot).catch(() => undefined)
        if (effect.afterSpec !== undefined) {
          const restored = await host.pluginManager.installBundle(effect.afterSpec, {
            saveExact: true, expected: { name: slot, version: effect.afterVersion },
          })
          if (restored?.application === 'failed' || restored?.application === 'cancelled') throw new Error(`could not restore ${slot}`)
        }
      }
      if (patch?.afterPackageInstall === true) await replaceProfileImage(patch, 'before', 'after')
      for (const row of [...record.effects.rows].reverse()) {
        if (row.liveAfterConfig === undefined) continue
        const entry = host.configEditor.entries().find((candidate) => candidate.options?.id === row.rowId)
        if (entry === undefined) continue
        await host.configEditor.edit(entry, (current) => transformRowLeaves(current, row.leaves ?? [], { from: 'after', to: 'after', allowOpposite: true }))      }
      for (const effect of [...(record.effects.enablement ?? [])].reverse()) {
        const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.entryId === effect.entryId)
        if (plugin !== undefined) await host.pluginManager.setPluginEnabled(effect.entryId, effect.after)
      }
      if (record.effects.order !== null && record.effects.order !== undefined) {
        const orderEffect = undoEffects?.order ?? record.effects.order
        const restored = await inverseOrderToggles(orderEffect)
        if (restored.ok !== true) throw new Error('the order toggles could not be inverted')
      }
      await restorePortableWritesAfter(hydrateFileEffects(record.effects.files ?? []))
      const inventory = await host.inventory()
      const verification = verifyProof(typedUndoProof(record, record.after.inventory, 'after'), inventory, 'loaded')
      if (verification.ok === false) throw new Error('the committed state did not verify after the undo rollback')
      await deleteJournal(profileDir)
      return { ok: false, status: 'blocked', code: 'undo-failed', message: reason, rollback: { ok: true, status: 'rolled-back', previousUsable: true, verification } }
    } catch (error) {
      await writeJournal(profileDir, { ...(await readJournal(profileDir)).journal, state: 'rollback-failed', rollbackError: String(error.message ?? error) }).catch(() => undefined)
      return { ok: false, status: 'blocked', code: 'undo-rollback-failed', message: `${reason}; ${String(error.message ?? error)}` }
    }
  }

  async function affectedStateChanged(record) {
    if (record.mode === 'live') {
      if (record.effects.profilePatch !== undefined && !(await profileImageIs(record.effects.profilePatch.after))) {
        return 'the Profile patch or its higher-priority overlay changed after the transaction'
      }
      const inventory = await host.inventory()
      for (const effect of record.effects.dependencies ?? []) {
        const plugin = (inventory.plugins ?? []).find((candidate) => (candidate.slot ?? candidate.name) === effect.slot)
        if (effect.afterVersion === undefined) {
          if (plugin !== undefined) return `${effect.slot} was installed after the transaction`
        } else if (plugin === undefined || plugin.version !== effect.afterVersion) {
          return `${effect.slot} changed after the transaction`
        }
      }
      const entries = host.configEditor.entries()
      const currentConfig = (id) => cloneJson(entries.find((entry) => entry.options?.id === id)?.options?.config ?? {})
      for (const row of record.effects.rows ?? []) {
        const current = currentConfig(row.rowId)
        if (!rowLeafMatches(row, current, 'after')) return `row ${row.rowId} was edited locally after the transaction`
      }
      for (const effect of record.effects.enablement ?? []) {
        const plugin = (await host.pluginManager.listPlugins()).find((candidate) => candidate.entryId === effect.entryId)
        if (plugin !== undefined && plugin.enabled !== effect.after) return `row ${effect.patchId} enablement changed after the transaction`
      }
      if (record.effects.order !== null && record.effects.order !== undefined) {
        const after = record.effects.order.after
        const expected = after ?? record.after.inventory?.bundleOrder ?? []
        const actual = after === null
          ? [...(inventory.bundleOrder ?? [])]
          : (inventory.bundleOrder ?? []).filter((name) => after.includes(name))
        if (JSON.stringify(actual) !== JSON.stringify(expected)) return 'the managed bundle order changed after the transaction'
      }
      for (const effect of record.effects.files ?? []) {
        if (!(await portableWriteUnchanged(hydrateFileEffects([effect])[0]))) return `${effect.rel} changed after the transaction`
      }
      return undefined
    }
    const manifestText = await optionalText(join(profileDir, 'package.json'))
    if (manifestText === undefined) return 'the profile manifest disappeared'
    let manifest
    try { manifest = parseManifest(manifestText) } catch { return 'the profile manifest is unreadable' }
    if (manifest.ok === false) return manifest.message
    for (const effect of record.effects.dependencies) {
      const slot = effect.slot ?? effect.name
      const current = manifest.manifest.dependencies[slot]
      const expected = effect.after
      if ((current ?? undefined) !== (expected ?? undefined)) return `${slot} changed after the transaction`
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
      const read = readRowText(patchText, { id: row.rowId })
      if (row.created) {
        if (read.ok === false || read.text !== row.afterRow) return `row ${row.rowId} changed after the transaction`
        continue
      }
      if (row.leaves !== undefined) {
        const config = readRowConfigValues(patchText, { id: row.rowId }) ?? {}
        if (!rowLeafMatches(row, config, 'after')) return `row ${row.rowId} leaves were edited locally after the transaction`
        if (row.afterDisabled !== undefined && rowDisabledState(patchText, row.rowId) !== row.afterDisabled) {
          return `row ${row.rowId} enablement changed after the transaction`
        }
        continue
      }
      if (read.ok === false || read.text !== row.afterRow) return `row ${row.rowId} changed after the transaction`
    }
    const workspaceText = await optionalText(join(profileDir, 'pnpm-workspace.yaml')) ?? ''
    const policy = parseAllowBuildsPolicy(workspaceText)
    for (const key of record.effects.builds ?? []) {
      const entry = policy.entries.find((candidate) => candidate.key === key)
      if (entry === undefined || entry.value !== 'true') return `build approval ${key} changed after the transaction`
    }
    for (const effect of record.effects.files ?? []) {
      if (!(await portableWriteUnchanged(hydrateFileEffects([effect])[0]))) return `${effect.rel} changed after the transaction`
    }
    return undefined
  }

  async function tryLiveBundleOrder({ expectedOrder, managedSlots, onToggle, onBeforeToggle }) {
    if (expectedOrder === null || expectedOrder === undefined) return { ok: false }
    const managed = new Set((managedSlots ?? expectedOrder).filter((name) => typeof name === 'string'))
    try {
      const current = (await host.inventory()).bundleOrder ?? []
      const currentManaged = current.filter((name) => managed.has(name))
      if (JSON.stringify(currentManaged) === JSON.stringify(expectedOrder)) return { ok: true, already: true, performed: [] }
      if (typeof host?.pluginManager?.setBundleEnabled !== 'function') return { ok: false }
      const performed = []
      // rc.5's selectBundle only appends, so a managed reorder is expressible by
      // deselecting the managed layers, then selecting them in the planned order.
      // Only the journaled managed set is ever toggled.
      for (const name of currentManaged) {
        if (!managed.has(name)) continue
        await onBeforeToggle?.({ name, before: true, after: false })
        const result = await host.pluginManager.setBundleEnabled(name, false)
        if (result?.application === 'failed' || result?.application === 'cancelled') return { ok: false, code: 'bundle-order-refused' }
        if (result?.application === 'restart-required') return { ok: false, code: 'bundle-order-requires-restart' }
        const toggle = { name, before: true, after: false }
        performed.push(toggle)
        await onToggle?.(toggle)
      }
      for (const name of expectedOrder) {
        if (name === undefined || !managed.has(name)) continue
        const before = current.includes(name)
        await onBeforeToggle?.({ name, before, after: true })
        const result = await host.pluginManager.setBundleEnabled(name, true)
        if (result?.application === 'failed' || result?.application === 'cancelled') return { ok: false, code: 'bundle-order-refused' }
        if (result?.application === 'restart-required') return { ok: false, code: 'bundle-order-requires-restart' }
        const toggle = { name, before, after: true }
        performed.push(toggle)
        await onToggle?.(toggle)
      }
      return { ok: true, performed }
    } catch (error) {
      return { ok: false, code: 'bundle-order-refused', message: String(error.message ?? error) }
    }
  }

  async function inverseOrderToggles(orderEffect) {
    if (orderEffect === null || orderEffect === undefined) return { ok: true }
    if (typeof host?.pluginManager?.setBundleEnabled !== 'function') {
      return (orderEffect.performedToggles ?? []).length === 0 ? { ok: true } : { ok: false, code: 'bundle-order-refused' }
    }
    const managedSlots = orderEffect.managedSlots ?? []
    const performed = orderEffect.performedToggles ?? []
    for (const toggle of [...performed].reverse()) {
      const result = await host.pluginManager.setBundleEnabled(toggle.name, toggle.before)
      if (result?.application === 'failed' || result?.application === 'cancelled' || result?.application === 'restart-required') {
        // Continue; the full recomposition below is the authoritative inverse.
        break
      }
    }
    if (managedSlots.length === 0) return { ok: true }
    const managedBefore = (orderEffect.before ?? []).filter((name) => managedSlots.includes(name))
    const recompose = await tryLiveBundleOrder({ expectedOrder: managedBefore, managedSlots })
    if (recompose.ok !== true) return { ok: false, code: 'bundle-order-refused' }
    const inventory = await host.inventory()
    const actual = (inventory.bundleOrder ?? []).filter((name) => managedSlots.includes(name))
    if (JSON.stringify(actual) !== JSON.stringify(managedBefore)) return { ok: false, code: 'bundle-order-mismatch' }
    return { ok: true }
  }

  async function status() {
    const { journal, invalid } = await readJournal(profileDir)
    const committed = await readRecord(profileDir, 'committed')
    const mixedCommitted = isPlainObject(committed)
      && ordinaryMarked(committed)
      && (committed.reason === 'row-not-yet-addressable'
        || committed.receiptBinding !== undefined || committed.receiptApproval !== undefined
        || committed.receiptReplay !== undefined || committed.effects?.deferredPlan !== undefined)
    const receipt = mixedCommitted ? undefined : committedReceipt(committed)
    const undoRecord = await readRecord(profileDir, 'undo')
    const ordinaryProof = mixedCommitted
      ? { verificationState: 'unverified' }
      : (receipt === undefined ? await ordinaryCommittedProof(profileDir, committed) : undefined)
    return {
      transaction: journal === null
        ? null
        : { ...journalIdentity(journal), state: invalid ? 'invalid-journal' : journal.state, reason: journal.reason ?? null },
      invalidJournal: invalid,
      undoAvailable: committed !== null,
      lastCommitted: committed === null ? null : {
        state: committed.state,
        transactionId: committed.id,
        committedAt: committed.committedAt ?? null,
        ...(receipt === undefined
          ? (ordinaryProof === undefined ? {} : { proof: ordinaryProof })
          : { receipt }),
      },
      lastUndo: undoRecord === null ? null : {
        state: undoRecord.state, transactionId: undoRecord.id,
        ...(typeof undoRecord.requestSummary?.undoOf === 'string' && undoRecord.verification?.ok === true
          ? { undoOf: undoRecord.requestSummary.undoOf } : {}),
      },
      transactionDirectory: transactionDirectory(profileDir),
    }
  }

  return { preflight, apply, recover, undo, status, localDigest, beginSyncAttempt, retireSyncAttempt, acknowledgeSyncAttempt }
}

function restoreSpecOfInventoryRecord(plugin, target) {
  const slot = plugin.slot ?? plugin.name
  const source = plugin.source
  if (source?.kind === 'registry' && plugin.version !== null && plugin.version !== undefined) {
    const alias = source.alias ?? (slot === plugin.name ? undefined : slot)
    return {
      installSpec: alias === undefined ? `${plugin.name}@${plugin.version}` : `${slot}@npm:${plugin.name}@${plugin.version}`,
      recorded: alias === undefined ? plugin.version : `npm:${plugin.name}@${plugin.version}`,
    }
  }
  if (source?.kind === 'git' && typeof source.url === 'string' && typeof source.commit === 'string') {
    const sub = source.subdirectory === undefined ? '' : `&path:${source.subdirectory}`
    const pinned = `git+${source.url}#${source.commit}${sub}`
    return { installSpec: slot === plugin.name ? pinned : `${slot}@${pinned}`, recorded: pinned }
  }
  if (source?.kind === 'tarball' && typeof source.url === 'string') {
    return { installSpec: slot === plugin.name ? source.url : `${slot}@${source.url}`, recorded: source.url }
  }
  if (source?.kind === 'local') {
    const mapping = target?.localMappings?.find((entry) => (entry.slot ?? entry.name) === slot)
    return mapping === undefined ? undefined : { installSpec: mapping.spec, recorded: mapping.spec }
  }
  return undefined
}

function defaultIsProcessGroupAlive(pid) {
  try { process.kill(-pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
}

async function defaultScanProcesses() {
  try {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const result = await promisify(execFile)('/bin/ps', ['-axww', '-o', 'pid=,command='], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })
    return result.stdout.split('\n').flatMap((line) => {
      const match = /^\s*([0-9]+)\s+(.*)$/.exec(line)
      return match === null ? [] : [{ pid: Number(match[1]), command: match[2] }]
    })
  } catch { return [] }
}

function defaultIsProcessAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
