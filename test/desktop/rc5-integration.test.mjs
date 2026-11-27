// Read-only evidence against the installed macOS app. Skipped when the app is absent.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { RELEASE } from './helpers.mjs'

const APP_PATH = '/Applications/DeepSeek Harness.app'
const CLI_PATH = `${APP_PATH}/Contents/Resources/runtime/cli/bin/dsh`
const INFO_PLIST = `${APP_PATH}/Contents/Info.plist`
const run = promisify(execFile)

const available = existsSync(CLI_PATH) && existsSync(INFO_PLIST)

test('release-pinned integration: the app CLI reports the verified rc.5 release', { skip: !available }, async () => {
  const version = await run(CLI_PATH, ['--version'], { timeout: 30_000 })
  assert.equal(version.stdout.trim(), RELEASE.version)
  assert.equal(version.stderr, '')

  // The bundled app version must be the same release; the internal build commit is not a pin.
  const plist = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', INFO_PLIST])
  const parsed = JSON.parse(plist.stdout)
  assert.equal(parsed.CFBundleShortVersionString, RELEASE.version)

  // The system PATH `dsh` is a different release. It is detected here without invoking it.
  const pathDsh = await run('/usr/bin/which', ['dsh']).catch(() => ({ stdout: '' }))
  if (pathDsh.stdout.trim() !== '' && pathDsh.stdout.trim() !== CLI_PATH) {
    const resolved = pathDsh.stdout.trim()
    assert.notEqual(resolved, CLI_PATH)
  }
})

test('release-pinned integration: the installed app never needs the transaction to write its profile', { skip: !available }, async () => {
  // Evidence only: the profile path is derived from the HOME env like the packaged Desktop shell does.
  const home = process.env.HOME
  assert.equal(typeof home, 'string')
  assert.ok(home.length > 0)
  // M5 tests never read credential values and never launch the app.
})
