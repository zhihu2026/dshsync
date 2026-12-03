import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { startTestDav, checkConditionalMatrix } from '../../scripts/acceptance/lib/webdav.mjs'
import { startStockApache, apacheMatrix, lockMatrix, containerPresent } from '../../scripts/acceptance/lib/apache.mjs'
import { readRemoteSeal } from '../../scripts/acceptance/lib/vault-remote.mjs'
import { listZipEntries, unsealEnvelope } from '../../scripts/acceptance/lib/privacy.mjs'
import { createVaultStore, createWebDavTransport, createZip, readZip, seal, unseal } from '../../src/vault/index.mjs'

const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'

async function checkSingleFileStore(dav, strategy) {
  const prefix = `/${dav.namespace}/single-file`
  assert.equal((await dav.request({ method: 'MKCOL', path: prefix })).status, 201)
  const vaultId = 'fixture-space'
  const passphrase = 'isolated DAV fixture passphrase'
  const deviceIds = ['host-alpha', 'host-bravo']
  const read = () => readRemoteSeal({ dav, basePrefix: prefix })
  const archive = (deviceId, parentRevision, content) => seal(createZip([
    { path: 'replica.json', data: Buffer.from(JSON.stringify({ publication: { vaultId, deviceId, parentRevision } })), mode: 0o644 },
    { path: 'AGENTS.md', data: Buffer.from(content), mode: 0o644 },
  ]), passphrase)
  const check = (remote, content, publication) => {
    assert.equal(remote.status, 200)
    assert.deepEqual(remote.members, ['dshsync.seal'])
    const entries = new Map(listZipEntries(unsealEnvelope(remote.bytes, passphrase).plaintext).map(entry => [entry.name, entry.bytes]))
    assert.equal(entries.get('AGENTS.md').toString(), content)
    assert.deepEqual(JSON.parse(entries.get('replica.json')).publication, { ...publication, vaultId })
  }
  const stores = deviceIds.map(deviceId => createVaultStore({
    formatVersion: 2, vaultId, deviceId,
    transport: createWebDavTransport({ baseUrl: `${dav.origin}${prefix}`, username: dav.username, password: dav.password }),
    inspectPublication: bytes => JSON.parse(readZip(unseal(bytes, passphrase)).find(entry => entry.path === 'replica.json').data).publication,
  }))
  const empty = await read()
  assert.equal(empty.status, 404)
  assert.deepEqual(empty.members, [])
  const qualified = await Promise.allSettled(stores.map(store => store.qualifyWriteStrategy()))
  assert.deepEqual(qualified.map(result => result.value?.strategy), [strategy, strategy],
    JSON.stringify(qualified.map(result => result.value?.reasons ?? result.reason?.code ?? result.reason?.name)))
  const seeds = deviceIds.map((id, index) => archive(id, null, `seed-${index}`))
  const attempts = await Promise.allSettled(stores.map((store, index) => store.publish({ sealedBytes: seeds[index] })))
  const results = attempts.map(attempt => {
    if (attempt.status === 'rejected') throw attempt.reason
    return attempt.value
  })
  assert.equal(results.filter(result => result.status === 'applied').length, 1)
  const winner = results.findIndex(result => result.status === 'applied')
  let current = await read()
  assert.equal(current.path, empty.path)
  assert.equal(current.puts.succeeded, 1)
  check(current, `seed-${winner}`, { deviceId: deviceIds[winner], parentRevision: null })
  for (const [index, store] of stores.entries()) {
    const seen = await store.readHead()
    assert.equal(seen.head.revision, current.revision)
    const bytes = archive(deviceIds[index], current.revision, `edit-${index}`)
    const published = await store.publish({ sealedBytes: bytes, expectedEtag: seen.token })
    assert.equal(published.status, 'applied')
    const updated = await read()
    assert.equal(updated.path, current.path)
    assert.notEqual(updated.revision, current.revision)
    assert.equal(updated.puts.succeeded, index + 2)
    check(updated, `edit-${index}`, { deviceId: deviceIds[index], parentRevision: current.revision })
    current = updated
  }
  await Promise.all(stores.map(store => store.readHead()))
  assert.deepEqual(await read(), current)
}

