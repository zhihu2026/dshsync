import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { stat } from 'node:fs/promises'
import { createEditObserver } from '../../src/plugin/edit-observer.mjs'
import { makeTemp } from '../snapshot/helpers.mjs'

function clock() {
  let sequence = 0
  const pending = new Map()
  return {
    setTimeoutImpl(callback, ms) {
      const handle = ++sequence
      pending.set(handle, { callback, ms })
      return handle
    },
    clearTimeoutImpl(handle) { pending.delete(handle) },
    delays() { return [...pending.values()].map(item => item.ms) },
    fire(ms) {
      assert.deepEqual(this.delays(), [ms])
      const [[handle, { callback }]] = pending
      pending.delete(handle)
      return callback()
    },
  }
}

function hostPort() {
  const events = new EventEmitter()
  return {
    on(name, handler) {
      events.on(name, handler)
      return () => events.off(name, handler)
    },
    emit: (...args) => events.emit(...args),
  }
}

test('the edit observer scans after startup, coalesces host signals, and catches missed events', async (t) => {
  const timing = clock()
  const host = hostPort()
  const observed = []
  let value = 'startup value'
  let finish
  const secondScan = new Promise(resolve => { finish = resolve })
  const observer = createEditObserver({
    ctx: host, ...timing, debounceMs: 20, sweepMs: 1000,
    async observeLocal(...args) {
      assert.deepEqual(args, [])
      observed.push(value)
      if (observed.length === 2) await secondScan
    },
  })
  t.after(async () => { finish(); await observer.dispose() })
  observer.configure({ categories: { plugins: true } })
  await timing.fire(0)
  assert.deepEqual(observed, ['startup value'])

  host.emit('skills/change')
  assert.deepEqual(timing.delays(), [1000])
  value = 'host config edit'
  host.emit('app-boot/config-reload')
  host.emit('loader/config-update')
  const inFlight = timing.fire(20)
  await Promise.resolve()
  value = 'edit during scan'
  host.emit('plugin-manager/changed')
  assert.deepEqual(timing.delays(), [])
  finish()
  await inFlight
  await timing.fire(20)

  value = 'missed edit'
  await timing.fire(1000)
  assert.deepEqual(observed, ['startup value', 'host config edit', 'edit during scan', 'missed edit'])
  await observer.dispose()
  host.emit('plugin-manager/changed')
  assert.deepEqual(timing.delays(), [])
})

test('the observer closes retired watches and discards callbacks from the old approved scope', async (t) => {
  const directory = await makeTemp(t, 'observer-directory')
  const { dev, ino } = await stat(directory, { bigint: true })
  const timing = clock()
  const opened = []
  const observer = createEditObserver({
    ...timing,
    observeLocal: async () => {},
    watchDirectory(path, options, notify) {
      assert.equal(path, directory)
      assert.equal(options.recursive, false)
      const watcher = new EventEmitter()
      watcher.closed = false
      watcher.close = () => { watcher.closed = true }
      opened.push({ watcher, notify })
      return watcher
    },
  })
  t.after(() => observer.dispose())
  const target = { directory, identity: `${dev}:${ino}`, accepts: name => name === 'SKILL.md' }
  observer.configure({ categories: { skills: true }, approvedSourceRoots: [directory] })
  const selection = observer.fileWatch
  selection.onTargets([target])
  assert.equal(opened.length, 1)

  observer.configure({ categories: { skills: false }, approvedSourceRoots: [] })
  assert.equal(opened[0].watcher.closed, true)
  selection.onTargets([target])
  opened[0].notify('rename', 'SKILL.md')
  assert.equal(opened.length, 1)
  assert.deepEqual(timing.delays(), [])
})
