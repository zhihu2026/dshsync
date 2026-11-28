import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createFakeDav, digestBytes, sealEnvelope, zipArchive } from './fake-dav.mjs'
import { createExternalDav } from '../../scripts/acceptance/lib/external-dav.mjs'
import { externalCredentialRotationScenario, externalFirstPublishScenario, plainHttpEndpointFor, productBaseUrl, publishedPrefix } from '../../scripts/acceptance/lib/external-publish.mjs'

const PASSPHRASE = 'synthetic-seal-passphrase'
const DAV_PASSWORD = 'synthetic-dav-password'

function publishFakeRevision(dav, { basePath, vaultId, marker }) {
  const prefix = `${basePath}/dshsync/v1/${vaultId}`
  const archive = zipArchive({ 'snapshot.json': '{"schema":"synthetic"}', 'files/instruction/agents-home/AGENTS.md': `# synthetic\n${marker}\n` })
  const sealed = sealEnvelope(archive, PASSPHRASE)
  const revision = 'a'.repeat(64)
  dav.files.set(`${prefix}/snapshots/revisions/${revision}.seal`, sealed)
  dav.files.set(`${prefix}/snapshots/head.json`, Buffer.from(JSON.stringify({ revision, generation: 'gen-1' })))
  return { revision, sealed, prefix }
}

test('first publish is read back, unsealed and adopted without changing the published bytes', async () => {
  const dav = createFakeDav()
  const marker = 'synthetic-marker-value'
  const owned = await createExternalDav({ origin: 'http://dav.test', username: 'fake', password: DAV_PASSWORD, fetchImpl: dav.fetch })
  const folder = 'dsh备份'
  const basePath = `/${owned.namespace}/${folder}`
  const baseUrl = `http://dav.test${basePath}`
  publishFakeRevision(dav, { basePath, vaultId: 'default', marker })

  const root = mkdtempSync(join(tmpdir(), 'external-publish-'))
  const file = join(root, 'AGENTS.md')
  writeFileSync(file, 'base\n')
  const session = {
    a: { agents: root }, b: { agents: root },
    connection: { baseUrl, username: 'fake', password: DAV_PASSWORD },
    externalFolder: folder,
    passphrase: PASSPHRASE,
    request: owned.request,
    deviceIdOf: async () => ({ vaultId: 'default' }),
    remoteOf: async () => 'constant',
    remoteFingerprint: value => value,
    rpcA: { updateSettings: async () => ({}), preview: async () => ({ plan: { revision: 'rev' } }), apply: async () => ({ status: 'applied' }) },
    rpcB: { preview: async () => ({ plan: { revision: 'rev2' } }), apply: async () => ({ status: 'applied' }) },
  }
  try {
    const result = await externalFirstPublishScenario.run(session)
    assert.equal(result.status, undefined)
    assert.equal(result.evidence.length, 4)
    const encoded = dav.calls.filter(call => call.path.includes('%E5%A4%87%E4%BB%BD'))
    assert.equal(encoded.length > 0, true, 'the Chinese folder was not percent-encoded on the wire')
    assert.equal(publishedPrefix({ baseUrl, vaultId: 'default' }), `${basePath}/dshsync/v1/default`)
  } finally {
    rmSync(root, { recursive: true, force: true })
    await owned.stop()
  }
})

