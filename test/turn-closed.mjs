/**
 * A bridged agent's pump outlives its turn: the user stops mid-turn, or the
 * harness begins compaction, and the harness writes `turn/end`. Anything the
 * bridge writes after that is refused with "does not match an open turn and
 * step", and a pile of those refusals leaves the session log unloadable.
 *
 * Two write paths must go quiet once the turn closes:
 *   - tool cards (the assistant/message declaration, tool/call, tool/result),
 *     all of which take their position from stepOfSession;
 *   - continueStep, which otherwise floods the inbox with continuation
 *     messages nobody will ever consume.
 *
 *   node test/turn-closed.mjs
 */

import assert from 'node:assert/strict'
import {
  appendAgentTool,
  continueStep,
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

const events = []
const written = []
const injected = []
const agent = { inject: (message) => { injected.push(message) } }
const session = {
  ownEvents: () => events,
  append: (type, data, options) => {
    written.push({ type, data })
    events.push({ type, data })
    return { type, data }
  },
}
setSessionAccessors({
  agents: { get: (id) => (id === 'sid' ? agent : undefined) },
  sessions: { get: (id) => (id === 'sid' ? session : undefined) },
})

// Turn open: a call is written and a boundary is requested, as before.
events.push({ type: 'turn/start', data: { turn: 1 } })
events.push({ type: 'step/start', data: { turn: 1, step: 1 } })
appendAgentTool({ sessionId: 'sid', callId: 'c-open', name: 'bash', arguments: { command: 'ls' }, phase: 'call' })
check('turn open: 卡片声明已写', written.map((e) => e.type), ['assistant/message', 'tool/call'])
check('turn open: 可以切步', continueStep('sid', '继续').accepted, true)
check('turn open: 注入了一条', injected.length, 1)

// The harness ends the turn (user stop / compaction).
written.length = 0
events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', source: 'user' } } })

appendAgentTool({ sessionId: 'sid', callId: 'c-closed', name: 'bash', arguments: { command: 'pwd' }, phase: 'call' })
appendAgentTool({ sessionId: 'sid', callId: 'c-closed', name: 'bash', phase: 'result', output: '/x' })
check('turn 关闭后不再写任何卡片事件', written, [])
check('turn 关闭后拒绝切步', continueStep('sid', '继续'), { accepted: false, reason: 'turn-closed' })
check('turn 关闭后没有新注入', injected.length, 1)

// A new turn reopens the session: writing resumes.
events.push({ type: 'turn/start', data: { turn: 2 } })
events.push({ type: 'step/start', data: { turn: 2, step: 1 } })
appendAgentTool({ sessionId: 'sid', callId: 'c-next', name: 'read', arguments: { path: 'x' }, phase: 'call' })
check('新 turn 恢复写卡片', written.map((e) => e.type), ['assistant/message', 'tool/call'])
check('新 turn 的步骤号正确', written[0].data.step, 1)

setSessionAccessors(undefined)
console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
