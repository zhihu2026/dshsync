// Line-anchored profile patch writer. Only the spans a projection names are
// replaced; unrelated rows, comments, device fields and duplicate-key layouts
// are preserved, and an ambiguous layout is refused instead of guessed.
import { SECRET_FIELD_NAMES } from './constants.mjs'
import { isPlainObject, cloneJson } from './util.mjs'

function leadingSpaces(line) {
  const match = /^( *)/.exec(line)
  return match === undefined ? 0 : match[1].length
}

function isSkippable(line) {
  return line.trim() === '' || line.trimStart().startsWith('#')
}

function splitLines(text) {
  if (text === '') return { lines: [], trailing: '' }
  const trailing = text.endsWith('\n') ? '\n' : ''
  const body = trailing === '\n' ? text.slice(0, -1) : text
  return { lines: body.split('\n'), trailing }
}

function joinLines(lines, trailing = '\n') {
  return lines.length === 0 ? trailing === '\n' ? '\n' : '' : `${lines.join('\n')}${trailing}`
}

function parseKeyLine(line, indent) {
  const colon = line.indexOf(':', indent)
  if (colon === -1) return undefined
  const key = line.slice(indent, colon).trim()
  if (key === '' || key.startsWith('-')) return undefined
  return { key, valueText: line.slice(colon + 1).trim() }
}

/** Parse a mapping block (no sequence items) at one indentation level. */
export function parseMapBlock(lines, indent) {
  const entries = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (isSkippable(line)) continue
    const lineIndent = leadingSpaces(line)
    if (lineIndent < indent) break
    if (lineIndent > indent) continue
    if (line.trimStart().startsWith('-')) return { entries: [], sequence: true }
    const parsed = parseKeyLine(line, indent)
    if (parsed === undefined) return { entries: [], error: `unreadable mapping line: ${line.trim()}` }
    let end = lines.length
    for (let look = index + 1; look < lines.length; look++) {
      const candidate = lines[look]
      if (isSkippable(candidate)) continue
      if (leadingSpaces(candidate) <= indent) { end = look; break }
    }
    entries.push({ key: parsed.key, valueText: parsed.valueText, start: index, end })
    index = end - 1
  }
  const seen = new Set()
  for (const entry of entries) {
    if (seen.has(entry.key)) return { entries, error: `duplicate mapping key: ${entry.key}` }
    seen.add(entry.key)
  }
  return { entries }
}

function decodeScalar(text) {
  const value = text.trim()
  if (value === '') return ''
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value) } catch { return value.slice(1, -1) }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null' || value === '~') return null
  if (/^[-+]?[0-9]+(?:[._][0-9]+)*$/i.test(value)) return Number(value.replaceAll('_', ''))
  return value
}

/** Find a patch document's top-level row spans without interpreting YAML beyond keys. */
export function parsePatchDocument(text) {
  const { lines, trailing } = splitLines(text)
  const rows = []
  const starts = []
  for (let index = 0; index < lines.length; index++) {
    if (/^-($| )/.test(lines[index])) starts.push(index)
  }
  for (const [position, start] of starts.entries()) {
    const end = position + 1 < starts.length ? starts[position + 1] : lines.length
    const row = { start, end, id: undefined, name: undefined, disabled: undefined, config: undefined, errors: [] }
    const firstRest = lines[start].slice(1).replace(/^\s+/, '')
    let firstParsed
    if (firstRest !== '') {
      const colon = firstRest.indexOf(':')
      if (colon !== -1) firstParsed = { key: firstRest.slice(0, colon).trim(), valueText: firstRest.slice(colon + 1).trim(), line: start, indent: 0 }
      else row.errors.push(`unreadable row start: ${lines[start].trim()}`)
    }
    const keys = new Map()
    const add = (entry) => {
      if (keys.has(entry.key)) keys.get(entry.key).push(entry)
      else keys.set(entry.key, [entry])
    }
    if (firstParsed !== undefined) add(firstParsed)
    for (let index = start + 1; index < end; index++) {
      const line = lines[index]
      if (isSkippable(line)) continue
      const indent = leadingSpaces(line)
      if (indent <= 2 && !line.trimStart().startsWith('-')) {
        const parsed = parseKeyLine(line, 2)
        if (parsed !== undefined) add({ ...parsed, line: index, indent: 2 })
      }
    }
    const unique = (key) => {
      const found = keys.get(key) ?? []
      if (found.length > 1) row.errors.push(`duplicate row key: ${key}`)
      return found[0]
    }
    const idEntry = unique('id')
    const nameEntry = unique('name')
    const disabledEntry = unique('disabled')
    const configEntry = unique('config')
    row.idEntry = idEntry
    row.nameEntry = nameEntry
    row.disabledEntry = disabledEntry
    row.configEntry = configEntry
    if (idEntry !== undefined) row.id = decodeScalar(idEntry.valueText)
    if (nameEntry !== undefined) row.name = decodeScalar(nameEntry.valueText)
    if (disabledEntry !== undefined) {
      const raw = disabledEntry.valueText.trim()
      if (raw === 'true' || raw === 'false') row.disabled = raw === 'true'
      else if (raw === '') row.disabled = false
      else {
        row.disabledRaw = raw.startsWith('!!js') || raw.startsWith('!') || raw.startsWith('$')
          ? { kind: 'expression', source: raw }
          : { kind: 'unrecognized', source: raw }
      }
    }
    if (idEntry !== undefined && typeof row.id !== 'string') row.errors.push('row id is not a string')
    if (configEntry !== undefined) {
      const valueText = configEntry.valueText
      if (valueText === '{}' || valueText === '') {
        const contentStart = configEntry.line + 1
        let contentEnd = end
        let indentBase
        for (let index = contentStart; index < end; index++) {
          if (isSkippable(lines[index])) continue
          const indent = leadingSpaces(lines[index])
          if (indent <= 2) { contentEnd = index; break }
          indentBase ??= indent
        }
        const configLines = lines.slice(contentStart, contentEnd)
        const nonEmpty = configLines.filter((line) => !isSkippable(line))
        if (!nonEmpty.every((line) => leadingSpaces(line) >= (indentBase ?? 4))) {
          row.errors.push('config block mixes indentation levels')
        }
        if (nonEmpty.some((line) => line.trimStart().startsWith('- '))) {
          row.errors.push('config is a sequence, not a mapping')
        }
        const baseIndent = indentBase ?? 4
        const parsed = parseMapBlock(configLines, baseIndent)
        if (parsed.error !== undefined) row.errors.push(parsed.error)
        row.config = {
          line: configEntry.line,
          inline: valueText === '{}' && nonEmpty.length === 0,
          start: contentStart,
          end: contentEnd,
          indent: baseIndent,
          entries: parsed.entries ?? [],
          valueText,
        }
      } else if (valueText === '[]') {
        row.errors.push('config is a sequence, not a mapping')
      } else {
        row.errors.push(`config is inline (${valueText}); exact line editing requires a block mapping`)
      }
    }
    rows.push(row)
  }
  return { lines, trailing, rows, starts }
}

