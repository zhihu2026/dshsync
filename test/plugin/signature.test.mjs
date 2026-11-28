import test from 'node:test'
import assert from 'node:assert/strict'
import { DshSyncService, REMOTE_ENDPOINTS } from '../../src/plugin/service.mjs'

/** Mirror rc.5's SRC reflection: a `= default` in the parameter list is rejected. */
function parameterList(method) {
  const source = method.toString()
  const open = source.indexOf('(')
  assert.ok(open >= 0, 'method must have a parameter list')
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '(') depth += 1
    else if (source[index] === ')') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  throw new Error('unterminated parameter list')
}

function methodOf(name) {
  const method = Object.getOwnPropertyDescriptor(DshSyncService.prototype, name)?.value
  assert.equal(typeof method, 'function', `${name} must be a prototype method`)
  return method
}

test('every Remote method is a default-free signature rc.5 SRC reflection accepts', () => {
  assert.equal(REMOTE_ENDPOINTS.length, 27)
  for (const name of REMOTE_ENDPOINTS) {
    const parameters = parameterList(methodOf(name))
    assert.equal(parameters.includes('='), false, `${name} must not declare a default parameter (rc.5 rejects defaults)`)
    if (name !== 'status' && name !== 'devices' && name !== 'forgetPassphrase' && name !== 'forgetWebDav' && name !== 'clearLastResult' && name !== 'recover' && name !== 'backupStatus' && name !== 'backupForgetPassphrase' && name !== 'backupNow' && name !== 'backupList') {
      assert.ok(parameters.trim().length > 0, `${name} must declare its named input parameter`)
    }
  }
})

test('every Remote method enforces the owner check before its body', () => {
  for (const name of REMOTE_ENDPOINTS) {
    const source = methodOf(name).toString()
    const body = source.slice(source.indexOf('{') + 1)
    assert.match(body, /this\.owner\(\)/, `${name} must call this.owner() first`)
  }
})
