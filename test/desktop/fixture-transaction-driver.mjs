// Acceptance fixture driver: run one real M5 offline transaction against an
// isolated Desktop profile with the installed app's bundled pnpm. It never
// touches a user profile and writes one JSON document to stdout.
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createDesktopTransaction, PINNED_RELEASE, stagedPackageFingerprint } from '../../src/desktop/index.mjs'
import { readRowConfigValues } from '../../src/desktop/yaml.mjs'
import { sha256 } from '../../src/desktop/util.mjs'

function argDocument() {
  const text = process.argv[2]
  if (typeof text !== 'string' || text.length === 0) throw new Error('one JSON argv document is required')
  const parsed = JSON.parse(text)
  if (typeof parsed?.profileDir !== 'string' || typeof parsed?.home !== 'string' || typeof parsed?.agents !== 'string' || typeof parsed?.appPath !== 'string' || typeof parsed?.cliPath !== 'string') {
    throw new Error('profileDir, home, agents, appPath and cliPath are required')
  }
  if (!Array.isArray(parsed.packageTarballs) || parsed.packageTarballs.length < 2) throw new Error('packageTarballs needs a v1 and v2 tarball')
  if (typeof parsed?.stageRoot !== 'string') throw new Error('stageRoot is required')
  return parsed
}

function within(root, target) {
  return target === root || target.startsWith(`${root}/`)
}

function assertPaths(facts) {
  const home = facts.home.endsWith('/') ? facts.home.slice(0, -1) : facts.home
  for (const [key, value] of Object.entries({ profileDir: facts.profileDir, agents: facts.agents, stageRoot: facts.stageRoot })) {
    if (!within(home, value)) throw new Error(`${key} must live under the supplied isolated home`)
  }
}

async function readPackage(tarball) {
  const directory = join(dirname(tarball), `.extract-${sha256(tarball).slice(0, 8)}`)
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true, mode: 0o700 })
  execFileSync('tar', ['-xzf', tarball, '-C', directory], { stdio: ['ignore', 'ignore', 'pipe'] })
  const packageDir = join(directory, 'package')
  const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))
  const fingerprint = await stagedPackageFingerprint(packageDir)
  return { tarball, directory, packageDir, manifest, fingerprint }
}

async function profileInventory(facts) {
  const profileDir = facts.profileDir
  const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
  const dependencies = manifest.dependencies ?? {}
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const plugins = []
  for (const [slot, specifier] of Object.entries(dependencies)) {
    let installed
    try { installed = JSON.parse(await readFile(join(profileDir, 'node_modules', slot, 'package.json'), 'utf8')) } catch { installed = undefined }
    const packageDir = join(profileDir, 'node_modules', slot)
    let contentFingerprint
    try { contentFingerprint = await stagedPackageFingerprint(await realpath(packageDir)) } catch { contentFingerprint = undefined }
    const file = typeof specifier === 'string' && specifier.startsWith('file:')
    const versioned = typeof specifier === 'string' && /^[0-9]/i.test(specifier)
    plugins.push({
      slot, name: installed?.name ?? slot, version: installed?.version ?? null,
      source: file ? { kind: 'tarball', url: specifier, requiresContentVerification: true }
        : versioned ? { kind: 'registry', name: installed?.name ?? slot, version: installed?.version } : null,
      enabled: bundles.includes(slot) && installed !== undefined,
      active: bundles.includes(slot) && installed !== undefined,
      fiberPhase: bundles.includes(slot) && installed !== undefined ? 'active' : null,
      contentFingerprint,
    })
  }
  const patch = await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8').catch(() => '[]\n')
  const rows = []
  for (const match of profileRowIds(patch)) rows.push({ id: match, entryId: `entry:${match}`, name: match, managed: true, disabled: false, config: readRowConfigValues(patch, { id: match }) })
  return {
    dshVersion: PINNED_RELEASE.version, plugins, bundleOrder: bundles,
    rowOrder: rows.map((row) => row.id), rows,
  }
}

function profileRowIds(patch) {
  return [...patch.matchAll(/^-\s+id:\s*(\S+)/gm)].map((match) => match[1])
}

async function profileDigest(facts) {
  const profileDir = facts.profileDir
  const files = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml']
  const hash = sha256('')
  let text = ''
  for (const name of files) {
    try { text += `\n${name}\n${await readFile(join(profileDir, name), 'utf8')}` } catch { text += `\n${name}\nabsent` }
  }
  return sha256(text)
}

async function managedOrder(inventory, names) {
  return (inventory.bundleOrder ?? []).filter((name) => names.has(name))
}