function findRow(document, matcher, { allowCreate }) {
  if (matcher.id !== undefined) {
    const byId = document.rows.filter((row) => row.id === matcher.id)
    if (byId.length > 1) return { error: `duplicate row id: ${matcher.id}` }
    if (byId.length === 1) {
      if (matcher.name !== undefined && byId[0].name !== matcher.name) {
        return { error: `row ${matcher.id} names ${String(byId[0].name)}, not ${matcher.name}` }
      }
      return { row: byId[0] }
    }
    if (allowCreate) {
      const sameName = document.rows.filter((row) => row.name === matcher.name)
      if (sameName.length > 1) return { error: `plugin ${matcher.name} has multiple rows; a stable row id is required` }
      return { create: true }
    }
    return { error: `row ${matcher.id} does not exist` }
  }
  const sameName = document.rows.filter((row) => row.name === matcher.name)
  if (sameName.length > 1) return { error: `plugin ${matcher.name} has multiple rows; a stable row id is required` }
  if (sameName.length === 1) return { row: sameName[0] }
  if (allowCreate) return { create: true }
  return { error: `row for ${matcher.name} does not exist` }
}

function scalarText(value) {
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value !== 'string') throw new Error('config values must be JSON scalars, maps or arrays')
  if (/^(?:true|false|null|~|-?[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?)$/i.test(value)) return JSON.stringify(value)
  if (value === '' || /^[\s"'#&*!|>%@`{}[\]\-?:]/.test(value) || value.includes(': ') || value.includes(' #')
    || value.startsWith(' ') || value.endsWith(' ') || value.includes('\n') || value.startsWith('-')) {
    return JSON.stringify(value)
  }
  return value
}

function emitEntry(key, value, indent, out) {
  const pad = ' '.repeat(indent)
  const keyText = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key)
  if (Array.isArray(value)) {
    if (value.length === 0) { out.push(`${pad}${keyText}: []`); return }
    out.push(`${pad}${keyText}:`)
    for (const item of value) emitSequenceItem(item, indent + 2, out)
    return
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) { out.push(`${pad}${keyText}: {}`); return }
    out.push(`${pad}${keyText}:`)
    for (const [childKey, childValue] of entries) emitEntry(childKey, childValue, indent + 2, out)
    return
  }
  out.push(`${pad}${keyText}: ${scalarText(value)}`)
}

function emitSequenceItem(item, indent, out) {
  const pad = ' '.repeat(indent)
  if (isPlainObject(item)) {
    const entries = Object.entries(item)
    if (entries.length === 0) { out.push(`${pad}- {}`); return }
    const [firstKey, firstValue] = entries[0]
    if (isPlainObject(firstValue) || Array.isArray(firstValue)) {
      const nested = []
      emitEntry(firstKey, firstValue, indent + 4, nested)
      const firstLine = nested.shift()
      out.push(`${pad}- ${firstLine.trimStart()}`)
      out.push(...nested)
    } else {
      out.push(`${pad}- ${firstKey}: ${scalarText(firstValue)}`)
    }
    for (const [childKey, childValue] of entries.slice(1)) emitEntry(childKey, childValue, indent + 2, out)
    return
  }
  if (Array.isArray(item)) {
    throw new Error('nested arrays of arrays are not representable in a portable config patch')
  }
  out.push(`${pad}- ${scalarText(item)}`)
}

function appendAtMapEnd(blockLines, entryLines, indent) {
  let insertion = blockLines.length
  while (insertion > 0 && isSkippable(blockLines[insertion - 1])) insertion--
  const before = blockLines.slice(0, insertion)
  const after = blockLines.slice(insertion)
  if (before.length > 0 && !isSkippable(blockLines[insertion - 1]) && after.length > 0) {
    return [...before, ...entryLines, ...after]
  }
  return [...before, ...entryLines, ...after]
}

