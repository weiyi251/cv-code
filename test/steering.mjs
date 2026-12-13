/**
 * Steering: a message sent while the agent is working has to be seen at the next
 * boundary, not after the whole turn.
 *
 * The harness queues it as an `agent/inbox/spliced` event and only reads that
 * queue at a turn or step boundary. A directly-wired model reaches one at its
 * next step; an ACP agent runs a whole turn inside one prompt, so the plugin has
 * to notice the splice itself. This covers the reading half; the interrupt is in
 * lib/acp.js.
 *
 *   node test/steering.mjs
 */

import assert from 'node:assert/strict'
import { latestSeq, setSessionAccessors, steerSince } from '../lib/tools-bridge.js'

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

const events = [
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, data: {} },
  {
    type: 'agent/inbox/spliced',
    seq: 3,
    data: {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'm1', role: 'user', content: [], source: { kind: 'user' } }],
    },
  },
  { type: 'tool/call', seq: 4, data: {} },
]
let log = [...events]
setSessionAccessors({
  agents: {},
  sessions: {
    get: (id) =>
      id === 'session-1'
        ? { ownEvents: () => log, append: () => ({}) }
        : { ownEvents: () => [], append: () => ({}) },
  },
})

check('最新序号', latestSeq('session-1'), 4)
check('未知会话为 0', latestSeq('nope'), 0)
check('起点之后也算到这条插话', steerSince('session-1', 1), { seq: 4, steer: true })
check('已经算过的插话不再算', steerSince('session-1', 3), { seq: 4, steer: false })

// Runtime context rides the same queue and must never interrupt the agent.
log = [
  ...events.slice(0, 3),
  {
    type: 'agent/inbox/spliced',
    seq: 5,
    data: {
      target: 'next-step',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'c1', role: 'user', content: [], source: { kind: 'runtime-context' } }],
    },
  },
]
check('运行上下文不算插话', steerSince('session-1', 3), { seq: 5, steer: false })

// A splice that removes the queued message (the user cancels it) is not input.
log = [{ type: 'agent/inbox/spliced', seq: 6, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } }]
check('撤掉消息不算插话', steerSince('session-1', 0), { seq: 6, steer: false })

check('没有会话时不报错', steerSince('nope', 7), { seq: 7, steer: false })

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
