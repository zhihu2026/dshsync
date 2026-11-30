import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { verifyPackageContainment } from '../../scripts/acceptance/lib/attach-containment.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'attach-containment-'))
  const profile = join(root, 'profile')
  mkdirSync(join(profile, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(profile, 'node_modules', 'pkg', 'index.js'), 'export {}\n')
  return { root, profile }
}

test('an in-profile node_modules symlink is resolved once and stays contained', () => {
  const { root, profile } = fixture()
  try {
    const real = join(profile, 'store', 'pkg')
    mkdirSync(real, { recursive: true })
    writeFileSync(join(real, 'index.js'), 'export {}\n')
    rmSync(join(profile, 'node_modules', 'pkg'), { recursive: true, force: true })
    symlinkSync(real, join(profile, 'node_modules', 'pkg'))
    const verdict = verifyPackageContainment({ profilePath: profile, expectedRoot: root, packageName: 'pkg' })
    assert.equal(verdict.ok, true)
    assert.equal(verdict.reason, null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a package symlink that resolves outside the profile is unverifiable', () => {
  const { root, profile } = fixture()
  const outside = mkdtempSync(join(tmpdir(), 'attach-outside-'))
  try {
    writeFileSync(join(outside, 'index.js'), 'export {}\n')
    rmSync(join(profile, 'node_modules', 'pkg'), { recursive: true, force: true })
    symlinkSync(outside, join(profile, 'node_modules', 'pkg'))
    const verdict = verifyPackageContainment({ profilePath: profile, expectedRoot: root, packageName: 'pkg' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /outside the profile/)
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})

test('a file symlink escaping the package is unverifiable, not hashed through', () => {
  const { root, profile } = fixture()
  const outside = mkdtempSync(join(tmpdir(), 'attach-outside-file-'))
  try {
    writeFileSync(join(outside, 'secret.txt'), 'x')
    symlinkSync(join(outside, 'secret.txt'), join(profile, 'node_modules', 'pkg', 'link.txt'))
    const verdict = verifyPackageContainment({ profilePath: profile, expectedRoot: root, packageName: 'pkg' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /outside the package/)
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})

test('a nested link that leaves the package prevents content verification', () => {
  const { root, profile } = fixture()
  try {
    const packageDir = join(profile, 'node_modules', 'pkg')
    const nested = join(packageDir, 'nested')
    const outside = join(root, 'outside.txt')
    mkdirSync(nested)
    writeFileSync(outside, 'fixture\n')
    symlinkSync(outside, join(nested, 'link.txt'))
    const verdict = verifyPackageContainment({ profilePath: profile, expectedRoot: root, packageName: 'pkg' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /outside the package/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a profile outside the expected acceptance root is refused before any read', () => {
  const { root, profile } = fixture()
  try {
    const verdict = verifyPackageContainment({ profilePath: profile, expectedRoot: '/private/tmp/other-root', packageName: 'pkg' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /outside the expected acceptance root/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
