/**
 * The step boundary a bridged turn needs to show its thinking in output order.
 *
 *   node test/continue-step.mjs
 *
 * Without a harness the module reports "no agent" instead of throwing, which is
 * the behaviour the turn relies on when the bridge is unarmed.
 */

import assert from 'node:assert/strict'
import { continueStep, latestSeq, setSessionAccessors } from '../lib/tools-bridge.js'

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

// No session id at all: nothing to join, and nothing to ask.
check('没有会话 id 就不切', continueStep('', 'x'), { accepted: false, reason: 'no-session-id' })

/** A session with a growing event log, plus the agent that owns its inbox. */
function arm(options = {}) {
  const events = []
  const appended = []
  const agent = {
    inject: (message) => {
      if (options.throws === true) throw new Error('rejected')
      // A real splice lands as an event; `defer` models the append arriving a
      // tick late, which must not be read as a refusal.
      if (options.defer !== true) {
        events.push({ seq: events.length + 1, type: 'agent/inbox/spliced', data: { inserted: [message] } })
      }
      appended.push(message)
    },
  }
  const session = { ownEvents: () => events }
  setSessionAccessors({
    agents: { get: (id) => (id === 'sid' ? agent : undefined) },
    sessions: { get: (id) => (id === 'sid' ? session : undefined) },
    tools: undefined,
  })
  return { events, appended }
}

arm()
check('接受注入', continueStep('sid', '继续').accepted, true)
check('原因能看出是同步落盘', continueStep('sid', '继续').reason, 'spliced')

arm({ defer: true })
check('落盘晚一拍也算接受', continueStep('sid', '继续'), { accepted: true, reason: 'injected' })

arm({ throws: true })
check('被拒时给出原因', continueStep('sid', '继续').accepted, false)
check('被拒原因带原文', continueStep('sid', '继续').reason.startsWith('threw: '), true)

arm()
continueStep('sid', '继续')
const { appended } = arm()
continueStep('sid', '继续')
check('注入的是运行上下文', appended[0].source.kind, 'runtime-context')
check('每条都有独立 id', appended[0].id.startsWith('cvcode_'), true)

arm()
check('没有登记的 agent 就报告', continueStep('other', 'x'), { accepted: false, reason: 'no-agent' })
check('latestSeq 能读', typeof latestSeq('sid'), 'number')

setSessionAccessors(undefined)

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
