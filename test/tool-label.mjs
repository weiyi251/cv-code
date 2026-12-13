/**
 * The label a card gets, in T3 Code's order: title, then kind, then the command
 * or path the agent actually sent. A nameless card is what a missing fallback
 * looks like, so each rung is checked here.
 *
 *   node test/tool-label.mjs
 */

import assert from 'node:assert/strict'
import { agentToolLabel } from '../lib/acp.js'

let checks = 0
const check = (name, actual, expected) => {
  checks += 1
  try {
    assert.equal(actual, expected)
  } catch {
    console.log(`FAIL ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    process.exitCode = 1
  }
}

check('title 优先', agentToolLabel({ title: 'npm test', kind: 'execute' }), 'npm test')
check('title 为空时用 kind', agentToolLabel({ title: null, kind: 'execute' }), 'execute')
check('都没有时用命令', agentToolLabel({ title: null, kind: null, rawInput: { command: 'npm run build' } }), 'npm run build')
check('命令过长会截断', agentToolLabel({ rawInput: { command: 'x'.repeat(200) } }).length, 80)
check('用 cmd 别名', agentToolLabel({ rawInput: { cmd: 'dir' } }), 'dir')
check('用内容首块', agentToolLabel({ content: [{ type: 'text', text: 'grep src' }] }), 'grep src')
check('用路径兜底', agentToolLabel({ rawInput: { path: 'src/index.ts' } }), 'src/index.ts')
check('都没有时给 tool', agentToolLabel({}), 'tool')
check('null 安全', agentToolLabel(null), 'tool')

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
