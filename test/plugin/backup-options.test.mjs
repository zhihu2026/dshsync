import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BACKUP_FREQUENCIES, BACKUP_RETENTION_OPTIONS, DEFAULT_BACKUP_SETTINGS,
  projectBackupVersionRows, projectBackupImportValidation, projectBackupRunSummary,
} from '../../src/plugin/backup-options.mjs'

test('backup options match the image without binding M11 runtime', () => {
  assert.deepEqual([...BACKUP_FREQUENCIES], ['off', '1h', '6h', '1d', '1w'])
  assert.deepEqual([...BACKUP_RETENTION_OPTIONS], [3, 7, 14, 30])
  assert.deepEqual(DEFAULT_BACKUP_SETTINGS, { enabled: false, frequency: 'off', retain: 7 })
})

test('version rows project only bounded metadata and statuses', () => {
  const rows = projectBackupVersionRows([
    { id: 'v1', createdAtIso: '2026-01-01T00:00:00.000Z', sizeBytes: 10, status: 'ok', durable: true, sequence: 1, path: '/private/secret', snapshot: { secret: true } },
    { id: 'v2', createdAtIso: 'x', sizeBytes: -1, status: 'bogus', path: '/private' },
  ])
  assert.deepEqual(rows[0], { id: 'v1', createdAtIso: '2026-01-01T00:00:00.000Z', sizeBytes: 10, status: 'ok', durable: true, sequence: 1 })
  assert.equal(rows[1].status, 'unclassified')
  assert.equal(rows[1].sizeBytes, 0)
  assert.equal(JSON.stringify(rows).includes('/private'), false)
  assert.equal(JSON.stringify(rows).includes('secret'), false)
})

test('import validation projects a summary and never forwards the private snapshot or apply plan', () => {
  const result = {
    ok: true, code: 'ok', issues: [],
    preview: { source: 'dsh-desktop', schema: 'dshsync/1', itemCount: 3, fileCount: 1, entries: [{ bytes: 'private' }], snapshot: { hidden: true } },
    applyPlan: { items: ['private'] },
  }
  const projected = projectBackupImportValidation(result)
  assert.deepEqual(projected.preview, { source: 'dsh-desktop', schema: 'dshsync/1', itemCount: 3, fileCount: 1, entriesCount: 1 })
  assert.equal(JSON.stringify(projected).includes('hidden'), false)
  assert.equal(JSON.stringify(projected).includes('applyPlan'), false)
})

test('backup run summary keeps durability and retention counts only', () => {
  const projected = projectBackupRunSummary({ id: 'v1', createdAtIso: 'x', durable: true, retention: { pruned: 2, retained: 5, failures: 0, skipped: 'durability-unconfirmed' }, bytes: 'private', passphrase: 'secret' })
  assert.deepEqual(projected.retention, { pruned: 2, retained: 5, failures: 0, skipped: 'durability-unconfirmed' })
  assert.equal(projected.durable, true)
  assert.equal(JSON.stringify(projected).includes('private'), false)
  assert.equal(JSON.stringify(projected).includes('secret'), false)
})
