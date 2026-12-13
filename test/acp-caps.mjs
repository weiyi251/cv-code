/**
 * What does the installed CodeBuddy ACP endpoint actually advertise, and will it
 * accept an image content block? Mirrors T3 Code's check: read
 * `agentCapabilities.promptCapabilities` from `initialize`, then try one.
 */

import { spawn } from 'node:child_process'
import { launchSpec } from '../lib/exec.js'

const spec = launchSpec('codebuddy', ['--acp'])
if (spec === undefined) {
  console.log('codebuddy 未安装')
  process.exit(0)
}
console.log('launch:', spec.resolved)

const child = spawn(spec.file, spec.args, {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsVerbatimArguments: spec.verbatim,
  env: { ...process.env, CI: '1' },
})

let buffer = ''
const waiting = new Map()
let nextId = 1
let stderr = ''

child.stderr.on('data', (chunk) => {
  stderr += chunk.toString('utf8')
})
child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf('\n')
    if (line.length === 0) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (message.id !== undefined && message.method === undefined) {
      const entry = waiting.get(message.id)
      if (entry !== undefined) {
        waiting.delete(message.id)
        entry(message)
      }
    }
  }
})

function request(method, params, timeoutMs = 30_000) {
  const id = nextId++
  const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
  child.stdin.write(`${payload}\n`)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs)
    waiting.set(id, (message) => {
      clearTimeout(timer)
      if (message.error !== undefined) reject(new Error(`${method}: ${JSON.stringify(message.error)}`))
      else resolve(message.result)
    })
  })
}

// A 1x1 transparent PNG — enough to prove the block is accepted or refused.
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

try {
  const init = await request('initialize', {
    protocolVersion: 2,
    info: { name: 'cv-code', version: '0.8.0' },
    capabilities: { elicitation: { form: {}, url: {} } },
    clientCapabilities: {},
  })
  console.log('\ninitialize result:')
  console.log(JSON.stringify(init, null, 2).slice(0, 1500))

  const session = await request('session/new', { cwd: process.cwd(), mcpServers: [] })
  console.log('\nsession/new keys:', Object.keys(session ?? {}).join(', '))

  try {
    const answer = await request(
      'session/prompt',
      {
        sessionId: session.sessionId,
        prompt: [
          { type: 'text', text: '这张图是什么颜色？一个词回答。' },
          { type: 'image', mimeType: 'image/png', data: png },
        ],
      },
      120_000,
    )
    console.log('\nimage prompt accepted:', JSON.stringify(answer))
  } catch (error) {
    console.log('\nimage prompt REJECTED:', error.message.slice(0, 600))
  }
} catch (error) {
  console.log('\nfailed:', error.message.slice(0, 800))
} finally {
  child.kill('SIGKILL')
  if (stderr.trim().length > 0) console.log('\nstderr tail:', stderr.trim().slice(-400))
}
