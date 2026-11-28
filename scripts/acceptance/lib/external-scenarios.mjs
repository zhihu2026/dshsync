import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { approveExternalHttp } from './external-dav.mjs'
import { logicalPath, logicalPathname } from './external-paths.mjs'
import { plainHttpEndpointFor } from './external-publish.mjs'
import { inspectSnapshotArchive, readRemoteSnapshot } from './vault-remote.mjs'

export const externalRestoreScenario = {
  id: 'P12',
  title: 'Server restore and its undo are independent of the follow loop',
  requires: ['status', 'preview', 'restore', 'restoreUndo'],
  async run(session) {
    const file = join(session.a.agents, 'AGENTS.md')
    const serverCopy = readFileSync(join(session.b.agents, 'AGENTS.md'))
    const initial = readFileSync(file)
    if (!initial.equals(serverCopy)) return { status: 'blocked', reason: 'restore requires two converged instruction files before the local edit' }
    const local = Buffer.concat([initial, Buffer.from(`\nacceptance-restore-local-${randomBytes(12).toString('hex')}\n`)])
    writeFileSync(file, local)
    const preview = await session.rpcA.preview({})
    const binding = preview?.observation
    if (typeof binding?.headGeneration !== 'string' || typeof binding?.confirmationTag !== 'string') {
      return { status: 'blocked', reason: 'restore preview lacks its generation or confirmation tag' }
    }
    const vaultId = (await session.deviceIdOf(session.rpcA)).vaultId
    const remoteBefore = session.remoteFingerprint(await session.remoteOf(vaultId))
    const restored = await session.rpcA.restore({ expectedHeadGeneration: binding.headGeneration, confirmationTag: binding.confirmationTag })
    if (restored?.status === 'pending' || restored?.status === 'unknown') return { status: 'blocked', reason: 'restore outcome is not confirmed; no undo attempted' }
    if (restored?.status !== 'restored' || !readFileSync(file).equals(serverCopy)) throw new Error('restore did not produce the expected local effect')
    if (session.remoteFingerprint(await session.remoteOf(vaultId)) !== remoteBefore) throw new Error('restore changed remote state')
    const receipt = restored.restoreRevision ?? restored.undoRevision
    if (typeof receipt !== 'string' || !receipt) throw new Error('restore returned no local undo receipt')
    const undone = await session.rpcA.restoreUndo({ restoreRevision: receipt })
    if (undone?.status === 'pending' || undone?.status === 'unknown') return { status: 'blocked', reason: 'restore undo outcome is not confirmed' }
    if (undone?.status !== 'undone' || !readFileSync(file).equals(local)) throw new Error('restore undo did not restore the local bytes')
    if (session.remoteFingerprint(await session.remoteOf(vaultId)) !== remoteBefore) throw new Error('restore undo changed remote state')
    return { evidence: [{ source: 'observed', detail: 'Explicit restore adopted server instruction bytes; restore undo returned the prior local bytes; independent remote fingerprint unchanged throughout' }] }
  },
}

async function auditPrivacyArchive({ request, vaultId, basePrefix, passphrase, markers }) {
  const remote = await readRemoteSnapshot({ dav: { request }, vaultId, basePrefix })
  if (!remote.revisionBytes) throw new Error('privacy child has no sealed revision')
  return inspectSnapshotArchive({ bytes: remote.revisionBytes, passphrase, markers })
}

export function externalPrivacyScenario(driver, { audit = auditPrivacyArchive } = {}) {
  return {
    ...driver,
    async run(session) {
      const parent = session.connection.baseUrl.replace(/\/+$/u, '')
      // The real driver derives its child binding by suffixing the base URL.
      const child = `${parent}-p21`
      const parentPath = logicalPathname(parent)
      const childPath = logicalPathname(child)
      const wrapOwner = owner => new Proxy(owner, {
        get(target, prop, receiver) {
          if (prop === 'apply') return async input => {
            const result = await target.apply(input)
            if (['pending', 'unknown'].includes(result?.status)) {
              const error = new Error('privacy apply outcome is not confirmed')
              error.code = 'EXTERNAL_PENDING'
              throw error
            }
            return result
          }
          if (prop !== 'saveConnection') return Reflect.get(target, prop, receiver)
          return async input => {
            if (input?.baseUrl !== child) throw new Error('privacy case requested an unexpected binding')
            await approveExternalHttp([target], plainHttpEndpointFor(child))
            return target.saveConnection(input)
          }
        },
      })
      const wrapped = Object.create(session)
      Object.defineProperties(wrapped, {
        connection: { value: { ...session.connection, baseUrl: parent } },
        rpcA: { value: wrapOwner(session.rpcA) },
        rpcB: { value: wrapOwner(session.rpcB) },
        request: { value: async input => {
          const path = logicalPath(input.path)
          if (input.method === 'MKCOL' && path === childPath) {
            const result = await session.request(input)
            if (result.status !== 201) throw new Error('privacy child collection creation was not confirmed')
            return result
          }
          if (path !== childPath && !path.startsWith(`${parentPath}/`)) throw new Error('privacy request is outside owned parent')
          return session.request({ ...input, path })
        } },
      })
      let result
      try { result = await driver.run(wrapped) } catch (error) {
        if (error?.code === 'EXTERNAL_PENDING') return { status: 'blocked', reason: error.message }
        throw error
      }
      if (result?.status === 'blocked') return result
      const vaultId = (await session.deviceIdOf(session.rpcA)).vaultId
      const inspected = await audit({ request: session.request, vaultId, basePrefix: childPath, passphrase: session.passphrase, markers: [session.connection.password, session.passphrase] })
      return { ...result, evidence: [...(result?.evidence ?? []), { source: 'observed', detail: `Independently inspected ${String(inspected.entryCount)} sealed entries; synthetic DAV password and seal passphrase absent` }] }
    },
  }
}

const EXTERNAL_BLOCKERS = Object.freeze({
  P8: 'In-product failed installation and rollback requires the final package transaction path and independently observed active Host inventory; offline or helper transactions are supporting evidence only',
  P13: 'Owned-head repair requires independent byte-for-byte quarantine verification; the existing driver only checks a listing',
  P14: 'Credential rotation requires an explicitly approved alternate binding below the owned collection and a fresh-password check',
  P15: 'Exact managed source transition requires a final-package verified portable source, active Host version and order, and archive evidence',
  P16: 'Lock-mode acceptance requires independently observed product LOCK/write requests and head effects on the approved server',
  P20: 'Portable field override requires a final-package managed fixture with verified source provenance and real Host inventory',
  N0: 'Native first-adoption hold needs an isolated interactive workflow and verified cleanup with external collection ownership',
})

export function externalUnsupportedScenario(id) {
  const reason = EXTERNAL_BLOCKERS[id]
  if (!reason) return null
  return { id, title: `External ${id}`, async run() { return { status: 'blocked', reason } } }
}
