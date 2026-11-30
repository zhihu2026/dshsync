import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

async function layout() {
  const root = await mkdtemp(join(tmpdir(), 'dshsync-sources-'))
  const home = join(root, 'home')
  const agents = join(root, 'agents')
  const profile = join(home, 'profiles', 'desktop')
  const library = join(root, 'magpie-library')
  await mkdir(join(home, 'profiles', 'desktop'), { recursive: true })
  await mkdir(agents, { recursive: true })
  await mkdir(library, { recursive: true })
  await writeFile(join(library, 'SKILL.md'), '# fixture\n')
  return { root, home, agents, profile, library }
}

test('approved source roots are canonical absolute directories outside protected boundaries', async () => {
  const { normalizeApprovedSourceRoots, SourceRootError } = await import('../../src/plugin/sources.mjs')
  const facts = await layout()
  const accepted = await normalizeApprovedSourceRoots([facts.library], facts)
  assert.deepEqual(accepted, [await realpath(facts.library)])

  for (const root of ['/', facts.home, facts.profile, facts.agents]) {
    await assert.rejects(
      () => normalizeApprovedSourceRoots([root], facts),
      (error) => error instanceof SourceRootError && error.code === 'DSHSYNC_SOURCE_ROOT_PROTECTED',
      `protected root ${root}`,
    )
  }
  await assert.rejects(
    () => normalizeApprovedSourceRoots([facts.root], facts),
    (error) => error instanceof SourceRootError && error.code === 'DSHSYNC_SOURCE_ROOT_PROTECTED',
    'an ancestor of the homes is too broad',
  )
  await assert.rejects(
    () => normalizeApprovedSourceRoots([join(facts.profile, 'skills')], facts),
    (error) => error instanceof SourceRootError && error.code === 'DSHSYNC_SOURCE_ROOT_PROTECTED',
    'the profile control area',
  )
})

test('invalid, missing, file and duplicate roots are refused', async () => {
  const { normalizeApprovedSourceRoots, SourceRootError } = await import('../../src/plugin/sources.mjs')
  const facts = await layout()
  await assert.rejects(() => normalizeApprovedSourceRoots(['relative/path'], facts), (error) => error.code === 'DSHSYNC_INVALID_SOURCE_ROOT')
  await assert.rejects(() => normalizeApprovedSourceRoots([join(facts.root, 'missing')], facts), (error) => error.code === 'DSHSYNC_INVALID_SOURCE_ROOT')
  await assert.rejects(() => normalizeApprovedSourceRoots([join(facts.library, 'SKILL.md')], facts), (error) => error.code === 'DSHSYNC_INVALID_SOURCE_ROOT')
  await assert.rejects(() => normalizeApprovedSourceRoots([facts.library, facts.library], facts), (error) => error.code === 'DSHSYNC_INVALID_SOURCE_ROOT')
  await assert.rejects(() => normalizeApprovedSourceRoots('not-an-array', facts), (error) => error.code === 'DSHSYNC_INVALID_SOURCE_ROOT')
})
