import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const proof = fileURLToPath(new URL('./merged-cadence-proof.mjs', import.meta.url))

test('the merged M11 cadence proof holds on the real backup library', async () => {
  const { stdout } = await run(process.execPath, [proof], { cwd: fileURLToPath(new URL('../..', import.meta.url)) })
  const report = JSON.parse(stdout)
  assert.equal(report.ok, true)
  const out = report.out
  // A usable version yields an ISO deadline that follows the cadence createdAt.
  assert.equal(out.initial.schedule.verificationRequired, false)
  assert.equal(out.initial.schedule.nextDueAt, new Date(out.initial.cadenceCreatedAt + 3_600_000).toISOString())
  // An unresolved folder is verification-needed, never due, and has no deadline.
  assert.equal(out.inconclusive.verificationRequired, true)
  assert.equal(out.inconclusive.due, false)
  assert.equal(out.inconclusive.nextDueAt, null)
  assert.equal(out.inconclusive.cadence.status, 'inconclusive')
  assert.equal(out.inconclusive.cadence.unresolved, 201)
  // The tick defers instead of publishing.
  assert.equal(out.tick.ran, false)
  assert.equal(out.tick.reason, 'classification-inconclusive')
  assert.equal(out.tick.nextDueAt, null)
  // Verify returns exactly the requested row.
  assert.equal(out.verify.status, 'ok')
  assert.equal(out.verify.id, out.capped.id)
  // The decisive case: the usable row is behind the classification cap, so the
  // listed page holds no usable row and only the cadence knows the timestamp.
  assert.equal(out.cappedDeadline.listedOkInFirstPage, 0)
  assert.equal(out.cappedDeadline.verificationRequired, false)
  assert.equal(out.cappedDeadline.due, false)
  assert.equal(out.cappedDeadline.nextDueAt, new Date(out.cappedDeadline.cadenceCreatedAt + 3_600_000).toISOString())
  // Another service's settings are authoritative per call.
  assert.deepEqual(out.settingsAuthority.settings, { enabled: false, frequency: 'off', retain: 30 })
  assert.deepEqual(out.disabledTick, { ran: false, reason: 'disabled' })
  assert.deepEqual(out.settingsRestored, { enabled: true, frequency: '1h', retain: 14 })
})
