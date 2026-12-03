import { lstatSync, realpathSync, watch } from 'node:fs'
import { categoriesFromSettings } from './settings.mjs'

const HOST_EVENTS = {
  plugin: ['app-boot/config-reload', 'loader/config-update', 'plugin-manager/changed'],
  skill: ['skills/change'],
}

function sameDirectory({ directory, identity }) {
  try {
    const info = lstatSync(directory, { bigint: true })
    return info.isDirectory() && `${info.dev}:${info.ino}` === identity
      && realpathSync.native(directory) === directory
  } catch {
    return false
  }
}

export function createEditObserver({
  ctx,
  observeLocal,
  onError,
  watchDirectory = watch,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  debounceMs = 200,
  sweepMs = 60_000,
}) {
  const watchers = new Map()
  const unsubscribe = []
  let categories = []
  let selection = null
  let fileWatch
  let timer
  let sweeping = false
  let running
  let dirty = false
  let disposed = false

  function clearTimer() {
    if (timer !== undefined) clearTimeoutImpl(timer)
    timer = undefined
  }

  function schedule(ms, forSweep = false) {
    clearTimer()
    if (disposed || categories.length === 0) return
    sweeping = forSweep
    timer = setTimeoutImpl(scan, ms)
    timer?.unref?.()
  }

  function signal(ms = debounceMs) {
    if (disposed || categories.length === 0) return
    if (running !== undefined) dirty = true
    else if (timer === undefined || sweeping) schedule(ms)
  }

  function scan() {
    timer = undefined
    running = Promise.resolve().then(async () => {
      if (!disposed && categories.length > 0) await observeLocal()
    }).catch(() => onError?.()).finally(() => {
      running = undefined
      const again = dirty
      dirty = false
      schedule(again ? debounceMs : sweepMs, !again)
    })
    return running
  }

  function closeWatch(directory) {
    const binding = watchers.get(directory)
    watchers.delete(directory)
    binding.watcher.close()
  }

  function installWatch(target) {
    if (!sameDirectory(target)) return
    const { directory } = target
    const binding = { target, watcher: null }
    try {
      const watcher = watchDirectory(directory, { persistent: false, recursive: false }, (_event, name) => {
        if (watchers.get(directory) !== binding) return
        if (!sameDirectory(binding.target)) {
          closeWatch(directory)
          signal()
        } else if (name == null || binding.target.accepts(name)) {
          signal()
        }
      })
      binding.watcher = watcher
      watcher.on('error', () => {
        if (watchers.get(directory) === binding) closeWatch(directory)
      })
      watchers.set(directory, binding)
      if (!sameDirectory(target)) closeWatch(directory)
    } catch {
      binding.watcher?.close()
      watchers.delete(directory)
    }
  }

  function updateWatches(targets) {
    const desired = new Map(targets.map(target => [target.directory, target]))
    for (const [directory, binding] of watchers) {
      const target = desired.get(directory)
      if (target?.identity !== binding.target.identity) closeWatch(directory)
      else {
        binding.target = target
        desired.delete(directory)
      }
    }
    for (const target of desired.values()) installWatch(target)
  }

  function clearScope() {
    fileWatch = undefined
    clearTimer()
    dirty = false
    for (const stop of unsubscribe.splice(0)) stop()
    for (const directory of watchers.keys()) closeWatch(directory)
  }

  return {
    get fileWatch() { return fileWatch },
    configure(settings) {
      if (disposed) return
      const enabled = categoriesFromSettings(settings.categories)
      const next = JSON.stringify([enabled, settings.approvedSourceRoots ?? []])
      if (selection === next) return
      clearScope()
      selection = next
      categories = enabled
      if (typeof ctx?.on === 'function') {
        for (const category of enabled) {
          for (const event of HOST_EVENTS[category] ?? []) {
            try {
              const stop = ctx.on(event, () => { signal() })
              if (typeof stop === 'function') unsubscribe.push(stop)
            } catch {
              // The local sweep covers hosts that cannot register this notification.
            }
          }
        }
      }
      const files = enabled.filter(category => category === 'instruction' || category === 'skill')
      if (files.length > 0) {
        const scope = {
          categories: files,
          onTargets(targets) {
            if (fileWatch === scope) updateWatches(targets)
          },
        }
        fileWatch = scope
      }
      signal(0)
    },
    async dispose() {
      disposed = true
      clearScope()
      await running
    },
  }
}
