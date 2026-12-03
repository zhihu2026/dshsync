import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { pickLoopbackPort, readDavPutCounts } from './webdav.mjs'

export const APACHE_IMAGE = 'local/webdav:2.4.69'
const CONTAINER_PORT = 8080

const HTTPD_CONF = `ServerRoot "/usr/local/apache2"
Listen 8080
ServerName acceptance.invalid
LoadModule mpm_event_module modules/mod_mpm_event.so
LoadModule authn_core_module modules/mod_authn_core.so
LoadModule authn_file_module modules/mod_authn_file.so
LoadModule authz_core_module modules/mod_authz_core.so
LoadModule authz_user_module modules/mod_authz_user.so
LoadModule unixd_module modules/mod_unixd.so
LoadModule auth_basic_module modules/mod_auth_basic.so
LoadModule dav_module modules/mod_dav.so
LoadModule dav_fs_module modules/mod_dav_fs.so
LoadModule dav_lock_module modules/mod_dav_lock.so
LoadModule dir_module modules/mod_dir.so
LoadModule mime_module modules/mod_mime.so
LoadModule log_config_module modules/mod_log_config.so
ErrorLog /proc/self/fd/2
CustomLog /usr/local/apache2/logs/acceptance-requests.log "%m %U %>s"
LogLevel warn
PidFile /usr/local/apache2/logs/httpd.pid
DavLockDB /var/www/DavLock
DocumentRoot "/var/www"
<Directory "/var/www">
  Dav On
  Options FollowSymLinks
  AllowOverride None
  Require valid-user
  AuthType Basic
  AuthName "DSHSYNC acceptance"
  AuthUserFile /usr/local/apache2/conf/htpasswd
</Directory>
TypesConfig conf/mime.types
`

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', ...options })
}

/** Whether a container name still exists (running or stopped). */
export function containerPresent(name) {
  try {
    return docker(['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}']).trim() === name
  } catch {
    return false
  }
}

