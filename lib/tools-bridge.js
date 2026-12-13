/**
 * The harness side of the tool bridge: a loopback HTTP endpoint that exposes
 * `ctx.tools` to an ACP agent through MCP.
 *
 * Why a socket instead of running tools in the MCP child: a tool call has to
 * carry the Agent, its approvals, its cwd and its logging step. Only the host
 * process has those, so the child forwards and the host executes.
 *
 * The endpoint is bound to 127.0.0.1 with a per-process token; the MCP child
 * receives both on its command line, which is the one channel every ACP agent
 * passes through unchanged.
 */

import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * How long one bridged tool call may run before the agent is told it failed.
 *
 * A call waiting on an approval nobody answers otherwise holds the agent's whole
 * turn: the transcript shows thinking, the user sees no answer, and nothing says
 * why. An error at least lets the agent finish and explain.
 */
const CALL_TIMEOUT_MS = 180_000

/**
 * Append one finished tool call to a log a person can read.
 * @param entry - what ran, how long, and whether it failed.
 */
function noteCall(entry) {
  try {
    const dir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cv-code')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    appendFileSync(join(dir, 'tool-calls.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  } catch {
    // Diagnostics must never affect the call.
  }
}

/** Names the agent sees. The prefix keeps DSH tools distinguishable from its own. */
const PREFIX = 'dsh_'

/**
 * Write one agent tool call into the session log, the way a directly-wired model
 * would appear.
 *
 * T3 Code keeps a tool call as a transcript entry of its own. The equivalent here
 * is a `tool/call` event plus a `tool/result` surface event: that pair is what the
 * harness renders as a card, and it is the only way an agent's private tools
 * become visible at all.
 * @param input - session, call identity and outcome.
 */
export function appendAgentTool(input) {
  const sessions = sessionAccess?.sessions
  const session = sessions?.get?.(input.sessionId)
  if (session === undefined) return
  let position
  try {
    position = stepOfSession(session)
  } catch {
    return
  }
  if (position === undefined) return
  const callId = String(input.callId)
  try {
    if (input.phase === 'call') {
      session.append('tool/call', {
        turn: position.turn,
        step: position.step,
        callId,
        name: String(input.name ?? 'agent tool'),
        arguments: JSON.stringify(input.arguments ?? {}),
      })
      return
    }
    session.append(
      'tool/result',
      {
        turn: position.turn,
        step: position.step,
        message: {
          id: `msg_${callId}`,
          role: 'tool',
          source: { kind: 'tool', callId },
          toolCallId: callId,
          ...(input.isError === true ? { isError: true } : {}),
          content: [{ type: 'text', text: String(input.output ?? '') }],
        },
      },
      { surfaceOp: 'append' },
    )
  } catch {
    // A rejected append must not break the turn; the line in the transcript and
    // the log file still say what happened.
  }
}

/**
 * Run one harness tool on behalf of the agent.
 *
 * This is the seam T3 Code uses for `fs/read_text_file` and `fs/write_text_file`:
 * the agent asks, the client executes, so the call carries this session's
 * approvals and lands in its log instead of happening inside the agent.
 * @param input - session, tool name and arguments.
 * @returns `{ isError, text }`.
 */
export async function runHarnessTool(input) {
  const tools = sessionAccess?.tools
  if (tools === undefined) return { isError: true, text: 'harness tools unavailable' }
  const agent = sessionAccess?.agents?.get?.(input.sessionId)
  const session = sessionAccess?.sessions?.get?.(input.sessionId)
  let position
  try {
    position = session === undefined ? undefined : stepOfSession(session)
  } catch {
    position = undefined
  }
  try {
    const outcome = await tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: `acp_${Date.now().toString(36)}`,
          name: input.name,
          arguments: JSON.stringify(input.arguments ?? {}),
        },
      ],
      signal: AbortSignal.timeout(180_000),
      ...(agent === undefined ? {} : { agent }),
      ...(position === undefined ? {} : { log: position }),
    })
    const result = outcome?.results?.[0]
    const text = Array.isArray(result?.content)
      ? result.content
          .map((block) => (block?.type === 'text' ? block.text : ''))
          .join('\n')
          .trim()
      : ''
    return { isError: result?.isError === true, text }
  } catch (error) {
    return { isError: true, text: String(error?.message ?? error) }
  }
}

/**
 * The turn/step positions recorded in one session.
 * @param session - a live session.
 * @returns `{ turn, step }` when a step is open.
 */
function stepOfSession(session) {
  const events = session.ownEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'step/start' && event?.type !== 'step/end') continue
    const turn = event.data?.turn
    const step = event.data?.step
    if (Number.isInteger(turn) && Number.isInteger(step)) return { turn, step }
  }
  return undefined
}

let current

/** Session accessors, installed by the plugin so tool events can be written. */
let sessionAccess

/**
 * Give the bridge a way to write into the session log.
 * @param access - `{ sessions, agents }` as resolved by the plugin.
 */
export function setSessionAccessors(access) {
  sessionAccess = { ...access, tools: access?.tools }
}

/**
 * Publish the live bridge for the ACP layer.
 * @param bridge - endpoint description, or undefined when bridging is off.
 */
export function setToolsBridge(bridge) {
  current = bridge
}

