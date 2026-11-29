// Durable transaction state. The journal is written before any profile write,
// and survives quit/relaunch so a packaged app can verify or roll back next boot.
import { open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { TRANSACTION_SCHEMA } from './constants.mjs'
import { TRANSACTION_DIR, ensurePrivateDirectory, optionalText, writeFileAtomic } from './util.mjs'

export function transactionDirectory(profileDir) {
  return join(profileDir, TRANSACTION_DIR)
}

export function journalPath(profileDir) {
  return join(transactionDirectory(profileDir), 'transaction.json')
}

export function recordPath(profileDir, kind) {
  const names = { committed: 'last-committed.json', undo: 'last-undo.json', rollback: 'last-rollback.json' }
  return join(transactionDirectory(profileDir), names[kind] ?? `${kind}.json`)
}

export async function readJournal(profileDir) {
  const path = journalPath(profileDir)
  const text = await optionalText(path)
  if (text === undefined) return { journal: null, invalid: false }
  try {
    const journal = JSON.parse(text)
    if (journal?.schema !== TRANSACTION_SCHEMA || typeof journal.state !== 'string') {
      return { journal: null, invalid: true, text }
    }
    return { journal, invalid: false, text }
  } catch {
    return { journal: null, invalid: true, text }
  }
}

export async function writeJournal(profileDir, journal) {
  await ensurePrivateDirectory(transactionDirectory(profileDir), 0o700)
  await writeFileAtomic(journalPath(profileDir), `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 })
}

export async function deleteJournal(profileDir) {
  await rm(journalPath(profileDir), { force: true })
}

export async function readRecord(profileDir, kind) {
  const text = await optionalText(recordPath(profileDir, kind))
  if (text === undefined) return null
  try {
    const record = JSON.parse(text)
    return record?.schema === TRANSACTION_SCHEMA ? record : null
  } catch {
    return null
  }
}

export async function readRecordEvidence(profileDir, kind) {
  const text = await optionalText(recordPath(profileDir, kind))
  if (text === undefined) return { record: null, invalid: false }
  try {
    const record = JSON.parse(text)
    if (!record || typeof record !== 'object' || Array.isArray(record) || record.schema !== TRANSACTION_SCHEMA) {
      return { record: null, invalid: true }
    }
    return { record, invalid: false }
  } catch {
    return { record: null, invalid: true }
  }
}

export async function writeRecord(profileDir, kind, record) {
  await ensurePrivateDirectory(transactionDirectory(profileDir), 0o700)
  await writeFileAtomic(recordPath(profileDir, kind), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
}

export async function removeRecord(profileDir, kind) {
  await rm(recordPath(profileDir, kind), { force: true })
}

export async function readSyncAttempt(profileDir) {
  const text = await optionalText(recordPath(profileDir, 'sync-attempt'))
  if (text === undefined) return { attempt: null, invalid: false }
  try {
    const attempt = JSON.parse(text)
    if (attempt?.schema !== TRANSACTION_SCHEMA || attempt.version !== 1
      || typeof attempt.planRevision !== 'string' || attempt.planRevision.length === 0 || attempt.planRevision.length > 512
      || typeof attempt.token !== 'string' || !/^[0-9a-f-]{36}$/.test(attempt.token)
      || !['authorized', 'running', 'effect-possible', 'rolled-back', 'retired', 'acknowledged'].includes(attempt.state)
      || (attempt.executionId !== undefined && (typeof attempt.executionId !== 'string' || !/^[0-9a-f-]{36}$/.test(attempt.executionId)))
      || (attempt.state === 'rolled-back' && (typeof attempt.executionId !== 'string'
        || typeof attempt.rollbackTransactionId !== 'string' || attempt.rollbackTransactionId.length === 0))) {
      return { attempt: null, invalid: true }
    }
    return { attempt, invalid: false }
  } catch {
    return { attempt: null, invalid: true }
  }
}

export async function writeSyncAttempt(profileDir, attempt) {
  await writeRecord(profileDir, 'sync-attempt', { ...attempt, schema: TRANSACTION_SCHEMA, version: 1 })
}


/** Create the durable journal exactly once; an existing journal must be recovered first. */
export async function beginJournal(profileDir, journal) {
  await ensurePrivateDirectory(transactionDirectory(profileDir), 0o700)
  const handle = await open(journalPath(profileDir), 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(journal, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally { await handle.close() }
}
