import { randomBytes } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { approveExternalHttp } from './external-dav.mjs'
import { listZipEntries, unsealEnvelope } from './privacy.mjs'
import { logicalPathname } from './external-paths.mjs'
import { vaultPaths } from './vault-remote.mjs'

/** The product's WebDAV base URL: always nested under the owned collection. */
export function productBaseUrl({ origin, namespace, folder = null }) {
  if (typeof folder === 'string') {
    if (folder.length === 0 || folder.length > 64 || /[/?#\\]/u.test(folder) || folder === '.' || folder === '..') return null
  }
  const base = `${origin.replace(/\/+$/u, '')}/${namespace}`
  return folder === null || folder === undefined ? base : `${base}/${folder}`
}

/** The path prefix the product publishes under for one base URL and vault. */
export function publishedPrefix({ baseUrl, vaultId }) {
  return `${logicalPathname(baseUrl)}/dshsync/v1/${vaultId}`
}

/** The canonical approval key M7 computes for one plain-HTTP base URL. */
export function plainHttpEndpointFor(baseUrl) {
  const url = new URL(baseUrl)
  return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`
}

/**
 * Read the published head and sealed revision independently of the product's
 * own bookkeeping, so first-publish evidence comes from the server bytes.
 */
export async function readPublishedRevision({ request, baseUrl, vaultId }) {
  const prefix = logicalPathname(baseUrl)
  const paths = vaultPaths(vaultId, prefix)
  const head = await request({ method: 'GET', path: paths.head })
  if (head.status !== 200 || head.bytes === null) throw new Error('published head is not readable')
  let parsed
  try { parsed = JSON.parse(head.bytes.toString('utf8')) } catch { throw new Error('published head is not valid JSON') }
  if (typeof parsed.revision !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed.revision)) throw new Error('published head has no revision id')
  const revision = await request({ method: 'GET', path: `${paths.revisions}${parsed.revision}.seal` })
  if (revision.status !== 200 || revision.bytes === null) throw new Error('published revision is not readable')
  return { revision: parsed.revision, head: parsed, headBytes: head.bytes, bytes: revision.bytes }
}

/**
 * First-publish evidence: the publisher publishes into the configured folder,
 * the revision is independently read and unsealed, a second device adopts it,
 * and the published revision bytes stay identical afterwards.
 */
export const externalFirstPublishScenario = {
  id: 'F3',
  title: 'First publish lands in the configured folder and a second device adopts it',
  requires: ['status', 'preview', 'apply', 'updateSettings'],
  async run(session) {
    const baseUrl = session.connection.baseUrl
    const folder = session.externalFolder ?? null
    const file = join(session.a.agents, 'AGENTS.md')
    const original = readFileSync(file)
    const marker = `external-first-publish-${randomBytes(8).toString('hex')}`
    writeFileSync(file, Buffer.concat([original, Buffer.from(`\n${marker}\n`)]))
    const publishedBytes = readFileSync(file)
    try {
      await session.rpcA.updateSettings({ mode: 'bidirectional' })
      const preview = await session.rpcA.preview({})
      if (preview?.plan?.revision === undefined) {
        return { status: 'blocked', reason: `publisher preview ${String(preview?.status)} code=${String(preview?.code)}` }
      }
      const applied = await session.rpcA.apply({ revision: preview.plan.revision, seed: true })
      if (applied?.status !== 'applied') {
        return { status: 'blocked', reason: `publisher apply ${String(applied?.status)} code=${String(applied?.code)}` }
      }
      const vaultId = (await session.deviceIdOf(session.rpcA)).vaultId
      const published = await readPublishedRevision({ request: session.request, baseUrl, vaultId })
      const entries = listZipEntries(unsealEnvelope(published.bytes, session.passphrase).plaintext)
      if (!entries.some(entry => entry.bytes.includes(Buffer.from(marker)))) {
        throw new Error('the publisher marker is absent from the independently decrypted archive')
      }
      for (const secret of [session.connection.password, session.passphrase]) {
        if (entries.some(entry => entry.bytes.includes(Buffer.from(secret)))) {
          throw new Error('a credential value is present in the published archive')
        }
      }
      const childPath = logicalPathname(baseUrl)
      const child = await session.request({ method: 'PROPFIND', path: childPath, headers: { depth: '0' } })
      if (child.status !== 207) throw new Error('the named child collection is not present after the first publish')
      const remoteBefore = session.remoteFingerprint(await session.remoteOf(vaultId))
      const previewB = await session.rpcB.preview({})
      if (previewB?.plan?.revision === undefined) {
        return { status: 'blocked', reason: `follower preview ${String(previewB?.status)} code=${String(previewB?.code)}` }
      }
      const pulled = await session.rpcB.apply({ revision: previewB.plan.revision, confirmFirstPull: true })
      if (pulled?.status !== 'applied') {
        return { status: 'blocked', reason: `follower apply ${String(pulled?.status)} code=${String(pulled?.code)}` }
      }
      const followerFile = join(session.b.agents, 'AGENTS.md')
      const followerBytes = readFileSync(followerFile)
      if (!followerBytes.equals(publishedBytes)) throw new Error('the follower file does not carry the published bytes')
      const followerMode = statSync(followerFile).mode & 0o777
      if (followerMode !== 0o644) throw new Error(`the follower instruction mode is ${followerMode.toString(8)}`)
      const after = await readPublishedRevision({ request: session.request, baseUrl, vaultId })
      if (!after.bytes.equals(published.bytes)) throw new Error('the published revision changed while the follower adopted it')
      if (!after.headBytes.equals(published.headBytes)) throw new Error('the published head changed while the follower adopted it')
      if (session.remoteFingerprint(await session.remoteOf(vaultId)) !== remoteBefore) throw new Error('the follower published to the remote')
      return {
        evidence: [
          { source: 'observed', detail: `first publish wrote ${publishedPrefix({ baseUrl, vaultId })} with revision ${published.revision.slice(0, 12)}` },
          { source: 'observed', detail: `the publisher marker is present in the independently decrypted archive (${String(entries.length)} entries); credential values absent` },
          { source: 'observed', detail: `the named child collection answers 207 after the first publish` },
          { source: 'observed', detail: `the follower adopted the exact published bytes with mode 0644 and the published head and revision bytes stayed identical` },
          ...(folder === null ? [] : [{ source: 'observed', detail: `configured folder ${folder} carried the first publish` }]),
        ],
      }
    } finally {
      writeFileSync(file, original)
    }
  },
}

/**
 * Credential rotation inside the owned collection: the alternate binding is a
 * child of the owned collection and is approved on its own owner before use.
 */
export const externalCredentialRotationScenario = {
  id: 'P14',
  title: 'Changing DAV address or user requires a fresh password',
  requires: ['status'],
  async run(session) {
    const baseUrl = session.connection.baseUrl.replace(/\/+$/u, '')
    const child = `${baseUrl}/rotated`
    const childEndpoint = plainHttpEndpointFor(child)
    await session.rpcA.saveConnection(session.connection)
    const same = await session.rpcA.saveConnection({ baseUrl: session.connection.baseUrl, username: session.connection.username })
    if (plainHttpEndpointFor(String(same?.baseUrl ?? '')) !== plainHttpEndpointFor(baseUrl)) {
      throw new Error('same-address save did not echo the connection')
    }
    let refusal = null
    try {
      await session.rpcA.saveConnection({ baseUrl: session.connection.baseUrl, username: `${session.connection.username}-changed` })
    } catch (error) { refusal = error }
    if (refusal === null) throw new Error('changing the username without a password was accepted')
    if (refusal.code !== 'DSHSYNC_CONNECTION_REENTRY_REQUIRED') throw new Error(`unexpected refusal ${String(refusal.code)}`)
    await session.rpcA.forgetConnection()
    // The plain-HTTP policy is checked before the password rule, so the exact
    // child endpoint is approved first; no invented user is ever used against
    // the server, this only stores configuration.
    await approveExternalHttp([session.rpcA], childEndpoint)
    let needsPassword = false
    try {
      await session.rpcA.saveConnection({ baseUrl: child, username: `${session.connection.username}-rotated` })
    } catch (error) {
      needsPassword = error?.code === 'DSHSYNC_PASSWORD_REQUIRED'
      if (!needsPassword) throw error
    }
    if (!needsPassword) throw new Error('a forgotten connection accepted a new binding without a password')
    const rotated = await session.rpcA.saveConnection({ baseUrl: child, username: `${session.connection.username}-rotated`, password: session.connection.password })
    if (plainHttpEndpointFor(String(rotated?.baseUrl ?? '')) !== childEndpoint) throw new Error('the rotated child binding was not stored')
    // Restore the original binding so later cases keep the shared fixture state.
    const restored = await session.rpcA.saveConnection({ ...session.connection })
    if (plainHttpEndpointFor(String(restored?.baseUrl ?? '')) !== plainHttpEndpointFor(baseUrl)) {
      throw new Error('the original binding was not restored')
    }
    return {
      evidence: [
        { source: 'observed', detail: 'same binding saves without a password; a changed username is refused with DSHSYNC_CONNECTION_REENTRY_REQUIRED' },
        { source: 'observed', detail: `the child endpoint ${childEndpoint} was approved on its own owner before the password rule was consulted` },
        { source: 'observed', detail: 'the rotated child binding was stored by configuration only and the original binding was restored afterwards' },
      ],
    }
  },
}

/**
 * Measure a failed installation and the state of the prior usable target
 * after an instance restart. The measurement is evidence for the rollback
 * case; the verdict still depends on the product's own in-product transaction.
 */
export async function measureRollbackOutcome({ installVersion, readInventory, readRuntimeDigest, restart }) {
  const rowOf = entries => (entries ?? []).find(entry => entry?.slot === 'managed' || entry?.name === 'managed')
    ?? (entries ?? [])[0]
  await installVersion('1.0.0')
  const before = { row: rowOf(await readInventory()), runtimeDigest: await readRuntimeDigest() }
  let failedInstall
  try { await installVersion('2.0.0') } catch (error) { failedInstall = { reason: String(error?.message ?? error) } }
  if (failedInstall === undefined) throw new Error('the broken install did not fail')
  await restart()
  const afterRestart = { row: rowOf(await readInventory()), runtimeDigest: await readRuntimeDigest() }
  if (before.row?.version !== afterRestart.row?.version || afterRestart.row?.active !== true) {
    throw new Error('the prior usable version was not restored after the failed install')
  }
  return { before, failedInstall, afterRestart }
}

/**
 * Preparatory rollback measurement for the external scope: run the test-only
 * host fixture transaction, then restart the isolated instance and read the
 * owner inventory again. The result is evidence only; the case stays blocked
 * until the final package exercises its own in-product transaction.
 */
export const externalRollbackMeasurementScenario = {
  id: 'P8',
  title: 'Failed installation rolls back to the prior usable target',
  requires: ['status', 'apply'],
  async run(session) {
    if (typeof session.hostRollbackAction !== 'function') {
      return { status: 'blocked', reason: 'rollback measurement needs the test-only host fixture transaction driver' }
    }
    const action = await session.hostRollbackAction()
    const inventoryAfter = await session.readOwnerInventory(session.a)
    await session.restartInstance(session.a)
    const inventoryAfterRestart = await session.readOwnerInventory(session.a)
    const rowOf = entries => (entries?.entries ?? []).find(entry => String(entry?.moduleName ?? '').includes('m5hostsmoke'))
    const before = rowOf(action.inventory)
    const after = rowOf(inventoryAfter)
    const restarted = rowOf(inventoryAfterRestart)
    if (before?.enabled !== true || after?.enabled !== true || restarted?.enabled !== true) {
      throw new Error('the prior usable fixture row is not active after the rollback and restart')
    }
    return {
      status: 'blocked',
      reason: 'the host fixture transaction and the owner inventory are supporting evidence; the final package still has to run its own in-product transaction and rollback',
      evidence: [
        { source: 'observed', detail: `host fixture v1 ${String(action.dto?.v1?.status)}, broken v2 ${String(action.dto?.v2?.status)} with rollback ${String(action.dto?.v2?.rollback?.status)}` },
        { source: 'observed', detail: 'owner inventory shows the prior usable fixture row enabled after the rollback and after an isolated instance restart' },
      ],
    }
  },
}

/**
 * Assert the named child collection is genuinely empty before the product
 * touches it: an absent collection answers 404 on a depth-0 PROPFIND.
 */
export async function assertEmptyNamedChild({ request, baseUrl }) {
  const path = logicalPathname(baseUrl)
  const response = await request({ method: 'PROPFIND', path, headers: { depth: '0' } })
  if (response.status !== 404) throw new Error(`the named child collection already exists (PROPFIND ${String(response.status)})`)
  return { path, status: response.status }
}

/**
 * Provision the named collection through the owner's explicit action: check
 * that the child does not exist yet, save the effective child binding, invoke
 * the owner provisioning once, then confirm the same child answers 207.
 */
export async function provisionNamedCollection({ request, owner, baseUrl, username, password, endpoint }) {
  const path = logicalPathname(baseUrl)
  const before = await request({ method: 'PROPFIND', path, headers: { depth: '0' } })
  if (before.status === 207) return { status: 'exists', path }
  if (before.status !== 404) throw new Error(`the named collection check returned ${String(before.status)}`)
  await owner.saveConnection({ baseUrl, username, password })
  const provisioned = await owner.provisionWebDavCollection({ expectedUrl: endpoint, collection: path.split('/').at(-1) })
  if (!provisioned || typeof provisioned.collectionUrl !== 'string') {
    throw new Error('the owner provisioning action did not report the collection URL')
  }
  if (provisioned.collectionUrl !== endpoint) {
    throw new Error('the provisioned collection URL differs from the approved endpoint')
  }
  const after = await request({ method: 'PROPFIND', path, headers: { depth: '0' } })
  if (after.status !== 207) throw new Error('the provisioned collection does not answer 207')
  return { status: provisioned.alreadyExisted === true ? 'exists' : 'provisioned', path, endpoint }
}
