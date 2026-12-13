/**
 * The MCP child mounted into an ACP agent: it forwards `tools/list` and
 * `tools/call` to the loopback endpoint, and a `notifications/cancelled` from
 * the agent must abort the call in flight instead of leaving the tool running.
 *
 *   node test/mcp-bridge.mjs
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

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

const token = randomBytes(12).toString('hex')
const script = fileURLToPath(new URL('../lib/mcp-bridge.js', import.meta.url))
let aborted = false
const called = []

const host = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.searchParams.get('token') !== token) {
    res.writeHead(401).end('{}')
    return
  }
  if (url.pathname === '/list') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ tools: [{ name: 'dsh_echo', description: 'echo', inputSchema: { type: 'object' } }] }))
    return
  }
  if (url.pathname === '/call') {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      called.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      // A slow tool: the cancel has to arrive before this would answer.
      const timer = setTimeout(() => {
        if (res.writableEnded || res.destroyed) return
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ text: 'finished', isError: false }))
      }, 2000)
      res.on('close', () => {
        if (!res.writableEnded) {
          aborted = true
          clearTimeout(timer)
        }
      })
    })
    return
  }
  res.writeHead(404).end('{}')
})

const port = await new Promise((resolve) => host.listen(0, '127.0.0.1', () => resolve(host.address().port)))
const child = spawn(process.execPath, [script, `http://127.0.0.1:${port}`, token, 'session-x'], {
  stdio: ['pipe', 'pipe', 'inherit'],
})

let buffer = ''
let nextId = 1
const waiting = new Map()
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
    const entry = waiting.get(message.id)
    if (entry !== undefined) {
      waiting.delete(message.id)
      entry(message)
    }
  }
})

const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const request = (method, params, timeoutMs = 5000) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs)
    waiting.set(id, (message) => {
      clearTimeout(timer)
      if (message.error !== undefined) reject(new Error(JSON.stringify(message.error)))
      else resolve(message.result)
    })
    send({ id, method, params })
  })

try {
  const init = await request('initialize', { protocolVersion: '2024-11-05' })
  check('初始化声明 tools', init.capabilities, { tools: { listChanged: false } })

  const list = await request('tools/list', {})
  check('列表原样转发', list.tools.map((tool) => tool.name), ['dsh_echo'])

  const callId = nextId
  const call = request('tools/call', { name: 'dsh_echo', arguments: { text: 'hi' } })
  await new Promise((resolve) => setTimeout(resolve, 150))
  send({ method: 'notifications/cancelled', params: { requestId: callId, reason: 'user stopped' } })
  const result = await call
  check('取消后以错误结束', result.isError, true)
  check('错误说明是取消', result.content[0].text, '调用已取消')
  await new Promise((resolve) => setTimeout(resolve, 200))
  check('host 侧也停止了', aborted, true)
  check('调用确实发出过', called[0]?.name, 'dsh_echo')
} catch (error) {
  console.log('FAIL', error.message)
  process.exitCode = 1
} finally {
  child.kill('SIGKILL')
  host.close()
}

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
