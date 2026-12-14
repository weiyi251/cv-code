/**
 * What a tool card prints for its arguments.
 *
 * ACP sends `rawInput` with a call's first update, the same way it sends the
 * title. Reading each update on its own wrote the finished card with no
 * arguments at all, so every completed call rendered as `Glob · {}`.
 *
 *   node test/tool-arguments.mjs
 */

import assert from 'node:assert/strict'
import { toolArgumentsOf } from '../lib/acp.js'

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

const remembered = new Map()

check('第一次带来参数就记住', toolArgumentsOf(remembered, { toolCallId: 'a', rawInput: { pattern: 'lib/*' } }), {
  pattern: 'lib/*',
})
check('完成时不再重复也能补上', toolArgumentsOf(remembered, { toolCallId: 'a', status: 'completed' }), {
  pattern: 'lib/*',
})
check('被记住的是同一份', remembered.get('a'), { pattern: 'lib/*' })
check('新参数会覆盖旧的', toolArgumentsOf(remembered, { toolCallId: 'a', rawInput: { pattern: 'src/*' } }), {
  pattern: 'src/*',
})
check('没有参数也没有记忆时给空对象', toolArgumentsOf(remembered, { toolCallId: 'b' }), {})
check('没有调用 id 也不会记错人', toolArgumentsOf(remembered, { rawInput: { x: 1 } }), { x: 1 })
check('JSON 字符串参数解析成对象', toolArgumentsOf(remembered, { toolCallId: 'c', rawInput: '{"a":1}' }), { a: 1 })
check('非 JSON 字符串原样透传', toolArgumentsOf(remembered, { toolCallId: 'e', rawInput: 'just text' }), 'just text')
check('真空数组保留', toolArgumentsOf(remembered, { toolCallId: 'd', rawInput: [] }), [])

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
