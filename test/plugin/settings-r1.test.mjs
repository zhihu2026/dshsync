import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { tempDir } from './helpers.mjs'

async function settingsIn() {
  const dir = await tempDir()
  const settings = createLocalSettings({ file: join(dir, 'state', 'settings.json') })
  await settings.load()
  return { settings, dir }
}

test('concurrent disjoint category saves keep both changes', async () => {
  const { settings } = await settingsIn()
  await Promise.all([
    settings.update({ categories: { skills: false } }),
    settings.update({ categories: { plugins: false } }),
  ])
  assert.deepEqual(settings.get().categories, { plugins: false, instructions: true, skills: false })
})

test('a concurrent result recording is not overwritten by a settings update', async () => {
  const { settings } = await settingsIn()
  await Promise.all([
    settings.update({ autoIntervalMinutes: 15 }),
    settings.recordLastResult({ status: 'applied', undoRevision: 'undo-1', replacement: { local: 1, remote: 0 } }),
  ])
  assert.equal(settings.get().autoIntervalMinutes, 15)
  assert.equal(settings.get().lastResult.undoRevision, 'undo-1')
})

test('undo history survives noop, blocked, failed and cleared display results', async () => {
  const { settings } = await settingsIn()
  await settings.recordLastResult({ status: 'applied', undoRevision: 'undo-1' })
  assert.equal(settings.get().lastResult.undoRevision, 'undo-1')

  await settings.setUndoRevision('undo-1')
  await settings.recordLastResult({ status: 'noop' })
  assert.equal(settings.get().undoRevision, 'undo-1')
  await settings.recordLastResult({ status: 'blocked', code: 'version-mismatch', message: 'versions differ' })
  assert.equal(settings.get().undoRevision, 'undo-1')
  await settings.clearLastResult()
  assert.equal(settings.get().undoRevision, 'undo-1')

  await settings.clearUndoRevision()
  assert.equal(settings.get().undoRevision, null)
})

test('failed poll outcomes are storable without secret values', async () => {
  const { settings } = await settingsIn()
  await settings.recordLastResult({ status: 'failed', code: 'network', message: 'WebDAV unavailable' })
  assert.equal(settings.get().lastResult.status, 'failed')
  assert.equal(settings.get().lastResult.code, 'network')
  assert.equal(settings.get().lastResult.message, 'WebDAV unavailable')
  await assert.rejects(
    () => settings.recordLastResult({ status: 'failed', message: 'x'.repeat(10_000) }),
    (error) => error.code === 'DSHSYNC_INVALID_RESULT',
  )
})

test('approved Magpie source roots are device-local settings with an empty default', async () => {
  const { settings } = await settingsIn()
  assert.deepEqual(settings.get().approvedSourceRoots, [])
  await settings.update({ approvedSourceRoots: ['/tmp/approved-library'] })
  assert.deepEqual(settings.get().approvedSourceRoots, ['/tmp/approved-library'])
})
