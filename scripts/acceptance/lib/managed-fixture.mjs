import { createServer } from 'node:https'
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

/** Pack the wrapper and serve its tarball over a test-only local HTTPS origin. */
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
  const server = createServer({ key, cert }, (request, response) => {
    const tarball = served.get(request.url ?? '')
    if (tarball === undefined) {
      response.writeHead(404); response.end(); return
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
    stop: () => new Promise(resolve => server.close(resolve)),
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
