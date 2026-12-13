#!/usr/bin/env node
/**
 * A minimal ACP agent: handshake plus one `session/new` answer.
 *
 * Shaped like OpenCode and Doubao — the models carry no per-model levels and
 * the thinking depth is a session-wide `thought_level` option. The tests use it
 * to prove that a channel nobody has put through settings-page discovery still
 * surfaces those levels, which is what a fresh phone install looks like.
 *
 * `FAKE_ACP_STARTS`, when set, gets one line per process start so a test can
 * prove the catalogue is read once rather than once per model.
 */

import { appendFileSync } from 'node:fs'

if (process.env.FAKE_ACP_STARTS) appendFileSync(process.env.FAKE_ACP_STARTS, 'start\n')

const MODELS = [
  { value: 'model-a', name: 'Model A' },
  { value: 'model-b', name: 'Model B' },
]

function answer(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function handle(message) {
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    answer({
      id: message.id,
      result: {
        protocolVersion: 2,
        agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } },
      },
    })
    return
  }
  if (message.method === 'session/new') {
    answer({
      id: message.id,
      result: {
        sessionId: 'fake-session',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue: 'model-a',
            options: MODELS,
          },
          {
            id: 'thought_level',
            name: 'Thinking',
            category: 'thought_level',
            currentValue: 'medium',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
        modes: { availableModes: [], currentModeId: 'default' },
      },
    })
    return
  }
  answer({ id: message.id, error: { code: -32601, message: `unknown ${message.method}` } })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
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
    handle(message)
  }
})
