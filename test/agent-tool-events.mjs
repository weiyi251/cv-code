/**
 * An agent's own tool call must land in the session log as the events the
 * harness's own model calls produce — that is what the UI renders as a card, and
 * what the session format can be loaded back from.
 *
 * The order is not cosmetic: the format requires an `assistant/message` that
 * carries the `tool-call` block BEFORE the `tool/call` that names it. A bare
 * `tool/call` leaves the log unreadable, and the whole session fails to load with
 * "has no advertised tool lifecycle".
 *
 *   node test/agent-tool-events.mjs
 */

import assert from 'node:assert/strict'
import {
  appendAgentTool,
  attachAgentCommand,
  closeAgentTools,
  setSessionAccessors,
} from '../lib/tools-bridge.js'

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
    { type: 'request/header', data: { header: { config: { provider: 'bridge-opencode', model: 'opencode/x' } } } },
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

check('先声明再调用', written.map((entry) => entry.type), ['assistant/message', 'tool/call'])

const ad = written[0]
check('声明是 surface 事件', ad.options, { surfaceOp: 'append' })
check('声明带 turn/step', [ad.data.turn, ad.data.step], [7, 3])
check('声明用 model source', ad.data.message.source, {
  kind: 'model',
  provider: 'bridge-opencode',
  model: 'opencode/x',
})
check('声明里的 tool-call 与调用一致', ad.data.message.content, [
  { type: 'tool-call', id: 'call-9', name: 'bash', arguments: '{"command":"npm test"}' },
])
check('声明补上 stream 结算字段', ad.data.stream, [])

check('call 带 turn/step 与参数', written[1].data, {
  turn: 7,
  step: 3,
  callId: 'call-9',
  name: 'bash',
  arguments: '{"command":"npm test"}',
})

// ACP reports the same call again while it is still running; one card, not two.
appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-9',
  name: 'bash',
  arguments: { command: 'npm test' },
  phase: 'call',
})
check('同一调用重复上报不再写事件', written.length, 2)

appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-9',
  name: 'bash',
  phase: 'result',
  isError: false,
  output: 'ok',
})

check('结果接着写', written.map((entry) => entry.type), ['assistant/message', 'tool/call', 'tool/result'])
check('result 作为 surface 事件追加', written[2].options, { surfaceOp: 'append' })
check('result 消息关联 callId', written[2].data.message.toolCallId, 'call-9')
check('result 消息 source 正确', written[2].data.message.source, { kind: 'tool', callId: 'call-9' })
check('result 内容为文本', written[2].data.message.content, [{ type: 'text', text: 'ok' }])

// A call that ends without ever being seen running still needs its own call event.
const beforeOrphan = written.length
appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-10',
  name: 'read',
  arguments: { file_path: 'a.js' },
  phase: 'result',
  output: 'content',
})
check('只看到结束的调用也补齐声明与调用', written.slice(beforeOrphan).map((entry) => entry.type), [
  'assistant/message',
  'tool/call',
  'tool/result',
])

// An interrupted turn: the announced call must be closed, or the step ends with
// an unresolved lifecycle and the log stops loading.
const beforeClose = written.length
appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-11',
  name: 'bash',
  arguments: { command: 'sleep 600' },
  phase: 'call',
})
check('中断前先写出声明与调用', written.slice(beforeClose).map((entry) => entry.type), [
  'assistant/message',
  'tool/call',
])
const closed = closeAgentTools('session-1')
check('回合结束时补齐中断结果', [closed, written.at(-1).type], [1, 'tool/result'])
check('中断结果标记为错误', written.at(-1).data.message.isError, true)
check('中断结果关联 callId', written.at(-1).data.message.toolCallId, 'call-11')
check('关闭后没有遗留', closeAgentTools('session-1'), 0)

// An agent that runs its own tool opens the call with a title and no input at
// all; the command only arrives later, as a `terminal/create`. The card waits for
// it instead of claiming the agent ran `{}`.
written.length = 0
appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-12',
  name: 'Bash',
  arguments: {},
  phase: 'call',
})
check('没有输入时不写卡片', written.length, 0)
check('命令到达才写调用', attachAgentCommand('session-1', 'gh auth status 2>&1'), true)
check('卡片带上真实命令', written.map((entry) => entry.type), ['assistant/message', 'tool/call'])
check('命令写进参数', JSON.parse(written[1].data.arguments), { command: 'gh auth status 2>&1' })
check('声明里的参数与调用一致', JSON.parse(written[0].data.message.content[0].arguments), {
  command: 'gh auth status 2>&1',
})
appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-12',
  name: 'tool',
  phase: 'result',
  output: 'Logged in to github.com',
})
check('结果接在同一张卡片上', written.map((entry) => entry.type).slice(-1), ['tool/result'])
check('结果内容不被标签顶替', written.at(-1).data.message.content, [
  { type: 'text', text: 'Logged in to github.com' },
])

// Nothing ever filled it in: the turn still has to close it.
appendAgentTool({
  sessionId: 'session-1',
  callId: 'call-13',
  name: 'Read',
  arguments: {},
  phase: 'call',
})
check('未拿到输入的调用还没写', written.length, 3)
check('回合结束补上它', closeAgentTools('session-1'), 1)
check('补上的是声明调用与中断结果', written.slice(-2).map((entry) => entry.type), [
  'tool/call',
  'tool/result',
])
check('未完成调用标记为错误', written.at(-1).data.message.isError, true)

// No session, no step: nothing may be written and nothing may throw.
const beforeMissing = written.length
appendAgentTool({ sessionId: 'missing', callId: 'x', name: 'bash', phase: 'call' })
check('未知会话不写事件', written.length, beforeMissing)

setSessionAccessors({ agents: {}, sessions: { get: () => ({ ownEvents: () => [], append: () => {} }) } })
appendAgentTool({ sessionId: 'a', callId: 'y', name: 'bash', phase: 'call' })
check('没有 step 时安静跳过', written.length, beforeMissing)

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
