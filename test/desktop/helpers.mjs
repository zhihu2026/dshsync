// Isolated Desktop profile fixtures for the M5 transaction tests.
// Nothing here touches the real DSH home, the installed app, or the PATH `dsh`.
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { stagedPackageFingerprint } from '../../src/desktop/fingerprint.mjs'
import { readRowConfigValues } from '../../src/desktop/yaml.mjs'

export const RELEASE = Object.freeze({
  version: '0.2.2-rc.5',
  tag: 'dsh-v0.2.2-rc.5',
  commit: '9c2670d3',
  hostProtocolVersion: 4,
  pnpm: '11.28.5',
})

const BASE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function digestFile(text) {
  return `sha256:${sha256(text)}`
}

export const hashPackageTree = stagedPackageFingerprint

/** A comparable snapshot of every entry under a directory, including symlink targets. */
export async function snapshotTree(root) {
  const entries = {}
  const walk = async (directory, prefix) => {
    let names
    try { names = await readdir(directory, { withFileTypes: true }) } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    for (const entry of names.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
      const absolutePath = join(directory, entry.name)
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      const info = await lstat(absolutePath)
      if (info.isSymbolicLink()) entries[rel] = { kind: 'symlink', target: await readlink(absolutePath) }
      else if (info.isDirectory()) { entries[rel] = { kind: 'directory' }; await walk(absolutePath, rel) }
      else if (info.isFile()) {
        entries[rel] = { kind: 'file', mode: info.mode & 0o777, digest: digestFile(await readFile(absolutePath)) }
      }
    }
  }
  await walk(root, '')
  return entries
}

function readRowDisabled(patch, id) {
  let inRow = false
  for (const line of patch.split('\n')) {
    if (/^- id:\s*/.test(line)) {
      if (inRow) break
      if (line.trim() === `- id: ${id}`) inRow = true
      continue
    }
    if (inRow) {
      const match = /^ {2}disabled:\s*(true|false)$/.exec(line)
      if (match !== null) return match[1] === 'true'
    }
  }
  return undefined
}

function readRowName(patch, id) {
  const match = new RegExp(`^- id:\\s*${id.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*$\\n(?:  .*\\n)*?  name:\\s*(.*)$`, 'm').exec(patch)
  if (match === null) return undefined
  return match[1].trim().replace(/^"|^'|"$|'$/g, '')
}

export function changedEntries(before, after) {
  const changed = []
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.push(key)
  }
  return changed.sort()
}

/** Minimal profile-format lockfile the fixture package manager reads and writes. */
function serializeLockfile(dependencies) {
  const lines = ['lockfileVersion: \'9.0\'', 'importers:', '  .:', '    dependencies:']
  for (const entry of dependencies) {
    // pnpm quotes a scoped name: a plain YAML scalar cannot start with `@`.
    const key = entry.name.startsWith('@') ? `'${entry.name}'` : entry.name
    lines.push(`      ${key}:`, `        specifier: ${entry.specifier}`, `        version: ${entry.version}`)
  }
  lines.push('packages: {}', '')
  return lines.join('\n')
}

function unquoteLockKey(text) {
  return text.length > 1 && text.startsWith("'") && text.endsWith("'") ? text.slice(1, -1) : text
}

function parseLockfile(text) {
  const dependencies = []
  let inDependencies = false
  let current
  for (const line of text.split('\n')) {
    if (/^ {4}dependencies:$/.test(line)) { inDependencies = true; continue }
    if (inDependencies && /^ {6}[^ ].*:$/.test(line)) {
      if (current !== undefined) dependencies.push(current)
      current = { name: unquoteLockKey(line.trim().slice(0, -1)) }
      continue
    }
    if (inDependencies && current !== undefined && /^ {8}(specifier|version): /.test(line)) {
      const key = line.trim().slice(0, line.trim().indexOf(':'))
      const value = line.trim().slice(line.trim().indexOf(':') + 1).trim()
      current[key] = value
      continue
    }
    if (inDependencies && !/^ {6,}/.test(line)) {
      if (current !== undefined) dependencies.push(current)
      current = undefined
      inDependencies = false
    }
  }
  if (current !== undefined) dependencies.push(current)
  return dependencies
}

