import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, lstat, mkdir, symlink, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp } from 'node:fs/promises'
import { planPortableWrites, applyPortableWrites, planPortableDeletes, restorePortableWrites } from '../../src/desktop/files.mjs'
import { digestFile } from './helpers.mjs'

async function rootsFor() {
  const root = await mkdtemp(join(tmpdir(), 'dshsync-r3-files-'))
  const agentsHome = join(root, 'agents')
  await mkdir(agentsHome, { recursive: true })
  return { root, agentsHome, roots: { 'agents-home': agentsHome, 'dsh-home': join(root, 'dsh') } }
}

test('R3-7 a replacement refuses a prior file whose bytes or mode moved after planning', async () => {
  const { agentsHome, roots } = await rootsFor()
  const target = join(agentsHome, 'AGENTS.md')
  await writeFile(target, 'old\n')
  await chmod(target, 0o644)
  const planned = await planPortableWrites({
    roots, transactionId: 'tx-r3-files', writes: [{ root: 'agents-home', path: 'AGENTS.md', data: 'new\n', contentDigest: digestFile('new\n'), mode: 0o644 }],
  })
  assert.equal(planned.ok, true)
  await chmod(target, 0o600)
  await assert.rejects(applyPortableWrites(planned.effects), /changed after planning/)
  assert.equal(await readFile(target, 'utf8'), 'old\n')
})

test('R3-7 a delete refuses a prior file whose mode moved after planning', async () => {
  const { agentsHome, roots } = await rootsFor()
  const target = join(agentsHome, 'notes.txt')
  await writeFile(target, 'keep\n')
  await chmod(target, 0o644)
  const planned = await planPortableDeletes({ roots, deletes: [{ key: 'file:notes.txt', root: 'agents-home', path: 'notes.txt' }], affected: [] })
  assert.equal(planned.ok, true)
  await chmod(target, 0o755)
  await assert.rejects(applyPortableWrites(planned.effects), /changed after planning/)
  assert.equal(await readFile(target, 'utf8'), 'keep\n')
})

test('R3-7 nested linked-skill writes restore the link only after the whole batch', async () => {
  const { root, agentsHome, roots } = await rootsFor()
  const source = join(root, 'magpie-source')
  await mkdir(join(source, 'references'), { recursive: true })
  await writeFile(join(source, 'SKILL.md'), 'source\n')
  await mkdir(join(agentsHome, 'skills'), { recursive: true })
  await symlink(source, join(agentsHome, 'skills', 'demo'))
  const planned = await planPortableWrites({
    roots, transactionId: 'tx-r3-link',
    writes: [
      { root: 'agents-home', path: 'demo/SKILL.md', data: '# synced\n', contentDigest: digestFile('# synced\n'), mode: 0o644, category: 'skill' },
      { root: 'agents-home', path: 'demo/references/guide.txt', data: 'guide\n', contentDigest: digestFile('guide\n'), mode: 0o644, category: 'skill' },
    ],
  })
  assert.equal(planned.ok, true, JSON.stringify(planned))
  const applied = await applyPortableWrites(planned.effects)
  for (const relative of ['SKILL.md', 'references/guide.txt']) {
    assert.equal((await lstat(join(agentsHome, 'skills', 'demo', relative))).isFile(), true)
  }
  await restorePortableWrites(applied.applied)
  const restored = await lstat(join(agentsHome, 'skills', 'demo'))
  assert.equal(restored.isSymbolicLink(), true)
  assert.equal(await readFile(join(agentsHome, 'skills', 'demo', 'SKILL.md'), 'utf8'), 'source\n')
  const entries = await readdir(source)
  assert.deepEqual(entries.sort(), ['SKILL.md', 'references'])
  await rm(root, { recursive: true, force: true })
})
