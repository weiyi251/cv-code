/**
 * The bridge never sees image bytes directly: the harness stores an image once
 * and messages carry a reference. This checks both doors into those bytes —
 * `readImageRequest` (the adapter-facing door, which also resizes) and
 * `imageHostPath` (the fallback) — against the documented interface.
 *
 *   node test/attachments.mjs
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acpRequestParts, resolveFilePayloads, resolveImagePayloads } from '../lib/adapter.js'

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}

const ref = {
  attachmentId: 'sha256:abc',
  mediaType: 'image/png',
  bytes: 4,
  width: 8,
  height: 8,
  name: 'shot.png',
}

const bytes = Uint8Array.from([1, 2, 3, 4])

// [1] A store that can produce a request-sized copy.
const requestStore = {
  imageLimits: { maxImageBytes: 1_000_000, maxImageDimensions: 2048 },
  async readImageRequest() {
    return { attachment: ref, data: bytes, mediaType: 'image/png', width: 8, height: 8 }
  },
}
const fromRequest = await resolveImagePayloads(
  { get: (name) => (name === 'attachments' ? requestStore : undefined) },
  [{ type: 'image', attachment: ref }],
)
check('readImageRequest yields one payload', fromRequest.length === 1)
check('payload is base64 of the very bytes', fromRequest[0]?.data === Buffer.from(bytes).toString('base64'))
check('payload keeps the media type', fromRequest[0]?.mediaType === 'image/png')
check('payload keeps the display name', fromRequest[0]?.name === 'shot.png')

// [2] A store with no request transform: fall back to the host path.
const dir = mkdtempSync(join(tmpdir(), 'cv-code-attach-'))
const file = join(dir, 'object.png')
writeFileSync(file, Buffer.from(bytes))
const pathStore = {
  imageLimits: {},
  async readImageRequest() {
    throw new Error('not supported')
  },
  imageHostPath() {
    return file
  },
}
const fromPath = await resolveImagePayloads(
  { get: (name) => (name === 'attachments' ? pathStore : undefined) },
  [{ type: 'image', attachment: ref }],
)
check('host path fallback still delivers bytes', fromPath[0]?.data === Buffer.from(bytes).toString('base64'))

// [3] No attachment service at all must not throw.
const none = await resolveImagePayloads({ get: () => undefined }, [
  { type: 'image', attachment: ref },
])
check('a missing service yields no payloads', none.length === 0)

// [4] The request split keeps images and drops injected reminders.
const parts = acpRequestParts([
  {
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text: '<system-reminder>skills…</system-reminder>' },
      { type: 'text', text: '看看这张图' },
      { type: 'image', attachment: ref },
    ],
  },
])
check('the human text survives', parts.text === '看看这张图', parts.text)
check('the image survives', parts.images.length === 1)
check('the reminder is not text', !parts.text.includes('system-reminder'))

// [5] An offloaded image is already placeholder text; do not resend bytes.
const offloaded = acpRequestParts([
  {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'image', attachment: ref, offloaded: true }, { type: 'text', text: '1.png 已保存' }],
  },
])
check('an offloaded image is not forwarded', offloaded.images.length === 0)
check('its placeholder text still reaches the agent', offloaded.text.includes('1.png'))

// [6] Files take the same two shapes as T3 Code's attachment mapping: text is
// embedded, everything else is a link the agent can open itself.
const textFile = join(dir, 'notes.txt')
writeFileSync(textFile, '第一行\n第二行\n')
const binaryFile = join(dir, 'archive.zip')
writeFileSync(binaryFile, Buffer.from([0x50, 0x4b, 0x03, 0x04]))
const fileStore = {
  fileHostPath(ref) {
    return ref.name.endsWith('.txt') ? textFile : binaryFile
  },
}
const fileBlocks = [
  { type: 'file', attachment: { attachmentId: 'sha256:f1', name: 'notes.txt', bytes: 12 } },
  { type: 'file', attachment: { attachmentId: 'sha256:f2', name: 'archive.zip', bytes: 4 } },
]
const files = await resolveFilePayloads(
  { get: (name) => (name === 'attachments' ? fileStore : undefined) },
  fileBlocks,
)
check('two files resolved', files.length === 2, JSON.stringify(files))
check('text file is embedded', files[0]?.kind === 'text' && files[0]?.text.includes('第二行'))
check('text mime inferred from the name', files[0]?.mimeType === 'text/plain', files[0]?.mimeType)
check('text file keeps a file URL', files[0]?.uri?.startsWith('file://'), files[0]?.uri)
check('binary file becomes a link', files[1]?.kind === 'link', files[1]?.kind)
check('link keeps the size', files[1]?.size === 4, String(files[1]?.size))
check('link names its mime type', files[1]?.mimeType === 'application/zip', files[1]?.mimeType)

// [7] A store without host paths still delivers a small text file.
const streamStore = {
  async *readFileStream() {
    yield Buffer.from('streamed text')
  },
}
const streamed = await resolveFilePayloads(
  { get: (name) => (name === 'attachments' ? streamStore : undefined) },
  [{ type: 'file', attachment: { attachmentId: 'sha256:f3', name: 'a.log', bytes: 13 } }],
)
check('stream fallback embeds text', streamed[0]?.kind === 'text' && streamed[0]?.text === 'streamed text')

// [8] The split keeps files, skips offloaded ones, and counts them for the caller.
const withFiles = acpRequestParts([
  {
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text: '看下这个日志' },
      { type: 'file', attachment: { attachmentId: 'sha256:f1', name: 'app.log', bytes: 10 } },
      { type: 'file', attachment: { attachmentId: 'sha256:f2', name: 'old.log', bytes: 10 }, offloaded: true },
    ],
  },
])
check('the file survives', withFiles.files.length === 1)
check('the offloaded file does not', withFiles.files[0]?.attachment?.name === 'app.log')
check('the text still survives', withFiles.text === '看下这个日志')

if (failures > 0) {
  console.log(`${failures} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('all checks passed')
}
