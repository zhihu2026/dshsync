import { isAbsolute, join } from 'node:path'

// The lockfile regression needs just these two tools. Full host tests still require the packaged Desktop.
export function resolvePnpmRuntime(env) {
  const { DSH_TEST_NODE: node, DSH_TEST_PNPM: pnpm } = env
  if (node !== undefined || pnpm !== undefined) {
    if (!node || !pnpm || !isAbsolute(node) || !isAbsolute(pnpm)) {
      throw new Error('DSH_TEST_NODE and DSH_TEST_PNPM must both be absolute paths')
    }
    return { node, pnpm }
  }
  const app = env.DSH_DESKTOP_APP ?? '/Applications/DeepSeek Harness.app'
  const base = join(app, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies')
  return { node: join(base, 'node', 'bin', 'node'), pnpm: join(base, 'pnpm', 'bin', 'pnpm.cjs') }
}
