import { existsSync, readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

/** Read the portable `label` field a fixture bundle declares for its row. */
export function readFixtureLabel(profileDir, name) {
  const packagePatch = join(profileDir, 'node_modules', ...name.split('/'), 'cordis.patch.yml')
  let label = null
  if (existsSync(packagePatch)) {
    const text = readFileSync(packagePatch, 'utf8')
    const match = /label:\s*(?:"([^"]*)"|'([^']*)'|(\S+))$/mu.exec(text)
    label = match === null ? null : (match[1] ?? match[2] ?? match[3] ?? null)
  }
  const profilePatch = join(profileDir, 'cordis.patch.yml')
  if (existsSync(profilePatch)) {
    const text = readFileSync(profilePatch, 'utf8')
    const override = new RegExp(`-\\s*update:[\\s\\S]*?-\\s*id:\\s*${name}\\s*[\\s\\S]*?label:\\s*(?:"([^"]*)"|'([^']*)'|(\\S+))$`, 'mu').exec(text)
    if (override !== null) label = override[1] ?? override[2] ?? override[3] ?? label
  }
  return label
}

/** Stage a local field value by appending a profile row update (test-owned profile). */
export function writeFixtureLabelOverride(profileDir, name, label) {
  const profilePatch = join(profileDir, 'cordis.patch.yml')
  const block = `\n- update:\n    - id: ${name}\n      config:\n        label: ${JSON.stringify(label)}\n`
  if (!existsSync(profilePatch)) throw new Error(`profile patch missing at ${profilePatch}`)
  appendFileSync(profilePatch, block, { mode: 0o600 })
  return true
}
