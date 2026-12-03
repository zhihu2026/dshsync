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

test('every Remote method exposes the exact default-free signature rc.5 SRC reflection accepts', () => {
  assert.equal(REMOTE_ENDPOINTS.length, 31)
  const withoutInput = new Set([
    'status', 'devices', 'forgetPassphrase', 'forgetWebDav', 'clearLastResult',
    'recover', 'backupStatus', 'backupForgetPassphrase', 'backupNow',
  ])
  for (const name of REMOTE_ENDPOINTS) {
    const parameters = parameterList(methodOf(name)).trim()
    assert.equal(parameters, withoutInput.has(name) ? '' : 'input', `${name} must match the client RPC argument name and arity`)
  }
})

test('every Remote method enforces the owner check before its body', () => {
  for (const name of REMOTE_ENDPOINTS) {
    const source = methodOf(name).toString()
    const body = source.slice(source.indexOf('{') + 1)
    assert.match(body, /^\s*this\.owner\(\)/u, `${name} must call this.owner() first`)
  }
})
