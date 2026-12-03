import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:https'
import { execFile, execFileSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { packFixturePackage } from './fixture-package.mjs'

/**
 * Test-only managed wrapper around a real default-schema package: the wrapper
 * declares `dsh.bundle` and mounts the registry-installed real plugin as a
 * managed userspace row with a portable config leaf.
 */
export function buildManagedWrapper({
  directory,
  version = '0.1.0',
  realName = '@deepseek-ai/dsh-agent-instructions',
  realVersion = '0.2.2-rc.5',
  rowId = 'acceptance-agent-instructions',
  field = 'maxBytes',
  value = 2_000_000,
}) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name: 'acceptance-managed-agent-instructions',
    version,
    description: 'DSHSYNC acceptance managed wrapper (test-only)',
    type: 'module',
    main: 'index.mjs',
    files: ['index.mjs', 'cordis.patch.yml'],
    dependencies: { [realName]: realVersion },
    engines: { dsh: '>=0.2.2-rc.4 <=0.2.2-rc.5' },
    dsh: { bundle: { platforms: ['darwin'], patch: './cordis.patch.yml' } },
  }, null, 2) + '\n', { mode: 0o600 })
  writeFileSync(join(directory, 'cordis.patch.yml'),
    `- insert:\n    - id: ${rowId}\n      name: ${JSON.stringify(realName)}\n      config:\n        ${field}: ${String(value)}\n`, { mode: 0o600 })
  writeFileSync(join(directory, 'index.mjs'), 'export function apply() {}\n', { mode: 0o600 })
  return { directory, name: 'acceptance-managed-agent-instructions', version, realName, realVersion, rowId, field, value }
}

export const managedReplicaModule = '@deepseek-ai/dsh-agent-instructions'
export const managedReplicaSlot = 'acceptance-p27-instructions'
export const managedReplicaRows = Object.freeze(['p27-inherited', 'p27-own-a', 'p27-own-b'])
export const managedReplicaDefaults = Object.freeze({ maxBytes: 20_000, maxSourceBytes: 4_000 })

export function buildManagedReplicaBundle({ asar, directory, version }) {
  const path = ['dsh', 'node_modules', ...managedReplicaModule.split('/')]
  const original = JSON.parse(asar.read([...path, 'package.json']))
  const moduleBytes = asar.read([...path, 'lib', 'index.js'])
  const license = asar.read([...path, 'LICENSE'])
  assert.equal(original.name, managedReplicaModule)
  assert.equal(original.version, '0.2.2-rc.5', 'managed replica bundle requires the exact packaged rc.5 module')
  assert.ok(moduleBytes?.length > 0, 'packaged instruction module is missing')
  mkdirSync(join(directory, 'lib'), { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, 'lib', 'index.js'), moduleBytes, { mode: 0o644 })
  if (license) writeFileSync(join(directory, 'LICENSE'), license, { mode: 0o644 })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name: original.name, version, description: 'Acceptance bundle containing the unmodified rc.5 instruction module',
    type: 'module', main: 'lib/index.js', files: ['lib/index.js', 'cordis.patch.yml'],
    license: original.license, dependencies: original.dependencies, peerDependencies: original.peerDependencies,
    engines: { dsh: '0.2.2-rc.5' }, dsh: { bundle: { platforms: ['darwin'], patch: './cordis.patch.yml' } },
  }, null, 2) + '\n', { mode: 0o644 })
  writeFileSync(join(directory, 'cordis.patch.yml'), `- insert:\n    - id: ${managedReplicaRows[0]}\n      name: ${managedReplicaSlot}\n      config:\n        maxBytes: ${managedReplicaDefaults.maxBytes}\n        maxSourceBytes: ${managedReplicaDefaults.maxSourceBytes}\n`, { mode: 0o644 })
  return { directory, name: original.name, version, moduleSha256: createHash('sha256').update(moduleBytes).digest('hex') }
}

const runPnpm = promisify(execFile)

