import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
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
  assert.equal(undo.status, 'undo-committed')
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
    order: { bundles: ['dsh-new-bundle', 'dsh-old-bundle'], rows: [], managedSlots: ['dsh-new-bundle'] },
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
