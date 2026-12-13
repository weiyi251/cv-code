/**
 * The system prompt reaches the agent once per section, not once per turn.
 *
 * A resident session is simulated by calling the same agent twice; the second
 * call must prepend nothing. A changed section must be re-sent on its own.
 *
 *   node test/system-sections.mjs
 */

import assert from 'node:assert/strict'
import { systemPromptSections, systemPromptText } from '../lib/adapter.js'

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

const messages = [
  {
    role: 'system',
    content: [
      { type: 'text', text: 'harness identity' },
      { type: 'text', text: 'persona' },
      { type: 'text', text: 'tool: web_search' },
      { type: 'text', text: '' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { state: 'active', order: -1000, contentIndex: 0, name: 'harness:identity' },
        { state: 'active', order: 0, contentIndex: 1, name: 'deployment:persona' },
        { state: 'active', order: 2000, contentIndex: 2, name: 'tool:web_search' },
        { state: 'retired', order: 3000, name: 'old:section' },
      ],
    },
  },
  { role: 'user', content: [{ type: 'text', text: 'hello' }] },
]

check('按段拆开，跳过 retired 与空段', systemPromptSections(messages), [
  { name: 'harness:identity', text: 'harness identity' },
  { name: 'deployment:persona', text: 'persona' },
  { name: 'tool:web_search', text: 'tool: web_search' },
])

check('没有 sections 时整段一个条目', systemPromptSections([
  { role: 'system', content: [{ type: 'text', text: 'whole prompt' }] },
]), [{ name: 'system', text: 'whole prompt' }])

check('老接口仍返回完整文本', systemPromptText(messages), 'harness identity\npersona\ntool: web_search')

check('用户消息不参与', systemPromptSections([{ role: 'user', content: [{ type: 'text', text: 'x' }] }]), [])

// Compact is the default in production: identity, persona, project context and a
// generated environment line; tool manuals and 16 KB plugin sections stay home.
const mixed = [
  {
    role: 'system',
    content: [
      { type: 'text', text: 'identity' },
      { type: 'text', text: 'persona' },
      { type: 'text', text: 'tool manual' },
      { type: 'text', text: 'x'.repeat(9000) },
      { type: 'text', text: 'project notes' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { state: 'active', order: 0, contentIndex: 0, name: 'harness:identity' },
        { state: 'active', order: 1, contentIndex: 1, name: 'deployment:persona-prefix' },
        { state: 'active', order: 2, contentIndex: 2, name: 'tool:pwsh' },
        { state: 'active', order: 3, contentIndex: 3, name: 'computer-use:dsh-cua' },
        { state: 'active', order: 4, contentIndex: 4, name: 'context:file-reference' },
      ],
    },
  },
]

const compact = systemPromptSections(mixed, { compact: true, environment: { cwd: '/work' } })
check('compact 只留身份/人格/项目上下文', compact.map((section) => section.name), [
  'harness:identity',
  'deployment:persona-prefix',
  'context:file-reference',
  'bridge:environment',
])
check('compact 体积远小于原文', compact.reduce((sum, section) => sum + section.text.length, 0) < 300, true)
check('compact 环境段列出工具名', compact.at(-1).text.includes('pwsh'), true)

const lean = systemPromptSections(mixed, { lean: true })
check('lean 保留工具文档、略过超大段', lean.map((section) => section.name), [
  'harness:identity',
  'deployment:persona-prefix',
  'tool:pwsh',
  'computer-use:dsh-cua#omitted',
  'context:file-reference',
])

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
