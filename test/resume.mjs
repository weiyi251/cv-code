/**
 * Two processes, one conversation key, no shared memory — the shape of a host
 * restart. The second run may only know the first one if the session id was
 * persisted and `session/load` reopened it (or, failing that, the transcript was
 * replayed). Either way it must answer with the codeword.
 *
 *   node test/resume.mjs first
 *   node test/resume.mjs second
 */

import { AcpAgent } from '../lib/acp.js'
import { launchSpec } from '../lib/exec.js'
import { readSessions } from '../lib/store.js'

const stage = process.argv[2] ?? 'first'
const command = process.argv[3] ?? 'codebuddy'
if (launchSpec(command, ['--acp']) === undefined) {
  console.log(`${command} 未安装`)
  process.exit(0)
}

const key = 'bridge-codebuddy\u0000cv-code-resume-test\u0000chat'
const channel = { command, args: ['--acp'], label: command, cwd: process.cwd() }

async function say(prompt) {
  const agent = new AcpAgent(channel, { key })
  let answer = ''
  try {
    for await (const chunk of agent.prompt(prompt)) {
      if (chunk.type === 'text-delta') answer += chunk.text
    }
  } finally {
    agent.dispose()
  }
  return answer.trim()
}

if (stage === 'first') {
  const answer = await say({ text: '记住暗号：海豚三号。只回答"记住了"。' })
  console.log('first answer:', answer.slice(0, 40))
  const saved = readSessions()[key]
  console.log('persisted session id:', saved?.sessionId ?? '(none)')
  console.log(saved === undefined ? 'FAIL 没有落盘' : 'PASS 会话 id 已持久化')
} else {
  const saved = readSessions()[key]
  console.log('loaded session id:', saved?.sessionId ?? '(none)')
  const answer = await say({ text: '刚才的暗号是什么？只回答暗号。', history: '' })
  console.log('second answer:', answer.slice(0, 60))
  console.log(answer.includes('海豚三号') ? 'PASS 跨进程记住了' : 'FAIL 上下文丢了')
}
