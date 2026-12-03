import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'

import { aggregateCoverage } from '../../scripts/acceptance/lib/coverage.mjs'
import * as install from '../../scripts/acceptance/lib/install.mjs'
import { launchIsolatedDesktops } from '../../scripts/acceptance/lib/desktop.mjs'
import { createRunRoot, removeRunRoot } from '../../scripts/acceptance/lib/run-root.mjs'
import { readRemoteSeal, readRemoteSnapshot } from '../../scripts/acceptance/lib/vault-remote.mjs'
import { listZipEntries, unsealEnvelope } from '../../scripts/acceptance/lib/privacy.mjs'
import { createSnapshotDocumentCodec } from '../../src/sync/documents.mjs'
import { snapshotEntries, snapshotFromEntries } from '../../src/snapshot/index.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const v1Tarball = process.env.DSH_SYNC_ACCEPTANCE_LEGACY_TARBALL
  ?? fileURLToPath(new URL('../../dshsync-0.1.3.tgz', import.meta.url))
const legacyUnavailable = !existsSync(v1Tarball) && 'the 0.1.3 artifact is missing'
const runner = fileURLToPath(new URL('../../scripts/acceptance/run-acceptance.mjs', import.meta.url))

function disposableRoot(t) {
  const run = createRunRoot({})
  t.after(() => removeRunRoot(run))
  return run
}

async function archiveFromOldPackage(run, passphrase) {
  execFileSync('tar', ['-xzf', v1Tarball, '-C', run.root])
  const moduleUrl = (directory, file) => pathToFileURL(join(run.root, 'package', 'src', directory, file))
  const oldSnapshot = await import(moduleUrl('snapshot', 'index.mjs'))
  const oldVault = await import(moduleUrl('vault', 'index.mjs'))
  const profileDir = join(run.paths.homeA, 'profiles', 'desktop')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), '{"name":"acceptance-fixture","version":"1.0.0"}\n')
  writeFileSync(join(run.paths.agentsA, 'AGENTS.md'), 'legacy agents\n')
  const snapshot = await oldSnapshot.captureSnapshot({
    profileDir, dshHome: run.paths.homeA, agentsHome: run.paths.agentsA, dshVersion: '0.2.2-rc.5',
    categories: ['instruction'],
  })
  return oldVault.packSnapshot(oldSnapshot.snapshotEntries(snapshot), passphrase)
}

function propfind(...hrefs) {
  return Buffer.from(`<D:multistatus xmlns:D="DAV:">${hrefs.map(href => (
    `<D:response><D:href>${href}</D:href></D:response>`
  )).join('')}</D:multistatus>`)
}

test('the install probe waits for the running version after the isolated Host starts listening', async () => {
  let reads = 0
  const rpc = {
    async status() {
      reads += 1
      if (reads === 1) throw Object.assign(new Error('plugin is loading'), { code: 'rpc/http-404' })
      return { coordinator: { available: true } }
    },
    async call(method) {
      assert.equal(method, 'backupStatus')
      return reads === 2 ? { available: true, import: { status: 'idle' } } : { available: true }
    },
  }
  await install.waitForInstalledService(() => rpc, { version: '0.1.3', formatVersion: 1 }, 'A')
  assert.equal(reads, 3)
})

test('the local launcher allocates and keeps all paths for a third isolated Host', async t => {
  const run = disposableRoot(t)
  const instances = await launchIsolatedDesktops({
    run, ids: ['A', 'B', 'C'],
    makeInstance: ({ run, id }) => ({
      id, paths: ['home', 'agents', 'userData', 'workspace', 'cache'].map(key => realpathSync(run.paths[key + id])),
    }),
    launch: () => {}, wait: async () => {},
  })
  assert.deepEqual(instances.map(instance => instance.id), ['A', 'B', 'C'])
  const paths = instances.flatMap(instance => instance.paths)
  assert.equal(new Set(paths).size, 15)
  assert.ok(paths.every(path => path.startsWith(run.root + '/')))
})

