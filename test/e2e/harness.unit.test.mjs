import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createCipheriv, createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'

import {
  createRunRoot,
  namespaceForRun,
  removeRunRoot,
} from '../../scripts/acceptance/lib/run-root.mjs'
import {
  parseBrowserSessionSecret,
  mintBrowserCookie,
  redactSecrets,
} from '../../scripts/acceptance/lib/credentials.mjs'
import {
  findHostProcess,
  hostingPidForPort,
  parseListeningPorts,
  profilePathFromHostLine,
} from '../../scripts/acceptance/lib/process-scan.mjs'
import {
  assertDesktopIsolation,
} from '../../scripts/acceptance/lib/desktop.mjs'
import {
  assertNoSensitiveMarkers,
  listZipEntries,
  unsealEnvelope,
} from '../../scripts/acceptance/lib/privacy.mjs'
import {
  createReport,
  recordScenario,
} from '../../scripts/acceptance/lib/report.mjs'

const FIXTURE_SECRET = Buffer.alloc(32, 7)
const FIXTURE_DOCUMENT = [
  'version: 1',
  'records:',
  '  client-connection/browser-session:',
  '    kind: grant',
  '    payload:',
  '      version: 1',
  `      secret: ${Buffer.from(FIXTURE_SECRET).toString('base64url')}`,
  '',
].join('\n')

function b64url(value) {
  return Buffer.from(value).toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

test('run roots are unique, private and carry a DAV-safe namespace', () => {
  const first = createRunRoot({ clock: () => 1_800_000_000_000 })
  const second = createRunRoot({ clock: () => 1_800_000_000_000 })
  try {
    assert.notEqual(first.root, second.root)
    assert.notEqual(first.namespace, second.namespace)
    assert.equal(namespaceForRun('aB_c d/e'), 'dshsync-acc-ab-c-d-e')
    for (const key of ['homeA', 'homeB', 'agentsA', 'workspaceB', 'userDataA', 'davData']) {
      assert.ok(first.paths[key].startsWith(first.root + '/'), `${key} inside run root`)
    }
    assert.equal(first.paths.homeA, first.paths.homeB.replace('/B/', '/A/'))
    assert.equal(realpathSync(first.paths.homeA), first.paths.homeA,
      'run root paths have no symlinked ancestor (snapshot projection refuses root-ancestor-symlink)')
    assert.notEqual(first.paths.homeA, first.paths.homeB)
  } finally {
    removeRunRoot(first)
    removeRunRoot(second)
  }
  assert.ok(!first.root.includes('..'))
})

test('the owner cookie is derived exactly from the instance credential document', () => {
  const { secret } = parseBrowserSessionSecret(FIXTURE_DOCUMENT)
  assert.equal(secret.toString('hex'), FIXTURE_SECRET.toString('hex'))
  const now = 1_800_000_000_000
  const authority = '127.0.0.1:56460'
  const cookie = mintBrowserCookie({ secret, authority, now, ttlMs: 86_400_000 })

  const body = b64url(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt: now + 86_400_000 }))
  const expected = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
    + '=v1.' + body + '.' + b64url(createHmac('sha256', secret).update(body).digest())
  assert.equal(cookie.header, expected)
  assert.equal(cookie.name, 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest()))
})

test('credential parsing refuses unsupported documents instead of guessing', () => {
  assert.equal(parseBrowserSessionSecret('version: 1\nrecords:\n  other: { kind: grant }\n').secret, null)
  assert.equal(parseBrowserSessionSecret(FIXTURE_DOCUMENT.replace('version: 1\nrecords', 'version: 2\nrecords')).secret, null)
  assert.equal(parseBrowserSessionSecret(FIXTURE_DOCUMENT.replace('version: 1\n      secret', 'version: 2\n      secret')).secret, null)
  assert.equal(parseBrowserSessionSecret('records:\n  client-connection/browser-session:\n    kind: grant\n').secret, null)
})

test('report text never contains credential material', () => {
  const text = redactSecrets(`cookie=${mintBrowserCookie({ secret: FIXTURE_SECRET, authority: '127.0.0.1:1', now: 1 }).header} pass={passphrase-value}`,
    { secrets: [FIXTURE_SECRET.toString('base64url'), 'passphrase-value'] })
  assert.ok(!text.includes(FIXTURE_SECRET.toString('base64url')))
  assert.ok(!text.includes('passphrase-value'))
  assert.ok(text.includes('[redacted]'))
})

test('listener discovery attributes ports to the owning pid only', () => {
  const lsof = [
    'COMMAND  PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
    'rapportd 967 user 15u IPv4 0x1 0t0 TCP *:49472 (LISTEN)',
    'DeepSeek 46802 user 21u IPv4 0x2 0t0 TCP 127.0.0.1:56460 (LISTEN)',
  ].join('\n')
  assert.deepEqual(parseListeningPorts(lsof, { pid: 46802 }), [56460])
  assert.deepEqual(parseListeningPorts(lsof, { pid: 967 }), [49472])
  assert.deepEqual(parseListeningPorts(lsof, { pid: 1 }), [])
  assert.equal(hostingPidForPort(lsof, 56460), 46802)
  assert.equal(hostingPidForPort(lsof, 50590), undefined)
})

