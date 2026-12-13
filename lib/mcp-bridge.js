/**
 * MCP stdio server mounted into an ACP agent: the agent's tool calls come here
 * and are forwarded to the harness's loopback endpoint, which owns the Agent,
 * the approvals and the session log.
 *
 * Started as `node mcp-bridge.js <url> <token> <sessionId>`. It knows nothing
 * about tools; the harness answers `tools/list` and executes `tools/call`.
 */

const [url, token, session] = process.argv.slice(2)

let buffer = ''
let nextId = 1
/** Calls in flight, so an MCP cancel can stop the tool the harness is running. */
const inflight = new Map()

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const endpoint = (path) => `${url}${path}?token=${encodeURIComponent(token)}&session=${encodeURIComponent(session ?? '')}`

/**
 * Ask the harness for something.
 * @param path - `/list` or `/call`.
 * @param body - JSON payload for POST.
 * @param signal - cancellation from the agent.
 */
const ask = async (path, body, signal) => {
  const response = await fetch(endpoint(path), {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = { error: text }
  }
  if (!response.ok) throw new Error(parsed?.error ?? `HTTP ${response.status}`)
  return parsed
}

const handle = async (message) => {
  const { id, method, params } = message

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'dsh-tools', version: '1.0.0' },
      },
    })
    return
  }

  if (method === 'notifications/initialized') return
  if (method === 'notifications/cancelled') {
    // The agent gave up on a tool (a stopped turn, a timeout). Stopping the
    // harness side too matters: a shell command that keeps running after
    // "stop" is the difference between a cancel and a suggestion.
    inflight.get(params?.requestId)?.abort()
    return
  }

  if (method === 'tools/list') {
    try {
      const listed = await ask('/list')
      send({ jsonrpc: '2.0', id, result: { tools: listed.tools ?? [] } })
    } catch (error) {
      send({ jsonrpc: '2.0', id, result: { tools: [] } })
    }
    return
  }

  if (method === 'tools/call') {
    const name = String(params?.name ?? '')
    const controller = new AbortController()
    if (id !== undefined) inflight.set(id, controller)
    try {
      const answer = await ask('/call', { name, arguments: params?.arguments ?? {} }, controller.signal)
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: answer.text === '' ? '(没有输出)' : answer.text }],
          isError: answer.isError === true,
        },
      })
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: controller.signal.aborted ? '调用已取消' : String(error?.message ?? error) }],
          isError: true,
        },
      })
    } finally {
      if (id !== undefined) inflight.delete(id)
    }
    return
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
}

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
    nextId += 1
    handle(message).catch(() => {
      if (message.id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: 'bridge failed' }], isError: true },
        })
      }
    })
  }
})
