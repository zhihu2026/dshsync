import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DshSyncService } from '../../src/plugin/service.mjs'
import { createLocalSettings } from '../../src/plugin/settings.mjs'
import { createSecretStore } from '../../src/plugin/secrets.mjs'
import { createDesktopFacts, createFakeCoordinator, createMemoryCredentials, tempDir } from './helpers.mjs'

test('updateSettings canonicalizes an approved narrow source root and persists it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dshsync-source-svc-'))
  const home = join(root, 'home'); const agents = join(root, 'agents'); const library = join(root, 'library')
  await mkdir(home, { recursive: true }); await mkdir(agents, { recursive: true }); await mkdir(library, { recursive: true })
  await writeFile(join(library, 'SKILL.md'), '# fixture\n')
  const dir = await tempDir(); const settings = createLocalSettings({ file: join(dir, 'settings.json') }); await settings.load()
  const service = new DshSyncService({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }, {
    settings,
    secrets: createSecretStore({ credentials: createMemoryCredentials() }),
    desktop: createDesktopFacts(),
    coordinator: { available: true, reason: null, coordinator: createFakeCoordinator({ async follow(input) { this.calls.push(['follow', input]); return { enabled: input.enabled, intervalMinutes: input.intervalMinutes, mode: input.mode } } }) },
    roots: { 'dsh-home': home, 'agents-home': agents },
    profileDir: join(home, 'profiles', 'desktop'),
  })
  const result = await service.updateSettings({ approvedSourceRoots: [library] })
  assert.deepEqual(result.settings.approvedSourceRoots, [await realpath(library)])
  assert.deepEqual(settings.get().approvedSourceRoots, [await realpath(library)])
  await assert.rejects(
    () => service.updateSettings({ approvedSourceRoots: [home] }),
    (error) => error.code === 'DSHSYNC_SOURCE_ROOT_PROTECTED',
  )
})
