import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  makeFixture, makeLiveHost, createTransaction, requestWith, installAction, digestFile,
} from './helpers.mjs'

async function installNew(fixture, version = '2.0.0') {
  return installAction('dsh-new-bundle', version, { kind: 'registry', name: 'dsh-new-bundle', version }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-new-bundle', version),
  })
}

test('portable leaf unset removes only the approved typed path and undo restores it', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const result = await tx.apply(requestWith({
    rowsUnset: [{ rowId: 'llm-pi-ai', field: 'providers.zai.reasoning' }],
  }))
  assert.equal(result.ok, true, JSON.stringify(result))
  const patch = await fixture.file('cordis.patch.yml')
  assert.doesNotMatch(patch, /reasoning: high/)
  assert.match(patch, /apiKeyEnv: ZAI_CODING_CN_KEY/)
  const inventory = await fixture.inventory()
  const row = inventory.rows.find((entry) => entry.id === 'llm-pi-ai')
  assert.equal(row.config.providers.zai.reasoning, undefined)
  const undo = await tx.undo()
  assert.equal(undo.status, 'undo-committed', JSON.stringify(undo))
  assert.match(await fixture.file('cordis.patch.yml'), /reasoning: high/)
})

test('raw before/after digest and mode bind file writes; semantic M4 fingerprints are not byte hashes', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  await mkdir(join(fixture.agentsHome, 'skills'), { recursive: true })
  const bytes = 'approved\n'
  const raw = digestFile(bytes)
  const request = requestWith({
    files: { writes: [{ key: 'file:skill', category: 'skill', root: 'agents-home', path: 'skill.md', data: bytes, contentDigest: raw, mode: 0o644 }] },
    affected: [{
      key: 'file:skill', kind: 'file', action: 'pull',
      before: { absent: true }, after: { digest: raw, mode: 0o644 },
      beforeFingerprint: 'sha256:semantic-item-identity',
    }],
  })
  const result = await tx.apply(request)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await readFile(join(fixture.agentsHome, 'skills', 'skill.md'), 'utf8'), bytes)

  const changed = await createTransaction(fixture).then((tx2) => tx2.apply(requestWith({
    files: { writes: [{ key: 'file:other', category: 'skill', root: 'agents-home', path: 'other.md', data: 'new\n', contentDigest: digestFile('new\n'), mode: 0o644 }] },
    affected: [{ key: 'file:other', kind: 'file', action: 'pull', before: { digest: digestFile('different\n'), mode: 0o644 }, after: { digest: digestFile('new\n'), mode: 0o644 } }],
  })))
  assert.equal(changed.ok, false)
  assert.equal(changed.code, 'local-changed-after-approval')
})

test('scoped package removal deletes the slot, preserves other bundles and can be undone', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const install = await tx.apply(requestWith({ packages: [await installNew(fixture)] }))
  assert.equal(install.status, 'committed')
  const inventory = await fixture.inventory()
  const installed = inventory.plugins.find((plugin) => plugin.slot === 'dsh-new-bundle')
  const remove = await tx.apply(requestWith({
    packages: [{ slot: 'dsh-new-bundle', name: 'dsh-new-bundle', action: 'remove', version: '2.0.0', contentFingerprint: installed.contentFingerprint }],
  }))
  assert.equal(remove.ok, true, JSON.stringify(remove))
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.equal(manifest.dependencies['dsh-new-bundle'], undefined)
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle'])
  const after = await fixture.inventory()
  assert.equal(after.plugins.some((plugin) => plugin.slot === 'dsh-new-bundle'), false)
  const undo = await tx.undo()
  assert.equal(undo.status, 'undo-committed')
  assert.equal(JSON.parse(await fixture.file('package.json')).dependencies['dsh-new-bundle'], '2.0.0')
  assert.equal((await fixture.inventory()).plugins.some((plugin) => plugin.slot === 'dsh-new-bundle' && plugin.active), true)
})

test('a scoped order only reorders managed slots and leaves protected bundles untouched', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const request = requestWith({
    packages: [await installNew(fixture)],
    order: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', 'dsh-new-bundle'], rows: [], managedSlots: ['dsh-new-bundle'] },
    target: { installed: [], localMappings: [], protectedPackages: ['dsh-old-bundle'] },
  })
  const result = await tx.apply(request)
  assert.equal(result.ok, true, JSON.stringify(result))
  const manifest = JSON.parse(await fixture.file('package.json'))
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-old-bundle', 'dsh-new-bundle'])
})

test('live unset edits through ConfigEditor and live undo restores the previous value', async () => {
  const fixture = await makeFixture()
  const host = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host })
  const result = await tx.apply(requestWith({ rowsUnset: [{ rowId: 'llm-pi-ai', field: 'providers.zai.reasoning' }] }))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(host.state.configs.get('llm-pi-ai').providers.zai.reasoning, undefined)
  const undo = await tx.undo()
  assert.equal(undo.status, 'undo-committed')
  assert.equal(host.state.configs.get('llm-pi-ai').providers.zai.reasoning, 'high')
})


