// Versioned, length-framed package-tree fingerprint shared with M4
// (`dshsync-package-tree@1`). M5 injects this hasher; production can pass M4's
// exported `stagedPackageFingerprint`, which produces the same value.
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, readlink } from 'node:fs/promises'
import { join } from 'node:path'

export const PACKAGE_TREE_ALGORITHM = 'dshsync-package-tree@1'

export async function stagedPackageFingerprint(root) {
  const hash = createHash('sha256')
  hash.update(`${PACKAGE_TREE_ALGORITHM}\n`)
  const walk = async (directory, prefix) => {
    const entries = (await readdir(directory, { withFileTypes: true }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const absolute = join(directory, entry.name)
      const relativePath = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      const info = await lstat(absolute)
      if (info.isSymbolicLink()) {
        const target = Buffer.from(await readlink(absolute), 'utf8')
        const path = Buffer.from(relativePath, 'utf8')
        hash.update(`L${String(path.length)}:${relativePath}:${String(target.length)}:${target.toString('utf8')}\n`)
      } else if (info.isDirectory()) {
        await walk(absolute, relativePath)
      } else if (info.isFile()) {
        const content = await readFile(absolute)
        const mode = (info.mode & 0o111) === 0 ? '644' : '755'
        const payload = Buffer.from(`${mode}:${String(content.length)}:`, 'utf8')
        const path = Buffer.from(relativePath, 'utf8')
        hash.update(`F${String(path.length)}:${relativePath}:${String(payload.length + content.length)}:${payload.toString('utf8')}`)
        hash.update(content)
        hash.update('\n')
      }
    }
  }
  await walk(root, '')
  return `sha256:${hash.digest('hex')}`
}
