import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const STRING_LIST = /['"]([^'"]+)['"]/gu

function quotedValues(block) {
  const values = []
  for (const match of block.matchAll(STRING_LIST)) values.push(match[1])
  return values
}

/** Endpoint names the installed service declares, read from its own source. */
export function parseRemoteEndpoints(source) {
  const match = /REMOTE_ENDPOINTS\s*=\s*Object\.freeze\(\s*\[([\s\S]*?)\]/u.exec(source)
  return match === null ? [] : quotedValues(match[1])
}

/** Methods the client calls without an input wrapper. */
export function parseNoInputMethods(source) {
  const match = /NO_INPUT\s*=\s*new Set\(\[([\s\S]*?)\]\)/u.exec(source)
  return match === null ? [] : quotedValues(match[1])
}

/** The plugin client's exact wire frame: no-input methods vs an `input` wrapper. */
export function rpcPayload(method, args = {}, noInput = false) {
  return noInput ? { args: {} } : { args: { input: args ?? {} } }
}

/**
 * Read the contract from the package actually installed into the isolated profile,
 * so acceptance follows whatever the tarball ships instead of a copied list.
 */
export async function readInstalledContract({ profileDir, packageName = 'dshsync' }) {
  const packageDir = join(profileDir, 'node_modules', ...packageName.split('/'))
  const manifestPath = join(packageDir, 'package.json')
  if (!existsSync(manifestPath)) return { installed: false, reason: 'package not installed' }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const servicePath = join(packageDir, 'src', 'plugin', 'service.mjs')
  const clientPath = join(packageDir, 'src', 'client', 'client.js')
  const serviceSource = existsSync(servicePath) ? await readFile(servicePath, 'utf8') : ''
  const clientSource = existsSync(clientPath) ? await readFile(clientPath, 'utf8') : ''
  const endpoints = parseRemoteEndpoints(serviceSource)
  const noInput = parseNoInputMethods(clientSource)
  return {
    installed: true,
    packageDir,
    name: manifest.name,
    version: manifest.version,
    engines: manifest.engines ?? null,
    platformBundle: manifest.dsh?.bundle?.platforms ?? null,
    endpoints,
    noInput,
    coordinatorPresent: existsSync(join(packageDir, 'src', 'sync', 'index.mjs')),
    manifest: {
      dependencies: manifest.dependencies ?? {},
      peerDependencies: manifest.peerDependencies ?? {},
    },
  }
}

/** Whether the installed package carries the whole contracted surface. */
export function contractComplete(contract, required) {
  if (contract?.installed !== true) return { complete: false, missing: [...required] }
  const missing = required.filter(method => !contract.endpoints.includes(method))
  return { complete: missing.length === 0, missing }
}
