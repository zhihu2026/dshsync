import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  loadSnapshotModule, assertPortableLeaf, assertNonPortableFileSource, assertPortableRegistrySource,
  findManagedRow, effectiveLeafValue,
} from '../../scripts/acceptance/lib/policy-fixture.mjs'

const APP = '/Applications/DeepSeek Harness.app'
const SNAPSHOT_MODULE = fileURLToPath(new URL('../../src/snapshot/index.mjs', import.meta.url))
const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'

test('the shipped M4 policy allowlists a real managed leaf and capture collects it', { skip: !LIVE || !existsSync(SNAPSHOT_MODULE) }, async () => {
  const snapshot = await loadSnapshotModule(SNAPSHOT_MODULE)
  const policy = snapshot.createPortablePolicy()
  const leaf = assertPortableLeaf({
    snapshot,
    policy,
    pluginName: '@deepseek-ai/dsh-agent-instructions',
    field: 'maxBytes',
    expectedType: 'integer',
    value: 8_000_000,
  })
  assert.equal(leaf.portable, true)
  assert.equal(leaf.fieldPath, 'maxBytes')
  const fields = snapshot.collectPortableConfig({
    pluginName: '@deepseek-ai/dsh-agent-instructions',
    config: { maxBytes: 8_000_000 },
    policy,
  })
  assert.ok(fields.fields.some(entry => entry.path === 'maxBytes' && entry.value === 8_000_000))
  const skill = snapshot.collectPortableConfig({
    pluginName: '@deepseek-ai/dsh-skill-filesystem',
    config: { watch: true, dshHome: '/tmp/x' },
    policy,
  })
  assert.ok(skill.fields.some(entry => entry.path === 'watch' && entry.value === true))
  assert.ok(skill.omissions.some(entry => entry.path === 'dshHome' && entry.reason === 'device-local-field'))
  const rejected = snapshot.validatePortableValue(
    snapshot.classifyField(policy, '@deepseek-ai/dsh-agent-instructions', 'maxBytes'),
    11_000_000,
  )
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'invalid-value')
})

test('managed runtime rows are found in the shipped app bundle', { skip: !LIVE || !existsSync(join(APP, 'Contents/Resources/app.asar')) }, () => {
  const row = findManagedRow({ appPath: APP, moduleName: '@deepseek-ai/dsh-agent-instructions' })
  assert.equal(row.patchId, 'agent-instructions')
  const composed = effectiveLeafValue({ runtimeConfig: row.config, profilePatchText: '- update:\n    - id: agent-instructions\n      config:\n        maxBytes: 8000000\n', patchId: row.patchId, field: 'maxBytes' })
  assert.equal(composed, 8_000_000)
})

test('fixture sources are classified: file is device-local, registry exact is portable', { skip: !LIVE || !existsSync(SNAPSHOT_MODULE) }, async () => {
  const snapshot = await loadSnapshotModule(SNAPSHOT_MODULE)
  assert.equal(assertNonPortableFileSource(snapshot, '/tmp/dshsync-fixture-1.0.0.tgz'), true)
  assert.equal(assertPortableRegistrySource(snapshot, '@deepseek-ai/dsh-app-boot', '0.1.0-rc.6'), true)
})