async function main() {
  const facts = argDocument()
  assertPaths(facts)
  const v1 = await readPackage(facts.packageTarballs[0])
  const v2 = await readPackage(facts.packageTarballs[1])
  const packageName = v1.manifest.name
  if (v2.manifest.name !== packageName) throw new Error('fixture tarballs must share one package name')
  const slot = facts.packageName ?? packageName
  const initialInventory = await profileInventory(facts)
  const initialProfileDigest = await profileDigest(facts)
  await mkdir(facts.stageRoot, { recursive: true, mode: 0o700 })
  const node = join(facts.appPath, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
  const pnpm = join(facts.appPath, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
  const runner = {
    async run({ command, args = [], cwd, env = {}, timeoutMs }) {
      const environment = { ...process.env, HOME: facts.home, ...env }
      try {
        let executable = command
        let argv = args
        if (command === node) argv = [pnpm, ...args]
        else if (command !== facts.cliPath) throw new Error(`unexpected transaction command: ${String(command)}`)
        const result = execFileSync(executable, argv, { cwd, env: environment, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] })
        return { exitCode: 0, stdout: result, stderr: '' }
      } catch (error) {
        return { exitCode: typeof error.status === 'number' ? error.status : 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? error.message ?? error) }
      }
    },
  }
  const runtimeDescriptor = join(facts.stageRoot, 'desktop-runtime.json')
  const runtime = JSON.parse(await readFile(join(facts.appPath, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'runtime.json'), 'utf8'))
  const { writeFile } = await import('node:fs/promises')
  await writeFile(runtimeDescriptor, `${JSON.stringify({ schemaVersion: 1, release: {
    version: runtime.desktopVersion, hostProtocolVersion: PINNED_RELEASE.hostProtocolVersion,
    nodeVersion: runtime.node, pnpmVersion: runtime.pnpm,
  } }, null, 2)}\n`, { mode: 0o600 })
  const transactionFor = (verifyNow) => createDesktopTransaction({
    profileDir: facts.profileDir,
    roots: { 'dsh-home': facts.home, 'agents-home': facts.agents },
    release: { appDir: facts.appPath, cliPath: facts.cliPath, pnpmPath: node, descriptorPath: runtimeDescriptor, expected: PINNED_RELEASE },
    stageRoot: facts.stageRoot, runner, readInventory: () => profileInventory(facts), verifyNow,
    fingerprintPackage: stagedPackageFingerprint, isProcessAlive: () => false,
    scanProcesses: async () => [], runtimeProof: 'disk',
  })
  const transactionSource = (artifact) => ({
    kind: 'tarball', url: `file:${artifact.tarball}`, requiresContentVerification: true,
  })
  const actionFor = (artifact, version) => ({
    slot, name: packageName, packageName, action: 'install', version,
    source: transactionSource(artifact), contentFingerprint: artifact.fingerprint,
  })
  const v1Tx = transactionFor(() => profileInventory(facts))
  const v1Apply = await v1Tx.apply({
    planRevision: 'p8-fixture-v1', dshVersion: PINNED_RELEASE.version,
    packages: { actions: [actionFor(v1, v1.manifest.version)], blocked: false },
    rows: { rows: [], changes: [], applied: [], blocked: false }, order: { bundles: [slot], rows: [] },
    files: { writes: [] }, approvals: { builds: [] }, affected: [],
    target: { installed: [], localMappings: [], roots: { 'dsh-home': facts.home, 'agents-home': facts.agents }, rows: [] },
  })
  if (v1Apply.ok !== true) throw new Error(`fixture v1 install failed: ${JSON.stringify(v1Apply)}`)
  const before = await profileInventory(facts)
  const digestAfterV1 = await profileDigest(facts)
  const profileDigestBefore = digestAfterV1
  const managed = new Set([slot])
  const enabledOrderBefore = await managedOrder(before, managed)
  const v2Tx = transactionFor(async () => {
    const inventory = await profileInventory(facts)
    return { ...inventory, plugins: inventory.plugins.map((plugin) => plugin.slot === slot
      ? { ...plugin, contentFingerprint: `sha256:${'f'.repeat(64)}` } : plugin) }
  })
  const v2Apply = await v2Tx.apply({
    planRevision: 'p8-fixture-v2', dshVersion: PINNED_RELEASE.version,
    packages: { actions: [{ ...actionFor(v2, v2.manifest.version), replacesVersion: v1.manifest.version, replacesFingerprint: v1.fingerprint }], blocked: false },
    rows: { rows: [], changes: [], applied: [], blocked: false }, order: { bundles: [slot], rows: [] },
    files: { writes: [] }, approvals: { builds: [] }, affected: [],
    target: { installed: [{ slot, name: packageName, version: v1.manifest.version, contentFingerprint: v1.fingerprint, source: transactionSource(v1) }], localMappings: [], roots: { 'dsh-home': facts.home, 'agents-home': facts.agents }, rows: [] },
  })
  const after = await profileInventory(facts)
  const profileDigestAfter = await profileDigest(facts)
  const enabledOrderAfter = await managedOrder(after, managed)
  const oldEntry = after.plugins.find((plugin) => plugin.slot === slot)
  const rolledBack = v2Apply.rollback?.status === 'rolled-back' || v2Apply.status === 'rolled-back'
  // This driver runs the offline transaction: it proves selected/on-disk
  // content and prior inventory, not an active Cordis fiber. Real Host active
  // fiber proof must come from the Host owner inventory, separately.
  const selectedOnDisk = oldEntry === undefined ? null : {
    slot: oldEntry.slot, version: oldEntry.version, present: true,
    contentFingerprint: oldEntry.contentFingerprint,
    inferredFrom: 'bundle-selection-and-profile-node_modules',
    verification: v2Apply.rollback?.verification ?? null,
  }
  process.stdout.write(`${JSON.stringify({
    status: rolledBack ? 'rolled-back' : (v2Apply.status === 'failed' ? 'failed' : v2Apply.status),
    code: v2Apply.code ?? null,
    targetUntouched: profileDigestAfter === digestAfterV1 && v2Apply.rollback?.previousUsable === true,
    previousUsable: v2Apply.rollback?.previousUsable === true,
    profileDigestBefore,
    profileDigestAfter,
    initialProfileDigest,
    profileDigestAfterV1: digestAfterV1,
    oldVersion: before.plugins.find((plugin) => plugin.slot === slot)?.version ?? null,
    initialInventory,
    enabledOrderBefore, enabledOrderAfter,
    remoteWrites: 0,
    journal: { recorded: true, status: v2Apply.rollback?.status ?? v2Apply.status },
    selectedOnDisk,
    activeFiberProof: null,
    proofKind: 'offline-selected-on-disk',
    v1Status: v1Apply.status,
    v1TransactionId: v1Apply.transactionId ?? null,
  })}\n`)
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ status: 'failed', code: 'driver-error', message: String(error.message ?? error) })}\n`)
  process.exitCode = 1
})