test('protected target slots cannot be replaced, and live order cannot move protected layers', async () => {
  const fixture = await makeFixture()
  const live = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host: live })
  const protectedReplace = await tx.preflight(requestWith({
    packages: [await installNew(fixture)],
    target: { installed: [], localMappings: [], protectedPackages: ['dsh-new-bundle'] },
  }))
  assert.equal(protectedReplace.ok, false)
  assert.equal(protectedReplace.code, 'protected-occupant')

  const orderLive = makeLiveHost(fixture, { bundleReorder: true })
  const orderTx = await createTransaction(fixture, { host: orderLive })
  const order = await orderTx.preflight(requestWith({
    packages: [await installNew(fixture)],
    target: { installed: [], localMappings: [], protectedPackages: ['dsh-old-bundle'] },
    order: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-new-bundle', 'dsh-old-bundle'],
      rows: [], managedSlots: ['dsh-new-bundle'],
    },
  }))
  assert.equal(order.ok, false)
  assert.equal(order.code, 'order-not-expressible')
})

test('live build approval requires a target-local pending undecided key before any mutation', async () => {
  const fixture = await makeFixture()
  const workspace = await fixture.file('pnpm-workspace.yaml')
  const build = installAction('dsh-build-bundle', '1.0.0', { kind: 'registry', name: 'dsh-build-bundle', version: '1.0.0' }, {
    contentFingerprint: await fixture.packageFingerprint('dsh-build-bundle', '1.0.0'),
  })
  const live = makeLiveHost(fixture)
  const tx = await createTransaction(fixture, { host: live })
  const notPending = await tx.apply(requestWith({ packages: [build], approvals: ['dsh-build-bundle'] }))
  assert.equal(notPending.ok, false)
  assert.equal(notPending.code, 'build-approval-not-pending')
  assert.equal(live.calls.length, 0)

  await fixture.write('pnpm-workspace.yaml', workspace.replace('  old-build: true', '  old-build: true\n  dsh-build-bundle: set this to true or false'))
  const approved = await tx.apply(requestWith({ packages: [build], approvals: ['dsh-build-bundle'] }))
  assert.equal(approved.ok, true, JSON.stringify(approved))
  assert.equal(approved.status, 'committed')
})

test('M4 skill directories accept resources, unknown categories are refused, and workspace mode is preserved', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  const files = [
    { key: 'file:skill-marker', category: 'skill', root: 'agents-home', path: 'demo/SKILL.md', data: '# demo\n', contentDigest: digestFile('# demo\n'), mode: 0o644 },
    { key: 'file:skill-resource', category: 'skill', root: 'agents-home', path: 'demo/references/guide.txt', data: 'guide\n', contentDigest: digestFile('guide\n'), mode: 0o644 },
  ]
  const ok = await tx.apply(requestWith({ files: { writes: files } }))
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(await readFile(join(fixture.agentsHome, 'skills', 'demo', 'references', 'guide.txt'), 'utf8'), 'guide\n')

  const bogus = await tx.preflight(requestWith({
    files: { writes: [{ category: 'bogus', root: 'agents-home', path: 'x.md', data: 'x', contentDigest: digestFile('x'), mode: 0o644 }] },
  }))
  assert.equal(bogus.ok, false)
  assert.equal(bogus.code, 'invalid-path')

  await chmod(join(fixture.profileDir, 'pnpm-workspace.yaml'), 0o644)
  const modeTx = await createTransaction(fixture, { verifyNow: async () => fixture.inventory() })
  await modeTx.apply(requestWith({ packages: [await installNew(fixture)] }))
  assert.equal((await stat(join(fixture.profileDir, 'pnpm-workspace.yaml'))).mode & 0o777, 0o644)
})

test('recovery refuses a pinned version mismatch before destructive rollback and keeps the journal', async () => {
  const fixture = await makeFixture()
  const tx = await createTransaction(fixture)
  const applied = await tx.apply(requestWith({ packages: [await installNew(fixture)] }))
  assert.equal(applied.status, 'restart-pending')
  const mismatched = await createTransaction(fixture, {
    readInventory: async () => ({ ...(await fixture.inventory()), dshVersion: '0.2.1' }),
  })
  const recovered = await mismatched.recover({ runningHostProvider: async () => ({ pid: process.pid, profileDir: fixture.profileDir, bootId: 'boot-after-version-gate', inventory: { ...(await fixture.inventory()), dshVersion: '0.2.1' } }) })
  assert.equal(recovered.ok, false)
  assert.equal(recovered.status, 'needs-attention')
  assert.equal(recovered.code, 'version-mismatch')
  assert.equal(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8').then(() => true, () => false), true)
})

test('an unverifiable rollback keeps the journal and never reports previousUsable', async () => {
  const fixture = await makeFixture()
  let sabotage = false
  let calls = 0
  const tx = await createTransaction(fixture, {
    readInventory: async () => {
      calls += 1
      const inventory = await fixture.inventory()
      if (!sabotage) return inventory
      return { ...inventory, plugins: inventory.plugins.map((plugin) => plugin.slot === 'dsh-old-bundle' ? { ...plugin, version: '0.9.9' } : plugin) }
    },
  })
  fixture.runner.failFrozen.push({ message: 'ERR_PNPM_FETCH_404\n', onFailure: () => { sabotage = true } })
  const result = await tx.apply(requestWith({ packages: [await installNew(fixture)] }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'install-failed')
  assert.equal(result.rollback.status, 'rollback-failed')
  assert.equal(result.rollback.previousUsable, false)
  assert.equal(await readFile(join(fixture.profileDir, '.dshsync', 'transaction.json'), 'utf8').then(() => true, () => false), true)
})
