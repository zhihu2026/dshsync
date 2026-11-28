import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { provisionNamedCollection } from '../../scripts/acceptance/lib/external-publish.mjs'

test('named provisioning checks 404, saves both bindings, provisions once and confirms 207', async () => {
  const events = []
  let present = false
  const request = async ({ method, path }) => {
    events.push({ action: 'request', method, path, status: method === 'PROPFIND' ? (present ? 207 : 404) : 201 })
    if (method === 'PROPFIND') return { status: present ? 207 : 404 }
    if (method === 'MKCOL') { present = true; return { status: 201 } }
    return { status: 405 }
  }
  const owner = {
    saveConnection: async binding => { events.push({ action: 'save', binding }); return { baseUrl: binding.baseUrl } },
    provisionWebDavCollection: async input => {
      events.push({ action: 'provision', input })
      present = true
      return { collection: 'dsh备份', collectionUrl: input.expectedUrl, parentUrl: 'http://dav.test/owned', created: true, alreadyExisted: false }
    },
  }
  const baseUrl = 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef/dsh备份'
  const result = await provisionNamedCollection({ request, owner, baseUrl, username: 'fake', password: 'dummy', endpoint: 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef/dsh%E5%A4%87%E4%BB%BD' })
  assert.equal(result.endpoint, 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef/dsh%E5%A4%87%E4%BB%BD')
  assert.equal(result.status, 'provisioned')
  assert.deepEqual(events.map(event => event.action), ['request', 'save', 'provision', 'request'])
  assert.equal(events[0].method, 'PROPFIND')
  assert.equal(events.at(-1).status, 207)
  assert.equal(events.filter(event => event.action === 'provision').length, 1)
})

test('named provisioning refuses an existing collection instead of recreating it', async () => {
  const events = []
  const request = async ({ method }) => {
    events.push({ action: 'request', method })
    return { status: method === 'PROPFIND' ? 207 : 405 }
  }
  const owner = {
    saveConnection: async binding => ({ baseUrl: binding.baseUrl }),
    provisionWebDavCollection: async input => { events.push({ action: 'provision', input }); return { collection: 'dsh备份', collectionUrl: input.expectedUrl, created: false, alreadyExisted: true } },
  }
  const result = await provisionNamedCollection({
    request,
    owner,
    baseUrl: 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef/dsh备份',
    username: 'fake',
    password: 'dummy',
    endpoint: 'http://dav.test/dshsync-acc-0123456789abcdef0123456789abcdef/dsh%E5%A4%87%E4%BB%BD',
  })
  assert.equal(result.status, 'exists')
  assert.equal(events.filter(event => event.action === 'provision').length, 0)
})
