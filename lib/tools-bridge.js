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
 * Append the tool names one `/list` served.
 *
 * A bridged agent can only call what it was handed, and the harness registers
 * some tools per agent scope rather than globally — so "the agent says it has no
 * computer tool" has to be answerable from a log instead of from a guess.
 * @param entry - session, resolved agent, and the names actually served.
 */
function noteToolList(entry) {
  try {
    const dir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cv-code')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    appendFileSync(join(dir, 'tool-list.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  } catch {
    // Diagnostics must never affect serving the list.
  }
}

/**
 * Tool calls this bridge has already announced, per session.
 *
 * ACP reports one call several times as it moves from pending to running to
 * done, and every write below has to happen exactly once per call: a second
 * `tool/call` for one id is as unreadable as a missing one.
 */
const openCalls = new Map()

/** The tracked calls of one session. */
function callsOf(sessionId) {
  let calls = openCalls.get(sessionId)
  if (calls === undefined) {
    calls = new Map()
    openCalls.set(sessionId, calls)
  }
  return calls
}

/**
 * Calls an agent announced without saying anything about them, per session.
 *
 * CodeBuddy and OpenCode run their own tools: the update that opens a call
 * carries a title and no input at all, and the command only shows up later as a
 * `terminal/create`. Writing the card straight away put `{}` in the transcript
 * for every such call, so the card now waits for the one thing worth showing.
 */
const pendingCalls = new Map()

/** The pending calls of one session. */
function pendingOf(sessionId) {
  let pending = pendingCalls.get(sessionId)
  if (pending === undefined) {
    pending = new Map()
    pendingCalls.set(sessionId, pending)
  }
  return pending
}

/** Whether an argument object carries anything a card can show. */
function hasArguments(value) {
  if (value === null || typeof value !== 'object') return false
  return Object.keys(value).length > 0
}

const INTERRUPTED_TOOL_TEXT =
  'The tool call was interrupted before its result was recorded. Retry it if it is still needed.'

/** Whether this bridge already wrote a `tool/call` for one id. */
function hasToolCall(session, callId) {
  let events
  try {
    events = session.ownEvents?.() ?? []
  } catch {
    return false
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'tool/call' || event.data?.callId !== callId) continue
    return true
  }
  return false
}

/** Whether this bridge already wrote a `tool/result` for one id. */
function hasToolResult(session, callId) {
  let events
  try {
    events = session.ownEvents?.() ?? []
  } catch {
    return false
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'tool/result' || event.data?.message?.toolCallId !== callId) continue
    return true
  }
  return false
}

/** The provider and model the session is currently asking, for a message source. */
function modelOfSession(session) {
  let events
  try {
    events = session.ownEvents?.() ?? []
  } catch {
    return undefined
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'request/header') continue
    const config = event.data?.header?.config
    const provider = typeof config?.provider === 'string' ? config.provider : ''
    if (provider.length === 0) continue
    const model = typeof config?.model === 'string' && config.model.length > 0 ? config.model : 'unknown'
    return { provider, model }
  }
  return undefined
}

/**
 * Announce one agent tool call as the assistant message that requested it.
 *
 * The session format requires every `tool/call` to be preceded, in the same
 * step, by an `assistant/message` whose content carries the matching
 * `tool-call` block. A directly wired model writes that message; an ACP agent
 * runs its own tools and has no harness message to hang them on, so a bare
 * `tool/call` here would leave the session log unreadable from that turn on —
 * the whole session then fails to load with "has no advertised tool lifecycle".
 * This writes the advertisement the format needs, once per call.
 * @param input - session, call identity and the arguments the agent sent.
 * @returns `{ session, position, entry }` when the call may be written, or
 *   undefined when this session has no open step (nothing may be written then).
 */
function announceAgentTool(input) {
  const session = sessionAccess?.sessions?.get?.(input.sessionId)
  if (session === undefined) return undefined
  let position
  try {
    position = stepOfSession(session)
  } catch {
    return undefined
  }
  if (position === undefined) return undefined
  const callId = String(input.callId)
  const calls = callsOf(input.sessionId)
  const known = calls.get(callId)
  if (known !== undefined) return { session, position: known.position, entry: known, fresh: false }
  const name = String(input.name ?? 'agent tool')
  const args = JSON.stringify(input.arguments ?? {})
  const model = modelOfSession(session)
  try {
    session.append(
      'assistant/message',
      {
        turn: position.turn,
        step: position.step,
        stream: [],
        message: {
          id: `msg_${callId}_call`,
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name, arguments: args }],
          source: { kind: 'model', provider: model?.provider ?? 'acp', model: model?.model ?? 'unknown' },
        },
      },
      { surfaceOp: 'append' },
    )
  } catch {
    return undefined
  }
  const entry = { position, name, arguments: args, started: false }
  calls.set(callId, entry)
  return { session, position, entry, fresh: true }
}

