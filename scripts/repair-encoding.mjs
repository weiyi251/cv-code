/**
 * Repair the damage done by a PowerShell `Set-Content` round-trip: the file was
 * written in one encoding and read back in another, so Chinese characters and
 * em dashes became U+FFFD.
 *
 * Comments get their em dash back; the few code-bearing lines are replaced whole
 * because a lost character inside a string or regex is not recoverable by guess.
 *
 *   node scripts/repair-encoding.mjs [file]
 */

import { readFileSync, writeFileSync } from 'node:fs'

const target = process.argv[2] ?? 'lib/acp.js'
const marker = '\uFFFD'
let text = readFileSync(target, 'utf8')

const replacements = new Map([
  [
    'if (/^[。，、！？；：）\\]】」',
    'if (/^[。，、！？；：）\\]】」』',
  ],
])

/** Whole-line rewrites for lines whose code was mangled. */
const lines = text.split('\n')
const fixed = lines.map((line, index) => {
  const number = index + 1
  if (!line.includes(marker)) return line
  const trimmed = line.trim()

  // Characters that survived as a lone marker in a regex character class.
  if (trimmed.startsWith('if (/^[')) {
    return "  if (/^[。，、！？；：）\\]】」』\"'.…]/.test(piece)) return piece"
  }
  // The image placeholder string lost a quote, which is what broke the syntax.
  if (line.includes('一张图片')) {
    return "          .map((image) => `[一张图片：${image.name ?? '未命名'}（${image.mediaType}），这个 agent 不支持图片输入]`)"
  }
  // User-visible messages: restore the words, not just punctuation.
  if (line.includes('ACP agent 命令')) {
    return '        `找不到 ACP agent 命令「${command}」：这台机器的 PATH 里没有它`,'
  }
  if (line.includes('无法启动')) {
    return '        `无法启动 ACP agent（${this.#command}）：${error.message}`,'
  }
  if (line.includes('想执')) {
    return "          reason: typeof toolCall.kind === 'string' ? `agent 想执行 ${toolCall.kind}` : undefined,"
  }
  if (line.includes('它没看到')) {
    return '    // makes "它没看到图" look like a model failure rather than a bridge one.'
  }
  // Everything else is prose: an em dash (or a full stop after one) was lost.
  for (const [broken, whole] of replacements) {
    if (line.includes(broken)) return line.replace(broken, whole)
  }
  return line.replaceAll(marker, '—')
})

text = fixed.join('\n')
writeFileSync(target, text, 'utf8')

const remaining = [...text].filter((char) => char === marker).length
console.log(`repaired ${target}; markers left: ${remaining}`)
