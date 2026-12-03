/**
 * One device-local backup poll timer, independent from the WebDAV follow timer.
 * M11 owns the pure schedule; this timer only asks the service to run a due
 * capture. It starts only when backup settings are enabled and credentials exist.
 * @module dshsync/plugin/backup-scheduler
 */
export function createBackupScheduler({
  tick,
  intervalMs = 60_000,
  setIntervalImpl = (callback, ms) => setInterval(callback, ms),
  clearIntervalImpl = handle => clearInterval(handle),
}) {
  if (typeof tick !== 'function') throw new TypeError('createBackupScheduler: tick must be a function')
  let handle = null
  let running = false
  let disposed = false
  let current = null
  async function run() {
    if (disposed || running) return
    running = true
    current = (async () => {
      try {
        await tick()
      } catch {
        /* service records the bounded failure */
      } finally {
        running = false
        current = null
      }
    })()
    await current
  }
  return {
    configure({ enabled }) {
      if (disposed) return
      if (enabled !== true) {
        if (handle !== null) { clearIntervalImpl(handle); handle = null }
        return
      }
      if (handle === null) handle = setIntervalImpl(() => { void run() }, intervalMs)
    },
    stop() {
      if (handle !== null) { clearIntervalImpl(handle); handle = null }
    },
    dispose() {
      disposed = true
      this.stop()
      return current !== null ? current : Promise.resolve()
    },
  }
}
