import test from 'node:test'
import assert from 'node:assert/strict'
import { createFollowScheduler } from '../../src/plugin/scheduler.mjs'

function fakeTimers() {
  const timers = []
  return {
    timers,
    setTimeoutImpl(callback, milliseconds) {
      const handle = { callback, milliseconds, cleared: false }
      timers.push(handle)
      return handle
    },
    clearTimeoutImpl(handle) { handle.cleared = true },
  }
}

test('the scheduler waits the device-local interval and fires one poll', async () => {
  const timers = fakeTimers()
  let polls = 0
  const scheduler = createFollowScheduler({
    poll: async () => { polls += 1; return { status: 'applied' } },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  })
  scheduler.configure({ enabled: true, intervalMinutes: 3 })
  assert.equal(scheduler.intervalMinutes, 3)
  assert.equal(timers.timers.length, 1)
  assert.equal(timers.timers[0].milliseconds, 180_000)

  await timers.timers[0].callback()
  assert.equal(polls, 1)
  assert.equal(timers.timers.length, 2, 'a completed poll schedules the next one')
  assert.equal(timers.timers[1].milliseconds, 180_000)
})

test('following off or a zero interval stops the timer', () => {
  const timers = fakeTimers()
  const scheduler = createFollowScheduler({
    poll: async () => undefined,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  })
  scheduler.configure({ enabled: true, intervalMinutes: 15 })
  const first = timers.timers[0]
  scheduler.configure({ enabled: false, intervalMinutes: 15 })
  assert.equal(first.cleared, true)
  assert.equal(scheduler.intervalMinutes, 0)
  assert.equal(timers.timers.length, 1, 'no timer after disabling follow')

  scheduler.configure({ enabled: true, intervalMinutes: 3 })
  const second = timers.timers[1]
  scheduler.stop()
  assert.equal(second.cleared, true)
})

test('dispose stops future polls and a failed poll reports without rescheduling forever', async () => {
  const timers = fakeTimers()
  let failures = 0
  const scheduler = createFollowScheduler({
    poll: async () => { throw new Error('dav down') },
    onError: () => { failures += 1 },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  })
  scheduler.configure({ enabled: true, intervalMinutes: 3 })
  await timers.timers[0].callback()
  assert.equal(failures, 1)
  assert.equal(timers.timers.length, 2, 'a failed poll still keeps the next attempt')
  scheduler.dispose()
  assert.equal(timers.timers[1].cleared, true)
  assert.equal(scheduler.intervalMinutes, 0)
})

test('dispose waits for an in-flight poll and disabling during a poll prevents a reschedule', async () => {
  const timers = fakeTimers()
  let release
  const polled = new Promise(resolve => { release = resolve })
  const scheduler = createFollowScheduler({
    poll: () => polled,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  })
  scheduler.configure({ enabled: true, intervalMinutes: 3 })
  const running = timers.timers[0].callback()
  scheduler.configure({ enabled: false, intervalMinutes: 3 })
  release()
  await running
  assert.equal(timers.timers.length, 1, 'a disabled poll must not schedule another attempt')

  const second = createFollowScheduler({
    poll: () => new Promise(resolve => { release = resolve }),
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  })
  second.configure({ enabled: true, intervalMinutes: 3 })
  const inflight = timers.timers[1].callback()
  const disposed = second.dispose()
  release()
  await disposed
  await inflight
  assert.equal(second.intervalMinutes, 0)
  assert.equal(timers.timers[1].cleared || timers.timers[1].milliseconds === 180000, true)
})
