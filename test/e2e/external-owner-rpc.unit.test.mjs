import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { createProductRpc } from '../../scripts/acceptance/lib/scenarios-product.mjs'

function clientFor(endpoints, recorded) {
  return {
    call: async (method, _args, options) => {
      recorded.push({ method, payload: options?.payload })
      if (method === 'dshSync/provisionWebDavCollection') {
        return { status: 200, body: { result: { ok: true, value: { collection: 'dsh备份', collectionUrl: 'http://dav.test/owned/dsh%E5%A4%87%E4%BB%BD', parentUrl: 'http://dav.test/owned', created: true, alreadyExisted: false } } } }
      }
      return { status: 200, body: { result: { ok: true, value: { ok: true } } } }
    },
  }
}

test('the owner provisioning action is exposed only when the installed contract declares it', () => {
  const recorded = []
  const withEndpoint = createProductRpc({
    client: clientFor(['status', 'saveWebDav', 'provisionWebDavCollection'], recorded),
    contract: { installed: true, endpoints: ['status', 'saveWebDav', 'provisionWebDavCollection'], noInput: [] },
  })
  assert.equal(typeof withEndpoint.provisionWebDavCollection, 'function')
  const withoutEndpoint = createProductRpc({
    client: clientFor(['status', 'saveWebDav'], recorded),
    contract: { installed: true, endpoints: ['status', 'saveWebDav'], noInput: [] },
  })
  assert.equal(withoutEndpoint.provisionWebDavCollection, undefined)
  assert.equal(typeof withoutEndpoint.saveConnection, 'function')
})

test('the provisioning call carries the expected canonical URL and the collection name', async () => {
  const recorded = []
  const rpc = createProductRpc({
    client: clientFor(['status', 'saveWebDav', 'provisionWebDavCollection'], recorded),
    contract: { installed: true, endpoints: ['status', 'saveWebDav', 'provisionWebDavCollection'], noInput: [] },
  })
  const result = await rpc.provisionWebDavCollection({ expectedUrl: 'http://dav.test/owned/dsh%E5%A4%87%E4%BB%BD', collection: 'dsh备份' })
  assert.equal(result.created, true)
  assert.equal(recorded.at(-1).method, 'dshSync/provisionWebDavCollection')
  assert.deepEqual(recorded.at(-1).payload, { args: { input: { expectedUrl: 'http://dav.test/owned/dsh%E5%A4%87%E4%BB%BD', collection: 'dsh备份' } } })
})