function parseAllowBuilds(text) {
  const keys = new Set()
  let inBuilds = false
  for (const line of text.split('\n')) {
    if (/^allowBuilds:\s*$/.test(line)) { inBuilds = true; continue }
    if (inBuilds) {
      const match = /^ {2}(.+?):\s*(.*)$/.exec(line)
      if (match !== null && match[2].trim() === 'true') { keys.add(match[1].trim()); continue }
      if (/^\S/.test(line)) inBuilds = false
    }
  }
  return keys
}

/** A deterministic package-manager stand-in: no registry, no network, no PATH lookup. */
export class FixtureRunner {
  constructor(fixture) {
    this.fixture = fixture
    this.calls = []
    this.entries = fixture.packages
    this.localMappings = fixture.localMappings
    this.cliVersion = RELEASE.version
    this.pnpmVersion = RELEASE.pnpm
    this.failAdd = []
    this.failFrozen = []
    this.installDrift = undefined
  }

  log() {
    return this.calls.map((call) => ({ command: call.command, args: [...call.args], cwd: call.cwd }))
  }

  lookupDef(name, version) {
    const def = this.entries.get(name)
    if (def === undefined) return undefined
    const specific = def.versions?.[version]
    if (specific !== undefined) return { ...def, ...specific, name, version }
    if (def.version === version) return { ...def, name, version }
    return undefined
  }

  recordedEntry(name, specifier) {
    const npmAlias = /^npm:(@[^@/]+\/[^@]+|[^@]+)@([0-9A-Za-z.-]+)$/.exec(specifier)
    if (npmAlias !== null) {
      const def = this.lookupDef(npmAlias[1], npmAlias[2])
      if (def === undefined) throw new Error(`ERR_PNPM_NO_MATCHING_VERSION: ${name}@${specifier}`)
      return { name, packageName: npmAlias[1], version: npmAlias[2], specifier, def }
    }
    if (specifier.startsWith('link:') || specifier.startsWith('file:') || specifier.startsWith('git+') || /^git@/.test(specifier)) {
      return this.resolveSpec(specifier)
    }
    const def = this.lookupDef(name, specifier)
    if (def === undefined) throw new Error(`ERR_PNPM_NO_MATCHING_VERSION: ${name}@${specifier}`)
    return { name, version: specifier, specifier, def }
  }

