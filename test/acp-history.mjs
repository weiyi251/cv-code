/**
 * A fresh agent process must still know what was said before it started.
 *
 * Two runs against the same CLI: the first states a fact, the second is a NEW
 * AcpAgent (no resident session, nothing in memory) and asks about it. Without
 * the replayed history the answer has no way to be right; with it, the model
 * reads the transcript and answers.
 *
 *   node test/acp-history.mjs codebuddy
 */

import { AcpAgent } from '../lib/acp.js'
import { launchSpec } from '../lib/exec.js'

const command = process.argv[2] ?? 'codebuddy'
if (launchSpec(command, ['--acp']) === undefined) {
  console.log(`${command} 未安装`)
  process.exit(0)
}

const channel = { command, args: ['--acp'], label: command, cwd: process.cwd() }

async function say(prompt) {
  const agent = new AcpAgent(channel)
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

const fact = await say({ text: '记住这个暗号：蓝鲸七号。只回答"记住了"。' })
console.log('first  :', fact.slice(0, 60))

const history = [
  'USER: 记住这个暗号：蓝鲸七号。只回答"记住了"。',
  `ASSISTANT: ${fact}`,
].join('\n\n')

const withHistory = await say({
  text: '我刚才让你记的暗号是什么？只回答暗号本身。',
  history,
})
console.log('replayed:', withHistory.slice(0, 80))
console.log(withHistory.includes('蓝鲸七号') ? 'PASS 历史带过去了' : 'FAIL 仍然不知道上文')
