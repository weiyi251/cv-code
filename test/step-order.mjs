/**
 * Where a bridged turn's cards land, read back step by step.
 *
 * The rule this guards: a step holds either streamed content or a tool card,
 * never both. A card's declaration is a durable Assistant message, and the chat
 * replaces that step's blocks with it — so a declaration written into a step
 * that already showed text blanks that text until the step's own message
 * arrives. On a turn with a card every round, that reads as constant flicker
 * and as rows trading places.
 *
 *   node test/step-order.mjs
 */

import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { AcpAgent } from '../lib/acp.js'
import { setSessionAccessors } from '../lib/tools-bridge.js'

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

const fixture = fileURLToPath(new URL('./fixtures/stream-acp.mjs', import.meta.url))

// The harness, as far as the plugin can see it: an event log it appends to, and
// the inbox a step boundary is requested through.
const events = []
const session = {
  ownEvents: () => events,
  append: (type, data, options) => {
    const event = { type, data, options, seq: events.length + 1 }
    events.push(event)
    return event
  },
}
let inbox = []
const owner = {
  inject: (message) => {
    inbox.push(message)
    session.append('agent/inbox/spliced', {
      target: 'next-step',
      start: 0,
      removedCount: 0,
      inserted: [message],
    })
  },
}
setSessionAccessors({
  agents: { get: (id) => (id === 'session-1' ? owner : undefined) },
  sessions: { get: (id) => (id === 'session-1' ? session : undefined) },
})

const agent = new AcpAgent(
  { command: process.execPath, args: [fixture], label: 'stream', cwd: process.cwd(), showReasoning: true },
  { session: 'session-1' },
)

/** Read one harness step, the way the model loop does. */
async function step(index) {
  session.append('step/start', { turn: 1, step: index })
  const before = events.length
  const chunks = []
  for await (const chunk of agent.prompt({ text: '开始' })) chunks.push(chunk)
  session.append('step/end', { turn: 1, step: index })
  const written = events.slice(before)
  const logged = written.filter((event) =>
    event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result')
  const blocks = chunks
    .filter((chunk) => chunk.type === 'block-start')
    .map((chunk) => chunk.blockType)
  const advertised = written.some((event) =>
    event.type === 'assistant/message' && Array.isArray(event.data?.message?.content)
    && event.data.message.content.some((block) => block?.type === 'tool-call'))
  return { index, chunks, written: logged, blocks, advertised }
}

const steps = []
for (let index = 1; index <= 5; index += 1) {
  const result = await step(index)
  steps.push(result)
  const claimed = inbox.length > 0
  inbox = []
  if (!claimed) break
}
agent.dispose()

check('回合只走了三步：内容、卡片、内容', steps.map((entry) => entry.blocks), [
  ['reasoning', 'text'],
  [],
  ['reasoning', 'text'],
])
check('卡片那一步没有流内容', steps[1].chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
check('卡片那一步写了声明、调用和结果', steps[1].written.map((event) => event.type), [
  'assistant/message',
  'tool/call',
  'tool/result',
])
check(
  '没有一步既有流内容又有卡片',
  steps.filter((entry) => entry.blocks.length > 0 && entry.advertised).map((entry) => entry.index),
  [],
)
check('每一步的 turn/step 与它的位置一致', steps[1].written.map((event) => [event.data.turn, event.data.step]), [
  [1, 2],
  [1, 2],
  [1, 2],
])
const first = steps[0].chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
check('第一段内容完整', first, '我跑一下测试。')
const last = steps[2].chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
check('答案在卡片之后', last, '全部通过。')
check('结果带上了卡片的内容', steps[1].written.at(-1).data.message.content, [
  { type: 'text', text: 'ok' },
])
const cardCall = steps[1].written.find((event) => event.type === 'tool/call')
check('卡片的输入从 pending 通知里保住了', JSON.parse(cardCall.data.arguments), { command: 'npm test' })
check('卡片名规范化成 UI 认识的 bash', cardCall.data.name, 'bash')

setSessionAccessors(undefined)

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
// The turn's agent is left in the warm pool on purpose, so this process would
// otherwise wait on a child that is only sleeping.
process.exit(process.exitCode ?? 0)
