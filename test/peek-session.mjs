/**
 * What did the harness actually store for the newest user message? If its image
 * blocks carry `offloaded: true`, the harness replaced them before any adapter
 * ran; if they are plain image blocks, the bridge is what turned them to text.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'

const dir = 'C:/Users/Legion/.dsh/sessions/--D-Workspace-cv-code--'
const sessions = readdirSync(dir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(dir, entry.name))
  .flatMap((path) => {
    try {
      return readdirSync(path)
        .filter((name) => name.endsWith('.zstd'))
        .map((name) => ({ path: join(path, name), at: Number(name) || 0, dir: path }))
    } catch {
      return []
    }
  })

console.log('session files:', sessions.length)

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
      // guessed frame boundary
    }
  }
  return parts.join('')
}

// Newest first, stop at the first session containing an image-bearing user turn.
const ordered = sessions.sort((a, b) => readFileSync(b.path).length - readFileSync(a.path).length)
for (const entry of ordered.slice(0, 12)) {
  let text
  try {
    text = decode(entry.path)
  } catch {
    continue
  }
  const lines = text.split('\n').filter((line) => line.includes('"type":"image"'))
  if (lines.length === 0) continue
  console.log(`\n### ${entry.dir}`)
  const last = lines[lines.length - 1]
  const at = last.indexOf('"image"')
  console.log(last.slice(Math.max(0, at - 420), at + 420))
  break
}