/**
 * The bridge ACP sessions should mount, if any.
 * @returns `{ url, token, command, args }` or undefined.
 */
export function toolsBridge() {
  return current
}

/**
 * Start the loopback endpoint.
 * @param services - `{ tools, agents?, sessions? }`: the registries this plugin
 *   resolved optionally, so a profile missing one still starts.
 * @returns `{ url, token, close }`.
 */
export function startToolsBridge(services) {
  const ctx = services
  const token = randomBytes(24).toString('hex')

  /** Resolve the Agent that owns one ACP session, so approvals and logs land in it. */
  const agentOf = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    try {
      return ctx.agents?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  /** Last known step position per session, so a long log is scanned once. */
  const stepCache = new Map()

  /**
   * The turn and step the session is currently inside.
   *
   * `ctx.tools.execute` writes `tool/call` and `tool/result` only when it is told
   * which step they belong to; without that the call happens and leaves no trace
   * in the transcript, which is the difference between "it ran a tool" and "the
   * user can see that it ran a tool". The newest step boundary in the log is the
   * one the turn is in.
   * @param sessionId - the ACP session's harness id.
   * @returns `{ turn, step }` when a step is open.
   */
  const stepOf = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    let session
    try {
      session = ctx.sessions?.get?.(sessionId)
    } catch {
      return undefined
    }
    if (session === undefined) return undefined
    let events
    try {
      events = session.ownEvents?.() ?? []
    } catch {
      return undefined
    }
    const cached = stepCache.get(sessionId)
    if (cached !== undefined && cached.length === events.length) return cached.position
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'step/start' && event?.type !== 'step/end') continue
      const turn = event.data?.turn
      const step = event.data?.step
      if (Number.isInteger(turn) && Number.isInteger(step)) {
        const position = { turn, step }
        stepCache.set(sessionId, { length: events.length, position })
        return position
      }
    }
    return undefined
  }

  /** One ToolDefinition as an MCP tool. */
  const asMcpTool = (definition) => ({
    name: `${PREFIX}${definition.name}`,
    description: definition.description ?? definition.name,
    inputSchema: definition.parameters ?? { type: 'object', properties: {} },
  })

  /** Render whatever a tool returned as text an MCP client can show. */
  const asText = (result) => {
    const parts = []
    for (const block of result?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    if (parts.length > 0) return parts.join('\n')
    if (result?.value !== undefined) return JSON.stringify(result.value)
    if (result?.error?.message !== undefined) return result.error.message
    return ''
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.searchParams.get('token') !== token) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"bad token"}')
      return
    }

    const sessionId = url.searchParams.get('session') ?? ''
    const agent = agentOf(sessionId)

    if (url.pathname === '/list') {
      let tools = []
      try {
        tools = ctx.tools.getAll(agent) ?? []
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(error?.message ?? error) }))
        return
      }
      // The bridge's own plugin tool would let the agent call itself.
      const list = tools
        .filter((definition) => definition.name !== 'cv_code' && definition.deferLoading !== true)
        .map(asMcpTool)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ tools: list }))
      return
    }

    if (url.pathname === '/call' && req.method === 'POST') {
      const chunks = []
      // The MCP child aborts its fetch when the agent cancels a tool. That
      // closes this response early, and the tool itself has to stop: a shell
      // command that keeps running past "stop" is not a cancel.
      const abandon = new AbortController()
      let answered = false
      res.on('close', () => {
        if (!res.writableEnded && !answered) abandon.abort()
      })
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const finish = (status, payload) => {
          if (answered) return
          answered = true
          if (res.writableEnded || res.destroyed) return
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          finish(400, { error: 'bad json' })
          return
        }
        const name = String(body?.name ?? '')
        if (!name.startsWith(PREFIX)) {
          finish(400, { error: `not a bridged tool: ${name}` })
          return
        }
        const args = body?.arguments ?? {}
        const position = stepOf(sessionId)
        const started = Date.now()
        const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS)
        const signal =
          typeof AbortSignal.any === 'function' ? AbortSignal.any([timeout, abandon.signal]) : timeout
        ctx.tools
          .execute({
            calls: [
              {
                type: 'tool-call',
                id: `mcp_${randomBytes(8).toString('hex')}`,
                name: name.slice(PREFIX.length),
                arguments: JSON.stringify(args),
              },
            ],
            signal,
            ...(agent === undefined ? {} : { agent }),
            ...(position === undefined ? {} : { log: position }),
          })
          .then((outcome) => {
            const result = outcome?.results?.[0]
            const text = asText(result)
            noteCall({
              at: new Date().toISOString(),
              session: sessionId,
              tool: name,
              ms: Date.now() - started,
              isError: result?.isError === true,
              textHead: text.slice(0, 120),
            })
            finish(200, {
              isError: result?.isError === true,
              text,
            })
          })
          .catch((error) => {
            const text = String(error?.message ?? error)
            noteCall({
              at: new Date().toISOString(),
              session: sessionId,
              tool: name,
              ms: Date.now() - started,
              isError: true,
              textHead: text.slice(0, 160),
            })
            finish(500, { isError: true, text })
          })
      })
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not found"}')
  })

  const listening = new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })

  return {
    token,
    ready: listening.then((port) => `http://127.0.0.1:${port}`),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
      }),
  }
}
