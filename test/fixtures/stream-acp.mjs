#!/usr/bin/env node
/**
 * A stand-in ACP agent for the ordering test: one turn that thinks, writes, runs
 * a tool, then thinks and answers again.
 *
 * Shaped like the vendors' own clients — thought chunks, message chunks, a
 * `tool_call` that reports itself twice, then the final answer — because that
 * shape is what decides where a bridged turn draws its cards.
 */

const SESSION = 'stream-session'

/** Write one line of JSON-RPC. */
function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

/** One `session/update` notification. */
function update(updateBody) {
  send({ method: 'session/update', params: { sessionId: SESSION, update: updateBody } })
}

function thought(text) {
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
}

function message(text) {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
}

/** The whole turn, in the order a real agent reports it. */
function runTurn() {
  thought('先想一想。')
  message('我跑一下测试。')
  // Shaped like CodeBuddy: the input arrives on an early `pending` notice
  // and is omitted from the later `in_progress` / `completed` ones.
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-1',
    title: 'Bash', // CodeBuddy reports its runner with a capital B
    kind: 'execute',
    status: 'pending',
    rawInput: '{"command":"npm test"}',
  })
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-1',
    status: 'in_progress',
  })
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-1',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
  })
  thought('看结果还行。')
  message('全部通过。')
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
    let request
    try {
      request = JSON.parse(line)
    } catch {
      continue
    }
    if (request.id === undefined) continue
    if (request.method === 'initialize') {
      send({
        id: request.id,
        result: {
          protocolVersion: 2,
          agentCapabilities: { promptCapabilities: { image: false, embeddedContext: false } },
        },
      })
      continue
    }
    if (request.method === 'session/new') {
      send({
        id: request.id,
        result: { sessionId: SESSION, modes: { availableModes: [], currentModeId: 'default' } },
      })
      continue
    }
    if (request.method === 'session/prompt') {
      runTurn()
      send({ id: request.id, result: { stopReason: 'end_turn' } })
      continue
    }
    if (request.method === 'session/close') {
      send({ id: request.id, result: {} })
      continue
    }
    send({ id: request.id, error: { code: -32601, message: `unknown ${request.method}` } })
  }
})