  resolveSpec(spec) {
    const alias = /^(@[^@/]+\/[^@]+|[^@]+)@npm:(@[^@/]+\/[^@]+|[^@]+)@([0-9A-Za-z.-]+)$/.exec(spec)
    if (alias !== null) {
      const def = this.lookupDef(alias[2], alias[3])
      if (def === undefined || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(alias[3])) throw new Error(`ERR_PNPM_NO_MATCHING_VERSION: ${spec}`)
      return { name: alias[1], packageName: alias[2], version: alias[3], specifier: spec, def }
    }
    if (spec.startsWith('link:') || spec.startsWith('file:')) {
      const path = resolve(spec.slice(spec.indexOf(':') + 1))
      const local = this.localMappings.get(path)
      if (local === undefined) throw new Error(`ERR_PNPM_NO_MATCHING_VERSION: ${spec}`)
      return { name: local.name, version: local.version, specifier: spec, localPath: path, def: local }
    }
    if (spec.startsWith('git+') || /^git@/.test(spec)) {
      const hash = spec.indexOf('#')
      const commit = hash === -1 ? '' : spec.slice(hash + 1)
      const found = [...this.entries.values()].find((def) => def.gitCommit === commit && def.version !== undefined)
      if (found === undefined || !/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`ERR_PNPM_NO_MATCHING_VERSION: ${spec}`)
      return { name: found.name, version: found.version, specifier: spec, def: { ...found, git: true, gitCommit: commit }, git: true }
    }
    if (spec.includes('@')) {
      const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@')
      const name = spec.slice(0, at)
      const version = spec.slice(at + 1)
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`ERR_PNPM_NO_MATCHING_VERSION: ${spec}`)
      const def = this.lookupDef(name, version)
      if (def === undefined) throw new Error(`ERR_PNPM_NO_MATCHING_VERSION: ${spec}`)
      return { name, version, specifier: spec, def }
    }
    throw new Error(`ERR_PNPM_NO_MATCHING_VERSION: ${spec}`)
  }

  buildKey(entry) {
    if (entry.def.git === true) return `${entry.name}@git+${entry.def.url}#${entry.def.gitCommit}`
    return entry.def.buildKey ?? entry.name
  }

  async checkBuilds(cwd, entries) {
    const workspace = await readFile(join(cwd, 'pnpm-workspace.yaml'), 'utf8').catch(() => '')
    const allowBuilds = parseAllowBuilds(workspace)
    const pending = []
    for (const entry of entries) {
      if (entry.def.buildScripts !== true) continue
      const key = this.buildKey(entry)
      if (!allowBuilds.has(key)) pending.push(key)
    }
    return pending
  }

  async materialize(cwd, entries) {
    await rm(join(cwd, 'node_modules'), { recursive: true, force: true })
    for (const entry of entries) {
      const target = join(cwd, 'node_modules', entry.name)
      await mkdir(dirname(target), { recursive: true })
      if (entry.localPath !== undefined) {
        await symlink(entry.localPath, target, 'junction')
        continue
      }
      const def = entry.def
      await mkdir(target, { recursive: true })
      const installedVersion = this.installDrift?.[entry.name] ?? def.installVersion ?? entry.version
      const manifest = {
        name: entry.packageName ?? entry.name,
        version: installedVersion,
        ...(def.bundle === false ? {} : { dsh: { bundle: { patch: 'cordis.patch.yml' } } }),
        ...(def.gitCommit === undefined ? {} : { gitHead: def.gitCommit }),
      }
      await writeFile(join(target, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
      await writeFile(join(target, 'index.js'), `export default ${JSON.stringify(entry.packageName ?? entry.name)}\n`)
      if (def.bundle !== false) await writeFile(join(target, 'cordis.patch.yml'), '[]\n')
    }
  }

  async writeLockfile(cwd, entries) {
    const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
    const dependencies = []
    for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
      const resolved = this.recordedEntry(name, specifier)
      dependencies.push({ name, specifier, version: resolved.version })
    }
    await writeFile(join(cwd, 'pnpm-lock.yaml'), serializeLockfile(dependencies))
  }

  async run({ command, args, cwd }) {
    this.calls.push({ command, args: [...args], cwd })
    if (args.length === 1 && args[0] === '--version') {
      const version = command === this.fixture.cliPath ? this.cliVersion : this.pnpmVersion
      return { exitCode: 0, stdout: `${version}\n`, stderr: '' }
    }
    if (args[0] === 'add') {
      const specs = args.slice(1).filter((argument) => !argument.startsWith('-'))
      if (this.failAdd.length > 0) {
        const failure = this.failAdd.shift()
        return { exitCode: 1, stdout: '', stderr: failure.message ?? 'ERR_PNPM_NO_MATCHING_VERSION: unavailable\n' }
      }
      let entries
      try { entries = specs.map((spec) => this.resolveSpec(spec)) }
      catch (error) { return { exitCode: 1, stdout: '', stderr: `${error.message}\n` } }
      const pending = await this.checkBuilds(cwd, entries)
      if (pending.length > 0) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `ERR_PNPM_IGNORED_BUILD_SCRIPTS\nallowBuilds:\n${pending.map((key) => `  ${key}: true`).join('\n')}\n`,
        }
      }
      await this.materialize(cwd, entries)
      await this.writeLockfile(cwd, entries)
      return { exitCode: 0, stdout: `added ${String(entries.length)} package(s)\n`, stderr: '' }
    }
    if (args[0] === 'install') {
      if (args.includes('--lockfile-only')) {
        const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
        const entries = []
        for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
          try { entries.push(this.recordedEntry(name, specifier)) }
          catch (error) { return { exitCode: 1, stdout: '', stderr: `${error.message}\n` } }
        }
        await this.writeLockfile(cwd, entries)
        return { exitCode: 0, stdout: 'lockfile updated\n', stderr: '' }
      }
      const frozen = args.includes('--frozen-lockfile')
      if (frozen) {
        if (this.failFrozen.length > 0) {
          const failure = this.failFrozen.shift()
          failure.onFailure?.()
          return { exitCode: 1, stdout: '', stderr: failure.message ?? 'ERR_PNPM_FETCH_404: unavailable\n' }
        }
        const lockfile = parseLockfile(await readFile(join(cwd, 'pnpm-lock.yaml'), 'utf8'))
        const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
        for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
          const locked = lockfile.find((entry) => entry.name === name)
          if (locked === undefined || locked.specifier !== specifier) {
            return { exitCode: 1, stdout: '', stderr: 'ERR_PNPM_OUTDATED_LOCKFILE\n' }
          }
        }
        const entries = []
        for (const locked of lockfile) {
          try { entries.push({ ...this.recordedEntry(locked.name, locked.specifier), version: locked.version }) }
          catch (error) { return { exitCode: 1, stdout: '', stderr: `${error.message}\n` } }
        }
        const previousDrift = this.installDrift
        if (this.frozenDrift !== undefined) this.installDrift = this.frozenDrift
        try { await this.materialize(cwd, entries) } finally { this.installDrift = previousDrift }
        return { exitCode: 0, stdout: 'done\n', stderr: '' }
      }
      const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
      const entries = []
      for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
        try { entries.push(this.recordedEntry(name, specifier)) }
        catch (error) { return { exitCode: 1, stdout: '', stderr: `${error.message}\n` } }
      }
      await this.materialize(cwd, entries)
      await this.writeLockfile(cwd, entries)
      return { exitCode: 0, stdout: 'done\n', stderr: '' }
    }
    return { exitCode: 1, stdout: '', stderr: `unsupported fixture command: ${args.join(' ')}\n` }
  }
}

