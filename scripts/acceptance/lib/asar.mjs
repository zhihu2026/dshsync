import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Minimal read-only ASAR reader: header JSON then concatenated file payloads. */
export function openAsar(asarPath) {
  const bytes = readFileSync(asarPath)
  const jsonStart = bytes.indexOf(Buffer.from('{"files"'), 0)
  if (jsonStart < 0) throw new Error('asar header JSON not found')
  // The documented length field does not cover the header's own padding, so
  // find the balanced JSON end directly; file offsets follow it.
  let depth = 0
  let inString = false
  let escaped = false
  let jsonEnd = -1
  for (let index = jsonStart; index < bytes.length; index += 1) {
    const character = String.fromCharCode(bytes[index])
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) { jsonEnd = index + 1; break }
    }
  }
  if (jsonEnd < 0) throw new Error('asar header JSON is unbalanced')
  const header = JSON.parse(bytes.subarray(jsonStart, jsonEnd).toString('utf8'))
  const base = jsonEnd + ((4 - (jsonEnd % 4)) % 4)
  const read = (pathSegments) => {
    let node = header
    for (const segment of pathSegments) {
      if (node?.files?.[segment] === undefined) return undefined
      node = node.files[segment]
    }
    if (node?.files !== undefined) return undefined
    if (node?.unpacked === true) {
      return readFileSync(join(asarPath + '.unpacked', ...pathSegments))
    }
    return bytes.subarray(base + Number(node.offset), base + Number(node.offset) + Number(node.size))
  }
  const list = (directorySegments) => {
    let node = header
    for (const segment of directorySegments) {
      node = node?.files?.[segment]
      if (node === undefined) return []
    }
    return Object.keys(node?.files ?? {})
  }
  return { read, list, header }
}

/** Every runtime bundle patch inside an app.asar's bundled dsh runtime tree. */
export function runtimeBundlePatches(asarPath) {
  const asar = openAsar(asarPath)
  const modules = asar.list(['dsh', 'node_modules', '@deepseek-ai'])
  const patches = []
  for (const module of modules) {
    const names = asar.list(['dsh', 'node_modules', '@deepseek-ai', module])
    if (!names.includes('cordis.patch.yml')) continue
    const text = asar.read(['dsh', 'node_modules', '@deepseek-ai', module, 'cordis.patch.yml'])
    if (text === undefined) continue
    patches.push({ module, text: text.toString('utf8') })
  }
  return patches
}

/** Find the row that mounts one module inside the runtime bundle patches. */
export function findRuntimeRow(asarPath, moduleName) {
  for (const patch of runtimeBundlePatches(asarPath)) {
    const lines = patch.text.split(/\r?\n/u)
    for (let index = 0; index < lines.length; index += 1) {
      const name = /^\s*name\s*:\s*(.+?)\s*$/u.exec(lines[index])?.[1]
      if (name === undefined || name.replaceAll('"', '').replaceAll("'", '') !== moduleName) continue
      let id = null
      for (let up = index; up >= 0 && up >= index - 12; up -= 1) {
        const idMatch = /^\s*-\s*id\s*:\s*(.+?)\s*$/u.exec(lines[up])
        if (idMatch !== null) { id = idMatch[1].replaceAll('"', '').replaceAll("'", ''); break }
      }
      if (id === null) continue
      const config = {}
      let inside = false
      for (let down = index + 1; down < lines.length; down += 1) {
        const line = lines[down]
        if (/^\s*-\s*(id|insert|update|remove)\b/u.test(line) || /^\s*[A-Za-z_].*:.*$/u.test(line)) break
        if (/^\s*config\s*:\s*$/u.test(line)) { inside = true; continue }
        if (!inside) continue
        const leaf = /^\s{6,}([A-Za-z0-9_.-]+)\s*:\s*(.+?)\s*$/u.exec(line)
        if (leaf !== null) config[leaf[1]] = parseScalar(leaf[2])
      }
      return { module: patch.module, patchId: id, config }
    }
  }
  return undefined
}

function parseScalar(raw) {
  const value = raw.replace(/\s+#.*$/u, '').trim()
  if (/^-?\d+$/u.test(value)) return Number(value)
  if (value === 'true') return true
  if (value === 'false') return false
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1)
  if (value.startsWith('!!js')) return { dynamic: true }
  return value
}

/** Compose the effective value: runtime row config plus profile patch updates. */
export function effectiveRowValue({ runtimeConfig, profilePatchText, patchId, field }) {
  let value = runtimeConfig?.[field] ?? null
  const lines = (profilePatchText ?? '').split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^\s*-\s*id\s*:\s*(.+?)\s*$/u.test(lines[index])) continue
    const id = lines[index].replace(/^\s*-\s*id\s*:\s*/u, '').replaceAll('"', '').replaceAll("'", '')
    if (id !== patchId) continue
    for (let down = index + 1; down < lines.length; down += 1) {
      if (/^\s*-\s*[A-Za-z_]/u.test(lines[down])) break
      const leaf = new RegExp(`^\\s*${field}\\s*:\\s*(.+?)\\s*$`, 'u').exec(lines[down])
      if (leaf !== null) value = parseScalar(leaf[1])
    }
  }
  return value
}
