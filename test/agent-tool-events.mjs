/**
 * An agent's own tool call must land in the session log as the harness's own
 * event pair — that is what the UI renders as a card. The shape matters: a
 * `tool/result` without a matching `tool/call`, or a result whose message lacks
 * the call id, is either dropped or shown as an orphan.
 *
 *   node test/agent-tool-events.mjs
 */

import assert from 'node:assert/strict'
import { appendAgentTool, setSessionAccessors } from '../lib/tools-bridge.js'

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

const written = []
const session = {
  ownEvents: () => [
    { type: 'turn/start', data: { turn: 7 } },
    { type: 'step/start', data: { turn: 7, step: 3 } },
  ],
  append: (type, data, options) => {
    written.push({ type, data, options })
    return { type, data }
  },
}
const sessions = { get: (id) => (id === 'session-1' ? session : undefined) }
setSessionAccessors({ agents: {}, sessions })

appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-9',
  name: 'bash',
  arguments: { command: 'npm test' },
  phase: 'call',
})

appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-9',
  name: 'bash',
  phase: 'result',
  isError: false,
  output: 'ok',
})

check('写了两条事件', written.map((entry) => entry.type), ['tool/call', 'tool/result'])
check('call 带 turn/step 与参数', written[0].data, {
  turn: 7,
  step: 3,
  callId: 'call-9',
  name: 'bash',
  arguments: '{"command":"npm test"}',
})
check('result 作为 surface 事件追加', written[1].options, { surfaceOp: 'append' })
check('result 消息关联 callId', written[1].data.message.toolCallId, 'call-9')
check('result 消息 source 正确', written[1].data.message.source, { kind: 'tool', callId: 'call-9' })
check('result 内容为文本', written[1].data.message.content, [{ type: 'text', text: 'ok' }])

// No session, no step: nothing may be written and nothing may throw.
const before = written.length
appendAgentTool({ sessionId: 'missing', callId: 'x', name: 'bash', phase: 'call' })
check('未知会话不写事件', written.length, before)

setSessionAccessors({ agents: {}, sessions: { get: () => ({ ownEvents: () => [], append: () => {} }) } })
appendAgentTool({ sessionId: 'a', callId: 'y', name: 'bash', phase: 'call' })
check('没有 step 时安静跳过', written.length, before)

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
