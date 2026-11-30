import { readFile, writeFile } from 'node:fs/promises'
import { createEndpointTools } from './endpoint.mjs'

const client = new URL('./client.js', import.meta.url)
const before = '    // BEGIN GENERATED ENDPOINT TOOLS\n'
const after = '    // END GENERATED ENDPOINT TOOLS'
const source = await readFile(client, 'utf8')
const start = source.indexOf(before)
const end = source.indexOf(after)
if (start < 0 || end < start || source.indexOf(before, start + before.length) !== -1 || source.indexOf(after, end + after.length) !== -1) {
  throw new Error('client endpoint generation markers are missing or ambiguous')
}
const inline = createEndpointTools.toString().split('\n').map((line, index) => index === 0 || line.length === 0 ? line : `    ${line}`).join('\n')
const generated = `    const endpoint = (${inline})()\n`
const result = source.slice(0, start + before.length) + generated + source.slice(end)
if (process.argv.includes('--check')) {
  if (source !== result) throw new Error('client endpoint tools are stale; run npm run build:client')
} else {
  await writeFile(client, result)
}
