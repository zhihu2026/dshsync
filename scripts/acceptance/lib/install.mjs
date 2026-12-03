import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { installCommandArguments, removeCommandArguments } from './fixture-package.mjs'
import { waitForProductStatus } from './owner.mjs'

const run = promisify(execFile)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

export function readPackageArtifact(tarball) {
  const path = realpathSync(tarball)
  const manifest = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json']))
  const match = /^0\.1\.(\d+)(?:-[0-9A-Za-z.-]+)?$/u.exec(manifest.version)
  if (manifest.name !== 'dshsync' || match === null) throw new Error('expected a dshsync 0.1.x installable tarball')
  return {
    path,
    version: manifest.version,
    formatVersion: Number(match[1]) < 4 ? 1 : 2,
    packageSha256: sha256(readFileSync(path)),
  }
}

export function verifyInstalledArtifact(contract, artifact) {
  if (contract?.name !== 'dshsync' || contract.version !== artifact.version) {
    throw new Error(`expected installed dshsync ${artifact.version}; observed ${String(contract?.version)}`)
  }
  const files = ['package.json', 'src/plugin/service.mjs', 'src/client/client.js', 'src/sync/index.mjs', 'src/snapshot/native/anchor-read']
  if (artifact.formatVersion === 2) files.push('src/plan/replica.mjs')
  if (sha256(readFileSync(artifact.path)) !== artifact.packageSha256) throw new Error('tarball changed after its initial SHA-256 check')
  for (const file of files) {
    const packaged = execFileSync('tar', ['-xOzf', artifact.path, `package/${file}`], { maxBuffer: 8 * 1024 * 1024 })
    if (!readFileSync(join(contract.packageDir, file)).equals(packaged)) throw new Error(`installed ${file} differs from the tarball`)
  }
  return { version: contract.version, packageSha256: artifact.packageSha256, installed: true }
}

export async function waitForInstalledService(rpcForTimeout, artifact, hostId) {
  return waitForProductStatus({ hostId: `${hostId} dshsync ${artifact.version}`, read: async timeoutMs => {
    const rpc = rpcForTimeout(timeoutMs)
    const status = await rpc.status()
    if (status.coordinator?.available !== true) {
      const detail = status.coordinator?.message ?? status.coordinator?.reason ?? 'unknown'
      throw new Error(`${hostId} dshsync ${artifact.version} coordinator unavailable: ${detail}`)
    }
    const backup = await rpc.call('backupStatus')
    const format = Object.hasOwn(backup, 'import') ? 2 : 1
    if (format !== artifact.formatVersion) {
      throw Object.assign(new Error(`expected protocol ${artifact.formatVersion}, running protocol ${format}`), { code: 'old-service-running' })
    }
    return status
  } })
}

export class InstallError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'InstallError'
    this.code = code
    this.details = details
  }
}

/** The installed application's own CLI; never the PATH `dsh`. */
export function appCli(appPath) {
  return join(appPath, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
}

/** Run one bundled-CLI command inside an isolated instance home with the app quit. */
export async function runAppCli({ instance, cliPath = appCli(instance.appPath), args, timeoutMs = 240_000, envExtra = {} }) {
  const command = cliPath
  if (!existsSync(command)) throw new InstallError('cli-missing', `no bundled CLI at ${command}`)
  try {
    const result = await run(command, args, {
      env: {
        ...process.env,
        DSH_HOME: instance.home,
        DSH_AGENTS_HOME: instance.agents,
        ...envExtra,
      },
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    })
    return { code: 0, stdout: result.stdout, stderr: result.stderr, args }
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? String(error.message ?? error),
      args,
    }
  }
}

/** Read the profile manifest the Desktop owns; installation must appear in its bundle list. */
export function readProfileManifest(profileDir) {
  const manifestPath = join(profileDir, 'package.json')
  if (!existsSync(manifestPath)) return null
  try {
    return JSON.parse(process.getBuiltinModule('node:fs').readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
}

/** Whether a package is in the profile's dependency map and bundle list after install. */
export function installedPackageState(profileDir, packageName) {
  const manifest = readProfileManifest(profileDir)
  if (manifest === null) return { manifest: null, dependency: null, bundle: false, version: null }
  const installedManifestPath = join(profileDir, 'node_modules', ...packageName.split('/'), 'package.json')
  let version = null
  if (existsSync(installedManifestPath)) {
    try {
      version = JSON.parse(process.getBuiltinModule('node:fs').readFileSync(installedManifestPath, 'utf8')).version ?? null
    } catch {
      version = null
    }
  }
  const bundles = manifest.dsh?.profile?.bundles ?? []
  return {
    manifest,
    dependency: manifest.dependencies?.[packageName] ?? null,
    bundle: bundles.includes(packageName.replace(/^@[^/]+\//u, '')) || bundles.includes(packageName),
    version,
  }
}

/**
 * Install one exact local tarball through the bundled CLI while the app is stopped,
 * then verify the profile really lists the package and its exact version.
 */
export async function installExactTarball({ instance, tarball, packageName, allowVersion, timeoutMs, envExtra = {} }) {
  const args = installCommandArguments(tarball)
  if (allowVersion !== undefined) {
    const exemption = await runAppCli({
      instance,
      args: ['plugin', 'allow-version', `${packageName}@${allowVersion}`, '--dsh-version', String(instance.appVersion), '--accept-risk'],
    })
    if (exemption.code !== 0) {
      throw new InstallError('exemption-rejected', `CLI refused the exact version exemption: ${exemption.stderr.slice(0, 400)}`, { args: exemption.args })
    }
  }
  const result = await runAppCli({ instance, args, timeoutMs, envExtra })
  if (result.code !== 0) {
    throw new InstallError('cli-failed', `plugin add exited ${String(result.code)}: ${result.stderr.slice(-600)}`, { args: result.args })
  }
  const state = installedPackageState(instance.profilePath, packageName)
  if (state.dependency === null) throw new InstallError('not-installed', `${packageName} is not a profile dependency after install`)
  if (!state.bundle) throw new InstallError('not-bundled', `${packageName} was installed but is absent from dsh.profile.bundles`)
  return { ...state, version: state.version, stdout: result.stdout, stderr: result.stderr }
}

/** Install a fixture/plugin tarball that is deliberately broken; the profile must stay usable. */
export async function installRejectedTarball({ instance, tarball, timeoutMs }) {
  const result = await runAppCli({ instance, args: installCommandArguments(tarball), timeoutMs })
  return result
}

/** Remove one package through the bundled CLI. */
export async function removePackage({ instance, packageName, timeoutMs }) {
  const result = await runAppCli({ instance, args: removeCommandArguments(packageName), timeoutMs })
  if (result.code !== 0) throw new InstallError('remove-failed', `plugin remove exited ${String(result.code)}: ${result.stderr.slice(-600)}`)
  return result
}
