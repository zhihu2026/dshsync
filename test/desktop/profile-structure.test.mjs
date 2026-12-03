import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startManagedHttpsOrigin } from '../../scripts/acceptance/lib/managed-fixture.mjs'

const exec = promisify(execFile)
const app = '/Applications/DeepSeek Harness.app/Contents/Resources'
const cli = join(app, 'runtime', 'cli', 'bin', 'dsh')
const driverSource = `
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDesktopHostAdapter, createDesktopTransaction } from ${JSON.stringify(new URL('../../src/desktop/index.mjs', import.meta.url).href)}
import { stagedPackageFingerprint } from ${JSON.stringify(new URL('../../src/desktop/fingerprint.mjs', import.meta.url).href)}
import { captureSnapshot, createPortablePolicy, itemFingerprint, projectSnapshot, sha256Digest } from ${JSON.stringify(new URL('../../src/snapshot/index.mjs', import.meta.url).href)}
import { createDesktopPort } from ${JSON.stringify(new URL('../../src/sync/desktop-port.mjs', import.meta.url).href)}

const fixture = 'dsh-structure-fixture'
const rowKey = (id) => 'plugin-row:' + id + '#' + fixture
const field = 'plugin-config:own-a#' + fixture + '#details.with#hash'
const rowItems = (capture) => capture.items.filter((item) => item.key.startsWith('plugin-row:')).map((item) => item.key)
const restore = (item, value) => ({ key: item.key, kind: item.kind, action: 'restore', item: { ...item, value, fingerprint: itemFingerprint(item.kind, value) } })
const drop = (key) => ({ key, kind: 'setting', action: 'delete', item: null })

async function run(ctx) {
  const profileContext = ctx.get('profileContext')
  const roots = { 'dsh-home': profileContext.home, 'agents-home': process.env.DSH_AGENTS_HOME }
  const policy = createPortablePolicy({ pluginSchemas: { [fixture]: { fields: { details: {
    'with#hash': { portability: 'portable', type: 'string' },
    keep: { portability: 'portable', type: 'string' },
  } } } } })
  const adapter = createDesktopHostAdapter({
    services: Object.fromEntries(['pluginManager', 'configEditor', 'pluginInventory', 'loader', 'pluginPackages'].map((key) => [key, ctx.get(key)])),
    profileContext, roots, hmr: ctx.get('hmr') !== undefined,
    dshVersion: '0.2.2-rc.5', hostProtocolVersion: 4, bootId: process.env.DSH_PROBE_PHASE,
  })
  const interrupted = process.env.DSH_PROBE_PHASE === 'interrupt'
  const stageRoot = join(roots['dsh-home'], 'stage')
  const transaction = interrupted ? createDesktopTransaction({ ...adapter.transactionOptions({ stageRoot }), testHooks: { interruptDuring: 'file-inflight' } }) : undefined
  const port = createDesktopPort({ hostAdapter: adapter, createDesktopTransaction, captureSnapshot, projectSnapshot, roots, policy,
    stageRoot, hostHome: process.env.HOME, hostCwd: process.cwd(), transaction })
  const order = (capture) => capture.items.find((item) => item.key === 'order:rows')
  const item = (capture, key) => capture.items.find((item) => item.key === key)
  if (process.env.DSH_PROBE_PHASE === 'reboot') {
    const state = await port.capture()
    assert.deepEqual(order(state).value, ['inherited-a', 'inherited-b', 'own-b', 'local-only'])
    assert.deepEqual(rowItems(state), [rowKey('inherited-a'), rowKey('inherited-b'), rowKey('local-only'), rowKey('own-b')])
    const status = await port.status()
    const undo = await port.undo({ expectedTransaction: { id: status.lastCommitted.transactionId, planRevision: 'delete-own' } })
    assert.equal(undo.status, 'undo-committed', JSON.stringify(undo))
    assert.deepEqual(order(await port.capture()).value, ['inherited-a', 'inherited-b', 'own-b', 'local-only', 'own-a'])
    return
  }
  const before = await port.capture()
  if (interrupted || process.env.DSH_PROBE_PHASE === 'recover') {
    const expected = ['inherited-a', 'inherited-b', 'package-inherited', 'own-b', 'local-only', 'own-a', 'package-own']
    if (!interrupted) {
      const recovered = await port.recover()
      assert.equal(recovered.status, 'rolled-back', JSON.stringify(recovered))
      assert.equal(recovered.rollback.previousUsable, true)
      assert.deepEqual(order(await port.capture()).value, expected)
      assert.equal((await port.status()).transaction, null)
      return
    }
    assert.deepEqual(order(before).value, expected)
    const nextOrder = ['inherited-a', 'inherited-b', 'package-inherited', 'own-a', 'local-only', 'own-b', 'package-own']
    const data = Buffer.from('before pending portable write\\n')
    const contentDigest = sha256Digest(data)
    const file = { key: 'file:instruction/agents-home/AGENTS.md', kind: 'file', category: 'instruction', ref: 'blob:' + contentDigest }
    const actions = [restore(order(before), nextOrder), restore(file, { root: 'agents-home', path: 'AGENTS.md', contentDigest, mode: 0o644 })]
    const result = await port.apply({ planRevision: 'interrupted-profile-write', actions, affected: actions, blobs: new Map([[contentDigest, data]]) })
    assert.equal(result.code, 'interrupted', JSON.stringify(result))
    assert.deepEqual(order(await port.capture()).value, nextOrder)
    return
  }
  const revertable = async (planRevision, actions) => {
    const request = { planRevision, actions, affected: actions, expectedLocalDigest: await port.localDigest() }
    const preflight = await port.preflight(request)
    assert.equal(preflight.status, 'ready', JSON.stringify(preflight))
    const result = await port.apply(request)
    assert.equal(result.status, 'committed', JSON.stringify(result))
    return result
  }
  if (process.env.DSH_PROBE_PHASE === 'packages') {
    const name = 'dsh-structure-package'
    const plugin = { name, slot: name, version: '1.0.0', source: { kind: 'tarball', url: process.env.DSH_PROBE_TARBALL, requiresContentVerification: true },
      contentFingerprint: await stagedPackageFingerprint(process.env.DSH_PROBE_PACKAGE_DIR) }
    const packageKey = 'plugin:' + name
    const inheritedKey = 'plugin-row:package-inherited#' + name
    const ownKey = 'plugin-row:package-own#' + name
    const rowValue = { name, disabled: false }
    const bundleOrder = item(before, 'order:bundles')
    const installation = await revertable('install-bundle-and-rows', [restore({ key: packageKey, kind: 'plugin', category: 'plugin' }, plugin),
      restore({ key: inheritedKey, kind: 'setting', category: 'plugin' }, rowValue), restore(bundleOrder, [...bundleOrder.value, name]),
      restore({ key: ownKey, kind: 'setting', category: 'plugin' }, rowValue),
      restore(order(before), ['inherited-a', 'inherited-b', 'package-inherited', 'own-b', 'local-only', 'own-a', 'package-own'])])
    const installed = await port.capture()
    assert.equal(item(installed, packageKey).value.version, '1.0.0')
    assert.equal(item(installed, ownKey).value.disabled, false)
    const localFile = join(profileContext.dir, 'node_modules', name, 'local-note.txt')
    await writeFile(localFile, 'newer local package data')
    const installedDigest = await port.localDigest()
    const blockedUndo = await port.undo({ expectedTransaction: { id: installation.transactionId, planRevision: 'install-bundle-and-rows' } })
    assert.equal(blockedUndo.code, 'package-third-state')
    assert.equal(await port.localDigest(), installedDigest)
    assert.equal((await port.status()).transaction, null)
    await rm(localFile)
    const packageFirst = ['package-inherited', 'inherited-a', 'inherited-b', 'own-b', 'local-only', 'own-a', 'package-own']
    await revertable('reorder-bundle-layers', [restore(item(installed, 'order:bundles'), [name, fixture]), restore(order(installed), packageFirst)])
    assert.deepEqual(order(await port.capture()).value, packageFirst)
    assert.equal((await port.undo()).status, 'undo-committed')
    assert.deepEqual(order(await port.capture()).value, order(installed).value)
    const created = await port.capture()
    const uninstall = [
      { key: packageKey, kind: 'plugin', action: 'delete', item: null }, drop(inheritedKey), drop(ownKey),
      restore(item(created, 'order:bundles'), bundleOrder.value), restore(order(created), order(before).value),
    ]
    const removed = await revertable('uninstall-proven-slot', uninstall)
    const after = await port.capture()
    assert.equal(item(after, packageKey), undefined)
    assert.equal(item(after, inheritedKey), undefined)
    assert.equal(item(after, ownKey), undefined)
    assert.deepEqual(order(after).value, order(before).value)
    const undone = await port.undo({ expectedTransaction: { id: removed.transactionId, planRevision: 'uninstall-proven-slot' } })
    assert.equal(undone.status, 'undo-committed', JSON.stringify(undone))
    assert.deepEqual(order(await port.capture()).value, order(created).value)
    return
  }
  assert.deepEqual(order(before).value, ['inherited-a', 'inherited-b', 'own-a', 'local-only', 'own-b'])
  const refusal = async (actions, code) => {
    const digest = await port.localDigest()
    const checked = await port.preflight({ planRevision: code, actions, affected: actions })
    assert.equal(checked.status, 'rejected', JSON.stringify(checked))
    assert.equal(checked.effect?.reason ?? checked.code, code, JSON.stringify(checked))
    assert.equal(await port.localDigest(), digest)
  }
  await refusal([drop(rowKey('inherited-a')), restore(order(before), ['inherited-b', 'own-a', 'local-only', 'own-b'])], 'row-removal-unsupported')
  await refusal([drop(rowKey('local-only')), restore(order(before), ['inherited-a', 'inherited-b', 'own-a', 'own-b'])], 'row-has-local-config')
  const tx = createDesktopTransaction(adapter.transactionOptions({ stageRoot }))
  const localField = await tx.preflight({ planRevision: 'device-local-unset', dshVersion: '0.2.2-rc.5',
    packages: { actions: [] }, rows: { rows: [], changes: [], unset: [{ rowId: 'local-only', field: 'machineSetting' }] }, portablePolicy: policy })
  assert.equal(localField.code, 'privacy-violation')
  await refusal([restore(order(before), ['inherited-b', 'inherited-a', 'own-a', 'local-only', 'own-b'])], 'row-order-unsupported')
  await revertable('disable-inherited', [restore(item(before, rowKey('inherited-a')), { name: fixture, disabled: true }),
    restore(order(before), ['inherited-b', 'own-a', 'local-only', 'own-b'])])
  const inactive = await port.capture()
  await revertable('enable-inherited', [restore(item(inactive, rowKey('inherited-a')), { name: fixture, disabled: false }),
    restore(order(inactive), order(before).value)])
  await revertable('disable-own', [restore(item(before, rowKey('own-a')), { name: fixture, disabled: true }),
    restore(order(before), ['inherited-a', 'inherited-b', 'local-only', 'own-b'])])
  const disabled = await port.capture()
  assert.equal(item(disabled, field).value, 'old')
  assert.equal(item(disabled, rowKey('own-a')).value.disabled, true)
  assert.equal((await port.undo()).status, 'undo-committed')
  await revertable('unset-hash', [drop(field)])
  const unset = await port.capture()
  assert.equal(item(unset, field), undefined)
  assert.equal(item(unset, 'plugin-config:own-a#' + fixture + '#details.keep').value, 'sibling')
  assert.equal((await port.undo()).status, 'undo-committed')
  assert.equal(item(await port.capture(), field).value, 'old')
  await revertable('order-own', [restore(order(before), ['inherited-a', 'inherited-b', 'own-b', 'local-only', 'own-a'])])
  const ordered = await port.capture()
  assert.deepEqual(order(ordered).value, ['inherited-a', 'inherited-b', 'own-b', 'local-only', 'own-a'])
  const actions = ordered.items.filter((entry) => entry.key === rowKey('own-a') || entry.key.startsWith('plugin-config:own-a#')).map((entry) => drop(entry.key))
  actions.push(restore(order(ordered), ['inherited-a', 'inherited-b', 'own-b', 'local-only']))
  const deleted = await revertable('delete-own', actions)
  assert.equal(item(await port.capture(), rowKey('own-a')), undefined)
  const wrong = await port.undo({ expectedTransaction: { id: deleted.transactionId, planRevision: 'another-restore' } })
  assert.equal(wrong.code, 'desktop-transaction-mismatch', JSON.stringify(wrong))
  assert.equal((await readFile(join(profileContext.dir, 'cordis.patch.yml'), 'utf8')).includes('local-only-value'), true)
}

export const inject = ['profileContext', 'loader', 'pluginManager', 'configEditor', 'pluginInventory', 'pluginPackages', 'hmr', 'appReady', 'appExit']
export function apply(ctx) {
  ctx.get('appReady').onReady(() => {
    void run(ctx).then(() => { console.log('PROFILE_STRUCTURE_PROOF'); ctx.get('appExit')(0) }, (error) => {
      console.error(error); ctx.get('appExit')(1)
    })
  })
}
`

