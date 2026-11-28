import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createFakeDav, digestBytes, sealEnvelope, zipArchive } from './fake-dav.mjs'
import { createExternalDav } from '../../scripts/acceptance/lib/external-dav.mjs'
import { assertEmptyNamedChild, externalCredentialRotationScenario, externalFirstPublishScenario, plainHttpEndpointFor, productBaseUrl, publishedPrefix } from '../../scripts/acceptance/lib/external-publish.mjs'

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
    rpcA: {
      updateSettings: async () => ({}),
      preview: async () => ({ plan: { revision: 'rev' } }),
      apply: async () => {
        const marker = readFileSync(file, 'utf8').split('\n').find(line => line.includes('external-first-publish-'))
        publishFakeRevision(dav, { basePath, vaultId: 'default', marker })
        return { status: 'applied' }
      },
    },
    rpcB: {
      preview: async () => ({ plan: { revision: 'rev2' } }),
      apply: async () => { writeFileSync(join(root, 'B-AGENTS.md'), readFileSync(file)); return { status: 'applied' } },
    },
  }
  try {
    const result = await externalFirstPublishScenario.run(session)
    assert.equal(result.status, undefined)
    assert.equal(result.evidence.length, 5)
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
  const root = mkdtempSync(join(tmpdir(), 'external-publish-drift-'))
  const file = join(root, 'AGENTS.md')
  writeFileSync(file, 'base\n')
  let published = null
  const session = {
    a: { agents: root }, b: { agents: root },
    connection: { baseUrl, username: 'fake', password: DAV_PASSWORD },
    passphrase: PASSPHRASE,
    request: owned.request,
    deviceIdOf: async () => ({ vaultId: 'default' }),
    remoteOf: async () => 'constant',
    remoteFingerprint: value => value,
    rpcA: {
      updateSettings: async () => ({}),
      preview: async () => ({ plan: { revision: 'rev' } }),
      apply: async () => {
        const marker = readFileSync(file, 'utf8').split('\n').find(line => line.includes('external-first-publish-'))
        published = publishFakeRevision(dav, { basePath, vaultId: 'default', marker })
        return { status: 'applied' }
      },
    },
    rpcB: {
      preview: async () => ({ plan: { revision: 'rev2' } }),
      apply: async () => {
        dav.files.set(`${published.prefix}/snapshots/revisions/${published.revision}.seal`, sealEnvelope(zipArchive({ 'snapshot.json': '{}', 'files/instruction/agents-home/AGENTS.md': '# drift' }), PASSPHRASE))
        writeFileSync(join(root, 'B-AGENTS.md'), readFileSync(file))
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

test('credential rotation approves the exact child before asking for a password and restores the original binding', async () => {
  const events = []
  let bound = null
  const owner = {
    saveConnection: async binding => {
      events.push({ action: 'save', binding })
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
    forgetConnection: async () => { bound = null; events.push({ action: 'forget' }) },
    updateSettings: async patch => { events.push({ action: 'approve', patch }); return { settings: patch } },
  }
  const session = {
    connection: { baseUrl: 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef', username: 'fake', password: DAV_PASSWORD },
    rpcA: owner,
  }
  const result = await externalCredentialRotationScenario.run(session)
  assert.equal(result.status, undefined)
  const approval = events.findIndex(event => event.action === 'approve')
  const childSave = events.findIndex(event => event.action === 'save' && event.binding.baseUrl.endsWith('/rotated'))
  assert.equal(approval >= 0 && approval < childSave, true, 'the child endpoint was approved after the password was demanded')
  assert.deepEqual(events[approval].patch, { allowPlainHttpEndpoints: ['http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef/rotated'] })
  const last = events.filter(event => event.action === 'save').at(-1)
  assert.equal(last.binding.baseUrl, 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef')
  assert.equal(last.binding.username, 'fake')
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

test('a pending publisher apply blocks instead of passing the first-publish proof', async () => {
  const dav = createFakeDav()
  const owned = await createExternalDav({ origin: 'http://dav.test', username: 'fake', password: DAV_PASSWORD, fetchImpl: dav.fetch })
  const basePath = `/${owned.namespace}/case`
  const baseUrl = `http://dav.test${basePath}`
  const root = mkdtempSync(join(tmpdir(), 'external-publish-pending-'))
  writeFileSync(join(root, 'AGENTS.md'), 'base\n')
  const session = {
    a: { agents: root }, b: { agents: root },
    connection: { baseUrl, username: 'fake', password: DAV_PASSWORD },
    passphrase: PASSPHRASE,
    request: owned.request,
    deviceIdOf: async () => ({ vaultId: 'default' }),
    remoteOf: async () => 'constant',
    remoteFingerprint: value => value,
    rpcA: { updateSettings: async () => ({}), preview: async () => ({ plan: { revision: 'rev' } }), apply: async () => ({ status: 'pending' }) },
    rpcB: { preview: async () => ({ plan: { revision: 'rev2' } }), apply: async () => ({ status: 'applied' }) },
  }
  try {
    const result = await externalFirstPublishScenario.run(session)
    assert.equal(result.status, 'blocked')
    assert.match(result.reason, /publisher apply/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    await owned.stop()
  }
})

test('the published marker must appear in the independently decrypted archive', async () => {
  const dav = createFakeDav()
  const owned = await createExternalDav({ origin: 'http://dav.test', username: 'fake', password: DAV_PASSWORD, fetchImpl: dav.fetch })
  const basePath = `/${owned.namespace}/case`
  const baseUrl = `http://dav.test${basePath}`
  publishFakeRevision(dav, { basePath, vaultId: 'default', marker: 'a-different-marker' })
  const root = mkdtempSync(join(tmpdir(), 'external-publish-marker-'))
  writeFileSync(join(root, 'AGENTS.md'), 'base\n')
  const session = {
    a: { agents: root }, b: { agents: root },
    connection: { baseUrl, username: 'fake', password: DAV_PASSWORD },
    passphrase: PASSPHRASE,
    request: owned.request,
    deviceIdOf: async () => ({ vaultId: 'default' }),
    remoteOf: async () => 'constant',
    remoteFingerprint: value => value,
    rpcA: { updateSettings: async () => ({}), preview: async () => ({ plan: { revision: 'rev' } }), apply: async () => ({ status: 'applied' }) },
    rpcB: { preview: async () => ({ plan: { revision: 'rev2' } }), apply: async () => ({ status: 'applied' }) },
  }
  try {
    await assert.rejects(externalFirstPublishScenario.run(session), /marker/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
    await owned.stop()
  }
})

test('the follower file must match the published bytes and mode, and the head bytes must not move', async () => {
  const dav = createFakeDav()
  const owned = await createExternalDav({ origin: 'http://dav.test', username: 'fake', password: DAV_PASSWORD, fetchImpl: dav.fetch })
  const basePath = `/${owned.namespace}/case`
  const baseUrl = `http://dav.test${basePath}`
  const root = mkdtempSync(join(tmpdir(), 'external-publish-bytes-'))
  const fileA = join(root, 'A', 'AGENTS.md')
  const fileB = join(root, 'B', 'AGENTS.md')
  mkdirSync(join(root, 'A'), { recursive: true })
  mkdirSync(join(root, 'B'), { recursive: true })
  writeFileSync(fileA, 'base\n')
  writeFileSync(fileB, 'base\n')
  let publishedBytes = null
  const session = {
    a: { agents: join(root, 'A') }, b: { agents: join(root, 'B') },
    connection: { baseUrl, username: 'fake', password: DAV_PASSWORD },
    passphrase: PASSPHRASE,
    request: owned.request,
    deviceIdOf: async () => ({ vaultId: 'default' }),
    remoteOf: async () => 'constant',
    remoteFingerprint: value => value,
    rpcA: {
      updateSettings: async () => ({}),
      preview: async () => ({ plan: { revision: 'rev' } }),
      apply: async () => {
        const marker = readFileSync(fileA, 'utf8').split('\n').filter(line => line.includes('external-first-publish-'))[0]
        publishedBytes = readFileSync(fileA)
        publishFakeRevision(dav, { basePath, vaultId: 'default', marker })
        return { status: 'applied' }
      },
    },
    rpcB: {
      preview: async () => ({ plan: { revision: 'rev2' } }),
      apply: async () => {
        writeFileSync(fileB, publishedBytes)
        return { status: 'applied' }
      },
    },
  }
  try {
    const result = await externalFirstPublishScenario.run(session)
    assert.equal(result.status, undefined)
    assert.equal(readFileSync(fileB).equals(publishedBytes), true)
    assert.equal(statSync(fileB).mode & 0o777, 0o644)
  } finally {
    rmSync(root, { recursive: true, force: true })
    await owned.stop()
  }
})

test('the named child collection is absent before the product touches it and present after the publish', async () => {
  const dav = createFakeDav()
  const owned = await createExternalDav({ origin: 'http://dav.test', username: 'fake', password: DAV_PASSWORD, fetchImpl: dav.fetch })
  const basePath = `/${owned.namespace}/case`
  const baseUrl = `http://dav.test${basePath}`
  const before = await owned.request({ method: 'PROPFIND', path: basePath, headers: { depth: '0' } })
  assert.equal(before.status, 404)
  const root = mkdtempSync(join(tmpdir(), 'external-publish-child-'))
  writeFileSync(join(root, 'AGENTS.md'), 'base\n')
  const session = {
    a: { agents: root }, b: { agents: root },
    connection: { baseUrl, username: 'fake', password: DAV_PASSWORD },
    passphrase: PASSPHRASE,
    request: owned.request,
    deviceIdOf: async () => ({ vaultId: 'default' }),
    remoteOf: async () => 'constant',
    remoteFingerprint: value => value,
    rpcA: {
      updateSettings: async () => ({}),
      preview: async () => ({ plan: { revision: 'rev' } }),
      apply: async () => {
        const marker = readFileSync(join(root, 'AGENTS.md'), 'utf8').split('\n').filter(line => line.includes('external-first-publish-'))[0]
        publishFakeRevision(dav, { basePath, vaultId: 'default', marker })
        return { status: 'applied' }
      },
    },
    rpcB: { preview: async () => ({ plan: { revision: 'rev2' } }), apply: async () => ({ status: 'applied' }) },
  }
  try {
    const result = await externalFirstPublishScenario.run(session)
    assert.equal(result.status, undefined)
    const after = await owned.request({ method: 'PROPFIND', path: basePath, headers: { depth: '0' } })
    assert.equal(after.status, 207)
  } finally {
    rmSync(root, { recursive: true, force: true })
    await owned.stop()
  }
})

test('the named child must be absent before the product touches it', async () => {
  const dav = createFakeDav()
  const owned = await createExternalDav({ origin: 'http://dav.test', username: 'fake', password: DAV_PASSWORD, fetchImpl: dav.fetch })
  try {
    const empty = await assertEmptyNamedChild({ request: owned.request, baseUrl: `http://dav.test/${owned.namespace}/case` })
    assert.equal(empty.status, 404)
    dav.files.set(`/${owned.namespace}/case/dshsync/v1/default/snapshots/head.json`, Buffer.from('{}'))
    await assert.rejects(assertEmptyNamedChild({ request: owned.request, baseUrl: `http://dav.test/${owned.namespace}/case` }), /already exists/)
  } finally {
    await owned.stop()
  }
})