/**
 * Write the advertisement and the `tool/call` of one agent tool call.
 * @param input - session, call identity, label and arguments.
 * @returns the announcement, or undefined when nothing could be written.
 */
function writeAgentCall(input) {
  const announced = announceAgentTool(input)
  if (announced === undefined) return undefined
  const { session, position, entry } = announced
  const callId = String(input.callId)
  try {
    if (!entry.started) {
      session.append('tool/call', {
        turn: position.turn,
        step: position.step,
        callId,
        name: entry.name,
        arguments: entry.arguments,
      })
      entry.started = true
    }
  } catch {
    return undefined
  }
  return announced
}

/**
 * Write the `tool/result` that closes one agent tool call.
 * @param input - session, call identity and outcome.
 */
function writeAgentResult(input) {
  const announced = writeAgentCall(input)
  if (announced === undefined) return
  const { session, position } = announced
  const callId = String(input.callId)
  try {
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
    callsOf(input.sessionId).delete(callId)
  } catch {
    // A rejected append must not break the turn; the line in the transcript and
    // the log file still say what happened. An announced call that never got its
    // result is closed by closeAgentTools before the step ends.
  }
}

/**
 * Write one agent tool call into the session log, the way a directly-wired model
 * would appear.
 *
 * T3 Code keeps a tool call as a transcript entry of its own. The equivalent here
 * is an advertisement plus a `tool/call` event plus a `tool/result` surface
 * event: that trio is what the harness renders as a card, and it is the only way
 * an agent's private tools become visible at all.
 *
 * A call whose update carried no input is held instead of written: the card
 * waits for `attachAgentCommand` or for the result, so it never claims the agent
 * ran `{}`.
 * @param input - session, call identity and outcome.
 */
export function appendAgentTool(input) {
  const callId = String(input.callId)
  const pending = pendingOf(input.sessionId)
  if (input.phase === 'call') {
    if (pending.has(callId) || callsOf(input.sessionId).has(callId)) return
    if (!hasArguments(input.arguments)) {
      pending.set(callId, { name: String(input.name ?? 'agent tool') })
      return
    }
    writeAgentCall(input)
    return
  }
  const held = pending.get(callId)
  if (held !== undefined) {
    pending.delete(callId)
    if (!callsOf(input.sessionId).has(callId)) {
      writeAgentCall({ ...input, name: held.name, arguments: held.arguments ?? {} })
    }
  }
  writeAgentResult(input)
}

/**
 * Give one held call the command line it is about to run.
 *
 * The agent announced a command runner and told us nothing else; the command
 * itself arrives as a `terminal/create` a moment later. This is the only place
 * that command exists on this side, so it is also the only way the card can say
 * what ran.
 * @param sessionId - the harness session whose turn is open.
 * @param command - the command line the agent asked to run.
 * @returns whether a held call took it.
 */
export function attachAgentCommand(sessionId, command) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false
  const text = typeof command === 'string' ? command.trim() : ''
  if (text.length === 0) return false
  const pending = pendingCalls.get(sessionId)
  if (pending === undefined || pending.size === 0) return false
  const entries = [...pending.entries()]
  const runner = /bash|shell|powershell|exec|terminal|command|run/i
  // A runner's name says what it is; anything else has to be unambiguous.
  const chosen =
    [...entries].reverse().find(([, entry]) => runner.test(entry.name)) ??
    (entries.length === 1 ? entries[0] : undefined)
  if (chosen === undefined) return false
  const [callId, entry] = chosen
  pending.delete(callId)
  entry.arguments = { command: text }
  return writeAgentCall({ sessionId, callId, name: entry.name, arguments: entry.arguments }) !== undefined
}

