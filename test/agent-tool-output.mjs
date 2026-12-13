/**
 * What one agent tool call actually printed.
 *
 * ACP wraps a tool's output in a content block of its own,
 * `{ type: 'content', content: { type: 'text', text } }`. Reading `block.text`
 * finds nothing there and fell back to the tool's own name, so every card in the
 * transcript said the call returned the word `tool` — including calls that had
 * printed a command's real output.
 *
 *   node test/agent-tool-output.mjs
 */

import assert from 'node:assert/strict'
import { agentToolLabel, agentToolOutput, textOfToolContent } from '../lib/acp.js'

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

const wrapped = (text) => [{ type: 'content', content: { type: 'text', text } }]

check('ACP 的内容块是嵌套的', textOfToolContent(wrapped('PROBE_OK')), 'PROBE_OK')
check('纯文本块也认', textOfToolContent([{ type: 'text', text: 'plain' }]), 'plain')
check('多个块按行拼接', textOfToolContent([...wrapped('one'), ...wrapped('two')]), 'one\ntwo')
check('资源块带文本时可用', textOfToolContent([{ type: 'content', content: { type: 'resource', resource: { text: 'file body' } } }]), 'file body')
check('差值块没有文本', textOfToolContent([{ type: 'diff', path: 'a.js' }]), '')
check('空内容为空', textOfToolContent(undefined), '')

check('结果取真实输出', agentToolOutput({ content: wrapped('git version 2.56.1') }), 'git version 2.56.1')
check('没有内容时用 rawOutput', agentToolOutput({ content: [], rawOutput: 'from rawOutput' }), 'from rawOutput')
check('结构化 rawOutput 也能读', agentToolOutput({ rawOutput: { exitCode: 0 } }), '{"exitCode":0}')
check('只剩路径时给路径', agentToolOutput({ locations: [{ path: 'a.js', line: 12 }] }), 'a.js:12')
check(
  '什么都没有时说清楚',
  agentToolOutput({ content: [] }),
  'The agent reported no output for this call.',
)
check('结果不再顶替成工具名', agentToolOutput({ title: 'Bash', content: [] }), 'The agent reported no output for this call.')

check('标签取标题', agentToolLabel({ title: 'Bash' }), 'Bash')
check('标签可从嵌套内容取首行', agentToolLabel({ content: wrapped('npm test\nsecond') }), 'npm test')
check('标签可回落到命令', agentToolLabel({ rawInput: { command: 'ls -la' } }), 'ls -la')
check('都没有时仍是 tool', agentToolLabel({}), 'tool')

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
