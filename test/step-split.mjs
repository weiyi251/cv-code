/**
 * One ACP turn, read back as a sequence of harness steps.
 *
 * The display rule this guards: the chat layer anchors one assistant node per
 * step at that step's first visible chunk, and every tool card is a node of its
 * own anchored at its `tool/call`. A turn delivered as a single step therefore
 * draws all of its thinking above all of its cards; a native model, which takes
 * one step per model round, interleaves them. The pump marks each finished tool
 * round with `cv-cut`, and this step reader hands the harness one step per round
 * while renumbering blocks from zero for each one.
 *
 *   node test/step-split.mjs
 */

import assert from 'node:assert/strict'
import { mayCut, StepStream } from '../lib/acp.js'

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

/** Collect one step's chunks. */
async function step(live) {
  const chunks = []
  for await (const chunk of live.read()) chunks.push(chunk)
  return chunks
}

// A turn with two rounds: thinking, card, thinking — and a finish at the end.
const pump = (async function* () {
  yield { type: 'block-start', index: 0, blockType: 'reasoning' }
  yield { type: 'reasoning-delta', index: 0, text: '第一段' }
  yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '第一段' } }
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
  yield { type: 'cv-cut' }
  yield { type: 'block-start', index: 1, blockType: 'reasoning' }
  yield { type: 'reasoning-delta', index: 1, text: '第二段' }
  yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: '第二段' } }
  yield { type: 'block-start', index: 2, blockType: 'text' }
  yield { type: 'text-delta', index: 2, text: '答案' }
  yield { type: 'block-end', index: 2, block: { type: 'text', text: '答案' } }
  yield { type: 'finish', reason: { kind: 'stop' } }
})()

const live = new StepStream(pump)
void live.drive()

const first = await step(live)
check(
  '第一轮：思考、用量、本步自己的 finish',
  first.map((chunk) => chunk.type),
  ['block-start', 'reasoning-delta', 'block-end', 'usage', 'finish'],
)
check('第一轮 finish 是收尾而不是结束', first.at(-1).reason, { kind: 'stop' })
check('第一轮块号从 0 起', first[0].index, 0)
check('边界被记下', live.cut, true)
check('takeCut 取走并清空', [live.takeCut(), live.cut], [true, false])
check('回合还在跑', live.done, false)

const second = await step(live)
check('第二轮块号重新从 0 起', second.filter((chunk) => chunk.type === 'block-start').map((c) => c.index), [0, 1])
check(
  '第二轮的增量跟着自己的块走',
  second.filter((chunk) => chunk.index !== undefined).map((chunk) => chunk.index),
  [0, 0, 0, 1, 1, 1],
)
check('第二轮最后是 pump 自己的 finish', second.at(-1).type, 'finish')
check('回合结束', live.done, true)
check('没有多出来的边界', live.cut, false)

// A round that produces nothing still has to close its step with content, or
// the harness ends up with an empty assistant message.
const empty = new StepStream(
  (async function* () {
    yield { type: 'cv-cut' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(),
)
void empty.drive()
const note = await step(empty)
check(
  '空步补一条说明',
  note.map((chunk) => chunk.type),
  ['block-start', 'text-delta', 'block-end', 'finish'],
)
check('补的说明可读', note[1].text.length > 0, true)

// A failing pump must fail the step that reads it, not escape into nothing: the
// driver runs outside the harness's stream, so an escaping rejection kills the
// whole DSH process instead of failing one turn.
const broken = new StepStream(
  (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '半截' }
    throw new Error('agent died')
  })(),
)
void broken.drive()
let caught
try {
  for await (const chunk of broken.read()) void chunk
} catch (error) {
  caught = error
}
check('pump 的失败由这一步骤抛出', caught?.message, 'agent died')
check('失败后回合算结束', broken.done, true)

// Which boundary is safe. The regression this locks: a step that ends with a
// call still unresolved is refused by the session loader, so a card may only
// start its own step when nothing else is running — and the call being written
// into that step does not count as running.
check('没有在跑的调用就能切', mayCut(new Set(), 'call-1'), true)
check('别的调用还在跑就不切', mayCut(new Set(['call-1', 'call-2']), 'call-1'), false)
check('只有自己要写的调用可以切', mayCut(new Set(['call-1']), 'call-1'), true)
check('空 id 只挡住别的调用', mayCut(new Set(['call-1']), ''), false)

// A card's step already has its Assistant message, so it must not be padded
// with the placeholder meant for a step that produced nothing at all.
const carded = new StepStream(
  (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: '想一想' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '想一想' } }
    yield { type: 'cv-cut', from: { turn: 1, step: 1 } }
    yield { type: 'cv-ad' }
    yield { type: 'cv-cut', from: { turn: 1, step: 2 } }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '答案' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '答案' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(),
)
void carded.drive()
const thought = await step(carded)
check('第一段还是思考', thought[0].type, 'block-start')
const cardStep = await step(carded)
check('卡片那步不补占位文字', cardStep.map((chunk) => chunk.type), ['finish'])
const answerStep = await step(carded)
check(
  '答案在自己的步里',
  answerStep.map((chunk) => chunk.type),
  ['block-start', 'text-delta', 'block-end', 'finish'],
)
check('回合结束', carded.done, true)

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