/** A disposable loopback Apache with stock mod_dav, mod_dav_fs and mod_dav_lock. */
export async function startStockApache({ run, port }) {
  docker(['image', 'inspect', APACHE_IMAGE])
  const chosenPort = port === undefined || port === 0 ? await pickLoopbackPort() : port
  const directory = join(run.root, 'apache')
  const data = join(directory, 'data')
  const config = join(directory, 'conf')
  mkdirSync(data, { recursive: true, mode: 0o700 })
  mkdirSync(config, { recursive: true, mode: 0o700 })
  const requestLog = join(config, 'acceptance-requests.log')
  writeFileSync(requestLog, '', { mode: 0o600 })
  const username = `fixture-${randomBytes(8).toString('hex')}`
  const password = randomBytes(24).toString('base64url')
  const htpasswd = docker(['run', '--rm', '--entrypoint', 'htpasswd', APACHE_IMAGE, '-nb', username, password]).trim()
  writeFileSync(join(config, 'htpasswd'), htpasswd + '\n', { mode: 0o600 })
  writeFileSync(join(config, 'httpd.conf'), HTTPD_CONF, { mode: 0o600 })

  const name = `dshsync-acc-apache-${run.runId}`.slice(0, 60).replace(/[^a-z0-9_.-]/gu, '-')
  docker(['run', '-d', '--rm', '--name', name,
    '-p', `127.0.0.1:${String(chosenPort)}:${String(CONTAINER_PORT)}`,
    '-v', `${join(config, 'httpd.conf')}:/usr/local/apache2/conf/httpd.conf:ro`,
    '-v', `${join(config, 'htpasswd')}:/usr/local/apache2/conf/htpasswd:ro`,
    '-v', `${requestLog}:/usr/local/apache2/logs/acceptance-requests.log`,
    '-v', `${data}:/var/www`,
    APACHE_IMAGE])

  const apache = {
    origin: `http://127.0.0.1:${String(chosenPort)}`,
    port: chosenPort,
    username,
    password,
    dataPath: data,
    namespace: run.namespace,
    containerName: name,
    request: options => apacheRequest(apache, options),
    putCounts: path => readDavPutCounts(requestLog, path),
    stop: async () => {
      try { docker(['stop', '--time', '3', name], { stdio: 'ignore' }) } catch { /* already gone */ }
      try { docker(['rm', '-f', name], { stdio: 'ignore' }) } catch { /* --rm already removed it */ }
    },
  }

  const deadline = Date.now() + 30_000
  let ready = false
  while (!ready && Date.now() < deadline) {
    try {
      const probe = await apache.request({ method: 'OPTIONS', path: '/' })
      if (probe.status < 500) ready = true
    } catch {
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
  if (!ready) {
    let logs = ''
    try { logs = docker(['logs', name]) } catch { /* container may not exist */ }
    await apache.stop()
    throw new Error(`stock Apache did not become ready: ${logs.slice(-800)}`)
  }
  const mkcol = await apache.request({ method: 'MKCOL', path: `/${run.namespace}` })
  if (mkcol.status !== 201 && mkcol.status !== 405) throw new Error(`Apache namespace MKCOL failed: ${String(mkcol.status)}`)
  return apache
}

function basicAuth(username, password) {
  return 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
}

async function apacheRequest(apache, { method, path, body, headers = {}, timeoutMs = 30_000 }) {
  const response = await fetch(`${apache.origin}${path}`, {
    method,
    headers: {
      authorization: basicAuth(apache.username, apache.password),
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const bytes = method === 'HEAD' ? null : Buffer.from(await response.arrayBuffer())
  return { status: response.status, headers: response.headers, etag: response.headers.get('etag'), bytes }
}

const LOCK_BODY = '<?xml version="1.0" encoding="utf-8"?>'
  + '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>'
  + '<D:locktype><D:write/></D:locktype><D:owner><D:href>acceptance</D:href></D:owner></D:lockinfo>'

function lockTokenOf(response) {
  const header = response.headers.get('lock-token')
  if (header === null) return null
  return header.replace(/[<>]/gu, '')
}

/** Stock Apache weak-validator matrix: usable, but no ETag CAS. */
export async function apacheMatrix(apache, namespace = apache.namespace) {
  const bytes = randomBytes(256)
  const base = `/${namespace ?? 'namespace'}`
  const objectPath = `${base}/object.bin`
  const put = await apache.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-none-match': '*' } })
  const get = await apache.request({ method: 'GET', path: objectPath })
  const ifMatchExact = await apache.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-match': get.etag ?? '"missing"' } })
  const ifMatchStar = await apache.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-match': '*' } })
  const duplicateIfNoneMatch = await apache.request({ method: 'PUT', path: objectPath, body: bytes, headers: { 'if-none-match': '*' } })
  return {
    put: { status: put.status, etag: put.etag },
    get: { status: get.status, etag: get.etag, body: get.bytes },
    ifMatchExact: { status: ifMatchExact.status },
    ifMatchStar: { status: ifMatchStar.status },
    duplicateIfNoneMatch: { status: duplicateIfNoneMatch.status },
  }
}

/**
 * Standard DAV lock session on a server whose validators are weak: exclusive
 * write lock, token-gated replacement, concurrent second client refused,
 * release and reacquire, immutable creation still enforced.
 */
export async function lockMatrix(apache, namespace = apache.namespace) {
  const base = `/${namespace}`
  const objectPath = `${base}/locked.bin`
  const first = await apache.request({ method: 'PUT', path: objectPath, body: Buffer.from('before') })
  const lock = await apache.request({ method: 'LOCK', path: objectPath, body: Buffer.from(LOCK_BODY), headers: { timeout: 'Second-600', depth: '0', 'content-type': 'application/xml' } })
  const token = lockTokenOf(lock)
  const writeWithoutToken = await apache.request({ method: 'PUT', path: objectPath, body: Buffer.from('clobber') })
  const writeWrongToken = await apache.request({ method: 'PUT', path: objectPath, body: Buffer.from('clobber'), headers: { if: '(<opaquelocktoken:not-the-token>)' } })
  const readAfterWrongToken = await apache.request({ method: 'GET', path: objectPath })
  const secondLock = await apache.request({ method: 'LOCK', path: objectPath, body: Buffer.from(LOCK_BODY), headers: { timeout: 'Second-600', depth: '0', 'content-type': 'application/xml' } })
  const writeWithToken = await apache.request({ method: 'PUT', path: objectPath, body: Buffer.from('after'), headers: { if: `(<${String(token)}>)` } })
  const read = await apache.request({ method: 'GET', path: objectPath })
  const unlock = await apache.request({ method: 'UNLOCK', path: objectPath, headers: { 'lock-token': `<${String(token)}>` } })
  const relock = await apache.request({ method: 'LOCK', path: objectPath, body: Buffer.from(LOCK_BODY), headers: { timeout: 'Second-600', depth: '0', 'content-type': 'application/xml' } })
  await apache.request({ method: 'UNLOCK', path: objectPath, headers: { 'lock-token': `<${String(lockTokenOf(relock))}>` } })
  const lockNull = await apache.request({ method: 'LOCK', path: `${base}/lock-null.bin`, body: Buffer.from(LOCK_BODY), headers: { timeout: 'Second-600', depth: '0', 'content-type': 'application/xml' } })
  const duplicateCreate = await apache.request({ method: 'PUT', path: `${base}/immutable.bin`, body: Buffer.from('one'), headers: { 'if-none-match': '*' } })
  const duplicateAgain = await apache.request({ method: 'PUT', path: `${base}/immutable.bin`, body: Buffer.from('two'), headers: { 'if-none-match': '*' } })
  return {
    create: { status: first.status },
    lock: { status: lock.status, token: token === null ? null : 'present' },
    writeWithoutToken: { status: writeWithoutToken.status },
    writeWrongToken: { status: writeWrongToken.status, bodyUnchanged: readAfterWrongToken.status === 200 && Buffer.compare(readAfterWrongToken.bytes, Buffer.from('before')) === 0 },
    secondLock: { status: secondLock.status },
    writeWithToken: { status: writeWithToken.status },
    read: { status: read.status, body: read.bytes, etag: read.etag },
    unlock: { status: unlock.status },
    relock: { status: relock.status },
    lockNull: { status: lockNull.status },
    immutable: { create: duplicateCreate.status, duplicate: duplicateAgain.status },
  }
}