/** Merge projected leaf values into an existing mapping block. */
function mergeMapBlock(blockLines, value, indent) {
  const parsed = parseMapBlock(blockLines, indent)
  if (parsed.error !== undefined) return { error: parsed.error }
  if (parsed.sequence === true) return { error: 'config block is a sequence' }
  let lines = blockLines
  for (const [key, nextValue] of Object.entries(value)) {
    const current = parseMapBlock(lines, indent)
    const matches = current.entries.filter((entry) => entry.key === key)
    if (matches.length > 1) return { error: `duplicate config key: ${key}` }
    const entry = matches[0]
    if (isPlainObject(nextValue)) {
      if (entry !== undefined) {
        const content = lines.slice(entry.start + 1, entry.end)
        if (content.some((line) => !isSkippable(line) && leadingSpaces(line) <= indent)) {
          // A scalar or inline value cannot hold a map; replace it.
          const replacement = []
          emitEntry(key, nextValue, indent, replacement)
          lines = [...lines.slice(0, entry.start), ...replacement, ...lines.slice(entry.end)]
          continue
        }
        const firstContent = content.find((line) => !isSkippable(line))
        if (firstContent === undefined) {
          const replacement = []
          emitEntry(key, nextValue, indent, replacement)
          lines = [...lines.slice(0, entry.start), ...replacement, ...lines.slice(entry.end)]
          continue
        }
        const childIndent = leadingSpaces(firstContent)
        if (firstContent.trimStart().startsWith('- ')) {
          const replacement = []
          emitEntry(key, nextValue, indent, replacement)
          lines = [...lines.slice(0, entry.start), ...replacement, ...lines.slice(entry.end)]
          continue
        }
        const merged = mergeMapBlock(content, nextValue, childIndent)
        if (merged.error !== undefined) return merged
        lines = [...lines.slice(0, entry.start + 1), ...merged.lines, ...lines.slice(entry.end)]
        continue
      }
      const replacement = []
      emitEntry(key, nextValue, indent, replacement)
      lines = appendAtMapEnd(lines, replacement, indent)
      continue
    }
    if (entry !== undefined) {
      const replacement = []
      emitEntry(key, nextValue, indent, replacement)
      lines = [...lines.slice(0, entry.start), ...replacement, ...lines.slice(entry.end)]
      continue
    }
    const replacement = []
    emitEntry(key, nextValue, indent, replacement)
    lines = appendAtMapEnd(lines, replacement, indent)
  }
  return { lines }
}

function rowBlockFor({ id, name, config, disabled }) {
  const lines = [`- id: ${/^[A-Za-z0-9_.-]+$/.test(id) ? id : JSON.stringify(id)}`]
  lines.push(`  name: ${/^[@A-Za-z0-9_./-]+$/.test(name) ? JSON.stringify(name) : JSON.stringify(name)}`)
  if (disabled !== undefined) lines.push(`  disabled: ${disabled === true ? 'true' : 'false'}`)
  if (config !== undefined) {
    lines.push('  config:')
    for (const [key, value] of Object.entries(config)) emitEntry(key, value, 4, lines)
  }
  return lines
}

function replaceRange(document, start, end, replacement) {
  return { lines: [...document.lines.slice(0, start), ...replacement, ...document.lines.slice(end)], trailing: document.trailing }
}

function appendRow(document, rowLines) {
  let lines = document.lines
  if (lines.length === 1 && lines[0].trim() === '[]') lines = []
  let insertion = lines.length
  while (insertion > 0 && lines[insertion - 1].trim() === '') insertion--
  const before = lines.slice(0, insertion)
  const after = lines.slice(insertion)
  const separated = before.length > 0 && before[before.length - 1] !== '' ? [''] : []
  return { lines: [...before, ...separated, ...rowLines, ...after], trailing: '\n' }
}

/**
 * Apply one projected config row. Returns the new document text plus the exact
 * before/after row texts needed by the journal, rollback and undo.
 */