test('first publish fails when the published revision changes during adoption', async () => {
  const dav = createFakeDav()
  const owned = await createExternalDav({ origin: 'http://dav.test', username: 'fake', password: DAV_PASSWORD, fetchImpl: dav.fetch })
  const basePath = `/${owned.namespace}/case`
  const baseUrl = `http://dav.test${basePath}`
  const published = publishFakeRevision(dav, { basePath, vaultId: 'default', marker: 'm' })
  const root = mkdtempSync(join(tmpdir(), 'external-publish-drift-'))
  const file = join(root, 'AGENTS.md')
  writeFileSync(file, 'base\n')
  const session = {
    a: { agents: root }, b: { agents: root },
    connection: { baseUrl, username: 'fake', password: DAV_PASSWORD },
    passphrase: PASSPHRASE,
    request: owned.request,
    deviceIdOf: async () => ({ vaultId: 'default' }),
    remoteOf: async () => 'constant',
    remoteFingerprint: value => value,
    rpcA: { updateSettings: async () => ({}), preview: async () => ({ plan: { revision: 'rev' } }), apply: async () => ({ status: 'applied' }) },
    rpcB: {
      preview: async () => ({ plan: { revision: 'rev2' } }),
      apply: async () => {
        dav.files.set(`${published.prefix}/snapshots/revisions/${published.revision}.seal`, sealEnvelope(zipArchive({ 'snapshot.json': '{}' }), PASSPHRASE))
        return { status: 'applied' }
      },
    },
  }
  try {
    await assert.rejects(externalFirstPublishScenario.run(session), /published revision changed/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    await owned.stop()
  }
})

test('credential rotation binds a child of the owned collection and needs a fresh password', async () => {
  const approvals = []
  let bound = null
  const owner = {
    saveConnection: async binding => {
      if (bound !== null && binding.username !== bound.username && binding.password === undefined) {
        const error = new Error('connection re-entry required')
        error.code = 'DSHSYNC_CONNECTION_REENTRY_REQUIRED'
        throw error
      }
      if (bound === null && binding.password === undefined) {
        const error = new Error('a password is required for a new connection')
        error.code = 'DSHSYNC_PASSWORD_REQUIRED'
        throw error
      }
      bound = binding
      return { baseUrl: binding.baseUrl }
    },
    forgetConnection: async () => { bound = null; return { forgotten: true } },
    updateSettings: async patch => { approvals.push(patch); return { settings: patch } },
  }
  const session = {
    connection: { baseUrl: 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef', username: 'fake', password: DAV_PASSWORD },
    rpcA: owner,
  }
  const result = await externalCredentialRotationScenario.run(session)
  assert.equal(result.status, undefined)
  assert.deepEqual(approvals, [{ allowPlainHttpEndpoints: ['http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef/rotated'] }])
})

test('plain HTTP approval key matches the encoded path the product will store', () => {
  const endpoint = plainHttpEndpointFor('http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef/dsh备份')
  assert.equal(endpoint, 'http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef/dsh%E5%A4%87%E4%BB%BD')
})

test('the product base URL always nests an optional folder under the owned collection', () => {
  const owned = 'dshsync-acc-0123456789abcdef0123456789abcdef'
  assert.equal(productBaseUrl({ origin: 'http://dav.test', namespace: owned }), 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef')
  assert.equal(productBaseUrl({ origin: 'http://dav.test', namespace: owned, folder: 'dsh备份' }),
    'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef/dsh备份')
  assert.equal(productBaseUrl({ origin: 'http://dav.test', namespace: owned, folder: 'a/b' }), null)
  assert.equal(productBaseUrl({ origin: 'http://dav.test', namespace: owned, folder: '..' }), null)
})

test('the runner refuses an unsafe external folder before touching the package or server', () => {
  const env = {
    ...process.env,
    DSH_ACCEPTANCE_DAV_ORIGIN: 'http://example.test',
    DSH_ACCEPTANCE_DAV_USERNAME: 'fake',
    DSH_ACCEPTANCE_DAV_PASSWORD: 'dummy',
    DSH_ACCEPTANCE_PACKAGE_SHA256: 'a'.repeat(64),
  }
  for (const folder of ['../evil', 'a/b', '']) {
    const result = spawnSync(process.execPath, ['scripts/acceptance/run-acceptance.mjs', '--external-dav', '--layers=desktop,product', '--tarball=absent.tgz', '--drivers=F0', `--external-folder=${folder}`], { env, encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /external folder must be one safe path segment/)
    assert.doesNotMatch(result.stderr, /ENOENT/)
  }
})
