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
import { join, resolve } from 'node:path'
import { createEditObserver } from './edit-observer.mjs'
import { hostBootId } from './boot.mjs'
import { mountDecision, readDesktopRuntime, readRuntimeVersion } from './desktop.mjs'
import { createLocalSettings, coordinatorSettingsOf, localSettingsPatchFromCoordinator } from './settings.mjs'
import { plainHttpPolicy } from './insecure-http.mjs'
import { createSecretStore } from './secrets.mjs'
import { loadCoordinator } from './coordinator.mjs'
import { loadDesktopPort } from './ports.mjs'
import { createFollowScheduler } from './scheduler.mjs'
import { loadBackupModule } from './backup.mjs'
import { loadVaultModule } from './vault.mjs'
import { createBackupScheduler } from './backup-scheduler.mjs'
import { DshSyncService, SERVICE_KEY, typertProtocolAvailable } from './service.mjs'

/** Cordis plugin name. */
export const name = 'dshsync'

/** The credential service is required before secrets can be stored. */
export const inject = ['credentials']

export { DshSyncService, SERVICE_KEY }

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The live settings port the coordinator uses to mirror Follow/updateSettings patches. */
export function createSettingsPort(settings) {
  return {
    get: () => coordinatorSettingsOf(settings.get()),
    update: patch => {
      const local = localSettingsPatchFromCoordinator(patch)
      return Object.keys(local).length === 0 ? settings.get() : settings.update(local)
    },
  }
}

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
  const runtime = await readDesktopRuntime({ installAnchor: profile.installAnchor, explicitPath: config.desktopRuntime })
  const desktop = {
    profile: profile.name,
    platform: process.platform,
    version: config.runtimeVersion ?? runtime?.version ?? await readRuntimeVersion(),
    hostProtocolVersion: config.hostProtocolVersion ?? runtime?.hostProtocolVersion ?? null,
  }
  let editObserver
  const ports = await loadDesktopPort({
    ctx,
    profile,
    desktop,
    stateDir,
    approvedSourceRoots: settings.get().approvedSourceRoots,
    hostCwd: process.cwd(),
    hostHome: homedir(),
    capture: () => {
      const fileWatch = editObserver?.fileWatch
      return {
        approvedSourceRoots: settings.get().approvedSourceRoots,
        hostCwd: process.cwd(), hostHome: homedir(),
        ...(fileWatch === undefined ? {} : { fileWatch, privatePaths: [resolve(stateDir)] }),
      }
    },
  })
  desktop.hostAdapterAvailable = ports.available
  desktop.hostAdapterReason = ports.reason
  desktop.hostAdapterError = typeof ports.error?.message === 'string' ? ports.error.message : null

  const coordinator = await loadCoordinator({
    profileDir: profile.dir,
    stateDir,
    desktop,
    settings: createSettingsPort(settings),
    secrets: {
      passphrase: () => secrets.readPassphrase(),
      webdav: async () => {
        const stored = await secrets.readWebDav({ preserveStoredBaseUrl: true })
        if (stored === undefined) return undefined
        try {
          const policy = plainHttpPolicy(stored.baseUrl, settings.get().allowPlainHttpEndpoints)
          return { ...stored, allowInsecureHttp: policy.allowInsecureHttp }
        } catch {
          return { ...stored, allowInsecureHttp: false }
        }
      },
      describe: () => secrets.describe(),
    },
    logger: ctx.logger,
    ports: ports.available ? { desktop: ports.port } : undefined,
  })
  if (!coordinator.available) {
    ctx.logger?.warn?.(`dshsync: sync coordinator unavailable (${coordinator.reason}: ${coordinator.error?.message ?? coordinator.error ?? 'no detail'}); ports=${ports.reason}:${ports.error?.message ?? 'no detail'}`)
  }

  const backupModule = await loadBackupModule()
  // The DAV transport lives in the shared vault library; the owner
  // provisioning call needs it, so the mounted service must carry it.
  const vaultModule = await loadVaultModule()
  const backupCaptureOptions = async () => {
    const facts = {
      profileDir: profile.dir,
      dshHome: profile.home,
      agentsHome: process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents'),
      approvedSourceRoots: [...settings.get().approvedSourceRoots],
      hostCwd: process.cwd(),
      hostHome: homedir(),
      excludePackages: [/dshsync/i],
    }
    if (typeof ports.hostAdapter?.readInventory === 'function') {
      try { facts.inventory = await ports.hostAdapter.readInventory() } catch { /* inventory stays unavailable */ }
    }
    if (typeof ports.hostAdapter?.pluginConfigs === 'function') {
      try { facts.pluginConfigs = await ports.hostAdapter.pluginConfigs(facts.inventory) } catch { /* portable configs stay unavailable */ }
    }
    return facts
  }
  const service = new DshSyncService(ctx, {
    settings, secrets, desktop, coordinator, stateDir, scheduler: null,
    backupModule,
    vaultModule,
    desktopPort: ports.port,
    backupCaptureOptions,
    dshVersion: desktop.version,
    runningHostProvider: ports.available && typeof ports.hostAdapter?.readInventory === 'function'
      ? async () => ({ pid: process.pid, bootId: hostBootId(), profileDir: profile.dir, inventory: await ports.hostAdapter.readInventory() })
      : null,
    roots: { 'dsh-home': profile.home, 'agents-home': process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents') },
    profileDir: profile.dir,
  })
  const scheduler = createFollowScheduler({
    poll: () => service.pollScheduled(),
    onResult: (result) => {
      if (isPlainObject(result) && result.status === 'unknown') {
        ctx.logger?.warn?.('dshsync: follow poll outcome is unknown; showing it as pending')
      }
    },
    onError: (error) => {
      ctx.logger?.warn?.(`dshsync: follow poll failed: ${error instanceof Error ? error.message : String(error)}`)
    },
  })
  service.scheduler = scheduler
  const backupScheduler = createBackupScheduler({ tick: () => service.backupTick() })
  service.backupScheduler = backupScheduler
  service.configureScheduler(settings.get())
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const updateSettings = settings.update
      if (ports.available && typeof coordinator.coordinator?.observeLocal === 'function') {
        editObserver = createEditObserver({
          ctx,
          observeLocal: () => coordinator.coordinator.observeLocal(),
          onError: () => ctx.logger?.warn?.('dshsync: local edit scan failed'),
        })
        settings.update = async patch => {
          const updated = await updateSettings(patch)
          editObserver?.configure(updated)
          return updated
        }
        editObserver.configure(settings.get())
      }
      return async () => {
        const observer = editObserver
        editObserver = undefined
        settings.update = updateSettings
        await observer?.dispose()
        await scheduler.dispose()
        await backupScheduler.dispose()
        await coordinator.coordinator?.dispose?.()
      }
    }, 'dshsync: edit observer, schedulers and coordinator disposal')
  }
  await service.armBackupTimer()
  // An async Cordis plugin must return void; the Service registers itself in its constructor.
  return undefined
}
