import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * macOS Desktop admission for the DSHSYNC bundle.
 *
 * The install gate (`dsh.bundle.platforms`) refuses non-Darwin hosts before a
 * profile is composed, and the bundle patch's `!!js` guard refuses every
 * profile that is not the Desktop one. `mountDecision` is the same decision in
 * code, so the Host plugin body and the tests share one source of truth.
 * @module dshsync/plugin/desktop
 */

/** The only host platform this package supports. */
export const DESKTOP_PLATFORM = 'darwin'

/** The only DSH profile this package mounts in. */
export const DESKTOP_PROFILE = 'desktop'

/**
 * Whether a profile name is the packaged Desktop profile.
 * @param {unknown} name - `profileContext.name`, or undefined when no profile is composed.
 * @returns {boolean} true only for the exact `desktop` name.
 */
export function isDesktopProfile(name) {
  return name === DESKTOP_PROFILE
}

/**
 * Whether a Node platform is the supported macOS Desktop host.
 * @param {unknown} platform - `process.platform`.
 * @returns {boolean} true only for `darwin`.
 */
export function isSupportedPlatform(platform) {
  return platform === DESKTOP_PLATFORM
}

/**
 * Decide whether this plugin may mount and why it was refused.
 * @param {object} facts - launch facts from the Host.
 * @returns {object} mount and reason.
 */
export function mountDecision({ profileName, platform } = {}) {
  if (!isSupportedPlatform(platform)) return { mount: false, reason: 'not-macos' }
  if (!isDesktopProfile(profileName)) return { mount: false, reason: 'not-desktop-profile' }
  return { mount: true, reason: null }
}

/**
 * Read the installed Desktop runtime descriptor (version + host protocol).
 * @param {{ installAnchor?: string, resourcesPath?: string, explicitPath?: string }} facts - filesystem facts.
 * @returns {Promise<{ version: string, hostProtocolVersion: number } | null>} validated release facts.
 */
export async function readDesktopRuntime({ installAnchor, resourcesPath = process.resourcesPath, explicitPath } = {}) {
  const candidates = []
  if (typeof explicitPath === 'string' && explicitPath.length > 0) candidates.push(explicitPath)
  if (typeof process.env.DSH_DESKTOP_RUNTIME === 'string' && process.env.DSH_DESKTOP_RUNTIME.length > 0) candidates.push(process.env.DSH_DESKTOP_RUNTIME)
  if (typeof installAnchor === 'string' && installAnchor.length > 0) {
    const dir = dirname(installAnchor)
    candidates.push(join(dir, 'desktop-runtime.json'), join(dir, 'dsh', 'desktop-runtime.json'), join(dirname(dir), 'desktop-runtime.json'))
  }
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    candidates.push(join(resourcesPath, 'app.asar', 'dsh', 'desktop-runtime.json'))
  }
  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate, 'utf8')
      const document = JSON.parse(text)
      const release = document?.release ?? document
      if (typeof release?.version === 'string' && typeof release?.hostProtocolVersion === 'number') {
        return { version: release.version, hostProtocolVersion: release.hostProtocolVersion }
      }
    } catch {
      // Try the next installed descriptor location.
    }
  }
  return null
}

/**
 * Read the trusted runtime version. `getDshRuntimeVersion()` from app-boot is
 * the authority for compatibility gates; `DSH_CLIENT_VERSION` is the shell's
 * injected identity and is only a fallback for compositions where the app-boot
 * module is not importable from a bare test process.
 * @returns {Promise<string | null>} the runtime version, or null when unknown.
 */
export async function readRuntimeVersion() {
  try {
    const appBoot = await import('@deepseek-ai/dsh-app-boot')
    if (typeof appBoot.getDshRuntimeVersion === 'function') return appBoot.getDshRuntimeVersion()
  } catch {
    // A bare workspace test has no runtime tree; the shell identity is next.
  }
  const injected = process.env.DSH_CLIENT_VERSION
  return typeof injected === 'string' && injected.length > 0 ? injected : null
}