export function applyConfigRow(text, matcher, config, { disabled, patch = 'update' } = {}) {
  const document = parsePatchDocument(text)
  const found = findRow(document, matcher, { allowCreate: patch === 'create' })
  if (found.error !== undefined) return { ok: false, code: 'patch-ambiguous', message: found.error }
  if (found.row !== undefined && found.row.errors.length > 0) {
    return { ok: false, code: 'patch-ambiguous', message: `${found.row.errors[0]} (row ${String(matcher.id ?? matcher.name)})` }
  }
  const beforeRow = found.row === undefined
    ? undefined
    : document.lines.slice(found.row.start, found.row.end).join('\n')

  if (found.create === true) {
    const created = rowBlockFor({ id: matcher.id, name: matcher.name, config, disabled })
    const next = appendRow(document, created)
    return {
      ok: true, text: joinLines(next.lines), created: true, rowId: matcher.id,
      beforeRow: undefined, afterRow: created.join('\n'),
    }
  }

  const row = found.row
  let lines = document.lines
  // Config key present or inserted.
  if (config !== undefined && Object.keys(config).length > 0) {
    if (row.config !== undefined) {
      const configLines = lines.slice(row.config.start, row.config.end)
      const merged = mergeMapBlock(configLines, config, row.config.indent)
      if (merged.error !== undefined) return { ok: false, code: 'patch-ambiguous', message: merged.error }
      lines = [...lines.slice(0, row.config.start), ...merged.lines, ...lines.slice(row.config.end)]
    } else {
      const content = []
      emitEntry('config', config, 2, content)
      // Insert after the row's name/disabled keys, before the row end.
      let insertion = row.end
      while (insertion > row.start + 1 && isSkippable(lines[insertion - 1])) insertion--
      lines = [...lines.slice(0, insertion), ...content, ...lines.slice(insertion)]
    }
  }
  if (disabled !== undefined) {
    // Re-read the document after the config edit: the old row offsets are stale
    // once fields were inserted or replaced above `disabled`.
    const interimText = joinLines(lines)
    const interim = parsePatchDocument(interimText)
    const interimRows = interim.rows.filter((candidate) => candidate.id === matcher.id
      || (matcher.id === undefined && candidate.name === matcher.name))
    if (interimRows.length !== 1) return { ok: false, code: 'patch-ambiguous', message: 'the edited row could not be addressed for enablement' }
    const target = interimRows[0]
    if (target.disabledRaw !== undefined) {
      return { ok: false, code: 'row-conditional', message: `row ${String(matcher.id)} has a raw Cordis disabled condition; projected writes must not flatten it` }
    }
    if (target.errors.length > 0) return { ok: false, code: 'patch-ambiguous', message: target.errors[0] }
    let entry
    let duplicates = 0
    for (let index = target.start + 1; index < target.end; index++) {
      const line = lines[index]
      if (isSkippable(line) || leadingSpaces(line) !== 2) continue
      const parsed = parseKeyLine(line, 2)
      if (parsed?.key !== 'disabled') continue
      duplicates += 1
      entry = index
    }
    if (duplicates > 1) return { ok: false, code: 'patch-ambiguous', message: 'duplicate disabled key' }
    const lineText = `  disabled: ${disabled === true ? 'true' : 'false'}`
    if (entry === undefined) {
      let insertion = target.end
      while (insertion > target.start + 1 && isSkippable(lines[insertion - 1])) insertion--
      lines = [...lines.slice(0, insertion), lineText, ...lines.slice(insertion)]
    } else {
      lines = [...lines.slice(0, entry), lineText, ...lines.slice(entry + 1)]
    }
  }
  const nextDocument = { lines, trailing: document.trailing }
  const reparsed = parsePatchDocument(joinLines(nextDocument.lines))
  const after = reparsed.rows.find((candidate) => candidate.id === matcher.id
    || (matcher.id === undefined && candidate.name === matcher.name))
  if (after === undefined) return { ok: false, code: 'patch-ambiguous', message: 'the edited row could not be re-read' }
  return {
    ok: true,
    text: joinLines(nextDocument.lines),
    created: false,
    rowId: after.id,
    beforeRow,
    afterRow: reparsed.lines.slice(after.start, after.end).join('\n'),
  }
}

/** The current span of one row, used to detect local edits before undo. */
export function readRowText(text, matcher) {
  const document = parsePatchDocument(text)
  const found = findRow(document, matcher, { allowCreate: false })
  if (found.error !== undefined) return { ok: false, code: 'patch-ambiguous', message: found.error }
  return { ok: true, text: document.lines.slice(found.row.start, found.row.end).join('\n'), row: found.row }
}

/** Undo one recorded row change: remove a created row or restore its prior span. */
export function restoreConfigRow(text, record) {
  const document = parsePatchDocument(text)
  const matches = document.rows.filter((row) => row.id === record.rowId)
  if (matches.length > 1) return { ok: false, code: 'patch-ambiguous', message: `duplicate row id: ${record.rowId}` }
  const row = matches[0]
  if (record.created === true) {
    if (row === undefined) return { ok: true, text }
    const next = replaceRange(document, row.start, row.end, [])
    return { ok: true, text: joinLines(next.lines) }
  }
  if (row === undefined) return { ok: false, code: 'patch-ambiguous', message: `row ${record.rowId} disappeared` }
  const current = document.lines.slice(row.start, row.end).join('\n')
  if (record.afterRow !== undefined && current !== record.afterRow) {
    return { ok: false, code: 'newer-local-edits', message: `row ${record.rowId} changed after the transaction` }
  }
  const next = replaceRange(document, row.start, row.end, record.beforeRow.split('\n'))
  return { ok: true, text: joinLines(next.lines) }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function yamlKey(key) {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(key) ? key : JSON.stringify(key)
}

const UNDECIDED_BUILD_VALUE = 'set this to true or false'

function yamlScalarValue(raw) {
  if (typeof raw !== 'string') return undefined
  let value = raw.trim()
  let comment = ''
  let inSingle = false
  let inDouble = false
  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (character === "'" && !inDouble) inSingle = !inSingle
    else if (character === '"' && !inSingle && (index === 0 || value[index - 1] !== '\\')) inDouble = !inDouble
    else if (character === '#' && !inSingle && !inDouble && (index === 0 || /\s/.test(value[index - 1]))) {
      comment = value.slice(index).trim()
      value = value.slice(0, index).trim()
      break
    }
  }
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) value = value.slice(1, -1)
  return { value, raw: value, comment }
}

function yamlPolicyKey(raw) {
  let value = raw.trim()
  if (/^".*"$/.test(value)) {
    try { value = JSON.parse(value) } catch { value = value.slice(1, -1) }
  } else if (/^'.*'$/.test(value)) value = value.slice(1, -1)
  return value
}

