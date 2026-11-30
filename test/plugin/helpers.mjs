import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function tempDir(prefix = 'dshsync-m7-') {
  return await mkdtemp(join(tmpdir(), prefix))
}

export function createMemoryCredentials() {
  const records = new Map()
  return {
    records,
    async readRecord(key) { return records.get(key) },
    async describeRecord(key) {
      const record = records.get(key)
      return record === undefined
        ? { configured: false, writable: true }
        : { configured: true, kind: record.kind, writable: true }
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return next
    },
    async deleteRecord(key) { records.delete(key) },
    async listRecords() {
      return [...records].map(([key, record]) => ({ key, kind: record.kind }))
    },
  }
}

export function createFakeCoordinator(overrides = {}) {
  const calls = []
  const base = {
    calls,
    async status() {
      calls.push(['status'])
      return {
        vaultId: 'vault-1',
        deviceId: 'device-A',
        connected: true,
        paired: true,
        version: { local: '0.2.2-rc.5', remote: '0.2.2-rc.5', comparison: 0, equal: true },
        devices: [
          { id: 'device-A', name: 'MacBook', version: '0.2.2-rc.5', current: true, upgradeRequired: false },
          { id: 'device-B', name: 'Mac mini', version: '0.2.2-rc.5', current: false, upgradeRequired: false },
        ],
        upgradeFirst: null,
        remote: { valid: true, headGeneration: 'hg-1', confirmationTag: 'tag-1' },
        transaction: { state: 'confirmed', reason: null, restartRequired: false },
      }
    },
    async connect(input) {
      calls.push(['connect', input])
      return { vaultId: 'vault-1', deviceId: 'device-A', paired: true, devices: [] }
    },
    async preview(input) {
      calls.push(['preview', input])
      return {
        plan: {
          status: 'ready',
          mode: input?.mode ?? 'follow-server',
          revision: 'rev-1',
          items: [
            { key: 'plugin:alpha', kind: 'plugin', action: 'pull', previousLocal: null, previousRemote: { name: 'alpha' } },
          ],
          conflicts: [],
          summary: { added: 1, updated: 0, removed: 0, kept: 0, conflicts: 0, localOnly: 0 },
          firstJoin: false,
          digests: { base: 'b', local: 'l', remote: 'r' },
        },
        confirmation: { headGeneration: 'hg-1', tag: 'tag-1' },
        localOnly: [{ key: 'plugin-config:llm#apiKey', label: 'API key', reason: 'device-local-field' }],
      }
    },
    async apply(input) {
      calls.push(['apply', input])
      return {
        status: 'applied',
        revision: 'rev-2',
        undoRevision: 'undo-1',
        changed: { applied: 1, skipped: 0 },
        replacement: { local: 1, remote: 0 },
        restartRequired: false,
        transaction: { state: 'confirmed', reason: null, restartRequired: false },
      }
    },
    async follow(input) {
      calls.push(['follow', input])
      return { enabled: input.enabled, intervalMinutes: input.intervalMinutes, nextPollAt: null, mode: input.mode }
    },
    async undo(input) {
      calls.push(['undo', input])
      return { status: 'undone', revision: input.revision }
    },
    async restore(input) {
      calls.push(['restore', input])
      return { status: 'restored', revision: 'rev-restore', undoRevision: 'undo-restore' }
    },
    async restoreUndo(input) {
      calls.push(['restoreUndo', input])
      return { status: 'undone' }
    },
    async repairRemote(input) {
      calls.push(['repairRemote', input])
      return { status: 'repaired', quarantineId: 'q-1' }
    },
    async devices() {
      calls.push(['devices'])
      return []
    },
    async dispose() {
      calls.push(['dispose'])
    },
  }
  return Object.assign(base, overrides)
}

export function createDesktopFacts(overrides = {}) {
  return {
    profile: 'desktop',
    platform: 'darwin',
    version: '0.2.2-rc.5',
    hostProtocolVersion: 4,
    ...overrides,
  }
}
