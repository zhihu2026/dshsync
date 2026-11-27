/**
 * Device-local follow-server poll scheduler.
 *
 * M7 owns the user-visible interval (§ automatic interval 0/3/15/30/60); the
 * coordinator owns one pull-only poll (`followOnce`). This timer only decides
 * when to ask for that poll — it never performs sync work itself, never
 * publishes, and stops when the interval is off or the plugin unloads.
 * @module dshsync/plugin/scheduler
 */

/**
 * Create a follow poll scheduler.
 * @param {object} options - poll, onResult, onError and optional timer seams.
 * @returns {object} configure, stop, dispose and intervalMinutes.
 */
export function createFollowScheduler({
  poll,
  onResult,
  onError,
  setTimeoutImpl = (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeoutImpl = handle => clearTimeout(handle),
}) {
  if (typeof poll !== 'function') throw new TypeError('createFollowScheduler: poll must be a function')
  let minutes = 0
  let handle = null
  let running = false
  let disposed = false
  let current = null

  function clear() {
    if (handle !== null) {
      clearTimeoutImpl(handle)
      handle = null
    }
  }

  function schedule() {
    clear()
    if (disposed || minutes <= 0) return
    handle = setTimeoutImpl(() => { void tick() }, minutes * 60_000)
  }

  async function tick() {
    handle = null
    if (disposed || minutes <= 0) return
    if (running) {
      schedule()
      return
    }
    running = true
    current = (async () => {
      try {
        const result = await poll()
        onResult?.(result)
      } catch (error) {
        onError?.(error)
      } finally {
        running = false
        current = null
        schedule()
      }
    })()
    await current
  }

  function stopPolling() {
    minutes = 0
    clear()
  }

  return {
    configure(state) {
      if (disposed) return
      const next = state?.enabled === false ? 0 : (state?.intervalMinutes ?? 0)
      minutes = Number.isFinite(next) && next > 0 ? next : 0
      schedule()
    },
    stop() {
      stopPolling()
    },
    async dispose() {
      disposed = true
      stopPolling()
      if (current !== null) await current
    },
    get intervalMinutes() {
      return minutes
    },
  }
}
