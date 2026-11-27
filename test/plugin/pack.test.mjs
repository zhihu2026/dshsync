import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'

const root = new URL('../../', import.meta.url)

test('npm pack ships the installable plugin without archives, tests or credentials', async () => {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: new URL('.', root),
    encoding: 'utf8',
  })
  const [report] = JSON.parse(output)
  const files = report.files.map(file => file.path)
  for (const required of [
    'package.json',
    'cordis.patch.yml',
    'README.md',
    'src/plugin/index.mjs',
    'src/plugin/service.mjs',
    'src/plugin/scheduler.mjs',
    'src/plugin/boot.mjs',
    'src/plugin/sources.mjs',
    'src/plugin/ports.mjs',
    'src/plugin/redact.mjs',
    'src/client/client.js',
  ]) {
    assert.ok(files.includes(required), `pack must include ${required}`)
  }
  for (const path of files) {
    assert.equal(path.startsWith('test/'), false, `pack must not include ${path}`)
    assert.equal(path.startsWith('.tower/'), false, `pack must not include ${path}`)
    assert.equal(path.startsWith('node_modules/'), false, `pack must not include ${path}`)
    assert.equal(path.endsWith('.tgz'), false, `pack must not include ${path}`)
    assert.equal(path.includes('.env'), false, `pack must not include ${path}`)
    assert.equal(path.includes('.credentials'), false, `pack must not include ${path}`)
  }
})

test('ignore rules keep archives and local secrets out of git', async () => {
  const ignore = await readFile(new URL('.gitignore', root), 'utf8')
  for (const pattern of ['node_modules/', '*.tgz', '.env', '.credentials.yaml']) {
    assert.ok(ignore.includes(pattern), `.gitignore must ignore ${pattern}`)
  }
  const tracked = execFileSync('git', ['ls-files'], { cwd: new URL('.', root), encoding: 'utf8' })
  assert.equal(tracked.split('\n').some(path => path.endsWith('.tgz')), false)
  assert.equal(tracked.split('\n').some(path => path.includes('.credentials')), false)
})

test('README covers installation on tagged rc.5 and a two-device flow', async () => {
  const readme = await readFile(new URL('README.md', root), 'utf8')
  assert.match(readme, /DeepSeek Harness\.app/)
  assert.match(readme, /plugin --profile desktop add/)
  assert.match(readme, /macOS/)
  assert.match(readme, /两个设备|两台|two devices/i)
  assert.match(readme, /退出.*重新打开|quit.*reopen/i)
  assert.match(readme, /仅本机保留/)
  assert.match(readme, /passphrase|口令/i)
  assert.equal(/sk-[A-Za-z0-9]{10,}/.test(readme), false, 'README must not contain credentials')
})
