/**
 * Minimal asar reader: list members and extract the ones that might hold the
 * ACP client (T3 Code's agent integration), so its image handling can be read
 * as source instead of guessed at.
 *
 *   node test/read-asar.mjs list   <asar>
 *   node test/read-asar.mjs extract <asar> <outDir> <regex>
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

function parseAsar(file) {
  const buffer = readFileSync(file)
  // The header is a JSON document preceded by pickle lengths; the exact prefix
  // differs between asar writers, so find the object and match its braces.
  const start = buffer.indexOf('{"files"')
  if (start < 0) throw new Error('not an asar: no {"files"} header')
  let depth = 0
  let inString = false
  let escaped = false
  let end = -1
  for (let i = start; i < buffer.length; i += 1) {
    const char = buffer[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === 0x5c) escaped = true
      else if (char === 0x22) inString = false
      continue
    }
    if (char === 0x22) inString = true
    else if (char === 0x7b) depth += 1
    else if (char === 0x7d) {
      depth -= 1
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  if (end < 0) throw new Error('not an asar: unbalanced header')
  const header = JSON.parse(buffer.subarray(start, end).toString('utf8'))
  // Members' offsets are relative to the end of the padded header.
  const dataBase = (end + 3) & ~3
  const entries = []
  const walk = (node, prefix) => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const path = prefix === '' ? name : `${prefix}/${name}`
      if (child.files !== undefined) walk(child, path)
      else if (typeof child.offset === 'string' || typeof child.offset === 'number') {
        entries.push({
          path,
          size: child.size ?? 0,
          start: dataBase + Number(child.offset),
          unpacked: child.unpacked === true,
        })
      }
    }
  }
  walk(header, '')
  return { buffer, entries }
}

const [, , command, asarPath, outDir, pattern] = process.argv
if (command === undefined || asarPath === undefined) {
  console.error('usage: list <asar> | extract <asar> <outDir> <regex>')
  process.exit(1)
}

const { buffer, entries } = parseAsar(asarPath)
console.log(`members: ${entries.length}`)

if (command === 'list') {
  const re = new RegExp(pattern ?? '.', 'i')
  for (const entry of entries) {
    if (!re.test(entry.path)) continue
    console.log(`${String(entry.size).padStart(9)}  ${entry.path}`)
  }
}

if (command === 'extract') {
  const re = new RegExp(pattern, 'i')
  let written = 0
  for (const entry of entries) {
    if (!re.test(entry.path)) continue
    if (entry.unpacked || entry.size > 8_000_000) continue
    const target = join(outDir, entry.path.replace(/[:*?"<>|]/g, '_'))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, buffer.subarray(entry.start, entry.start + entry.size))
    written += 1
  }
  console.log(`extracted ${written} file(s) to ${outDir}`)
}

if (command === 'grep') {
  // <pattern> is the regex for member paths, <needle> the literal to look for.
  const needle = process.argv[6]
  if (needle === undefined) {
    console.error('usage: grep <asar> <outDir> <pathRegex> <literal>')
    process.exit(1)
  }
  const re = new RegExp(pattern, 'i')
  for (const entry of entries) {
    if (!re.test(entry.path) || entry.unpacked || entry.size > 8_000_000) continue
    const text = buffer.subarray(entry.start, entry.start + entry.size).toString('utf8')
    const at = text.indexOf(needle)
    if (at < 0) continue
    console.log(`\n=== ${entry.path}`)
    console.log(text.slice(Math.max(0, at - 300), at + 400).replace(/\s+/g, ' '))
  }
}