/**
 * Close every announced call this session still has open, as an interrupted
 * result.
 *
 * An advertisement that never receives a call/result pair leaves the step's tool
 * lifecycle unresolved, and the harness refuses to load a log like that. The ACP
 * turn calls this before it ends, so a cancelled or crashed agent still leaves a
 * readable session behind.
 * @param sessionId - the harness session whose turn is ending.
 * @returns how many calls were closed.
 */
export function closeAgentTools(sessionId) {
  const pending = pendingCalls.get(sessionId)
  if (pending !== undefined && pending.size > 0) {
    // A call still waiting for its command never reached the transcript. Write
    // it now as an unfinished one, so a turned-off agent still leaves a readable
    // record of what it started instead of silence.
    for (const [callId, entry] of pending) {
      announceAgentTool({
        sessionId,
        callId,
        name: entry.name,
        arguments: entry.arguments ?? {},
      })
    }
    pending.clear()
  }
  const calls = openCalls.get(sessionId)
  if (calls === undefined || calls.size === 0) {
    pendingCalls.delete(sessionId)
    return 0
  }
  const session = sessionAccess?.sessions?.get?.(sessionId)
  let position
  try {
    position = session === undefined ? undefined : stepOfSession(session)
  } catch {
    position = undefined
  }
  let closed = 0
  for (const [callId, entry] of [...calls]) {
    calls.delete(callId)
    if (session === undefined || position === undefined || !samePosition(position, entry.position)) continue
    try {
      if (!entry.started && !hasToolCall(session, callId)) {
        session.append('tool/call', {
          turn: position.turn,
          step: position.step,
          callId,
          name: entry.name,
          arguments: entry.arguments,
        })
        entry.started = true
      }
      if (hasToolResult(session, callId)) continue
      session.append(
        'tool/result',
        {
          turn: position.turn,
          step: position.step,
          message: {
            id: `msg_${callId}_interrupted`,
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            isError: true,
            content: [{ type: 'text', text: INTERRUPTED_TOOL_TEXT }],
          },
        },
        { surfaceOp: 'append' },
      )
      closed += 1
    } catch {
      // Closing is best effort; a step that already ended cannot be repaired here.
    }
  }
  pendingCalls.delete(sessionId)
  return closed
}

/** Whether two `{ turn, step }` positions are the same one. */
function samePosition(left, right) {
  return left?.turn === right?.turn && left?.step === right?.step
}

/**
 * The newest `{ turn, step }` one session has recorded.
 *
 * The harness writes `step/start` before the step's stream is opened, so this is
 * the step a chunk written right now would belong to. Used to tell "the harness
 * has moved on" from "it is still closing the step I just ended".
 * @param sessionId - the harness session.
 * @returns that position, or undefined when no step is recorded.
 */
export function stepPosition(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  const session = sessionAccess?.sessions?.get?.(sessionId)
  if (session === undefined) return undefined
  let events
  try {
    events = session.ownEvents?.() ?? []
  } catch {
    return undefined
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'step/start' && event?.type !== 'step/end') continue
    const turn = event.data?.turn
    const step = event.data?.step
    if (Number.isInteger(turn) && Number.isInteger(step)) return { turn, step }
  }
  return undefined
}

/**
 * Wait until the session is inside a different step than `from`.
 *
 * A boundary is only a request: the harness opens the next step after it has
 * read the current one to its end, and everything written before that lands in
 * the step that is about to close. Pausing here is what lets the turn put a
 * tool card into a step of its own instead of the step that is streaming text.
 * @param sessionId - the harness session whose turn is open.
 * @param from - the position the caller just ended.
 * @param timeoutMs - how long to wait before continuing anyway.
 * @returns the new position, or undefined when it never came.
 */
export async function waitForStepChange(sessionId, from, timeoutMs = 1000) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  // Nothing recorded to move away from: proceeding is better than stalling a
  // turn on a session that does not report steps.
  if (from === undefined) return undefined
  const budget = Number.isFinite(timeoutMs) ? timeoutMs : 1000
  const deadline = Date.now() + budget
  for (;;) {
    const now = stepPosition(sessionId)
    if (now !== undefined && !samePosition(now, from)) return now
    if (Date.now() >= deadline) return undefined
    // A boundary is a few-millisecond hop; the poll is only here because the
    // session exposes its log, not a subscription.
    await new Promise((resolve) => setTimeout(resolve, 4))
  }
}

/**
 * The newest sequence number one session has written.
 * @param sessionId - the harness session.
 * @returns that sequence, or 0 when the session is unknown.
 */
