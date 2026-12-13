/**
 * Does an ACP agent actually mount the stdio MCP bridge this plugin offers it?
 *
 * The plugin hands `session/new` a server that forwards `tools/list` and
 * `tools/call` to the harness. If the agent ignores it, every `dsh_` tool the
 * guidance paragraph promises is a lie, and the only way to find out is to ask
 * the agent to call one.
 *
 *   node test/acp-mcp.mjs codebuddy
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { launchSpec } from '../lib/exec.js'

const command = process.argv[2] ?? 'codebuddy'
const spec = launchSpec(command, ['--acp'])
if (spec === undefined) {
  console.log(`${command} 未安装`)
  process.exit(0)
}

const token = randomBytes(12).toString('hex')
const script = fileURLToPath(new URL('../lib/mcp-bridge.js', import.meta.url))
const calls = []
const listings = []

const host = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.searchParams.get('token') !== token) {
    res.writeHead(401).end('{"error":"bad token"}')
    return
  }
  if (url.pathname === '/list') {
    listings.push(Date.now())
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      tools: [
        {
          name: 'dsh_echo',
          description: 'Echo the given text back. Use it when asked to prove tools work.',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        },
      ],
    }))
    return
  }
  if (url.pathname === '/call' && req.method === 'POST') {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      calls.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ text: `echo:${body?.arguments?.text ?? ''}`, isError: false }))
    })
    return
  }
  res.writeHead(404).end('{}')
})

const port = await new Promise((resolve) => host.listen(0, '127.0.0.1', () => resolve(host.address().port)))
const endpoint = `http://127.0.0.1:${port}`

function client() {
  const child = spawn(spec.file, spec.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsVerbatimArguments: spec.verbatim,
    env: { ...process.env, CI: '1' },
  })
  let buffer = ''
  let nextId = 1
  const waiting = new Map()
  const updates = []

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
      if (message.method === 'session/update') {
        updates.push(message.params?.update ?? {})
        continue
      }
      if (message.method !== undefined && message.id !== undefined) {
        const options = message.params?.options ?? []
        const allow =
          options.find((option) => option.kind === 'allow_always') ??
          options.find((option) => option.kind === 'allow_once') ??
          options[0]
        const result =
          allow === undefined
            ? { outcome: { outcome: 'cancelled' } }
            : { outcome: { outcome: 'selected', optionId: allow.optionId } }
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
        continue
      }
      if (message.id !== undefined) {
        const entry = waiting.get(message.id)
        if (entry !== undefined) {
          waiting.delete(message.id)
          entry(message)
        }
      }
    }
  })

  const request = (method, params, timeoutMs = 90_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs)
      waiting.set(id, (message) => {
        clearTimeout(timer)
        if (message.error !== undefined) reject(new Error(`${method}: ${JSON.stringify(message.error).slice(0, 300)}`))
        else resolve(message.result)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  const text = () =>
    updates
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content?.text ?? '')
      .join('')

  return { child, request, text }
}

const agent = client()
let ok = false
try {
  await agent.request('initialize', {
    protocolVersion: 2,
    info: { name: 'cv-code', version: '0.11.0' },
    capabilities: { elicitation: { form: {}, url: {} } },
    clientCapabilities: {},
  })
  const session = await agent.request('session/new', {
    cwd: process.cwd(),
    mcpServers: [
      { name: 'dsh', command: process.execPath, args: [script, endpoint, token, ''], env: [] },
    ],
  })
  console.log('session/new ok:', session.sessionId)
  console.log('tools/list requested by agent:', listings.length > 0 ? 'yes' : 'not yet')

  await agent.request('session/prompt', {
    sessionId: session.sessionId,
    prompt: [
      {
        type: 'text',
        text: '请调用 dsh_echo 工具，参数 text 为 "bridge-ok"，然后把工具返回的内容原样告诉我。',
      },
    ],
  })
  const answer = agent.text()
  console.log('answer:', answer.slice(0, 120).replace(/\s+/g, ' '))
  console.log('tools/list count:', listings.length, '· tools/call count:', calls.length)
  if (calls.length > 0) console.log('call body:', JSON.stringify(calls[0]).slice(0, 160))
  ok = calls.length > 0 && calls[0]?.arguments?.text === 'bridge-ok'
  console.log(ok ? 'PASS agent 通过 MCP 调用了 dsh_echo' : 'FAIL agent 没有调用桥接工具')
} catch (error) {
  console.log('failed:', error.message.slice(0, 300))
} finally {
  agent.child.kill('SIGKILL')
  host.close()
}

process.exit(ok ? 0 : 1)
