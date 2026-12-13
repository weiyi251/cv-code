/**
 * The `fs/*` seam T3 Code uses: the agent names the file, the client does the
 * work, through the harness's own tools so the call is approvable and logged.
 *
 *   node test/client-fs.mjs
 */

import assert from 'node:assert/strict'
import { runHarnessTool, setSessionAccessors } from '../lib/tools-bridge.js'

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
const session = {
  ownEvents: () => [{ type: 'step/start', data: { turn: 2, step: 1 } }],
  append: () => {},
}
setSessionAccessors({
  agents: { get: () => ({ id: 'session-1' }) },
  sessions: { get: () => session },
  tools: {
    execute: async (input) => {
      executed.push(input)
      return { results: [{ isError: false, content: [{ type: 'text', text: 'file body' }] }] }
    },
  },
})

const read = await runHarnessTool({
  sessionId: 'session-1',
  name: 'read',
  arguments: { file_path: 'a.txt' },
})
check('读返回文本', read, { isError: false, text: 'file body' })
check('工具名原样交给 harness', executed[0].calls[0].name, 'read')
check('参数保持 JSON', executed[0].calls[0].arguments, '{"file_path":"a.txt"}')
check('带会话的 Agent', executed[0].agent, { id: 'session-1' })
check('带 turn/step 供日志', executed[0].log, { turn: 2, step: 1 })

// A harness failure must surface as an error, not as empty content.
setSessionAccessors({
  agents: {},
  sessions: {},
  tools: {
    execute: async () => {
      throw new Error('tool exploded')
    },
  },
})
const failed = await runHarnessTool({ sessionId: 'x', name: 'write', arguments: {} })
check('工具异常变成错误结果', failed.isError, true)
check('错误文本透出原因', failed.text, 'tool exploded')

// No tools service at all: fail closed rather than pretend success.
setSessionAccessors({})
const missing = await runHarnessTool({ sessionId: 'x', name: 'read', arguments: {} })
check('没有工具服务时失败', missing.isError, true)

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
