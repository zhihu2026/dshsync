/**
 * Pre-create only synthetic DAV collections for an initialized test vault.
 * Never writes product records (no head, no peers, no revisions); the fixture
 * server owns these empty collections so a normal join can be exercised.
 */
export async function preinitVaultNamespace({ request, baseUrl, vaultId = 'default' }) {
  const root = new URL(baseUrl).pathname.replace(/\/+$/u, '')
  const base = `${root}/dshsync/v1/${vaultId}`
  const parents = [`${root}/dshsync`, `${root}/dshsync/v1`, base]
  const paths = ['', '/snapshots', '/snapshots/revisions', '/snapshots/history', '/peers', '/quarantine', '/quarantine/heads', '/_probe']
  const created = []
  for (const parent of parents) {
    const response = await request({ method: 'MKCOL', path: parent })
    if (![201, 405].includes(response.status)) {
      throw new Error(`preinit MKCOL ${parent} returned ${String(response.status)}`)
    }
    created.push(parent)
  }
  for (const suffix of paths) {
    const response = await request({ method: 'MKCOL', path: `${base}${suffix}` })
    if (![201, 405].includes(response.status)) {
      throw new Error(`preinit MKCOL ${base}${suffix} returned ${String(response.status)}`)
    }
    created.push(`${base}${suffix}`)
  }
  return { base, created }
}
