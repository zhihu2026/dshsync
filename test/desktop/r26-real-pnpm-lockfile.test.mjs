import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stagedPackageFingerprint } from '../../src/desktop/fingerprint.mjs'
import { createTransaction, installAction, makeFixture, requestWith, RELEASE } from './helpers.mjs'

const semanticIdentity = {
  approvedSnapshotDigest: `sha256:${'a'.repeat(64)}`,
  approvedLocalDigest: `sha256:${'b'.repeat(64)}`,
  expectedAfterSnapshotDigest: `sha256:${'c'.repeat(64)}`,
}

const BUNDLED = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies'
const realPnpmAvailable = existsSync(join(BUNDLED, 'pnpm', 'bin', 'pnpm.cjs')) && existsSync(join(BUNDLED, 'node', 'bin', 'node'))

function packLocalPackage(root, name, version) {
  const source = join(root, `src-${name}-${version}`)
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'package.json'), `${JSON.stringify({
    name, version, main: 'index.js', dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }, null, 2)}\n`)
  writeFileSync(join(source, 'index.js'), 'module.exports = 1\n')
  execFileSync('npm', ['pack', source, '--pack-destination', root, '--silent'], { stdio: ['ignore', 'pipe', 'pipe'] })
  return join(root, `${name}-${version}.tgz`)
}

function extractPackage(root, tarball) {
  const directory = join(root, `extract-${tarball.split('/').pop()}`)
  mkdirSync(directory, { recursive: true })
  execFileSync('tar', ['-xzf', tarball, '-C', directory], { stdio: ['ignore', 'pipe', 'pipe'] })
  return join(directory, 'package')
}

function runnerFor(fixture, root) {
  const node = join(BUNDLED, 'node', 'bin', 'node')
  const pnpm = join(BUNDLED, 'pnpm', 'bin', 'pnpm.cjs')
  return {
    async run({ command, args = [], cwd, env = {}, timeoutMs }) {
      if (command === fixture.cliPath) {
        return { exitCode: 0, stdout: `${RELEASE.version}\n`, stderr: '' }
      }
      if (command !== pnpm) return { exitCode: 1, stdout: '', stderr: `unexpected command ${String(command)}` }
      try {
        const stdout = execFileSync(node, [pnpm, ...args], {
          cwd, encoding: 'utf8', timeout: timeoutMs ?? 120_000,
          env: { ...process.env, HOME: root, ...env, CI: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        return { exitCode: 0, stdout, stderr: '' }
      } catch (error) {
        return { exitCode: typeof error.status === 'number' ? error.status : 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? error.message ?? error) }
      }
    },
  }
}

test('real pnpm lockfiles drive install, upgrade and uninstall', { skip: realPnpmAvailable ? false : 'bundled pnpm unavailable' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'dshsync-real-pnpm-'))
  try {
    const v1 = packLocalPackage(root, 'dsh-real-pkg', '1.0.0')
    const v2 = packLocalPackage(root, 'dsh-real-pkg', '2.0.0')
    const fingerprintV1 = await stagedPackageFingerprint(extractPackage(root, v1))
    const fingerprintV2 = await stagedPackageFingerprint(extractPackage(root, v2))
    const fixture = await makeFixture({ initialDependencies: {} })
    fixture.pnpmPath = join(BUNDLED, 'pnpm', 'bin', 'pnpm.cjs')
    const baseInventory = fixture.inventory
    fixture.inventory = async (overrides = {}) => {
      const result = await baseInventory(overrides)
      const manifest = JSON.parse(await fixture.file('package.json'))
      return {
        ...result,
        plugins: result.plugins.map((plugin) => {
          if (plugin.slot !== 'dsh-real-pkg') return plugin
          const spec = manifest.dependencies?.['dsh-real-pkg']
          return typeof spec === 'string' && spec.startsWith('file:')
            ? { ...plugin, source: { kind: 'tarball', url: spec, requiresContentVerification: true } }
            : plugin
        }),
      }
    }
    const tx = await createTransaction(fixture, {
      runner: runnerFor(fixture, root),
      pnpmPath: fixture.pnpmPath,
      runtimeProof: 'disk',
      verifyNow: async () => fixture.inventory(),
    })

    const install = await tx.apply({
      ...requestWith({
        planRevision: 'real-install',
        packages: [installAction('dsh-real-pkg', '1.0.0', { kind: 'tarball', url: `file:${v1}`, requiresContentVerification: true }, { contentFingerprint: fingerprintV1 })],
      }),
      semanticIdentity,
    })
    assert.equal(install.status, 'committed', JSON.stringify(install))
    const installed = readFileSync(join(fixture.profileDir, 'pnpm-lock.yaml'), 'utf8')
    assert.match(installed, /lockfileVersion: '9\.0'/)
    assert.match(installed, /^settings:/m)
    assert.match(installed, /^packages:/m)
    assert.match(installed, /^snapshots:/m)

    const upgrade = await tx.apply({
      ...requestWith({
        planRevision: 'real-upgrade',
        packages: [installAction('dsh-real-pkg', '2.0.0', { kind: 'tarball', url: `file:${v2}`, requiresContentVerification: true }, {
          replacesVersion: '1.0.0', replacesFingerprint: fingerprintV1, contentFingerprint: fingerprintV2,
        })],
      }),
      semanticIdentity,
    })
    assert.equal(upgrade.status, 'committed', JSON.stringify(upgrade))
    assert.equal(JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8')).dependencies['dsh-real-pkg'], `file:${v2}`)

    const remove = await tx.apply({
      ...requestWith({
        planRevision: 'real-remove',
        packages: [{ slot: 'dsh-real-pkg', name: 'dsh-real-pkg', action: 'remove', version: '2.0.0', contentFingerprint: fingerprintV2 }],
      }),
      semanticIdentity,
    })
    assert.equal(remove.status, 'committed', JSON.stringify(remove))
    const removedLock = readFileSync(join(fixture.profileDir, 'pnpm-lock.yaml'), 'utf8')
    assert.doesNotMatch(removedLock, /dsh-real-pkg/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
