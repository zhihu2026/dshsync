import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, rowChange, RELEASE,
} from './helpers.mjs'

function withoutJournal(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !key.startsWith('.dshsync')))
}

async function markPending(fixture, keys) {
  const workspace = await readFile(join(fixture.profileDir, 'pnpm-workspace.yaml'), 'utf8')
  const updated = workspace.replace('allowBuilds:\n', `allowBuilds:\n${keys.map((key) => `  ${key}: set this to true or false\n`).join('')}`)
  await writeFile(join(fixture.profileDir, 'pnpm-workspace.yaml'), updated)
}

test('R3-4 a control-file mode change at the offline writer boundary is refused', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, {
    verifyNow: async () => fixture.inventory(),
    testHooks: { beforeControlWrite: async () => { await chmod(join(fixture.profileDir, 'package.json'), 0o600) } },
  })
  const result = await tx.apply(requestWith({
    packages: [installAction('dsh-new-bundle', '2.0.0', { kind: 'registry', name: 'dsh-new-bundle', version: '2.0.0' }, {
      contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', '2.0.0'),
    })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'plan-mismatch')
  const mode = (await import('node:fs/promises')).stat
  assert.equal(((await mode(join(fixture.profileDir, 'package.json'))).mode & 0o777), 0o600)
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
})

test('R3-4 a live config leaf changed at the ConfigEditor entry is not overwritten or committed', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const edit = host.configEditor.edit
  let entered = false
  host.configEditor.edit = async (entry, change) => {
    if (!entered) {
      entered = true
      entry.options.config = { ...entry.options.config, enabled: false }
    }
    return await edit(entry, change)
  }
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({
    rows: [rowChange('old-plugin', 'dsh-old-bundle', { enabled: false })],
  }))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.notEqual(result.status, 'committed')
  assert.equal(host.entries[0].options.config.enabled, false)
  const journal = JSON.parse(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
  assert.equal(journal.state, 'rollback-failed')
})

test('R3-5 build approvals bind to the owning planned install and are restored on rollback', async () => {
  const fixture = await makeFixture({ packages: {
    'dsh-build-bundle-2': { name: 'dsh-build-bundle-2', version: '1.0.0', bundle: true, buildScripts: true },
  } })
  await markPending(fixture, ['dsh-build-bundle', 'dsh-build-bundle-2'])
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const first = await tx.apply(requestWith({
    packages: [
      installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
      }),
      installAction('dsh-build-bundle-2', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle-2', version: '1.0.0' }, {
        contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle-2', '1.0.0'),
      }),
    ],
    approvals: ['dsh-build-bundle', 'dsh-build-bundle-2'],
  }))
  assert.equal(first.ok, true, JSON.stringify(first))
  const installs = host.calls.filter((call) => call.method === 'installBundle')
  assert.deepEqual(installs.map((call) => call.options.approvedBuilds), [['dsh-build-bundle'], ['dsh-build-bundle-2']])

  const fixture2 = await makeFixture({ packages: {
    'dsh-build-bundle-2': { name: 'dsh-build-bundle-2', version: '1.0.0', bundle: true, buildScripts: true },
  } })
  await markPending(fixture2, ['dsh-build-bundle', 'dsh-build-bundle-2'])
  const host2 = makeLiveHost(fixture2)
  const install2 = host2.pluginManager.installBundle
  host2.pluginManager.installBundle = async (spec, options) => {
    if (String(spec).includes('dsh-build-bundle-2')) return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'operation-error' } }
    return await install2(spec, options)
  }
  const tx2 = await createTransaction(fixture2, { host: host2 })
  const failed = await tx2.apply(requestWith({
    packages: [
      installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
        contentFingerprint: await fixture2.packageFingerprint('dsh-build-bundle', '1.0.0'),
      }),
      installAction('dsh-build-bundle-2', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle-2', version: '1.0.0' }, {
        contentFingerprint: await fixture2.packageFingerprint('dsh-build-bundle-2', '1.0.0'),
      }),
    ],
    approvals: ['dsh-build-bundle', 'dsh-build-bundle-2'],
  }))
  assert.equal(failed.ok, false, JSON.stringify(failed))
  assert.equal(failed.rollback.previousUsable, true)
  const workspace = await readFile(join(fixture2.profileDir, 'pnpm-workspace.yaml'), 'utf8')
  assert.match(workspace, /dsh-build-bundle: set this to true or false/)
  assert.match(workspace, /dsh-build-bundle-2: set this to true or false/)
})

test('R3-6 an inherited Host row is editable live and undo restores only approved leaves', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const inherited = { options: { id: 'inherited-row', name: 'dsh-inherited', config: { a: 1, b: 5 } }, entryId: 'entry:inherited', fiber: {} }
  host.entries.push(inherited)
  const realInventory = host.inventory.bind(host)
  host.inventory = async () => {
    const inventory = await realInventory()
    return {
      ...inventory,
      rows: [...inventory.rows, { id: 'inherited-row', slot: 'dsh-inherited', name: 'dsh-inherited', disabled: false, config: JSON.parse(JSON.stringify(inherited.options.config)) }],
    }
  }
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    rows: [{ row: { id: 'inherited-row', name: 'dsh-inherited', config: { a: 2 } }, change: { id: 'inherited-row', changed: true, patch: 'update' } }],
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(inherited.options.config.a, 2)
  inherited.options.config.b = 9
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  assert.equal(undo.status, 'undo-committed')
  assert.equal(inherited.options.config.a, 1)
  assert.equal(inherited.options.config.b, 9)
  await assert.rejects(readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8'))
})

test('R3-8 order undo and rollback toggle only journaled managed slots', async () => {
  const fixture = await makeFixture({ initialDependencies: { 'dsh-old-bundle': '1.0.0', 'dsh-other-bundle': '1.0.0' } })
  const manifest = JSON.parse(await fixture.file('package.json'))
  manifest.dsh.profile.bundles.push('dsh-other-bundle')
  await fixture.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  const host = makeLiveHost(fixture, { bundleReorder: true })
  const tx = await createTransaction(fixture, { host })
  const applied = await tx.apply(requestWith({
    order: { bundles: ['dsh-other-bundle', 'dsh-old-bundle'], managedSlots: ['dsh-other-bundle', 'dsh-old-bundle'], rows: [] },
  }))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const changed = JSON.parse(await fixture.file('package.json')).dsh.profile.bundles
  assert.deepEqual(changed, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-other-bundle', 'dsh-old-bundle'])
  host.calls.length = 0
  const undo = await tx.undo()
  assert.equal(undo.ok, true, JSON.stringify(undo))
  const toggled = host.calls.filter((call) => call.method === 'setBundleEnabled').map((call) => call.name)
  assert.deepEqual([...new Set(toggled)].sort(), ['dsh-old-bundle', 'dsh-other-bundle'])
  assert.ok(!toggled.includes('@deepseek-ai/dsh-base'))
  assert.ok(!toggled.includes('@deepseek-ai/dsh-web-app'))
})
