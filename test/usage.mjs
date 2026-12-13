/**
 * Usage readings the composer shows: tokens, cache and context.
 *
 * ACP has two shapes for a usage update and the bridge used to read only one of
 * them, so a stock agent contributed nothing and the composer stayed blank.
 *
 *   node test/usage.mjs
 */

import assert from 'node:assert/strict'
import { estimateTokens, usageFromUpdate } from '../lib/acp.js'

let checks = 0
const check = (name, actual, expected) => {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch {
    console.log(`FAIL ${name}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`)
    process.exitCode = 1
  }
}

// Shape 1: token counts, the newer spec draft.
check(
  '计数形状原样换算',
  usageFromUpdate({
    usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400, cachedWriteTokens: 100, thoughtTokens: 50 },
  }),
  { inputTokens: 500, outputTokens: 200, totalTokens: 1200, cacheReadTokens: 400, cacheWriteTokens: 100, reasoningTokens: 50 },
)

// Shape 2: occupancy only — what DSH's own agent side and most stock agents send.
check('占用形状也能读', usageFromUpdate({ used: 12345, size: 200000 }), {
  inputTokens: 12345,
  outputTokens: 0,
  totalTokens: 12345,
})

check('什么都没有就是没有', usageFromUpdate({}), undefined)
check('空对象不算读数', usageFromUpdate({ usage: {} })?.inputTokens, 0)
check('负数不被采信', usageFromUpdate({ used: -5 }), undefined)

converge()

function converge() {
  // 4 characters per token, never zero for real text.
  check('估算按 4 字符 1 token', estimateTokens('abcdefgh'), 2)
  check('空文本是 0', estimateTokens(''), 0)
  check('非字符串不炸', estimateTokens(undefined), 0)
}

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