test('the v2 inspector reads the actual backup folder and fixed file while v1 keeps its original inspector', async () => {
  const legacySeal = Buffer.from('distinct legacy revision bytes')
  const v1Id = sha256(legacySeal)
  const prefix = '/owned'
  const v1 = [prefix, 'dshsync', 'v1', 'default', 'snapshots'].join('/')
  const sealPath = `${prefix}/dshsync.seal`
  const requests = []
  const files = new Map([
    [`${v1}/head.json`, Buffer.from(JSON.stringify({ revision: v1Id }))],
    [`${v1}/revisions/${v1Id}.seal`, legacySeal],
    [sealPath, Buffer.from('first fixed-file publication')],
  ])
  const dav = {
    request: async ({ method, path, headers, timeoutMs }) => {
      requests.push([method, path, headers?.depth, timeoutMs])
      if (method === 'PROPFIND') {
        assert.equal(path, `${prefix}/`)
        const listing = propfind(`${prefix}/`, sealPath, `${prefix}/dshsync/`, `${prefix}/unrelated%20notes.txt`).toString('utf8')
          .replace(`<D:href>${sealPath}</D:href>`, `<D:href>${sealPath}</D:href><D:propstat><D:prop><D:lockdiscovery><D:activelock><D:locktoken><D:href>opaquelocktoken:bc3016e0-4b81-4e78-b93f-e005165aa47b</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop></D:propstat>`)
        return { status: 207, bytes: Buffer.from(listing) }
      }
      assert.equal(method, 'GET')
      const bytes = files.get(path) ?? null
      return { status: bytes === null ? 404 : 200, bytes }
    },
    putCounts(path) {
      assert.equal(path, sealPath)
      return { attempted: 3, succeeded: 2 }
    },
  }
  const first = await readRemoteSeal({ dav, basePrefix: prefix, timeoutMs: 1234 })
  assert.equal(first.path, sealPath)
  assert.equal(first.revision, sha256(files.get(sealPath)))
  assert.deepEqual(first.bytes, files.get(sealPath))
  assert.deepEqual(first.members, ['dshsync.seal', 'dshsync/', 'unrelated notes.txt'])
  assert.deepEqual(first.puts, { attempted: 3, succeeded: 2 })
  assert.deepEqual(requests.splice(0), [['GET', sealPath, undefined, 1234], ['PROPFIND', `${prefix}/`, '1', 1234]])

  files.set(sealPath, Buffer.from('same URL, different publication'))
  const next = await readRemoteSeal({ dav, basePrefix: prefix, includeListing: false })
  assert.equal(next.path, first.path)
  assert.notEqual(next.revision, first.revision)
  assert.deepEqual(requests.splice(0), [['GET', sealPath, undefined, undefined]])

  const oldRemote = await readRemoteSnapshot({ dav, vaultId: 'default', basePrefix: prefix })
  assert.equal(oldRemote.head?.revision, v1Id)
  assert.deepEqual(oldRemote.revisionBytes, legacySeal)
  assert.deepEqual(requests, [['GET', `${v1}/head.json`, undefined, undefined], ['GET', `${v1}/revisions/${v1Id}.seal`, undefined, undefined]])
})

test('an archive emitted by the shipped 0.1.3 package still decodes as a portable snapshot', { skip: legacyUnavailable }, async t => {
  const bytes = await archiveFromOldPackage(disposableRoot(t), 'v1 archive passphrase')
  const entries = listZipEntries(unsealEnvelope(bytes, 'v1 archive passphrase').plaintext)
  assert.deepEqual(entries.map(entry => entry.name).sort(), ['files/instruction/agents-home/AGENTS.md', 'snapshot.json'])
  const codec = createSnapshotDocumentCodec({ snapshotEntries, snapshotFromEntries })
  const { items, snapshot } = await codec.decode(entries.map(entry => ({ path: entry.name, data: entry.bytes, mode: entry.mode })))
  const files = items.filter(item => item.kind === 'file')
  assert.equal(files.length, 1)
  assert.equal(files[0].key, 'file:instruction/agents-home/AGENTS.md')
  assert.equal(files[0].value.mode, 0o644)
  assert.equal(snapshot.blobs.get(files[0].value.contentDigest).toString('utf8'), 'legacy agents\n')
})

test('a local v2 coverage pass needs three verified installs of the expected package', () => {
  const packageSha256 = 'a'.repeat(64)
  const profiles = ['A', 'B', 'C'].map(id => ({ id, installed: true, packageSha256, version: '0.1.4' }))
  const report = profileList => ({
    install: { formatVersion: 2, version: '0.1.4', installed: true, packageSha256, profiles: profileList },
    scenarios: [{ id: 'P23/strong', status: 'pass' }],
  })
  const coverage = input => aggregateCoverage({ planned: ['P23'], packageSha256, reports: [report(input)] })
  assert.deepEqual(coverage(profiles).passed, ['P23'])
  assert.deepEqual(coverage(profiles.slice(0, 2)).unverified, ['P23'])
  assert.deepEqual(coverage([profiles[0], profiles[1], { ...profiles[2], version: '0.1.3' }]).unverified, ['P23'])
})

test('the local CLI refuses a v2 driver against the shipped v1 artifact before starting any layer', { skip: legacyUnavailable }, () => {
  const result = spawnSync(process.execPath, [runner, '--layers=', `--tarball=${v1Tarball}`, '--drivers=P23'], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /unknown driver P23 for package 0\.1\.3/u)
  assert.doesNotMatch(result.stdout, /runRoot/u)
})