export async function runManagedReplicaPackageManager(host, args, env) {
  const runtime = join(host.appPath, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies')
  try {
    await runPnpm(join(runtime, 'node', 'bin', 'node'), [join(runtime, 'pnpm', 'bin', 'pnpm.mjs'), ...args], {
      cwd: host.profilePath, timeout: 120_000, env: { ...process.env, ...env, npm_config_ignore_scripts: 'true' },
    })
  } catch (error) {
    throw new Error(`${host.id} bundled pnpm ${args[0]} failed: ${String(error.stdout || error.stderr || error.code).slice(-600)}`, { cause: error })
  }
}

export function verifyManagedReplicaRows(hostId, rows, { order, disabled }, observedOrder = rows.filter(row => row.enabled).map(row => row.id)) {
  assert.deepEqual(rows.map(row => row.id).sort(), [...order, ...disabled].sort(), `${hostId} managed rows`)
  assert.deepEqual(observedOrder, order, `${hostId} Loader order`)
  for (const row of rows) {
    if (disabled.includes(row.id)) assert.ok(!row.enabled && row.fiberPhase !== 'active', `${hostId} disabled row ${row.id} is active`)
    else assert.ok(row.enabled && row.fiberPhase === 'active', `${hostId} enabled row ${row.id} has no active fiber`)
  }
}

/** Serve one or more exact tarballs over a test-only local HTTPS origin. */
export async function startManagedHttpsOrigin({ run, files }) {
  const destination = join(run.root, 'managed-https')
  const served = new Map()
  for (const entry of files) {
    const tarball = entry.tarball ?? packFixturePackage(entry.wrapper, destination)
    served.set(entry.path, tarball)
  }
  const firstTarball = [...served.values()][0]
  const certDir = join(run.root, 'managed-cert')
  mkdirSync(certDir, { recursive: true, mode: 0o700 })
  const keyPath = join(certDir, 'key.pem')
  const certPath = join(certDir, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
  void firstTarball
  const key = readFileSync(keyPath)
  const cert = readFileSync(certPath)
  const blocked = new Set()
  const refused = new Map()
  const server = createServer({ key, cert }, (request, response) => {
    const path = request.url ?? ''
    const tarball = served.get(path)
    if (tarball === undefined) {
      response.writeHead(404); response.end(); return
    }
    if (blocked.has(path)) {
      refused.set(path, (refused.get(path) ?? 0) + 1)
      response.writeHead(403); response.end(); return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(readFileSync(tarball).length) })
    createReadStream(tarball).pipe(response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    tarballs: served,
    certPath,
    urlFor: path => `https://127.0.0.1:${String(port)}${path}`,
    url: `https://127.0.0.1:${String(port)}${[...served.keys()][0]}`,
    refuse: (path, enabled) => {
      if (!served.has(path)) throw new Error('cannot change availability of an unknown fixture path')
      if (enabled) blocked.add(path)
      else blocked.delete(path)
    },
    refusedRequests: path => refused.get(path) ?? 0,
    stop: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }),
  }
}

/** Verify the installed wrapper really is a managed bundle around the exact real package. */
export function managedInstallEvidence({ profileDir, wrapper, snapshot }) {
  const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  const dependency = manifest.dependencies?.[wrapper.name]
  const installedReal = join(profileDir, 'node_modules', ...wrapper.realName.split('/'), 'package.json')
  if (!existsSync(installedReal)) throw new Error(`real package ${wrapper.realName} is not installed`)
  const realManifest = JSON.parse(readFileSync(installedReal, 'utf8'))
  const wrapperPatch = readFileSync(join(profileDir, 'node_modules', wrapper.name, 'cordis.patch.yml'), 'utf8')
  const row = new RegExp(`-\\s*id:\\s*${wrapper.rowId}[\\s\\S]*?name:\\s*['"]?${wrapper.realName.replace(/[/.]/gu, '\\$&')}`, 'u').test(wrapperPatch)
  const parsedSource = snapshot.parsePackageSource({
    name: wrapper.name, spec: dependency, actualVersion: wrapper.version,
  })
  return {
    dependency,
    installedRealVersion: realManifest.version,
    bundle: Array.isArray(manifest.dsh?.profile?.bundles) && manifest.dsh.profile.bundles.includes(wrapper.name),
    managedRow: row,
    sourceKind: parsedSource.source?.kind ?? null,
    requiresContentVerification: parsedSource.source?.requiresContentVerification === true,
    rowConfigValue: new RegExp(`${wrapper.field}\\s*:\\s*(\\d+)`, 'u').exec(wrapperPatch)?.[1] ?? null,
  }
}