export async function makeFixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dshsync-m5-'))
  const appDir = join(root, 'DeepSeek Harness.app')
  const resources = join(appDir, 'Contents', 'Resources')
  const cliPath = join(resources, 'runtime', 'cli', 'bin', 'dsh')
  const pnpmPath = join(resources, 'runtime', 'pnpm', 'bin', 'pnpm')
  const descriptorPath = join(resources, 'desktop-runtime.json')
  const dshHome = join(root, 'home', '.dsh')
  const agentsHome = join(root, 'home', '.agents')
  const profileDir = join(dshHome, 'profiles', 'desktop')
  const stageRoot = join(root, 'stage')
  const credentialsPath = join(dshHome, '.credentials.yaml')

  await mkdir(dirname(cliPath), { recursive: true })
  await mkdir(dirname(pnpmPath), { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(agentsHome, { recursive: true })
  await mkdir(stageRoot, { recursive: true })
  await writeFile(cliPath, '#!/bin/sh\nprintf \'%s\\n\' "0.2.2-rc.5"\n')
  await writeFile(pnpmPath, '#!/bin/sh\nprintf \'%s\\n\' "11.28.5"\n')
  await chmod(cliPath, 0o755)
  await chmod(pnpmPath, 0o755)
  await writeFile(descriptorPath, `${JSON.stringify({ schemaVersion: 1, release: {
    version: RELEASE.version, hostProtocolVersion: RELEASE.hostProtocolVersion, nodeVersion: '24.21.0', pnpmVersion: RELEASE.pnpm,
  } }, null, 2)}\n`)
  await writeFile(credentialsPath, 'client-connection:\n  browser-session: fixture-credential-value\n')

  const packages = new Map(Object.entries({
    'dsh-old-bundle': { name: 'dsh-old-bundle', version: '1.0.0', bundle: true, content: 'old' },
    'dsh-new-bundle': { name: 'dsh-new-bundle', version: '2.0.0', bundle: true, content: 'new' },
    'dsh-other-bundle': { name: 'dsh-other-bundle', version: '1.0.0', bundle: true, content: 'other' },
    'dsh-build-bundle': { name: 'dsh-build-bundle', version: '1.0.0', bundle: true, buildScripts: true },
    ...options.packages ?? {},
  }))

  const initialDependencies = options.initialDependencies ?? { 'dsh-old-bundle': '1.0.0' }
  const initialManifest = {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: initialDependencies,
    dsh: { profile: { bundles: [...BASE_BUNDLES, 'dsh-old-bundle'] } },
  }
  const initialPatch = options.patch ?? [
    '# fixture profile patch layer',
    '- id: old-plugin',
    '  name: "dsh-old-bundle"',
    '  config:',
    '    enabled: true',
    '    deviceWidget: keep-me',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    apiKeyEnv: ZAI_CODING_CN_KEY',
    '    providers:',
    '      zai:',
    '        reasoning: high',
    '',
  ].join('\n')
  const workspace = [
    'packages:',
    '  - .',
    '',
    'nodeLinker: hoisted',
    'autoInstallPeers: false',
    'allowBuilds:',
    '  old-build: true',
    '',
  ].join('\n')

  await writeFile(join(profileDir, 'package.json'), `${JSON.stringify(initialManifest, null, 2)}\n`)
  await writeFile(join(profileDir, 'cordis.patch.yml'), initialPatch)
  await writeFile(join(profileDir, 'pnpm-workspace.yaml'), workspace)
  await writeFile(join(profileDir, 'cordis.yml'), '[]\n')

  const fixture = {
    root, appDir, cliPath, pnpmPath, descriptorPath, dshHome, agentsHome, profileDir, stageRoot, credentialsPath,
    packages,
    localMappings: new Map(Object.entries(options.localMappings ?? {})),
    builtins: BASE_BUNDLES,
    async file(path) { return readFile(join(profileDir, path), 'utf8') },
    async write(path, text) { await writeFile(join(profileDir, path), text) },
    async snapshot() { return snapshotTree(profileDir) },
    async credentialsSnapshot() { return { credentials: digestFile(await readFile(credentialsPath)) } },
  }
  fixture.runner = new FixtureRunner(fixture)
  const seeded = []
  for (const [name, specifier] of Object.entries(initialDependencies)) seeded.push(fixture.runner.recordedEntry(name, specifier))
  await fixture.runner.materialize(profileDir, seeded)
  await fixture.runner.writeLockfile(profileDir, seeded)
  fixture.packageFingerprint = async function packageFingerprint(name, version) {
    const directory = await mkdtemp(join(tmpdir(), 'dshsync-pkg-'))
    try {
      const resolved = fixture.runner.resolveSpec(`${name}@${version}`)
      await mkdir(join(directory, 'node_modules'), { recursive: true })
      const inner = await mkdtemp(join(directory, 'node_modules', '.tmp-'))
      await rm(inner, { recursive: true, force: true })
      await fixture.runner.materialize(directory, [resolved])
      return await hashPackageTree(join(directory, 'node_modules', name))
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  fixture.inventory = async function inventory(overrides = {}) {
    const manifest = JSON.parse(await fixture.file('package.json'))
    const bundles = manifest.dsh?.profile?.bundles ?? []
    const plugins = []
    for (const name of bundles) {
      if (fixture.builtins.includes(name)) {
        plugins.push({ name, slot: name, version: RELEASE.version, source: { kind: 'built-in' }, enabled: true, active: true, fiberPhase: 'active', entryId: `builtin:${name}`, moduleName: name })
        continue
      }
      let manifestJson
      try { manifestJson = JSON.parse(await readFile(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')) } catch { manifestJson = undefined }
      const info = await lstat(join(profileDir, 'node_modules', name)).catch(() => undefined)
      const source = info?.isSymbolicLink() === true ? { kind: 'local' }
        : manifestJson?.gitHead === undefined
          ? { kind: 'registry', name: manifestJson?.name ?? name, version: manifestJson?.version, ...(manifestJson?.name !== undefined && manifestJson.name !== name ? { alias: name } : {}) }
          : { kind: 'git', url: fixture.packages.get(name)?.url, commit: manifestJson.gitHead }
      const loadedVersion = manifestJson?.version ?? null
      plugins.push({
        name: manifestJson?.name ?? name, slot: name, version: loadedVersion, source,
        enabled: true, active: true, fiberPhase: 'active', entryId: `entry:${name}`, moduleName: name,
        loadedVersion, loadedPackageName: manifestJson?.name ?? name, loadedOriginVerified: manifestJson !== undefined,
        contentFingerprint: manifestJson === undefined
          ? undefined : await hashPackageTree(join(profileDir, 'node_modules', name)),
      })
    }
    for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
      if (bundles.includes(name)) continue
      let manifestJson
      try { manifestJson = JSON.parse(await readFile(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')) } catch { manifestJson = undefined }
      const loadedVersion = manifestJson?.version ?? null
      plugins.push({
        name: manifestJson?.name ?? name, slot: name, version: loadedVersion,
        source: { kind: 'registry', name: manifestJson?.name ?? name, version: manifestJson?.version },
        enabled: false, active: false, fiberPhase: 'pending', entryId: `entry:${name}`, moduleName: name,
        loadedVersion, loadedPackageName: manifestJson?.name ?? name, loadedOriginVerified: manifestJson !== undefined,
        contentFingerprint: manifestJson === undefined ? undefined : await hashPackageTree(join(profileDir, 'node_modules', name)),
      })
    }
    const patch = await fixture.file('cordis.patch.yml').catch(() => '')
    const rowIds = [...patch.matchAll(/^-\s+id:\s*(\S+)/gm)].map((match) => match[1])
    const rows = rowIds.map((id) => ({
      id, entryId: `entry:${id}`,
      name: readRowName(patch, id) ?? id,
      disabled: fixture.rowDisabled?.get?.(id) === true,
      ...(readRowConfigValues(patch, { id }) === undefined ? {} : { config: readRowConfigValues(patch, { id }) }),
      ...(readRowDisabled(patch, id) === undefined ? {} : { disabled: readRowDisabled(patch, id) }),
    }))
    const enabledRows = rows.filter((row) => row.disabled !== true).map((row) => row.id)
    return {
      dshVersion: overrides.dshVersion ?? RELEASE.version,
      plugins,
      bundleOrder: bundles,
      rowOrder: overrides.rowOrder ?? enabledRows,
      rows,
    }
  }
  return fixture
}

/** A fake in-Host adapter that records exactly the supported rc.5 service calls. */
export function makeLiveHost(fixture, options = {}) {
  const calls = []
  const state = {
    configs: new Map(),
    disabledRows: new Map(),
    dshVersion: options.dshVersion ?? RELEASE.version,
    hmr: options.hmr ?? true,
    failInstall: options.failInstall ?? false,
    failInstallOnce: options.failInstallOnce ?? false,
    failRemoveWhenAbsent: options.failRemoveWhenAbsent ?? false,
    failVerify: options.failVerify ?? false,
    restartRequired: options.restartRequired ?? false,
    failRollback: options.failRollback ?? false,
  }
  const entries = [
    { options: { id: 'old-plugin', name: 'dsh-old-bundle', config: { enabled: true, deviceWidget: 'keep-me' } }, entryId: 'entry:old-plugin', fiber: {} },
    { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { apiKeyEnv: 'ZAI_CODING_CN_KEY', providers: { zai: { reasoning: 'high' } } } }, entryId: 'entry:llm-pi-ai', fiber: {} },
  ]
  const refresh = async () => {
    const manifest = JSON.parse(await fixture.file('package.json'))
    const dependencies = manifest.dependencies ?? {}
    const wanted = Object.entries(dependencies).map(([name, specifier]) => fixture.runner.recordedEntry(name, specifier))
    await fixture.runner.materialize(fixture.profileDir, wanted)
    await fixture.runner.writeLockfile(fixture.profileDir, wanted)
  }
  const host = {
    calls,
    state,
    bootId: 'boot-1',
    entries,
    async inventory() {
      const inventory = await fixture.inventory()
      const rowConfigs = new Map(entries.map((entry) => [entry.options.id, entry.options.config]))
      inventory.rows = inventory.rows.map((row) => rowConfigs.has(row.id) ? { ...row, config: JSON.parse(JSON.stringify(rowConfigs.get(row.id))) } : row)
      const disabledEntries = [...state.disabledRows.entries()].filter(([, disabled]) => disabled).map(([id]) => id)
      const rowOrder = inventory.rowOrder.filter((id) => id !== 'managed-by-test' && !disabledEntries.includes(id))
      if (state.failVerify) return { ...inventory, plugins: inventory.plugins.map((plugin) => plugin.enabled ? { ...plugin, version: '1.0.0' } : plugin) }
      return { ...inventory, rowOrder }
    },
    hmr: state.hmr,
    pluginManager: {
      async listPlugins() {
        return entries.map((entry) => ({ entryId: entry.entryId, patchId: entry.options.id, moduleName: entry.options.name, enabled: !state.disabledRows.get(entry.options.id) }))
      },
      async installBundle(spec, installOptions = {}) {
        calls.push({ method: 'installBundle', spec, options: installOptions })
        if (state.failInstall) return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'operation-error' } }
        if (state.failInstallOnce) {
          state.failInstallOnce = false
          return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'operation-error' } }
        }
        const resolved = fixture.runner.resolveSpec(spec)
        const manifest = JSON.parse(await fixture.file('package.json'))
        manifest.dependencies[resolved.name] = resolved.version
        if (!manifest.dsh.profile.bundles.includes(resolved.name)) manifest.dsh.profile.bundles.push(resolved.name)
        await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
        await refresh()
        return { changed: true, application: state.restartRequired ? 'restart-required' : 'applied', ...(state.restartRequired ? { restartReason: 'host-module' } : {}), stage: 'enable', target: resolved.name, bundle: resolved.name, version: resolved.version }
      },
      async updateBundle(name, version, updateOptions = {}) {
        calls.push({ method: 'updateBundle', name, version, options: updateOptions })
        if (state.failInstall) return { changed: false, application: 'failed', stage: 'install', target: name, error: { code: 'operation-error' } }
        const manifest = JSON.parse(await fixture.file('package.json'))
        manifest.dependencies[name] = version
        await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
        await refresh()
        return { changed: true, application: state.restartRequired ? 'restart-required' : 'applied', ...(state.restartRequired ? { restartReason: 'host-module' } : {}), stage: 'install', target: name, bundle: name, version }
      },
      async removeBundle(name) {
        calls.push({ method: 'removeBundle', name })
        if (state.failRollback) return { changed: false, application: 'failed', stage: 'remove', target: name, error: { code: 'operation-error' } }
        const manifest = JSON.parse(await fixture.file('package.json'))
        if (state.failRemoveWhenAbsent && !manifest.dependencies?.[name]) {
          return { changed: false, application: 'failed', stage: 'remove', target: name, error: { code: 'not-removable' } }
        }
        delete manifest.dependencies[name]
        manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((bundle) => bundle !== name)
        await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
        await refresh()
        return { changed: true, application: 'applied', stage: 'remove', target: name }
      },
      ...(options.bundleReorder !== true ? {} : { async setBundleEnabled(name, enabled) {
        calls.push({ method: 'setBundleEnabled', name, enabled })
        const manifest = JSON.parse(await fixture.file('package.json'))
        const bundles = manifest.dsh?.profile?.bundles ?? []
        manifest.dsh = manifest.dsh ?? {}
        manifest.dsh.profile = manifest.dsh.profile ?? {}
        manifest.dsh.profile.bundles = enabled
          ? [...bundles, ...bundles.includes(name) ? [] : [name]]
          : bundles.filter((bundle) => bundle !== name)
        await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
        return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
      } }),
      async setPluginEnabled(entryId, enabled) {
        calls.push({ method: 'setPluginEnabled', entryId, enabled })
        const entry = entries.find((candidate) => candidate.entryId === entryId)
        if (entry !== undefined) {
          state.disabledRows.set(entry.options.id, !enabled)
          entry.options.disabled = !enabled
        }
        return { changed: true, application: 'applied', stage: 'enable', target: entryId, enabled }
      },
    },
    configEditor: {
      entries() { return entries },
      async edit(entry, change) {
        calls.push({ method: 'edit', entryId: entry.options.id, name: entry.options.name })
        const current = entry.options.config
        const next = change(current, {})
        entry.options.config = next
        state.configs.set(entry.options.id, next)
      },
    },
  }
  return host
}

/** Build an M4-shaped projection request from simple intents. */
export function makeRequest(overrides = {}) {
  return {
    planRevision: 'plan-r1',
    dshVersion: RELEASE.version,
    packages: { actions: [], blocked: false },
    rows: { rows: [], changes: [], applied: [], refused: [], blocked: false },
    order: null,
    approvals: { builds: [] },
    files: null,
    target: { installed: [], localMappings: [] },
    ...overrides,
  }
}

/** Small helpers for request construction. */
export function installAction(name, version, source, extra = {}) {
  return { name, action: 'install', version, source, contentFingerprint: extra.contentFingerprint, verifyStagedContent: true, ...extra }
}

export function rowChange(id, name, config, extra = {}) {
  return { row: { id, name, config }, change: { id, changed: true, patch: extra.patch ?? 'update', ...extra } }
}

export function requestWith({ packages = [], rows = [], applied = [], rowsUnset = [], affected = [], order = null, files = null, approvals = [], target, planRevision = 'plan-r1', dshVersion = RELEASE.version } = {}) {
  return makeRequest({
    planRevision,
    dshVersion,
    packages: {
      actions: packages,
      blocked: packages.some((action) => action.action === 'blocked'),
    },
    rows: {
      rows: rows.map((entry) => entry.row),
      changes: rows.map((entry) => entry.change),
      applied: applied.length > 0 ? applied : deriveApplied(rows),
      unset: rowsUnset,
      refused: [],
      blocked: false,
    },
    order: order === null ? null : (Array.isArray(order) ? { bundles: [], rows: order } : order),
    approvals: { builds: Array.isArray(approvals) ? approvals : approvals.builds ?? [] },
    files,
    affected,
    target: target ?? { installed: [], localMappings: [] },
  })
}

function deriveApplied(rows) {
  const entries = []
  for (const { row, change } of rows) {
    if (change?.changed === false || row?.config === undefined) continue
    const walk = (value, path) => {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        for (const [key, child] of Object.entries(value)) walk(child, path.length === 0 ? key : `${path}.${key}`)
      } else {
        entries.push({ rowId: row.id, field: path, value, changed: true })
      }
    }
    walk(row.config, '')
  }
  return entries
}

export async function createTransaction(fixture, options = {}) {
  const { createDesktopTransaction } = await import('../../src/desktop/index.mjs')
  return createDesktopTransaction({
    profileDir: fixture.profileDir,
    roots: { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome },
    release: {
      appDir: fixture.appDir,
      cliPath: fixture.cliPath,
      pnpmPath: fixture.pnpmPath,
      descriptorPath: fixture.descriptorPath,
      expected: RELEASE,
    },
    stageRoot: fixture.stageRoot,
    runner: fixture.runner,
    readInventory: fixture.inventory,
    fingerprintPackage: options.fingerprintPackage ?? hashPackageTree,
    now: () => new Date('2026-11-28T02:00:00.000Z'),
    newId: () => 'tx-fixture-1',
    isProcessAlive: () => false,
    ...options,
  })
}
