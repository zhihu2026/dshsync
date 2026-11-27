/**
 * Host-side Desktop wiring for M6.
 *
 * M7 collects the real ctx services, profile facts, roots and runtime identity,
 * builds M5's `hostAdapterFromContext`, then asks M6's `createDesktopPort` for
 * the port the coordinator consumes. Nothing is stubbed: a missing dependency
 * yields an explicit `unavailable` fact that the coordinator surfaces as
 * `desktop-unavailable`, never a fake successful sync.
 * @module dshsync/plugin/ports
 */

import { homedir } from 'node:os'
import { hostBootId } from './boot.mjs'
import { join } from 'node:path'

const DESKTOP_MODULE = new URL('../desktop/index.mjs', import.meta.url).href
const SNAPSHOT_MODULE = new URL('../snapshot/index.mjs', import.meta.url).href
const SYNC_MODULE = new URL('../sync/index.mjs', import.meta.url).href

/**
 * Build the Desktop port from the live Host services.
 * @param {{
 *   ctx: object,
 *   profile: object,
 *   desktop: { version?: string, hostProtocolVersion?: number },
 *   stateDir: string,
 *   importModule?: (url: string) => Promise<object>,
 * }} input - live facts.
 * @returns {Promise<{ available: boolean, reason: string | null, port?: object, hostAdapter?: object }>}
 */
export async function loadDesktopPort({ ctx, profile, desktop, stateDir, approvedSourceRoots = [], hostCwd, hostHome, capture, importModule = url => import(url) }) {
  const roots = {
    'dsh-home': profile?.home,
    'agents-home': process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents'),
  }
  if (typeof roots['dsh-home'] !== 'string' || roots['dsh-home'].length === 0) {
    return { available: false, reason: 'profile-home-missing' }
  }
  const services = {
    pluginManager: ctx.get('pluginManager'),
    configEditor: ctx.get('configEditor'),
    pluginInventory: ctx.get('pluginInventory'),
    loader: ctx.get('loader'),
    pluginPackages: ctx.get('pluginPackages'),
  }
  if (services.pluginManager === undefined || services.configEditor === undefined || services.pluginInventory === undefined) {
    return { available: false, reason: 'host-services-unavailable' }
  }

  let desktopModule
  let snapshotModule
  let syncModule
  try {
    desktopModule = await importModule(DESKTOP_MODULE)
  } catch (error) {
    return { available: false, reason: 'desktop-adapter-not-installed', error }
  }
  try {
    snapshotModule = await importModule(SNAPSHOT_MODULE)
  } catch (error) {
    return { available: false, reason: 'snapshot-module-not-installed', error }
  }
  try {
    syncModule = await importModule(SYNC_MODULE)
  } catch (error) {
    return { available: false, reason: 'sync-module-not-installed', error }
  }
  if (typeof desktopModule.createDesktopHostAdapter !== 'function' && typeof desktopModule.hostAdapterFromContext !== 'function') {
    return { available: false, reason: 'desktop-adapter-factory-missing' }
  }
  if (typeof snapshotModule.captureSnapshot !== 'function' || typeof snapshotModule.projectSnapshot !== 'function') {
    return { available: false, reason: 'snapshot-factory-missing' }
  }
  if (typeof syncModule.createDesktopPort !== 'function') {
    return { available: false, reason: 'desktop-port-factory-missing' }
  }

  try {
    const facts = {
      services: {
        pluginManager: services.pluginManager,
        configEditor: services.configEditor,
        pluginInventory: services.pluginInventory,
        loader: services.loader,
        pluginPackages: services.pluginPackages,
      },
      profileContext: profile,
      dshVersion: desktop.version,
      hostProtocolVersion: desktop.hostProtocolVersion,
      hmr: ctx.get('hmr') !== undefined,
      roots,
      bootId: hostBootId(),
      hostCwd: typeof hostCwd === 'string' ? hostCwd : undefined,
      hostHome: typeof hostHome === 'string' ? hostHome : undefined,
      excludePackages: [/dshsync/i],
    }
    const hostAdapter = typeof desktopModule.createDesktopHostAdapter === 'function'
      ? await desktopModule.createDesktopHostAdapter(facts)
      : await desktopModule.hostAdapterFromContext({ ctx, ...facts })
    const port = await syncModule.createDesktopPort({
      hostAdapter,
      captureSnapshot: snapshotModule.captureSnapshot,
      projectSnapshot: snapshotModule.projectSnapshot,
      createDesktopTransaction: desktopModule.createDesktopTransaction,
      hostCwd: typeof hostCwd === 'string' ? hostCwd : undefined,
      hostHome: typeof hostHome === 'string' ? hostHome : undefined,
      capture: typeof capture === 'function' ? capture : () => ({ approvedSourceRoots: [...approvedSourceRoots], ...(typeof hostCwd === 'string' ? { hostCwd } : {}), ...(typeof hostHome === 'string' ? { hostHome } : {}) }),
      roots,
      stageRoot: join(stateDir, 'stage'),
      profileDir: profile.dir,
    })
    return { available: true, reason: null, port, hostAdapter }
  } catch (error) {
    return { available: false, reason: 'desktop-port-build-failed', error }
  }
}
