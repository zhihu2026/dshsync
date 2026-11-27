/**
 * DSHSYNC Cordis bundle entry.
 *
 * The bundle is admitted only by the macOS Desktop profile (the manifest's
 * `dsh.bundle.platforms` and the patch guard enforce it; this body repeats the
 * decision as defense in depth). It registers the owner-authenticated
 * `dshSync` service, its device-local settings and secret store, and loads the
 * sync coordinator when the installed package carries one.
 * @module dshsync/plugin
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { mountDecision, readRuntimeVersion } from './desktop.mjs'
import { createLocalSettings } from './settings.mjs'
import { createSecretStore } from './secrets.mjs'
import { loadCoordinator } from './coordinator.mjs'
import { DshSyncService, SERVICE_KEY, typertProtocolAvailable } from './service.mjs'

/** Cordis plugin name. */
export const name = 'dshsync'

/** The credential service is required before secrets can be stored. */
export const inject = ['credentials']

export { DshSyncService, SERVICE_KEY }

function profileContextOf(ctx) {
  try {
    return ctx.get('profileContext')
  } catch {
    return undefined
  }
}

/**
 * Mount the DSHSYNC service on the Desktop profile.
 * @param {object} ctx - Cordis host context.
 * @param {object} [config] - optional stateDir, runtimeVersion and hostProtocolVersion overrides.
 * @returns {Promise<DshSyncService | undefined>} the mounted service, or undefined when this is not macOS Desktop.
 */
export async function apply(ctx, config = {}) {
  const profile = profileContextOf(ctx)
  const decision = mountDecision({ profileName: profile?.name, platform: process.platform })
  if (!decision.mount) {
    ctx.logger?.info?.(`dshsync: not mounting (${decision.reason})`)
    return undefined
  }
  if (!typertProtocolAvailable) {
    throw new Error('dshsync: @deepseek-ai/dsh-typert-protocol did not resolve from the DSH runtime; the owner-only Remote service cannot register')
  }
  if (config.stateDir !== undefined && (typeof config.stateDir !== 'string' || config.stateDir.length === 0)) {
    throw new TypeError('dshsync: stateDir must be a non-empty path')
  }
  const stateDir = config.stateDir ?? join(profile.home ?? homedir(), 'state', 'dshsync')
  const settings = createLocalSettings({ file: join(stateDir, 'settings.json') })
  await settings.load()
  const secrets = createSecretStore({ credentials: ctx.credentials })
  const desktop = {
    profile: profile.name,
    platform: process.platform,
    version: config.runtimeVersion ?? await readRuntimeVersion(),
    hostProtocolVersion: config.hostProtocolVersion ?? null,
  }

  const coordinator = await loadCoordinator({
    profileDir: profile.dir,
    stateDir,
    desktop,
    settings: {
      get: () => settings.get(),
      update: patch => settings.update(patch),
    },
    secrets: {
      passphrase: () => secrets.readPassphrase(),
      webdav: () => secrets.readWebDav(),
      describe: () => secrets.describe(),
    },
    logger: ctx.logger,
  })
  if (!coordinator.available) {
    ctx.logger?.warn?.(`dshsync: sync coordinator unavailable (${coordinator.reason}); the page will report it`)
  }

  const service = new DshSyncService(ctx, { settings, secrets, desktop, coordinator, stateDir })
  if (typeof ctx.effect === 'function' && typeof coordinator.coordinator?.dispose === 'function') {
    ctx.effect(() => () => void coordinator.coordinator.dispose(), 'dshsync: coordinator disposal')
  }
  return service
}