test('host discovery matches the instance home, never another instance', () => {
  const ps = [
    '46802 46790 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /x/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /x/app.asar/dsh /tmp/run-a/home/profiles/desktop',
    '46812 46790 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /x/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /x/app.asar/dsh /tmp/run-b/home/profiles/desktop',
  ].join('\n')
  assert.equal(findHostProcess(ps, { profilePath: '/tmp/run-a/home/profiles/desktop' }), 46802)
  assert.equal(findHostProcess(ps, { profilePath: '/tmp/run-c/home/profiles/desktop' }), undefined)
  assert.equal(findHostProcess(ps, { home: '/tmp/run-a/home' }), 46802)
  const line = ps.split('\n')[0]
  assert.equal(profilePathFromHostLine(line, { home: '/tmp/run-a/home' }), '/tmp/run-a/home/profiles/desktop')
  assert.equal(profilePathFromHostLine(ps.split('\n')[1], { home: '/tmp/run-a/home' }), undefined)
})

test('desktop isolation rejects shared roots, shared ports and missing lock ownership', () => {
  const base = {
    id: 'A', home: '/r/a/home', agents: '/r/a/agents', userData: '/r/a/ud', workspace: '/r/a/ws',
    hostPid: 1, hostPort: 4100, credentialsPath: '/r/a/home/.credentials.yaml', credentialsMode: 0o600,
    lockPath: '/r/a/ud/SingletonLock',
  }
  const twin = {
    ...base, id: 'B', hostPid: 2, hostPort: 4101,
    home: '/r/b/home', agents: '/r/b/agents', userData: '/r/b/ud', workspace: '/r/b/ws',
    credentialsPath: '/r/b/home/.credentials.yaml', lockPath: '/r/b/ud/SingletonLock',
  }
  assert.deepEqual(assertDesktopIsolation([base, twin]), [])
  assert.match(assertDesktopIsolation([base, { ...twin, home: base.home }]).join('\n'), /A and B share home/)
  assert.match(assertDesktopIsolation([base, { ...twin, hostPort: 4100 }]).join('\n'), /share host port/)
  assert.match(assertDesktopIsolation([base, { ...twin, workspace: base.workspace }]).join('\n'), /share workspace/)
  assert.match(assertDesktopIsolation([{ ...base, credentialsMode: 0o644 }, twin]).join('\n'), /credentials are not owner-only/)
  assert.match(assertDesktopIsolation([{ ...base, lockPath: '/r/shared/SingletonLock' }, { ...twin, lockPath: '/r/shared/SingletonLock' }]).join('\n'), /share the Electron singleton lock/)
  assert.match(assertDesktopIsolation([{ ...base, home: '/elsewhere/home' }, twin], { withinRoot: '/r' }).join('\n'), /A home is outside the run root/)
  assert.deepEqual(assertDesktopIsolation([base, twin], { withinRoot: '/r/' }).filter(problem => problem.includes('run root')), [])
})

test('independent unseal reproduces the DSHSEAL1 envelope contract', () => {
  const plaintext = Buffer.from('zip-bytes')
  const seal = (bytes, passphrase) => {
    const salt = randomBytes(16), iv = randomBytes(12)
    const header = Buffer.alloc(8 + 1 + 1 + 4 + 1 + 16 + 1 + 1 + 12 + 8)
    let o = 0
    Buffer.from('DSHSEAL1').copy(header, o); o += 8
    header.writeUInt8(1, o); o += 1
    header.writeUInt8(1, o); o += 1
    header.writeUInt32BE(600000, o); o += 4
    header.writeUInt8(16, o); o += 1
    salt.copy(header, o); o += 16
    header.writeUInt8(1, o); o += 1
    header.writeUInt8(12, o); o += 1
    iv.copy(header, o); o += 12
    header.writeBigUInt64BE(BigInt(bytes.length), o)
    const key = pbkdf2Sync(passphrase, salt, 600000, 32, 'sha256')
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(header)
    const body = Buffer.concat([cipher.update(bytes), cipher.final()])
    return Buffer.concat([header, body, cipher.getAuthTag()])
  }
  const envelope = seal(plaintext, 'correct horse')
  assert.deepEqual(unsealEnvelope(envelope, 'correct horse').plaintext, plaintext)
  assert.throws(() => unsealEnvelope(envelope, 'wrong horse'), /authentication failed/)
  assert.throws(() => unsealEnvelope(envelope.subarray(0, 20), 'correct horse'), /truncated/)
  assert.throws(() => unsealEnvelope(Buffer.concat([Buffer.alloc(8, 0x58), envelope.subarray(8)]), 'correct horse'), /magic/)
})

test('zip inspection finds entry bytes and marker leakage', () => {
  const marker = `fixture-only-${Buffer.alloc(16, 7).toString('hex')}`
  const entries = listZipEntries(Buffer.from('PK\x05\x06' + '\0'.repeat(18), 'binary'))
  assert.deepEqual(entries, [])
  assert.throws(() => assertNoSensitiveMarkers([{ name: 'settings.json', bytes: Buffer.from(marker) }], [marker]),
    /leaked marker/)
  assertNoSensitiveMarkers([{ name: 'settings.json', bytes: Buffer.from('{"theme":"dark"}') }], [marker])
})

test('a scenario cannot pass without observed evidence and a block must state why', () => {
  const report = createReport({ runId: 'unit', startedAt: 1_800_000_000_000 })
  recordScenario(report, { id: 'S1', title: 'isolation', status: 'pass', evidence: [{ source: 'observed', detail: 'two ports 4100/4101' }] })
  assert.throws(() => recordScenario(report, { id: 'S2', title: 'publish', status: 'pass', evidence: [] }),
    /observed evidence/)
  assert.throws(() => recordScenario(report, { id: 'S3', title: 'publish', status: 'blocked' }),
    /reason/)
  recordScenario(report, { id: 'S3', title: 'publish', status: 'blocked', reason: 'plugin surface not installed (M7 pending)' })
  assert.equal(report.scenarios.length, 2)
  assert.ok(report.scenarios.every(s => s.status !== 'pass' || s.evidence.some(e => e.source === 'observed')))
})
