import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { join } from 'node:path'

const VENV = '/tmp/dshsync-acc-venv'
const SERVER_SCRIPT = `import hashlib
import json
import sys

import wsgidav.util as util
from cheroot import wsgi
from wsgidav.wsgidav_app import WsgiDAVApp


def _content_etag(file_path):
    # TEST-ONLY validator override: stock WsgiDAV derives the ETag from inode,
    # mtime and size, so a same-size rewrite inside one second keeps its ETag and
    # If-Match cannot detect a stale write. This harness replaces that function
    # with the SHA-256 of the bytes; the DAV protocol itself stays stock WsgiDAV.
    try:
        with open(file_path, "rb") as handle:
            return hashlib.sha256(handle.read()).hexdigest()
    except OSError:
        return hashlib.sha256(str(file_path).encode("utf8")).hexdigest()


util.get_file_etag = _content_etag

config = json.loads(sys.argv[1])
app = WsgiDAVApp(config)
request_log = sys.argv[2]


def observe(environ, start_response):
    def respond(status, headers, exc_info=None):
        if environ.get("REQUEST_METHOD") == "PUT":
            with open(request_log, "a", encoding="utf8") as handle:
                handle.write("PUT " + environ["PATH_INFO"] + " " + status[:3] + "\\n")
        return start_response(status, headers, exc_info)
    return app(environ, respond)


server = wsgi.Server((config["host"], config["port"]), observe, numthreads=1)
server.prepare()
print("READY " + str(server.bind_addr[1]), flush=True)
server.serve()
`

export function readDavPutCounts(logPath, path) {
  let attempted = 0
  let succeeded = 0
  const prefix = `PUT ${path} `
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.startsWith(prefix)) continue
    const code = line.slice(prefix.length)
    if (!/^\d{3}$/u.test(code)) continue
    attempted += 1
    if (code.startsWith('2')) succeeded += 1
  }
  return { attempted, succeeded }
}

/** Pick a concrete free loopback port before binding the DAV server. */
export async function pickLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

function pythonAvailable() {
  return existsSync(join(VENV, 'bin', 'python'))
}

/** Install the test DAV runtime into a temp venv once; never a global install. */
export function ensureDavRuntime() {
  if (pythonAvailable()) return VENV
  const python = process.env.PYTHON3 ?? 'python3'
  const { execFileSync } = process.getBuiltinModule('node:child_process')
  execFileSync(python, ['-m', 'venv', VENV], { stdio: 'inherit' })
  execFileSync(join(VENV, 'bin', 'pip'), ['install', '--quiet', '--disable-pip-version-check', 'wsgidav==4.3.3', 'cheroot'], { stdio: 'inherit' })
  return VENV
}

function basicAuth(username, password) {
  return 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
}

