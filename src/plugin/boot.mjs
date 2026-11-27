/**
 * Host boot generation.
 *
 * M5 uses it to distinguish a real Host restart from a plugin remount inside the
 * same process: a `restart-pending` journal may only be recovered after the
 * boot id changes. The value is process-wide (a plugin remount reuses it), is
 * created once per actual Host process, and never crosses the UI or server.
 * @module dshsync/plugin/boot
 */

import { randomUUID } from 'node:crypto'

const BOOT_KEY = Symbol.for('@dshsync/host-boot-id')

/**
 * Read the current Host process boot generation.
 * @returns {string} a stable opaque id for this Host process lifetime.
 */
export function hostBootId() {
  const root = globalThis
  const existing = root[BOOT_KEY]
  if (typeof existing === 'string' && existing.length > 0) return existing
  const created = randomUUID()
  root[BOOT_KEY] = created
  return created
}

/** Test seam: simulate an actual Host restart in a fresh process. */
export function resetHostBootIdForTest() {
  delete globalThis[BOOT_KEY]
}
