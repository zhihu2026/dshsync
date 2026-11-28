// The release-pinned offline toolchain: only the app's own CLI is asked for its
// version, and every package operation uses the app's bundled pnpm. The PATH
// `dsh` (an rc.1 install) is never consulted.
import { readFile } from 'node:fs/promises'
import { isExecutable, optionalLstat } from './util.mjs'

export async function verifyReleaseToolchain({ release, runner }) {
  const { cliPath, pnpmPath, descriptorPath, expected } = release
  if (typeof cliPath !== 'string' || typeof pnpmPath !== 'string') {
    return { ok: false, code: 'toolchain-missing', message: 'the release must name the bundled CLI and pnpm paths' }
  }
  if (!(await isExecutable(cliPath))) {
    return { ok: false, code: 'toolchain-missing', message: `the app's own CLI is missing or not executable: ${cliPath}` }
  }
  if (!(await optionalLstat(pnpmPath))) {
    return { ok: false, code: 'toolchain-missing', message: `the app's bundled pnpm is missing: ${pnpmPath}` }
  }
  const cli = await runner.run({ command: cliPath, args: ['--version'], cwd: release.appDir ?? undefined, env: {} })
  const cliVersion = String(cli.stdout ?? '').trim()
  if (cli.exitCode !== 0 || cliVersion !== expected.version) {
    return {
      ok: false, code: 'toolchain-mismatch',
      message: `the app's own CLI reports ${cliVersion || `exit ${String(cli.exitCode)}`}, not ${expected.version}`,
      expected: expected.version, actual: cliVersion,
    }
  }
  const pnpm = await runner.run({ command: pnpmPath, args: ['--version'], cwd: release.appDir ?? undefined, env: {} })
  const pnpmVersion = String(pnpm.stdout ?? '').trim()
  if (pnpm.exitCode !== 0 || pnpmVersion !== expected.pnpm) {
    return {
      ok: false, code: 'toolchain-mismatch',
      message: `the bundled pnpm reports ${pnpmVersion || `exit ${String(pnpm.exitCode)}`}, not ${expected.pnpm}`,
      expected: expected.pnpm, actual: pnpmVersion,
    }
  }
  if (typeof descriptorPath !== 'string') {
    return { ok: false, code: 'toolchain-missing', message: 'the release descriptor path is missing' }
  }
  let descriptor
  try { descriptor = JSON.parse(await readFile(descriptorPath, 'utf8')) } catch (error) {
    return { ok: false, code: 'toolchain-missing', message: `the release descriptor is unreadable: ${String(error.message ?? error)}` }
  }
  const declared = descriptor?.release
  // rc.4 and rc.5 name the runtime fields pnpmVersion/nodeVersion in their
  // packaged descriptor; older notes used pnpm/node. Accept only validated
  // fields, never a guessed version.
  const declaredPnpm = declared?.pnpm ?? declared?.pnpmVersion
  const declaredNode = declared?.node ?? declared?.nodeVersion
  if (declared?.version !== expected.version || declared?.hostProtocolVersion !== expected.hostProtocolVersion
    || declaredPnpm !== expected.pnpm) {
    return {
      ok: false, code: 'toolchain-mismatch',
      message: `the release descriptor declares ${String(declared?.version)} / host protocol ${String(declared?.hostProtocolVersion)} / pnpm ${String(declaredPnpm)}`,
      expected: { version: expected.version, hostProtocolVersion: expected.hostProtocolVersion, pnpm: expected.pnpm },
      actual: declared,
    }
  }
  return {
    ok: true,
    evidence: {
      cliPath, cliVersion, pnpmPath, pnpmVersion,
      descriptorPath, hostProtocolVersion: declared.hostProtocolVersion,
      nodeVersion: declaredNode, tag: expected.tag, commit: expected.commit,
    },
  }
}
