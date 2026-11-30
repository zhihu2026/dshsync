#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Assemble a test-only DSHSYNC package from exact git objects (never from a
 * working tree) so focused runs can be pinned and reproduced. Writes nothing
 * outside the requested output directory; the repo must be clean of its own
 * changes (git archive reads commits only).
 *
 * Usage:
 *   node scripts/acceptance/assemble-package.mjs --out=/tmp/assembly \
 *     --m7=83ad298 --m4=35d23a2 --m5=3cb4dfa --m6=<pin> --m10=b7c13ae --plan=ff10882
 */

function parse(argv) {
  const options = {
    out: '/tmp/dshsync-assembly',
    m7: '83ad298', m4: '35d23a2', m5: '3cb4dfa', m6: 'e9c58b8', m10: 'b7c13ae', plan: 'ff10882',
    repo: process.cwd(),
  }
  for (const argument of argv) {
    const match = /^--([^=]+)=(.+)$/u.exec(argument)
    if (match === null) throw new Error(`unknown argument ${argument}`)
    options[match[1]] = match[2]
  }
  return options
}

function archive(repo, pin, requested, destination) {
  const paths = requested.filter(path => {
    try {
      return execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', pin, path]).length > 0
    } catch {
      return false
    }
  })
  if (paths.length === 0) return
  const tar = execFileSync('git', ['-C', repo, 'archive', pin, ...paths], { maxBuffer: 512 * 1024 * 1024 })
  execFileSync('tar', ['-x', '-C', destination], { input: tar })
}

function main() {
  const options = parse(process.argv.slice(2))
  const repo = options.repo
  const dir = mkdtempSync(join(options.out, '..', 'dshsync-assembly-'))
  mkdirSync(options.out, { recursive: true })
  archive(repo, options.m7, ['package.json', 'cordis.patch.yml', 'README.md', 'src/plugin', 'src/client'], dir)
  archive(repo, options.m4, ['src/snapshot', 'src/tools'], dir)
  archive(repo, options.m5, ['src/desktop', 'src/tools'], dir)
  archive(repo, options.m6, ['src/sync', 'src/plan', 'src/vault', 'src/snapshot', 'src/desktop', 'src/tools'], dir)
  archive(repo, options.m10, ['src/vault', 'src/tools'], dir)
  archive(repo, options.plan, ['src/plan'], dir)
  const pins = {
    m7: options.m7, m4: options.m4, m5: options.m5, m6: options.m6, m10: options.m10, plan: options.plan,
  }
  writeFileSync(join(dir, 'ASSEMBLY-PINS.json'), JSON.stringify(pins, null, 2) + '\n')
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', options.out], { cwd: dir, stdio: 'inherit' })
  const tarball = join(options.out, 'dshsync-0.1.0-rc.1.tgz')
  const sha256 = createHash('sha256').update(execFileSync('cat', [tarball], { maxBuffer: 64 * 1024 * 1024 })).digest('hex')
  console.log(JSON.stringify({ dir, tarball, sha256, pins }, null, 2))
}

main()
