/**
 * One place that turns a URL into the logical (decoded) DAV path the scoped
 * helper accepts. The helper encodes each segment itself on the wire, so
 * callers must never hand it a percent-encoded path.
 */
export function logicalPath(path) {
  if (typeof path !== 'string') return path
  let decoded
  try { decoded = decodeURI(path) } catch { decoded = path }
  return decoded.replace(/\/+$/u, '') || '/'
}

export function logicalPathname(url) {
  return logicalPath(new URL(url).pathname)
}

/** The wire form of a URL path, as the product stores and approves it. */
export function encodedPathname(url) {
  return new URL(url).pathname.replace(/\/+$/u, '')
}
