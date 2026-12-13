/**
 * End-to-end check that a text attachment reaches the agent as an ACP
 * `resource` block — the file counterpart of `test/acp-image.mjs`.
 *
 *   node test/acp-file.mjs codebuddy
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AcpAgent } from '../lib/acp.js'
import { launchSpec } from '../lib/exec.js'

const command = process.argv[2] ?? 'codebuddy'
const spec = launchSpec(command, ['--acp'])
if (spec === undefined) {
  console.log(`${command} 未安装`)
  process.exit(0)
}

const dir = mkdtempSync(join(tmpdir(), 'cv-code-file-'))
const path = join(dir, 'secret.txt')
const secret = '橙子四号'
writeFileSync(path, `暗号是：${secret}\n其它内容无关。\n`, 'utf8')

const channel = { command, args: ['--acp'], label: command, cwd: process.cwd() }
const agent = new AcpAgent(channel)
const controller = new AbortController()
// The model may detour into reading its own notes before answering; the point
// here is whether the file's text reached it, not how long the detour takes.
const timer = setTimeout(() => controller.abort(), 75_000)

let answer = ''
try {
  for await (const chunk of agent.prompt({
    text: '读我附带的 secret.txt，告诉我里面的暗号是什么。只回答暗号。',
    files: [
      {
        kind: 'text',
        name: 'secret.txt',
        mimeType: 'text/plain',
        text: `暗号是：${secret}\n其它内容无关。\n`,
        uri: pathToFileURL(path).href,
      },
    ],
    signal: controller.signal,
  })) {
    if (chunk.type === 'text-delta') answer += chunk.text
  }
} catch (error) {
  if (!controller.signal.aborted) {
    console.log('failed:', error.code ?? '', error.message.slice(0, 300))
    process.exitCode = 1
  }
} finally {
  clearTimeout(timer)
  // Pooling the child would keep this process alive after the verdict.
  agent.dispose({ keep: false })
}

const trimmed = answer.trim()
console.log('answer:', trimmed.slice(0, 120).replace(/\s+/g, ' ') || '(空)')
if (trimmed.length > 0) {
  console.log(trimmed.includes(secret) ? 'PASS 文件内容到达了 agent' : 'FAIL 文件没有到达 agent')
  process.exitCode = trimmed.includes(secret) ? 0 : 1
}

// Windows: killing the .cmd wrapper leaves the vendor's node child holding the
// pipes, so a finished probe would otherwise never exit.
process.exit(process.exitCode ?? 0)