export function latestSeq(sessionId) {
  const session = sessionAccess?.sessions?.get?.(sessionId)
  if (session === undefined) return 0
  let events
  try {
    events = session.ownEvents?.() ?? []
  } catch {
    return 0
  }
  let seq = 0
  for (const event of events) {
    if (typeof event?.seq === 'number' && event.seq > seq) seq = event.seq
  }
  return seq
}

/**
 * Whether the user said something after `fromSeq` while this turn was running.
 *
 * A message sent mid-turn is a durable inbox splice, and the harness only reads
 * that queue at a turn or step boundary. A directly-wired model reaches one at
 * its next step; an ACP agent runs a whole turn inside one prompt and never
 * does, so the message sat in the queue until the agent had finished everything.
 * @param sessionId - the harness session whose turn is open.
 * @param fromSeq - the last sequence already accounted for.
 * @returns the newest sequence, and whether a person's message arrived after it.
 */
export function steerSince(sessionId, fromSeq) {
  const base = typeof fromSeq === 'number' ? fromSeq : 0
  const session = sessionAccess?.sessions?.get?.(sessionId)
  if (session === undefined) return { seq: base, steer: false }
  let events
  try {
    events = session.ownEvents?.() ?? []
  } catch {
    return { seq: base, steer: false }
  }
  let seq = base
  let steer = false
  for (const event of events) {
    if (typeof event?.seq !== 'number' || event.seq <= base) continue
    if (event.seq > seq) seq = event.seq
    if (event.type !== 'agent/inbox/spliced') continue
    const inserted = event.data?.inserted
    if (!Array.isArray(inserted)) continue
    // Runtime context rides the same queue; only a person's message is a steer.
    if (inserted.some((message) => message?.source?.kind === 'user')) steer = true
  }
  return { seq, steer }
}

/** Hands out distinct identities for the continuation messages this bridge queues. */
let continuationSeq = 0

/**
 * Ask the harness to open the next step of this turn.
 *
 * The chat layer anchors exactly one assistant node per step at that step's
 * first visible chunk, and every tool card is a node of its own anchored at its
 * `tool/call`. A turn that runs all of its rounds inside one step can therefore
 * only ever draw its thinking above its cards. A native model gets a step per
 * model round; this is how a bridged one gets the same thing, without touching
 * the agent: the prompt keeps running and the next step reads its next slice.
 *
 * The message is `runtime-context`, which the harness never writes into the
 * transcript as a user turn — it only opens the step.
 * @param sessionId - the harness session whose turn is open.
 * @param text - what the queued step is for, visible in the log's inbox.
 * @returns `accepted`, plus why not when it was refused — a silent `false` is
 *   indistinguishable from "the split never ran" once it reaches a log.
 */
export function continueStep(sessionId, text) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { accepted: false, reason: 'no-session-id' }
  }
  const agent = sessionAccess?.agents?.get?.(sessionId)
  if (agent === undefined) return { accepted: false, reason: 'no-agent' }
  if (typeof agent.inject !== 'function') return { accepted: false, reason: 'no-inject' }
  const session = sessionAccess?.sessions?.get?.(sessionId)
  if (!turnOpen(session)) return { accepted: false, reason: 'turn-closed' }
  const before = latestSeq(sessionId)
  continuationSeq += 1
  const id = `cvcode_${Date.now().toString(36)}_${continuationSeq.toString(36)}`
  const message = {
    id,
    role: 'user',
    content: [{ type: 'text', text: typeof text === 'string' && text.length > 0 ? text : '继续' }],
    source: { kind: 'runtime-context' },
  }
  try {
    agent.inject(message)
  } catch (error) {
    return { accepted: false, reason: `threw: ${error instanceof Error ? error.message : String(error)}` }
  }
  // The splice is the decision — a rejection throws above. What follows only
  // records whether the event was already visible: the append can land a tick
  // later, and treating that as a refusal is what kept the step boundary from
  // ever being made, which is exactly the failure the boundary exists to fix.
  if (session === undefined) return { accepted: true, reason: 'injected' }
  let events
  try {
    events = session.ownEvents?.() ?? []
  } catch {
    return { accepted: true, reason: 'injected' }
  }
  for (const event of events) {
    if (typeof event?.seq !== 'number' || event.seq <= before) continue
    if (event.type !== 'agent/inbox/spliced') continue
    const inserted = event.data?.inserted
    if (!Array.isArray(inserted)) continue
    if (inserted.some((entry) => entry?.id === id)) return { accepted: true, reason: 'spliced' }
  }
  return { accepted: true, reason: 'injected' }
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
  // The call this runs is a harness call, so `ctx.tools` writes the call and its
  // result itself — but only into a step it was told about, and only after the
  // assistant message that requested it. Announce it first; an unadvertised call
  // poisons the log for good.
  const callId = `acp_${Date.now().toString(36)}`
  const announced =
    position === undefined
      ? undefined
      : announceAgentTool({
          sessionId: input.sessionId,
          callId,
          name: input.name,
          arguments: input.arguments ?? {},
        })
  const calls = callsOf(input.sessionId)
  try {
    const outcome = await tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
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
  } finally {
    // `execute` logs its own pair, so tracking ends here unless it never got that
    // far — in which case the open entry lets the turn's close write the pair.
    if (announced !== undefined && session !== undefined && hasToolResult(session, callId)) calls.delete(callId)
  }
}