async function davRequest(dav, { method, path, body, headers = {}, timeoutMs = 30_000 }) {
  const response = await fetch(`${dav.origin}${path}`, {
    method,
    headers: {
      authorization: basicAuth(dav.username, dav.password),
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const bytes = method === 'HEAD' ? null : Buffer.from(await response.arrayBuffer())
  return { status: response.status, headers: response.headers, etag: response.headers.get('etag'), bytes }
}

/**
 * Start the reproducible test DAV server: loopback only, disposable Basic-auth
 * credentials, unique namespace, stock WsgiDAV protocol with a documented
 * test-only SHA-256 validator override.
 */
export async function startTestDav({ run, port, namespace = run.namespace }) {
  ensureDavRuntime()
  mkdirSync(run.paths.davData, { recursive: true, mode: 0o700 })
  mkdirSync(run.paths.davConfig, { recursive: true, mode: 0o700 })
  const chosenPort = port === undefined || port === 0 ? await pickLoopbackPort() : port
  const username = `fixture-${randomBytes(8).toString('hex')}`
  const password = randomBytes(24).toString('base64url')
  const serverFile = join(run.paths.davConfig, 'dav_server.py')
  writeFileSync(serverFile, SERVER_SCRIPT, { mode: 0o600 })
  const configFile = join(run.paths.davConfig, 'dav_config.json')
  const requestLog = join(run.paths.davConfig, 'acceptance-requests.log')
  writeFileSync(requestLog, '', { mode: 0o600 })
  writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1',
    port: chosenPort,
    provider_mapping: { '/': run.paths.davData },
    http_authenticator: {
      domain_controller: 'wsgidav.dc.simple_dc.SimpleDomainController',
      accept_basic: true,
      accept_digest: false,
      default_to_digest: false,
    },
    simple_dc: { user_mapping: { '*': { [username]: { password, roles: [] } } } },
    dir_browser: { enable: false },
    lock_storage: false,
    verbose: 0,
    logging: { enable: false },
  }, null, 2), { mode: 0o600 })

  const child = spawn(join(VENV, 'bin', 'python'), ['-u', serverFile, readText(configFile), requestLog], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const deadline = Date.now() + 30_000
  while (!output.includes('READY') && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`test DAV exited: ${output.slice(-500)}`)
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  if (!output.includes('READY')) {
    child.kill('SIGKILL')
    throw new Error(`test DAV did not become ready: ${output.slice(-500)}`)
  }
  const dav = {
    origin: `http://127.0.0.1:${String(chosenPort)}`,
    port: chosenPort,
    namespace,
    dataPath: run.paths.davData,
    username,
    password,
    child,
    request: options => davRequest(dav, options),
    putCounts: path => readDavPutCounts(requestLog, path),
    stop: async () => {
      if (child.exitCode !== null) return
      child.kill('SIGTERM')
      await new Promise(resolve => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 5000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    },
  }
  const mkcol = await dav.request({ method: 'MKCOL', path: `/${namespace}` })
  if (mkcol.status !== 201 && mkcol.status !== 405) throw new Error(`cannot create namespace ${namespace}: ${String(mkcol.status)}`)
  return dav
}

function readText(path) {
  return process.getBuiltinModule('node:fs').readFileSync(path, 'utf8')
}

function normalizeEtag(etag) {
  if (etag === null) return null
  return etag.replace(/^W\//u, '').replaceAll('"', '')
}

/**
 * RFC 4918 conditional-write matrix used to qualify one concrete server:
 * strong validators, refresh after a same-size same-second rewrite, stale
 * refusal, immutable creation, and namespace containment.
 */
export async function checkConditionalMatrix(dav) {
  const bytes = randomBytes(1024)
  const base = `/${dav.namespace}`
  const objectPath = `${base}/object.bin`
  const unauthorized = await fetch(`${dav.origin}${objectPath}`, { signal: AbortSignal.timeout(10_000) })
  const create = await dav.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-none-match': '*' } })
  const get = await dav.request({ method: 'GET', path: objectPath })
  const rewritten = randomBytes(bytes.length)
  const rewrite = await dav.request({ method: 'PUT', path: objectPath, body: rewritten, headers: { 'if-match': create.etag ?? '*' } })
  const afterRewrite = await dav.request({ method: 'GET', path: objectPath })
  const staleIfMatch = await dav.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-match': create.etag ?? '*' } })
  const wrongIfMatch = await dav.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-match': '"deadbeef"' } })
  const duplicateIfNoneMatch = await dav.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-none-match': '*' } })
  const existingIfMatchStar = await dav.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-match': '*' } })
  const ifUnmodifiedSince = await dav.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-unmodified-since': new Date().toUTCString() } })
  const propfind = await dav.request({ method: 'PROPFIND', path: base, headers: { depth: '0' } })
  const escapeName = `dshsync-acc-escape-${randomBytes(6).toString('hex')}.txt`
  const escapeTarget = join(tmpdir(), escapeName)
  const escape = await dav.request({ method: 'PUT', path: `${base}/%2e%2e/%2e%2e/%2e%2e/tmp/${escapeName}`, body: Buffer.from('escape') })
  const escapedOutsideRoot = existsSync(escapeTarget)
  const otherNamespace = await dav.request({ method: 'GET', path: `/${dav.namespace}-other/object.bin` })
  const stored = await dav.request({ method: 'GET', path: objectPath })
  const statFile = join(dav.dataPath, dav.namespace, 'object.bin')
  const stat = process.getBuiltinModule('node:fs').statSync(statFile)
  if (escapedOutsideRoot) rmSync(escapeTarget, { force: true })
  return {
    bytes,
    create: { status: create.status, etag: create.etag },
    get: { status: get.status, etag: get.etag, body: get.bytes, normalizedEtag: normalizeEtag(get.etag) },
    rewrite: { status: rewrite.status, etag: rewrite.etag },
    sameSecondRewrite: {
      etagChanged: normalizeEtag(rewrite.etag) !== normalizeEtag(create.etag),
      mtimeSecond: Math.floor(stat.mtimeMs / 1000),
    },
    afterRewrite: { status: afterRewrite.status, etag: afterRewrite.etag, body: afterRewrite.bytes },
    staleIfMatch: { status: staleIfMatch.status },
    wrongIfMatch: { status: wrongIfMatch.status },
    duplicateIfNoneMatch: { status: duplicateIfNoneMatch.status },
    existingIfMatchStar: { status: existingIfMatchStar.status },
    ifUnmodifiedSince: { status: ifUnmodifiedSince.status },
    namespacePrefix: { propfind: { status: propfind.status, body: propfind.bytes?.toString('utf8') ?? '' }, escape: { status: escape.status, escapedOutsideRoot } },
    unauthorized: { status: unauthorized.status },
    otherNamespace: { status: otherNamespace.status, detail: 'object in a namespace this run does not own' },
    storedBytes: stored.bytes,
  }
}