test('packaged rc.5 applies and verifies profile-owned changes through the Desktop port', async (t) => {
  try { await access(cli) } catch { t.skip('packaged Desktop CLI is unavailable'); return }
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshsync-profile-structure-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = { HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh'), DSH_AGENTS_HOME: join(root, 'agents'), TMPDIR: join(root, 'tmp') }
  const profile = join(paths.DSH_HOME, 'profiles', 'sync-structure-probe')
  const initial = join(root, 'initial', 'package')
  const extra = join(root, 'extra', 'package')
  await Promise.all([...Object.values(paths), profile, initial, extra].map((path) => mkdir(path, { recursive: true, mode: 0o700 })))
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'isolated-structure-profile', private: true, dsh: { profile: { bundles: [] } } }))
  async function packageTarball(directory, name, ids) {
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', main: './index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    await writeFile(join(directory, 'index.mjs'), 'export function apply() {}\n')
    await writeFile(join(directory, 'cordis.patch.yml'), '- insert:\n' + ids.map((id) => `    - id: ${id}\n      name: ${name}\n`).join(''))
    const archive = join(directory, '..', `${name}.tgz`)
    execFileSync('/usr/bin/tar', ['--no-mac-metadata', '-czf', archive, '-C', join(directory, '..'), 'package'], { cwd: root })
    return archive
  }
  const initialTar = await packageTarball(initial, 'dsh-structure-fixture', ['inherited-a', 'inherited-b'])
  const extraTar = await packageTarball(extra, 'dsh-structure-package', ['package-inherited'])
  const origin = await startManagedHttpsOrigin({ run: { root }, files: [{ path: '/initial.tgz', tarball: initialTar }, { path: '/extra.tgz', tarball: extraTar }] })
  t.after(() => origin.stop())
  await writeFile(join(profile, 'structure-driver.mjs'), driverSource)
  await writeFile(join(profile, 'cordis.patch.yml'), `- insert:
    - id: manager
      name: '@deepseek-ai/dsh-plugin-manager'
    - id: inventory
      name: '@deepseek-ai/dsh-host-plugin-inventory'
    - id: editor
      name: '@deepseek-ai/dsh-config-editor'
    - id: timer
      name: '@deepseek-ai/cordis-plugin-timer'
    - id: hmr
      name: '@deepseek-ai/dsh-hmr'
      config: { root: [] }
    - id: own-a
      name: dsh-structure-fixture
      config:
        details:
          'with#hash': old
          keep: sibling
    - id: local-only
      name: dsh-structure-fixture
      config: { apiKey: local-only-value, machineSetting: private-widget }
    - id: own-b
      name: dsh-structure-fixture
    - id: structure-driver
      name: ./structure-driver.mjs
`, { mode: 0o600 })
  const env = { ...paths, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', DSH_TELEMETRY_DISABLED: '1', NODE_EXTRA_CA_CERTS: origin.certPath,
    DSH_PROBE_TARBALL: origin.urlFor('/extra.tgz'), DSH_PROBE_PACKAGE_DIR: extra }
  const version = spawnSync(cli, ['--version'], { cwd: root, env, encoding: 'utf8', timeout: 10000 })
  if (version.stdout?.trim() !== '0.2.2-rc.5') { t.skip('packaged Desktop CLI is not rc.5'); return }
  const runCli = async (args, extraEnv = {}) => {
    try { return await exec(cli, args, { cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 30000 }) } catch (error) {
      assert.fail(`${args.join(' ')}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`)
    }
  }
  await runCli(['plugin', '--profile', 'sync-structure-probe', 'add', origin.urlFor('/initial.tgz')])
  for (const phase of ['apply', 'reboot', 'packages', 'interrupt', 'recover']) {
    const run = await runCli(['--profile', 'sync-structure-probe'], { DSH_PROBE_PHASE: phase })
    assert.match(run.stdout, /PROFILE_STRUCTURE_PROOF/, `${phase}\n${run.stdout}\n${run.stderr}`)
  }
})
