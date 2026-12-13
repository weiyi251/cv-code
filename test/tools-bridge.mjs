/**
 * The loopback endpoint that hands `ctx.tools` to an ACP agent.
 *
 * A fake context stands in for the harness: it proves the two things the real
 * one must promise — the listing is namespaced and unmounted from the bridge's
 * own tool, and a call reaches `execute` with the right Agent attached.
 *
 *   node test/tools-bridge.mjs
 */

import assert from 'node:assert/strict'
import { setToolsBridge, startToolsBridge } from '../lib/tools-bridge.js'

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

const executed = []
let slowAborted = false
const agent = { id: 'session-abc' }
const session = {
  ownEvents: () => [
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'step/start', data: { turn: 3, step: 2 } },
  ],
}
const ctx = {
  agents: { get: (id) => (id === 'session-abc' ? agent : undefined) },
  sessions: { get: (id) => (id === 'session-abc' ? session : undefined) },
  tools: {
    getAll: (scope) => [
      { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: {} } },
      { name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } },
      { name: 'cv_code', description: 'bridge tool itself', parameters: {} },
      { name: 'lazy', description: 'deferred', parameters: {}, deferLoading: true },
    ],
    execute: async (input) => {
      executed.push(input)
      if (input.calls[0].name === 'slow') {
        return new Promise((_resolve, reject) => {
          input.signal.addEventListener(
            'abort',
            () => {
              slowAborted = true
              reject(new Error('aborted'))
            },
            { once: true },
          )
        })
      }
      return {
        results: [
          {
            isError: false,
            content: [{ type: 'text', text: `ran ${input.calls[0].name}` }],
          },
        ],
      }
    },
  },
}

const bridge = startToolsBridge(ctx)
setToolsBridge({ ready: bridge.ready, token: bridge.token, script: 'unused' })
const url = await bridge.ready

const get = async (path, session) =>
  (await fetch(`${url}${path}?token=${bridge.token}&session=${session ?? ''}`)).json()

const list = await get('/list', 'session-abc')
check(
  '列表带前缀且排除 cv_code 与延迟加载',
  list.tools.map((tool) => tool.name),
  ['dsh_bash', 'dsh_read'],
)
check('描述与 schema 原样带过去', list.tools[0].description, 'run a command')

const bad = await fetch(`${url}/list?token=wrong`)
check('错误 token 被拒', bad.status, 401)

const answer = await (
  await fetch(`${url}/call?token=${bridge.token}&session=session-abc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'dsh_bash', arguments: { command: 'echo hi' } }),
  })
).json()

check('调用结果回传', answer, { isError: false, text: 'ran bash' })
check('前缀被剥掉后执行', executed[0].calls[0].name, 'bash')
check('参数以 JSON 字符串交给工具', executed[0].calls[0].arguments, '{"command":"echo hi"}')
check('带上会话对应的 Agent', executed[0].agent, agent)
check('带上当前 turn/step，让调用进会话日志', executed[0].log, { turn: 3, step: 2 })

const unknownSession = await (
  await fetch(`${url}/call?token=${bridge.token}&session=nope`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'dsh_read', arguments: {} }),
  })
).json()
check('未知会话仍可执行', unknownSession.text, 'ran read')
check('未知会话不带 Agent', executed[1].agent, undefined)
check('未知会话没有 log', executed[1].log, undefined)

const wrongPrefix = await (
  await fetch(`${url}/call?token=${bridge.token}&session=session-abc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'bash', arguments: {} }),
  })
).json()
check('无前缀不允许调用', wrongPrefix.error, 'not a bridged tool: bash')

// A stopped turn closes the MCP call; the tool must see the abort, not keep
// running a command the user already stopped.
const controller = new AbortController()
const slow = fetch(`${url}/call?token=${bridge.token}&session=session-abc`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'dsh_slow', arguments: {} }),
  signal: controller.signal,
}).catch(() => 'aborted')
setTimeout(() => controller.abort(), 100)
await slow
await new Promise((resolve) => setTimeout(resolve, 150))
check('调用方断开后工具收到 abort', slowAborted, true)

await bridge.close()
console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
