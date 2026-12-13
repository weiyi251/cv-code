/**
 * What the harness actually puts in a system message: how many sections, their
 * names, and how big each part is. This decides whether re-sending the whole
 * prompt every turn is avoidable.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'

const dir = 'C:/Users/Legion/.dsh/sessions/--D-Workspace-cv-code--'
const files = readdirSync(dir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) => {
    const path = join(dir, entry.name)
    try {
      return readdirSync(path)
        .filter((name) => name.endsWith('.zstd'))
        .map((name) => join(path, name))
    } catch {
      return []
    }
  })
  .sort((left, right) => statSync(right).size - statSync(left).size)

function decode(file) {
  const buffer = readFileSync(file)
  const offsets = []
  for (let i = 0; i + 4 <= buffer.length; i += 1) {
    if (buffer[i] === 0x28 && buffer[i + 1] === 0xb5 && buffer[i + 2] === 0x2f && buffer[i + 3] === 0xfd) offsets.push(i)
  }
  const parts = []
  for (let index = 0; index < offsets.length; index += 1) {
    const start = offsets[index]
    const end = index + 1 < offsets.length ? offsets[index + 1] : buffer.length
    try {
      parts.push(zstdDecompressSync(buffer.subarray(start, end)).toString('utf8'))
    } catch {
      // frame boundary guess
    }
  }
  return parts.join('')
}

const text = decode(files[0])
const lines = text.split('\n').filter((line) => line.includes('"system/message"'))
console.log('system/message events:', lines.length)
if (lines.length === 0) process.exit(0)

const event = JSON.parse(lines[lines.length - 1])
const message = event.data.message
const source = message.source ?? {}
console.log('source.kind:', source.kind)
console.log('has sections:', Array.isArray(source.sections))
const sections = source.sections ?? []
console.log('sections:', sections.length)
for (const section of sections) {
  const block = message.content[section.contentIndex]
  const size = block?.type === 'text' ? block.text.length : 0
  console.log(`  ${section.state} order=${section.order} idx=${section.contentIndex} chars=${size} ${section.name}`)
}
const total = message.content.reduce((sum, block) => sum + (block.type === 'text' ? block.text.length : 0), 0)
console.log('total system chars:', total)
