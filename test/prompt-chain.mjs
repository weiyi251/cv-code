/**
 * Guards the shape that broke a live turn: `const done = sendPrompt()` followed
 * by a stage clock line must not cut the promise chain. The turn must still
 * resolve to a finish chunk.
 *
 *   node test/prompt-chain.mjs codebuddy
 */

import { AcpAgent } from '../lib/acp.js'
import { launchSpec } from '../lib/exec.js'

const command = process.argv[2] ?? 'codebuddy'
if (launchSpec(command, ['--acp']) === undefined) {
  console.log(`${command} 未安装`)
  process.exit(0)
}

const agent = new AcpAgent({ command, args: ['--acp'], label: command, cwd: process.cwd() })
let text = ''
let finished = false
let error

try {
  for await (const chunk of agent.prompt({ text: '只回答两个字：你好' })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') finished = true
  }
} catch (failure) {
  error = failure
} finally {
  agent.dispose()
}

console.log('answer:', text.slice(0, 40))
console.log('finished:', finished)
if (error !== undefined) console.log('error:', String(error.message).slice(0, 120))
console.log(
  error === undefined && finished && /你好|收到|好的/.test(text)
    ? 'PASS 回合正常结束'
    : 'FAIL 回合没有正常结束',
)