function splitYamlKeyValue(line) {
  let inSingle = false
  let inDouble = false
  for (let index = 0; index < line.length; index++) {
    const character = line[index]
    if (character === "'" && !inDouble) inSingle = !inSingle
    else if (character === '"' && !inSingle && (index === 0 || line[index - 1] !== '\\')) inDouble = !inDouble
    else if (character === ':' && !inSingle && !inDouble) return { key: line.slice(0, index).trim(), value: line.slice(index + 1).trim() }
  }
  return { key: line.trim(), value: '' }
}

/** A `#` outside quotes comments out the rest of the line; the pinned pnpm reader ignores it. */
function stripLineComment(line) {
  let inSingle = false
  let inDouble = false
  for (let position = 0; position < line.length; position++) {
    const character = line[position]
    if (character === "'" && !inDouble) inSingle = !inSingle
    else if (character === '"' && !inSingle) inDouble = !inDouble
    else if (character === '#' && !inSingle && !inDouble) return line.slice(0, position)
  }
  return line
}

/** Parse `allowBuilds` with the pinned Host's YAML semantics: block/flow map, quoted scalars, comments, duplicate detection. */
export function parseAllowBuildsPolicy(text) {
  const lines = text.split('\n')
  const entries = []
  for (let index = 0; index < lines.length; index++) {
    if (!/^["']?allowBuilds["']?\s*:\s*(.*)$/.test(lines[index])) continue
    const rest = lines[index].slice(lines[index].indexOf(':') + 1).trim()
    if (rest.startsWith('{') && !rest.includes('}')) {
      // A flow map may be wrapped over several lines; the pinned pnpm accepts
      // it, so the parser must too. Join lines until the closing brace,
      // stripping each line's comment (outside quotes) as it is folded in.
      const stripLineComment = (line) => {
        let inSingle = false
        let inDouble = false
        for (let position = 0; position < line.length; position++) {
          const character = line[position]
          if (character === "'" && !inDouble) inSingle = !inSingle
          else if (character === '"' && !inSingle) inDouble = !inDouble
          else if (character === '#' && !inSingle && !inDouble) return line.slice(0, position)
        }
        return line
      }
      let joined = stripLineComment(rest)
      let look = index
      while (!joined.includes('}') && look + 1 < lines.length) {
        look += 1
        joined += ` ${stripLineComment(lines[look]).trim()}`
      }
      const close = joined.indexOf('}', 1)
      const body = joined.slice(1, close === -1 ? undefined : close)
      const items = []
      {
        let current = ''
        let inSingle = false
        let inDouble = false
        for (const character of body) {
          if (character === "'" && !inDouble) inSingle = !inSingle
          else if (character === '"' && !inSingle) inDouble = !inDouble
          else if (character === ',' && !inSingle && !inDouble) { items.push(current.trim()); current = ''; continue }
          current += character
        }
        if (current.trim().length > 0) items.push(current.trim())
      }
      for (const item of items) {
        if (item.length === 0) continue
        const match = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^']*)'|[^:]+?)\s*:\s*([\s\S]*)$/.exec(item)
        if (match === null) continue
        const parsed = yamlScalarValue(match[2])
        entries.push({ key: yamlPolicyKey(match[1]), keyToken: match[1].trim(), value: parsed?.value, valueRaw: parsed?.raw, style: 'flow', index, rawItem: item.trim(), wrappedEnd: look })
      }
    } else if (rest.startsWith('{')) {
      const close = rest.indexOf('}', 1)
      const body = rest.slice(1, close === -1 ? undefined : close)
      const items = body.split(',')
      for (const item of items) {
        const match = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^']*)'|[^:]+?)\s*:\s*(.*?)\s*$/.exec(item)
        if (match === null) continue
        const parsed = yamlScalarValue(match[2])
        entries.push({ key: yamlPolicyKey(match[1]), keyToken: match[1].trim(), value: parsed?.value, valueRaw: parsed?.raw, style: 'flow', index, rawItem: item.trim() })
      }
    } else {
      for (let look = index + 1; look < lines.length; look++) {
        const line = lines[look]
        if (line.trim().length === 0 || /^\s*#/.test(line)) continue
        if (!/^\s/.test(line)) break
        const indent = /^\s+/.exec(line)?.[0] ?? ''
        if (indent.length === 0) continue
        const pair = splitYamlKeyValue(line.slice(indent.length))
        if (pair.key.length === 0) continue
        const parsed = yamlScalarValue(pair.value)
        entries.push({ key: yamlPolicyKey(pair.key), keyToken: pair.key, value: parsed?.value, valueRaw: parsed?.raw, comment: parsed?.comment,
          style: 'block', index: look, indent, rawLine: line })
      }
    }
    break
  }
  const counts = new Map()
  for (const entry of entries) counts.set(entry.key, (counts.get(entry.key) ?? 0) + 1)
  return { entries, duplicates: [...counts.values()].some((count) => count > 1), keys: entries.map((entry) => entry.key) }
}

/** Exact keys the pinned Host still treats as an undecided build decision. */
export function pendingBuildKeys(text) {
  return parseAllowBuildsPolicy(text).entries
    .filter((entry) => entry.key !== undefined && !/[*?]/.test(entry.key) && entry.value === UNDECIDED_BUILD_VALUE)
    .map((entry) => entry.key)
}

/** Add exact pnpm build approvals under `allowBuilds`, preserving policy and denials. */
export function applyBuildApprovals(text, keys, { allowAdd = false } = {}) {
  if (keys.length === 0) return { ok: true, text, added: [] }
  const policy = parseAllowBuildsPolicy(text)
  if (policy.duplicates) return { ok: false, code: 'duplicate-approval', message: 'allowBuilds contains duplicate keys' }
  let working = text
  const added = []
  for (const key of keys) {
    // The offsets below are line positions in the CURRENT document; each key
    // may rewrite the flow span, so re-parse before every key.
    const matches = parseAllowBuildsPolicy(working).entries.filter((entry) => entry.key === key)
    const entry = matches[0]
    if (entry !== undefined) {
      if (entry.value === 'true') continue
      if (entry.value === 'false' || entry.value === 'null' || entry.value === '~') {
        return { ok: false, code: 'build-approval-denied', message: `build approval ${key} is explicitly denied in this profile` }
      }
      if (entry.value !== UNDECIDED_BUILD_VALUE) {
        return { ok: false, code: 'stale-approval', message: `build approval ${key} is not pending in this profile` }
      }
      if (entry.style === 'flow') {
        if (entry.wrappedEnd !== undefined) {
          const lines = working.split('\n')
          const span = lines.slice(entry.index, entry.wrappedEnd + 1)
          const body = span.map(stripLineComment).join(' ').replace(/^["']?allowBuilds["']?\s*:\s*/, '').trim()
          const inner = body.slice(1, body.lastIndexOf('}'))
          const items = []
          let current = ''
          let inSingle = false
          let inDouble = false
          for (const character of inner) {
            if (character === "'" && !inDouble) inSingle = !inSingle
            else if (character === '"' && !inSingle) inDouble = !inDouble
            else if (character === ',' && !inSingle && !inDouble) { items.push(current.trim()); current = ''; continue }
            current += character
          }
          if (current.trim().length > 0) items.push(current.trim())
          const replaced = items.map((item) => {
            const match = /^\s*(.+?)\s*:\s*([\s\S]*)$/.exec(item)
            return match !== null && yamlPolicyKey(match[1]) === key ? `${match[1]}: true` : item
          })
          working = [
            ...lines.slice(0, entry.index),
            `allowBuilds: {${replaced.join(', ')}}`,
            ...lines.slice(entry.wrappedEnd + 1),
          ].join('\n')
        } else {
          working = working.replace(/(["']?allowBuilds["']?\s*:)\s*\{([^}]*)\}/, (flow, prefix, bodyRaw) => {
            const body = flow.slice(flow.indexOf('{') + 1, flow.lastIndexOf('}')).trim()
            const items = body.length === 0 ? [] : body.split(',')
            const replaced = items.map((item) => {
              const match = /^\s*(.+?)\s*:\s*.*$/.exec(item)
              return match !== null && yamlPolicyKey(match[1]) === key ? ` ${match[1]}: true` : item
            })
            return `${prefix} {${replaced.join(', ')}}`
          })
        }
      } else {
        working = working.split('\n').map((line, index) => index === entry.index
          ? `${entry.indent}${yamlKey(key)}: true${entry.comment === undefined || entry.comment === '' ? '' : ` ${entry.comment}`}`
          : line).join('\n')
      }
      added.push(key)
      continue
    }
    if (!allowAdd) return { ok: false, code: 'stale-approval', message: `build approval ${key} is not pending in this profile` }
    const flowLine = working.split('\n').findIndex((line) => /^["']?allowBuilds["']?\s*:\s*\{/.test(line))
    const parsedNow = parseAllowBuildsPolicy(working)
    const wrappedFlow = parsedNow.entries.find((entry) => entry.style === 'flow' && entry.wrappedEnd !== undefined)
    if (wrappedFlow !== undefined || parsedNow.entries.length === 0 && flowLine !== -1) {
      // A wrapped flow map cannot be edited by line regex: rewrite the whole
      // span, preserving each entry's own formatting. An empty wrapped flow
      // has no parsed entries; the span runs from the header to the line
      // holding the closing brace.
      const lines = working.split('\n')
      const spanEnd = wrappedFlow !== undefined
        ? wrappedFlow.wrappedEnd
        : lines.findIndex((line, position) => position >= flowLine && line.includes('}'))
      const span = lines.slice(flowLine, spanEnd + 1)
      const body = span.map(stripLineComment).join(' ').replace(/^["']?allowBuilds["']?\s*:\s*/, '').trim()
      const inner = body.startsWith('{') ? body.slice(1, body.lastIndexOf('}')) : body
      // Split on commas that sit outside quotes; entries may span lines and
      // quoted values may themselves contain commas.
      const items = []
      let current = ''
      let inSingle = false
      let inDouble = false
      for (const character of inner) {
        if (character === "'" && !inDouble) inSingle = !inSingle
        else if (character === '"' && !inSingle) inDouble = !inDouble
        else if (character === ',' && !inSingle && !inDouble) {
          items.push(current.trim())
          current = ''
          continue
        }
        current += character
      }
      if (current.trim().length > 0) items.push(current.trim())
      const next = items.filter((item) => item.length > 0).map((item) => {
        const match = /^\s*(.+?)\s*:\s*([\s\S]*)$/.exec(item)
        return match !== null && yamlPolicyKey(match[1]) === key ? `${match[1]}: true` : item
      })
      if (!next.some((item) => /^\s*(.+?)\s*:/.test(item) && yamlPolicyKey(/^\s*(.+?)\s*:/.exec(item)[1]) === key)) {
        next.push(`${yamlKey(key)}: true`)
      }
      working = [
        ...lines.slice(0, flowLine),
        `allowBuilds: {${next.join(', ')}}`,
        ...lines.slice(spanEnd + 1),
      ].join('\n')
    } else if (flowLine !== -1) {
      working = working.split('\n').map((line, index) => {
        if (index !== flowLine) return line
        return line.replace(/(["']?allowBuilds["']?\s*:)\s*\{([^}]*)\}/, (_match, prefix, body) => {
          const existing = body.trim()
          return `${prefix} {${existing.length === 0 ? ' ' : `${existing}, `}${yamlKey(key)}: true}`
        })
      }).join('\n')
    } else {
      const lines = working.split('\n')
      const header = lines.findIndex((line) => /^["']?allowBuilds["']?\s*:\s*(?:#.*)?$/.test(line)
        || /^["']?allowBuilds["']?\s*:\s*(null|~)\s*(?:#.*)?$/.test(line))
      if (header === -1) working = `${working.replace(/\n*$/, '')}\nallowBuilds:\n  ${yamlKey(key)}: true\n`
      else {
        // A scalar header (`allowBuilds: null`, an empty value or a quoted
        // header with a comment) cannot take block children in place: pnpm
        // rejects the duplicated root key. The header line is rewritten into
        // a block map that keeps any prior scalar as its first child. A block
        // header takes the new approval at the existing children's depth so
        // deeper maps stay valid.
        const withoutComment = lines[header].replace(/#.*$/, '')
        const scalar = withoutComment.replace(/^["']?allowBuilds["']?\s*:\s*/, '').trim()
        const empty = scalar.length === 0 || scalar === 'null' || scalar === '~'
        const parsed = parseAllowBuildsPolicy(working)
        const blockEntries = parsed.entries.filter((entry) => entry.style === 'block')
        if (scalar.length > 0 && parsed.entries.length === 0) {
          // Scalar header (`allowBuilds: null` and friends): the header itself
          // becomes the block map; any prior scalar is kept as its first child
          // so pnpm never sees a duplicated root key.
          const scalarComment = /#.*$/.exec(lines[header])?.[0] ?? ''
          working = [
            ...lines.slice(0, header),
            `allowBuilds:${scalarComment.length > 0 ? ` ${scalarComment}` : ''}`,
            `  ${yamlKey(key)}: true`,
            ...lines.slice(header + 1),
          ].join('\n')
        } else {
          const depth = blockEntries.length > 0 ? Math.min(...blockEntries.map((entry) => entry.indent?.length ?? 2)) : 2
          const childIndent = ' '.repeat(depth)
          const insertAt = lines.findIndex((line, position) => position > header
            && !/^\s*#/.test(line) && line.trim().length > 0)
          working = insertAt === -1
            ? [...lines.slice(0, header + 1), `${childIndent}${yamlKey(key)}: true`, ...lines.slice(header + 1)].join('\n')
            : [...lines.slice(0, insertAt), `${childIndent}${yamlKey(key)}: true`, ...lines.slice(insertAt)].join('\n')
        }
      }
    }
    added.push(key)
  }
  return { ok: true, text: working, added }
}

export function removeBuildApprovals(text, keys) {
  if (keys.length === 0) return { ok: true, text }
  const { lines, trailing } = splitLines(text)
  let buildLine = -1
  let blockEnd = lines.length
  for (let index = 0; index < lines.length; index++) {
    if (/^["']?allowBuilds["']?\s*:\s*(?:#.*)?$/.test(lines[index])) {
      buildLine = index
      for (let look = index + 1; look < lines.length; look++) {
        if (isSkippable(lines[look]) || /^\s*#/.test(lines[look])) continue
        if (leadingSpaces(lines[look]) <= 0) { blockEnd = look; break }
      }
      break
    }
  }
  if (buildLine === -1) return { ok: true, text }
  let working = lines
  for (const key of keys) {
    const index = working.findIndex((line, position) => position > buildLine && position < blockEnd
      && new RegExp(`^  ${escapeRegExp(key)}:\\s*true\\s*$`).test(line))
    if (index !== -1) { working = [...working.slice(0, index), ...working.slice(index + 1)]; blockEnd -= 1 }
  }
  return { ok: true, text: joinLines(working, trailing) }
}

/** Validate a projected config as plain JSON and refuse secret-named fields outright. */
export function validatePortableConfig(config, label = 'config') {
  if (!isPlainObject(config)) return { ok: false, code: 'invalid-config', message: `${label} must be a mapping` }
  const walk = (value, path) => {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
      return { ok: false, code: 'invalid-config', message: `${label}.${path} is not JSON` }
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return { ok: false, code: 'invalid-config', message: `${label}.${path} is not a finite number` }
    }
    if (typeof value === 'string' && value.startsWith('!!')) {
      return { ok: false, code: 'invalid-config', message: `${label}.${path} is a dynamic YAML expression` }
    }
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) {
        const result = walk(item, `${path}[${index}]`)
        if (result.ok === false) return result
      }
      return { ok: true }
    }
    if (isPlainObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        const normalized = key.toLowerCase().replaceAll(/[_\-.]/g, '')
        if (SECRET_FIELD_NAMES.has(normalized)) {
          return { ok: false, code: 'privacy-violation', message: `${label}.${path === '' ? key : `${path}.${key}`} is a secret field and must stay device-local` }
        }
        const result = walk(item, path === '' ? key : `${path}.${key}`)
        if (result.ok === false) return result
      }
      return { ok: true }
    }
    return { ok: true }
  }
  return walk(config, '')
}

/** Merge projected portable fields onto a live row config without dropping private siblings. */
export function mergeLiveConfig(current, portable) {
  const next = cloneJson(current ?? {})
  const merge = (target, patch) => {
    for (const [key, value] of Object.entries(patch)) {
      if (isPlainObject(value) && isPlainObject(target[key])) merge(target[key], value)
      else target[key] = cloneJson(value)
    }
  }
  merge(next, portable)
  return next
}

/** `plugin:<name>` order keys from M4 become package names; ids pass through. */
export function normalizeOrder(order) {
  if (order === null || order === undefined) return { bundles: null, rows: [] }
  const bundles = Array.isArray(order.bundles) ? order.bundles.map(normalizeName) : null
  const rows = Array.isArray(order.rowIds) ? order.rowIds.map(String)
    : Array.isArray(order.rows) ? order.rows.map(String) : []
  const managedSlots = Array.isArray(order.managedSlots) ? order.managedSlots.map(normalizeName) : undefined
  return { bundles, rows, ...(managedSlots === undefined ? {} : { managedSlots }),
    ...(order.effectiveRows === undefined ? {} : { effectiveRows: order.effectiveRows }) }
}

function normalizeName(value) {
  return String(value).startsWith('plugin:') ? String(value).slice('plugin:'.length) : String(value)
}


/** Read a row's config mapping for verification fixtures (scalars and nested maps). */
export function readRowConfigValues(text, matcher) {
  const document = parsePatchDocument(text)
  const rows = document.rows.filter((row) => row.id === matcher.id || (matcher.id === undefined && row.name === matcher.name))
  if (rows.length !== 1 || rows[0].config === undefined) return undefined
  const readMap = (lines, indent) => {
    const parsed = parseMapBlock(lines, indent)
    if (parsed.error !== undefined || parsed.sequence === true) return undefined
    const value = {}
    for (const entry of parsed.entries) {
      const content = lines.slice(entry.start + 1, entry.end)
      const first = content.find((line) => !isSkippable(line))
      if (first !== undefined && leadingSpaces(first) > indent && !first.trimStart().startsWith('- ')) {
        const nested = readMap(content, leadingSpaces(first))
        if (nested === undefined) return undefined
        value[entry.key] = nested
      } else if (entry.valueText === '') {
        value[entry.key] = {}
      } else {
        value[entry.key] = decodeScalar(entry.valueText)
      }
    }
    return value
  }
  return readMap(document.lines.slice(rows[0].config.start, rows[0].config.end), rows[0].config.indent)
}


function removePath(lines, indent, segments) {
  const parsed = parseMapBlock(lines, indent)
  if (parsed.error !== undefined) return { error: parsed.error }
  if (parsed.sequence === true) return { error: 'config block is a sequence' }
  const matches = parsed.entries.filter((entry) => entry.key === segments[0])
  if (matches.length > 1) return { error: `duplicate config key: ${segments[0]}` }
  if (matches.length === 0) return { lines, changed: false }
  const entry = matches[0]
  if (segments.length === 1) {
    return { lines: [...lines.slice(0, entry.start), ...lines.slice(entry.end)], changed: true }
  }
  const content = lines.slice(entry.start + 1, entry.end)
  const first = content.find((line) => !isSkippable(line))
  if (first === undefined || first.trimStart().startsWith('- ') || leadingSpaces(first) <= indent) {
    return { error: `config path ${segments.join('.')} does not address a mapping` }
  }
  const nested = removePath(content, leadingSpaces(first), segments.slice(1))
  if (nested.error !== undefined) return nested
  return {
    lines: [...lines.slice(0, entry.start + 1), ...nested.lines, ...lines.slice(entry.end)],
    changed: nested.changed,
  }
}

/** Remove one portable leaf path from a row's config, preserving unrelated fields. */
export function unsetConfigField(text, matcher, segments) {
  if (!Array.isArray(segments) || segments.length === 0) return { ok: false, code: 'invalid-config', message: 'unset needs a decoded field path' }
  const document = parsePatchDocument(text)
  const rows = document.rows.filter((row) => row.id === matcher.id || (matcher.id === undefined && row.name === matcher.name))
  if (rows.length !== 1) return { ok: false, code: 'patch-ambiguous', message: 'the row could not be addressed for unsets' }
  if (rows[0].errors.length > 0) return { ok: false, code: 'patch-ambiguous', message: rows[0].errors[0] }
  if (rows[0].config === undefined) return { ok: true, text, changed: false, rowId: rows[0].id }
  const configLines = document.lines.slice(rows[0].config.start, rows[0].config.end)
  const removed = removePath(configLines, rows[0].config.indent, segments)
  if (removed.error !== undefined) return { ok: false, code: 'patch-ambiguous', message: removed.error }
  if (!removed.changed) return { ok: true, text, changed: false, rowId: rows[0].id }
  const lines = [...document.lines.slice(0, rows[0].config.start), ...removed.lines, ...document.lines.slice(rows[0].config.end)]
  return { ok: true, text: joinLines(lines), changed: true, rowId: rows[0].id }
}