test('real WsgiDAV test server provides a unique namespace and strong content validators', { skip: !LIVE }, async (t) => {
  const run = createRunRoot({})
  let dav
  t.after(async () => {
    if (dav !== undefined) await dav.stop()
    removeRunRoot(run)
  })
  dav = await startTestDav({ run, port: 0 })

  const matrix = await checkConditionalMatrix(dav)
  assert.equal(matrix.create.status, 201, matrix.detail)
  assert.equal(matrix.get.status, 200)
  assert.equal(matrix.get.etag, matrix.create.etag, 'GET reuses the PUT validator')
  assert.ok(!matrix.create.etag.startsWith('W/'), 'validator is strong')
  assert.deepEqual(matrix.get.body, matrix.bytes)
  assert.equal(matrix.sameSecondRewrite.etagChanged, true, 'content digest refreshes a same-size same-second rewrite')
  assert.equal(matrix.staleIfMatch.status, 412, 'stale If-Match is refused')
  assert.equal(matrix.wrongIfMatch.status, 412)
  assert.equal(matrix.duplicateIfNoneMatch.status, 412, 'If-None-Match:* refuses a duplicate immutable object')
  assert.equal(matrix.existingIfMatchStar.status, 204)
  assert.equal(matrix.ifUnmodifiedSince.status, 204)
  assert.equal(matrix.namespacePrefix.propfind.status, 207)
  assert.equal(matrix.namespacePrefix.escape.escapedOutsideRoot, false, 'no write escapes the DAV root onto the host filesystem')
  assert.equal(matrix.bytes.length > 0, true)
  assert.equal(dav.origin.startsWith('http://127.0.0.1:'), true, 'loopback only')
  assert.match(dav.username, /^fixture-[0-9a-f]{16}$/u)
  assert.ok(dav.password.length >= 16)
  assert.ok(matrix.storedBytes.length === matrix.bytes.length, 'remote bytes equal local bytes')
  assert.ok(matrix.otherNamespace.status >= 400, matrix.otherNamespace.detail)
  assert.deepEqual(dav.putCounts(`/${dav.namespace}/object.bin`), { attempted: 7, succeeded: 4 })
  assert.deepEqual(dav.putCounts(`/${dav.namespace}/unused.bin`), { attempted: 0, succeeded: 0 })
  await checkSingleFileStore(dav, 'etag')
})

test('stock Apache mod_dav exposes only weak validators and cannot serve If-Match CAS', { skip: !LIVE || process.env.DSH_SYNC_ACCEPTANCE_DOCKER !== '1' }, async (t) => {
  const run = createRunRoot({})
  let apache
  try {
    apache = await startStockApache({ run, port: 0 })
  } catch (error) {
    t.skip(`stock Apache unavailable: ${error.message}`)
    return removeRunRoot(run)
  }
  t.after(async () => {
    await apache.stop()
    removeRunRoot(run)
  })
  const matrix = await apacheMatrix(apache)
  assert.equal(matrix.get.status, 200)
  assert.ok(matrix.get.etag.startsWith('W/'), 'stock Apache mod_dav emits a weak ETag')
  assert.equal(matrix.ifMatchExact.status, 412, 'weak validators cannot drive If-Match')
  assert.equal(matrix.ifMatchStar.status, 204)
  assert.equal(matrix.duplicateIfNoneMatch.status, 412)
  assert.equal(matrix.put.etag, null, 'PUT success carries no validator')

  const locks = await lockMatrix(apache)
  assert.equal(locks.lock.status, 200, 'exclusive write lock acquired')
  assert.equal(locks.lock.token, 'present')
  assert.equal(locks.writeWithoutToken.status, 423, 'a lock holder cannot be bypassed without its token')
  assert.ok([400, 412, 423].includes(locks.writeWrongToken.status), 'a wrong lock token cannot replace the resource')
  assert.equal(locks.writeWrongToken.bodyUnchanged, true, 'the refused write left the resource bytes unchanged')
  assert.equal(locks.secondLock.status, 423, 'a second client cannot take the same exclusive lock')
  assert.equal(locks.writeWithToken.status, 204, 'the lock owner writes with its token')
  assert.deepEqual(locks.read.body, Buffer.from('after'))
  assert.equal(locks.unlock.status, 204)
  assert.equal(locks.relock.status, 200, 'a released lock can be acquired again')
  assert.equal(locks.immutable.create, 201)
  assert.equal(locks.immutable.duplicate, 412, 'If-None-Match:* still refuses a duplicate immutable object')
  assert.deepEqual(apache.putCounts(`/${apache.namespace}/object.bin`), { attempted: 4, succeeded: 2 })
  assert.deepEqual(apache.putCounts(`/${apache.namespace}/locked.bin`), { attempted: 4, succeeded: 2 })
  assert.deepEqual(apache.putCounts(`/${apache.namespace}/unused.bin`), { attempted: 0, succeeded: 0 })
  await checkSingleFileStore(apache, 'lock')
  assert.equal(apache.containerName.length > 0, true)
  await apache.stop()
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(containerPresent(apache.containerName), false, 'the disposable container is removed')
})
