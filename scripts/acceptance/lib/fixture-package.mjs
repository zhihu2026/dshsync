import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Build a harmless local Cordis bundle that declares the same macOS Desktop
 * bundle shape as a real plugin. It gives acceptance exact-version install,
 * reinstall and rollback targets without touching the product under test.
 */
export function buildFixturePackage({ directory, name, version, rowId = name, marker = null, rowConfig = null }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const manifest = {
    name,
    version,
    description: 'DSHSYNC acceptance fixture bundle (no behaviour)',
    type: 'module',
    main: 'index.mjs',
    files: ['index.mjs', 'cordis.patch.yml'],
    engines: { dsh: '^0.2.2-rc.5' },
    dsh: { bundle: { platforms: ['darwin'], patch: './cordis.patch.yml' } },
  }
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
  const configBlock = rowConfig === null
    ? ''
    : `      config:\n${Object.entries(rowConfig).map(([key, value]) => `        ${key}: ${JSON.stringify(value)}\n`).join('')}`
  writeFileSync(join(directory, 'cordis.patch.yml'),
    `- insert:\n    - id: ${rowId}\n      name: ${name}\n${configBlock}`, { mode: 0o600 })
  const markerLine = marker === null ? '' : `export const marker = ${JSON.stringify(marker)}\n`
  writeFileSync(join(directory, 'index.mjs'),
    `export const name = ${JSON.stringify(name)}\n${markerLine}export function apply() {}\n`, { mode: 0o600 })
  return { directory, name, version, rowId, marker }
}

/**
 * A tarball that npm can pack but the plugin manager must reject at composition
 * time: its bundle patch points at a file the package does not contain.
 */
export function buildBrokenFixturePackage({ directory, name, version, rowId = name }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name,
    version,
    type: 'module',
    main: 'index.mjs',
    files: ['index.mjs'],
    engines: { dsh: '^0.2.2-rc.5' },
    dsh: { bundle: { platforms: ['darwin'], patch: './missing-patch.yml' } },
  }, null, 2) + '\n', { mode: 0o600 })
  writeFileSync(join(directory, 'index.mjs'), 'export function apply() {}\n', { mode: 0o600 })
  return { directory, name, version, rowId, broken: true }
}

/** Deterministic tarball name npm pack will produce for this package. */
export function fixtureTarballName(name, version) {
  return `${name.replace(/^@[^/]+\//u, '').replaceAll('/', '-')}-${version}.tgz`
}

/** Pack one fixture package into a disposable destination and return its tarball path. */
export function packFixturePackage(fixture, destination) {
  mkdirSync(destination, { recursive: true, mode: 0o700 })
  execFileSync('npm', ['pack', fixture.directory, '--pack-destination', destination, '--silent'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const tarball = join(destination, fixtureTarballName(fixture.name, fixture.version))
  if (!existsSync(tarball)) throw new Error(`npm pack did not produce ${tarball}`)
  return tarball
}

/** The installed app's own CLI arguments for one exact local tarball. */
export function installCommandArguments(tarball) {
  return ['plugin', '--profile', 'desktop', 'add', tarball]
}

/** The installed app's own CLI arguments to remove a package by name. */
export function removeCommandArguments(name) {
  return ['plugin', '--profile', 'desktop', 'remove', name]
}
