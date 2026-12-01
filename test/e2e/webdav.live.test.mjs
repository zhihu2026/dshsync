import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { startTestDav, checkConditionalMatrix } from '../../scripts/acceptance/lib/webdav.mjs'
import { startStockApache, apacheMatrix, lockMatrix, containerPresent } from '../../scripts/acceptance/lib/apache.mjs'

const LIVE = process.env.DSH_SYNC_ACCEPTANCE_LIVE === '1'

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
  assert.equal(apache.containerName.length > 0, true)
  await apache.stop()
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(containerPresent(apache.containerName), false, 'the disposable container is removed')
})
