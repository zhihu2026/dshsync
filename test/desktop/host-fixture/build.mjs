// Build the fixed-action Host smoke package from the committed M5 tip.
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stagedPackageFingerprint } from '../../../src/desktop/fingerprint.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(dirname(dirname(HERE)))
const out = process.argv[2]
if (typeof out !== 'string' || out.length === 0) throw new Error('usage: node build.mjs <output-dir>')
const pkg = join(out, 'package')
await mkdir(pkg, { recursive: true, mode: 0o700 })
await cp(join(REPO, 'src', 'desktop'), join(pkg, 'desktop'), { recursive: true })
for (const name of ['package.json', 'cordis.patch.yml', 'index.mjs']) {
  await cp(join(HERE, name), join(pkg, name))
}
await mkdir(join(pkg, 'fixtures'), { recursive: true, mode: 0o700 })
const tarballs = {}
for (const version of ['v1', 'v2']) {
  const source = join(HERE, 'fixture-packages', version)
  execFileSync('npm', ['pack', source, '--pack-destination', join(pkg, 'fixtures'), '--silent'], { stdio: ['ignore', 'pipe', 'pipe'] })
}
const v1Path = join('fixtures', 'm5host-fixture-1.0.0.tgz')
const v2Path = join('fixtures', 'm5host-fixture-2.0.0.tgz')
const v1Fingerprint = await stagedPackageFingerprint(join(HERE, 'fixture-packages', 'v1'))
const v2Fingerprint = await stagedPackageFingerprint(join(HERE, 'fixture-packages', 'v2'))
const fixture = {
  name: 'm5host-fixture', slot: 'm5host-fixture',
  v1: { version: '1.0.0', fingerprint: v1Fingerprint },
  v2: { version: '2.0.0', fingerprint: v2Fingerprint },
  v1Path, v2Path,
}
await writeFile(join(pkg, 'fixture.json'), `${JSON.stringify(fixture, null, 2)}\n`, { mode: 0o600 })
const packed = execFileSync('npm', ['pack', pkg, '--pack-destination', out, '--silent'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
console.log(JSON.stringify({ tarball: join(out, packed), fixture }, null, 2))
