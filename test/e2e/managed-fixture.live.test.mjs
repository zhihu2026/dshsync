import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { createInstance, relaunchInstance, launchInstance, waitReady, stopInstance } from '../../scripts/acceptance/lib/desktop.mjs'
import { installExactTarball } from '../../scripts/acceptance/lib/install.mjs'
import {
  buildManagedWrapper, startManagedHttpsOrigin, managedInstallEvidence,
} from '../../scripts/acceptance/lib/managed-fixture.mjs'
import { loadSnapshotModule } from '../../scripts/acceptance/lib/policy-fixture.mjs'
import { createOwnerClient } from '../../scripts/acceptance/lib/owner.mjs'

const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'
const SNAPSHOT_MODULE = fileURLToPath(new URL('../../src/snapshot/index.mjs', import.meta.url))

test('managed wrapper installs from a test-only HTTPS tarball and capture sees the allowlisted leaf', { skip: !LIVE || !existsSync(SNAPSHOT_MODULE), timeout: 480_000 }, async (t) => {
  const run = createRunRoot({})
  const a = createInstance({ run, id: 'A' })
  const b = createInstance({ run, id: 'B' })
  let origin
  let live = false
  t.after(async () => {
    if (origin !== undefined) await origin.stop().catch(() => {})
    if (live) {
      await stopInstance(a).catch(() => {})
      await stopInstance(b).catch(() => {})
    }
    removeRunRoot(run)
  })

  launchInstance(a)
  await waitReady(a)
  await stopInstance(a)
  launchInstance(b)
  await waitReady(b)
  await stopInstance(b)
  live = true

  const snapshot = await loadSnapshotModule(SNAPSHOT_MODULE)
  const wrapper = buildManagedWrapper({ directory: join(run.root, 'managed-wrapper') })
  origin = await startManagedHttpsOrigin({ run, files: [{ path: '/acceptance-managed.tgz', wrapper }] })

  for (const instance of [a, b]) {
    const installed = await installExactTarball({
      instance,
      tarball: origin.url,
      packageName: wrapper.name,
      timeoutMs: 400_000,
      envExtra: { NODE_EXTRA_CA_CERTS: origin.certPath },
    })
    assert.equal(installed.version, '0.1.0')
    assert.ok(String(installed.dependency).startsWith('https://'), `dependency is ${String(installed.dependency)}`)
    const evidence = managedInstallEvidence({ profileDir: instance.profilePath, wrapper, snapshot })
    assert.equal(evidence.bundle, true)
    assert.equal(evidence.managedRow, true)
    assert.equal(evidence.installedRealVersion, wrapper.realVersion)
    assert.equal(evidence.sourceKind, 'tarball')
    assert.equal(evidence.requiresContentVerification, true)
    assert.equal(evidence.rowConfigValue, String(wrapper.value))
    const policy = snapshot.createPortablePolicy()
    const collected = snapshot.collectPortableConfig({
      pluginName: wrapper.realName,
      config: { [wrapper.field]: wrapper.value },
      policy,
    })
    assert.ok(collected.fields.some(field => field.path === wrapper.field && field.value === wrapper.value))
  }
  assert.notEqual(a.home, b.home)

  await relaunchInstance(a)
  const inventory = await createOwnerClient({ instance: a }).call('pluginInventory/list', {})
  assert.equal(inventory.status, 200)
  const entries = inventory.body.result.value.entries
  const rowEntry = entries.find(entry => String(entry.entryId).includes(wrapper.rowId)
    && entry.enabled === true)
    ?? entries.find(entry => String(entry.moduleName).includes(wrapper.realName) && entry.enabled === true)
  assert.ok(rowEntry, `managed row not present/enabled in the real Host inventory: ${JSON.stringify(entries.slice(0, 12))}`)
  assert.equal(rowEntry.enabled, true)
  await stopInstance(a)
})