/**
 * Whether the session's newest turn is still open.
 *
 * The harness ends a turn with `turn/end`. Anything written into the session
 * after that is refused with "does not match an open turn and step", and enough
 * of those refusals leave the log unloadable. A bridged agent's pump outlives
 * the turn on stop/compaction, so every write path must ask this first rather
 * than trust a cached step position. Sessions without a turn boundary (tests,
 * older logs) are treated as open to keep their behaviour.
 * @param session - a live session, or undefined.
 * @returns false only when a `turn/end` is the newest turn boundary.
 */
function turnOpen(session) {
  if (session === undefined) return true
  let events
  try {
    events = session.ownEvents?.() ?? []
  } catch {
    return true
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index]?.type
    if (type === 'turn/start') return true
    if (type === 'turn/end') return false
  }
  return true
}

/**
 * The turn/step position a chunk written now would land in, or undefined when
 * no step is open (including after `turn/end`).
 * @param session - a live session.
 * @returns `{ turn, step }` when a step is open.
 */
function stepOfSession(session) {
  if (!turnOpen(session)) return undefined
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
  sessionAccess = access === undefined ? undefined : { ...access, tools: access.tools }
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
    // `parameters` is the registered definition's field; the projected schema
    // form of the same tool spells it `inputSchema`.
    inputSchema:
      definition.parameters ?? definition.inputSchema ?? { type: 'object', properties: {} },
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
        // Harnesses differ: some expose `getAll(scope)`, others only
        // `schemas(scope)` / `definitions(scope)`. All three answer the same
        // question — which tools may this agent see — so try in that order.
        if (typeof ctx.tools.getAll === 'function') tools = ctx.tools.getAll(agent) ?? []
        else if (typeof ctx.tools.schemas === 'function') tools = ctx.tools.schemas(agent) ?? []
        else if (typeof ctx.tools.definitions === 'function') tools = ctx.tools.definitions(agent) ?? []
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(error?.message ?? error) }))
        return
      }
      // The bridge's own plugin tool would let the agent call itself.
      const list = tools
        .filter((definition) => definition.name !== 'cv_code' && definition.deferLoading !== true)
        .map(asMcpTool)
      noteToolList({
        at: new Date().toISOString(),
        session: sessionId,
        agent: agent === undefined ? null : typeof agent.id === 'string' ? agent.id : 'agent',
        offered: tools.length,
        names: list.map((tool) => tool.name),
      })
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
        // Same rule as the ACP-private calls: announce before the harness writes
        // the call, or the session log stops loading at this step.
        const callId = `mcp_${randomBytes(8).toString('hex')}`
        const bridgeSession = ctx.sessions?.get?.(sessionId)
        if (position !== undefined) {
          announceAgentTool({
            sessionId,
            callId,
            name: name.slice(PREFIX.length),
            arguments: args,
          })
        }
        ctx.tools
          .execute({
            calls: [
              {
                type: 'tool-call',
                id: callId,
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
          .finally(() => {
            // Stop tracking once the pair is in the log; a call that never got one
            // stays open and the turn's close writes it as interrupted.
            if (bridgeSession !== undefined && hasToolResult(bridgeSession, callId)) callsOf(sessionId).delete(callId)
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
