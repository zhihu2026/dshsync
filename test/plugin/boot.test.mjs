import test from 'node:test'
import assert from 'node:assert/strict'

test('the Host boot generation is process-wide, stable across a remount and unique after a restart', async () => {
  const { hostBootId, resetHostBootIdForTest } = await import('../../src/plugin/boot.mjs')
  const first = hostBootId()
  const second = hostBootId()
  assert.equal(typeof first, 'string')
  assert.ok(first.length >= 8)
  assert.equal(first, second, 'a plugin remount in the same Host process must reuse the boot id')
  resetHostBootIdForTest()
  const restarted = hostBootId()
  assert.notEqual(restarted, first, 'an actual Host restart must create a new boot id')
})

test('the boot id never appears in the Remote status DTO', async () => {
  const { hostBootId } = await import('../../src/plugin/boot.mjs')
  const { readFile } = await import('node:fs/promises')
  const service = await readFile(new URL('../../src/plugin/service.mjs', import.meta.url), 'utf8')
  assert.equal(service.includes('hostBootId'), false, 'boot identity stays a Host fact, not a UI/server field')
  const id = hostBootId()
  assert.equal(id.length > 0, true)
})
