import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { externalRestoreScenario, externalPrivacyScenario } from '../../scripts/acceptance/lib/external-scenarios.mjs'
import { encodedPathname } from '../../scripts/acceptance/lib/external-paths.mjs'

const FOLDER = `dsh${String.fromCodePoint(0x5907, 0x4efd)}`

test('restore requires real local effect and undo receipt and verifies remote remains unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'external-restore-'))
  const file = join(root, 'AGENTS.md')
  writeFileSync(file, 'server version')
  let originalLocal
  const session = {
    a: { agents: root }, b: { agents: root },
    deviceIdOf: async () => ({ vaultId: 'default' }),
    remoteOf: async () => 'constant', remoteFingerprint: value => value,
    rpcA: {
      preview: async () => ({ observation: { headGeneration: 'gen', confirmationTag: 'tag' } }),
      restore: async () => { originalLocal = readFileSync(file, 'utf8'); writeFileSync(file, 'server version'); return { status: 'restored', restoreRevision: 'receipt' } },
      restoreUndo: async ({ restoreRevision }) => { assert.equal(restoreRevision, 'receipt'); writeFileSync(file, originalLocal); return { status: 'undone' } },
    },
  }
  try {
    const result = await externalRestoreScenario.run(session)
    assert.equal(result.status, undefined)
    assert.match(readFileSync(file, 'utf8'), /acceptance-restore-local/)
    session.rpcA.restore = async () => ({ status: 'noop' })
    await assert.rejects(externalRestoreScenario.run(session), /restore.*effect/i)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('privacy secondary binding is under owned parent and approved on each owner before save', async () => {
  const events = []
  const baseUrl = `http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef/${FOLDER}`
  const owners = [0, 1].map(i => ({
    updateSettings: async patch => { events.push({ i, action: 'approve', patch }); return { settings: patch } },
    saveConnection: async binding => { events.push({ i, action: 'save', binding }) },
  }))
  const session = { connection: { baseUrl, username: 'fake', password: 'dummy' }, rpcA: owners[0], rpcB: owners[1], request: async input => { events.push({ action: 'request', ...input }); return { status: 201 } } }
  const driver = { id: 'P21', run: async wrapped => {
    // The real driver derives its child by appending a suffix to the base URL.
    const child = `${wrapped.connection.baseUrl}-p21`
    await wrapped.request({ method: 'MKCOL', path: new URL(child).pathname })
    await wrapped.rpcA.saveConnection({ ...wrapped.connection, baseUrl: child })
    await wrapped.rpcB.saveConnection({ ...wrapped.connection, baseUrl: child })
    return { evidence: [] }
  } }
  let checked
  await externalPrivacyScenario(driver, { audit: async input => { checked = input; return { entryCount: 2 } } }).run({ ...session, passphrase: 'sample-passphrase', deviceIdOf: async () => ({ vaultId: 'default' }) })
  assert.equal(encodedPathname(`http://placeholder${checked.basePrefix}`), encodedPathname(`${baseUrl}-p21`))
  assert.deepEqual(checked.markers, ['dummy', 'sample-passphrase'])
  const child = `${baseUrl}-p21`
  assert.equal(encodedPathname(`http://placeholder${events[0].path}`), encodedPathname(child))
  assert.deepEqual(events.filter(e => e.action === 'approve').map(e => e.patch), [
    { allowPlainHttpEndpoints: [`http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef/${encodeURIComponent(FOLDER)}-p21`] },
    { allowPlainHttpEndpoints: [`http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef/${encodeURIComponent(FOLDER)}-p21`] },
  ])
  assert.deepEqual(events.map(e => e.action), ['request', 'approve', 'save', 'approve', 'save'])
})

test('privacy flow does not pass if an apply outcome is pending', async () => {
  const baseUrl = 'https://example.test/dshsync-acc-0123456789abcdef0123456789abcdef'
  const owner = { apply: async () => ({ status: 'pending' }) }
  const session = { connection: { baseUrl, password: 'dummy' }, rpcA: owner, rpcB: owner, request: async () => ({ status: 201 }) }
  let audited = false
  const scenario = externalPrivacyScenario({ id: 'P21', run: async wrapped => { await wrapped.rpcA.apply({}); return { evidence: [] } } }, { audit: async () => { audited = true } })
  const result = await scenario.run(session)
  assert.equal(result.status, 'blocked')
  assert.equal(audited, false)
})

test('unadapted external scenarios report specific blockers without invoking local substitutes', async () => {
  const { externalUnsupportedScenario } = await import('../../scripts/acceptance/lib/external-scenarios.mjs')
  for (const [id, expected] of [['P8', /in-product/i], ['P15', /exact.*source/i], ['P20', /provenance/i], ['P13', /byte/i], ['P14', /binding/i], ['P16', /lock/i], ['N0', /native/i]]) {
    const driver = externalUnsupportedScenario(id)
    const result = await driver.run(new Proxy({}, { get: () => { throw new Error('unexpected access') } }))
    assert.equal(result.status, 'blocked')
    assert.match(result.reason, expected)
  }
})

test('privacy child is not reused when collection creation is not confirmed', async () => {
  const baseUrl = 'http://192.168.1.22:8080/dshsync-acc-0123456789abcdef0123456789abcdef'
  let saved = false
  const owner = { saveConnection: async () => { saved = true } }
  const scenario = externalPrivacyScenario({ id: 'P21', run: async wrapped => {
    const child = `${wrapped.connection.baseUrl}-p21`
    await wrapped.request({ method: 'MKCOL', path: new URL(child).pathname })
    await wrapped.rpcA.saveConnection({ baseUrl: child })
  } })
  await assert.rejects(scenario.run({ connection: { baseUrl }, rpcA: owner, rpcB: owner, request: async () => ({ status: 405 }) }), /creation was not confirmed/)
  assert.equal(saved, false)
})
