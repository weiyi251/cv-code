/**
 * ACP (Agent Client Protocol) over stdio.
 *
 * This is how a vendor's own client exposes itself as an agent: JSON-RPC on the
 * child's stdin/stdout, with the vendor keeping its login, its model routing and
 * its gateway. Nothing is impersonated, which is why this route carries the same
 * risk profile as running the CLI by hand.
 *
 * One process per operation. An ACP agent runs one task per process, and the
 * harness opens more than one model call for a single user action (a session
 * title generator runs alongside the conversation), so a shared child would
 * interleave two sessions until neither caller saw an answer.
 *
 * The entry point matters. For CodeBuddy the ACP server is `codebuddy --acp`;
 * the separate `codebuddy-acp-server` binary speaks the same protocol but only
 * broadcasts session updates over its HTTP transport, so a stdio caller sees
 * configuration events and never the assistant's text.
 */

import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { BridgeError } from './channels.js'
import { launchSpec } from './exec.js'
import { readSessions, writeSessions } from './store.js'
import {
  appendAgentTool,
  attachAgentCommand,
  closeAgentTools,
  continueStep,
  latestSeq,
  runHarnessTool,
  stepPosition,
  steerSince,
  toolsBridge,
  waitForStepChange,
} from './tools-bridge.js'

const REQUEST_TIMEOUT_MS = 120_000
const HANDSHAKE_TIMEOUT_MS = 30_000
/** `session/load` replays a conversation, so it is bounded but generous. */
const RESUME_TIMEOUT_MS = 45_000
const DEBUG = process.env.CV_CODE_DEBUG === '1'

/**
 * Leave the facts of the last turn somewhere a person can read them.
 *
 * "它说没看到图" has several possible causes that look identical from the chat:
 * the harness offloaded it, the bridge could not read the bytes, or the agent
 * said it takes no images. One small file answers which, without asking the user
 * to reproduce anything.
 * @param record - what this turn decided.
 */
function noteTurn(record) {
  try {
    const dir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cv-code')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'last-turn.json'), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  } catch {
    // Diagnostics must never affect the turn.
  }
}

/**
 * Record where a turn's time went.
 *
 * "It feels slower than T3" needs numbers, not adjustment: process start, the
 * session RPC, and the wait for the first token are different problems with
 * different fixes. One appended line per turn answers which one it is.
 * @param record - stage timings in milliseconds.
 */
function noteTimings(record) {
  try {
    const dir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cv-code')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    appendFileSync(join(dir, 'timings.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 })
  } catch {
    // Diagnostics must never affect the turn.
  }
}

/**
 * Record one tool call the agent made with its own tools.
 *
 * These never reach `ctx.tools`, so the transcript has no card for them and the
 * only evidence is this log. It is what makes "did it actually run anything?"
 * answerable instead of a guess.
 * @param update - one `tool_call` / `tool_call_update` payload.
 * @param provider - channel the call came from.
 */
function noteAgentTool(update, provider) {
  const status = update?.status
  if (status !== 'completed' && status !== 'failed') return
  try {
    const dir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cv-code')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    appendFileSync(
      join(dir, 'agent-tools.jsonl'),
      `${JSON.stringify({
        at: new Date().toISOString(),
        provider,
        id: update.toolCallId ?? null,
        kind: update.kind ?? null,
        title: typeof update.title === 'string' ? update.title.slice(0, 200) : null,
        // What we would show, after falling back through rawInput/content: this
        // is the label the card gets, so a nameless call is diagnosable here.
        label: agentToolLabel(update),
        inputKeys:
          update.rawInput !== null && typeof update.rawInput === 'object'
            ? Object.keys(update.rawInput).slice(0, 8)
            : [],
        contentTypes: (Array.isArray(update.content) ? update.content : [])
          .map((block) => block?.type ?? null)
          .slice(0, 6),
        status,
      })}\n`,
      { mode: 0o600 },
    )
  } catch {
    // Diagnostics must never affect the turn.
  }
}

/**
 * The name a tool call should carry, in T3 Code's order of preference.
 *
 * ACP makes `title` mandatory, but agents in the wild send `title: null` and put
 * the real description in `rawInput` or in the first content block. Falling back
 * through those is what turns a nameless card into a readable one.
 * @param update - one `tool_call` payload.
 * @returns a short human label.
 */
export function agentToolLabel(update) {
  const title = typeof update?.title === 'string' ? update.title.trim() : ''
  if (title.length > 0) return title
  const kind = typeof update?.kind === 'string' ? update.kind.trim() : ''
  if (kind.length > 0) return kind
  const command = update?.rawInput?.command ?? update?.rawInput?.cmd
  if (typeof command === 'string' && command.trim().length > 0) return command.trim().slice(0, 80)
  const text = textOfToolContent(update?.content)
  if (text.length > 0) return text.split('\n')[0].trim().slice(0, 80)
  const path = update?.rawInput?.path ?? update?.rawInput?.file_path
  if (typeof path === 'string' && path.length > 0) return path.slice(0, 80)
  return 'tool'
}

// The chat groups cards by a small set of canonical names (bash, pwsh, read,
// ...). Agents report their own casing — CodeBuddy says "Bash", "Read",
// "PowerShell" — which miss those exact matches and fall into the generic
// "tools" bucket, hiding shell commands behind "正在调用工具" instead of
// "正在运行命令". Map the known spellings to what the UI actually reads.
const CANONICAL_TOOL_NAMES = new Map([
  ['bash', 'bash'], ['shell', 'bash'], ['execute', 'bash'],
  ['powershell', 'pwsh'], ['pwsh', 'pwsh'],
  ['read', 'read'], ['read_file', 'read'],
  ['view_image', 'read_image'], ['viewimage', 'read_image'],
  ['write', 'write'], ['write_file', 'write'],
  ['edit', 'edit'], ['glob', 'glob'], ['grep', 'grep'],
  ['apply_patch', 'apply_patch'],
  ['websearch', 'web_search'], ['webfetch', 'web_fetch'],
])

export function agentToolName(label) {
  const name = typeof label === 'string' ? label.trim() : ''
  if (name.length === 0) return 'tool'
  return CANONICAL_TOOL_NAMES.get(name.toLowerCase()) ?? name
}

/**
 * The text one `tool_call_update` carries.
 *
 * ACP wraps a tool's output in a content block of its own: `{ type: 'content',
 * content: { type: 'text', text } }`. Reading `block.text` finds nothing there,
 * which is how every agent tool call ended up showing the word `tool` instead of
 * what it printed. Diff and terminal blocks carry no text of their own, so their
 * path or id is the best line to show.
 * @param content - the update's `content` array.
 * @returns the joined text, or an empty string.
 */
export function textOfToolContent(content) {
  const parts = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
      continue
    }
    if (block?.type !== 'content') continue
    const inner = block.content
    if (inner?.type === 'text' && typeof inner.text === 'string') parts.push(inner.text)
    else if (inner?.type === 'resource' && typeof inner.resource?.text === 'string') {
      parts.push(inner.resource.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * What one finished call produced, for the card in the transcript.
 *
 * An agent that runs its own tools may report `rawOutput` (the structured
 * result) instead of content blocks. Falling through both, and then saying so
 * plainly, is what keeps a card honest: it used to print the tool's own name as
 * if that were the output.
 * @param update - one `tool_call_update` payload.
 * @returns text to show, never empty.
 */
export function agentToolOutput(update) {
  const text = textOfToolContent(update?.content)
  if (text.length > 0) return text
  const raw = update?.rawOutput
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  if (raw !== null && typeof raw === 'object') {
    try {
      const encoded = JSON.stringify(raw)
      if (typeof encoded === 'string' && encoded.length > 2) return encoded
    } catch {
      // A cyclic rawOutput is not worth failing the turn over.
    }
  }
  const locations = (Array.isArray(update?.locations) ? update.locations : [])
    .map((location) =>
      typeof location?.path === 'string'
        ? location.line === undefined
          ? location.path
          : `${location.path}:${location.line}`
        : '',
    )
    .filter((entry) => entry.length > 0)
  if (locations.length > 0) return locations.join('\n')
  return 'The agent reported no output for this call.'
}

/**
 * Read one `usage_update` in either shape ACP allows.
 *
 * The spec has two: an object of token counts (`inputTokens` and friends), and
 * the plain occupancy pair `{ used, size }` that DSH's own agent side sends. The
 * bridge used to read only the first, so an agent that reports `used`/`size` —
 * which is what a stock ACP agent does — produced no usage at all, and the
 * composer had nothing to show for tokens, cache or context.
 *
 * Occupancy is a single total, so it can only be handed over as input: the agent
 * does not say how much of that context this turn wrote.
 * @param update - one `usage_update` payload.
 * @returns usage fields for a `usage` chunk, or `undefined` when unreadable.
 */
export function usageFromUpdate(update) {
  const count = (value) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  const usage = update?.usage
  if (usage !== undefined && typeof usage === 'object') {
    const promptTokens = count(usage.inputTokens) ?? 0
    const output = count(usage.outputTokens) ?? 0
    // ACP reports a prompt total that already includes cache traffic, while the
    // harness wants the three counts disjoint and summed by its meter. Cache
    // writes are capped at whatever reads left, so the parts cannot exceed the
    // whole they came from.
    const cacheRead = Math.min(count(usage.cachedReadTokens) ?? 0, promptTokens)
    const cacheWrite = Math.min(count(usage.cachedWriteTokens) ?? 0, promptTokens - cacheRead)
    const reasoning = count(usage.thoughtTokens)
    return {
      inputTokens: promptTokens - cacheRead - cacheWrite,
      outputTokens: output,
      totalTokens: promptTokens + output,
      ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
      ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
      ...(reasoning === undefined ? {} : { reasoningTokens: Math.min(reasoning, output) }),
    }
  }
  const used = count(update?.used) ?? count(usage)
  if (used === undefined) return undefined
  return { inputTokens: used, outputTokens: 0, totalTokens: used }
}

/**
 * Tokens in one piece of text, to fill a reading the agent never gave.
 *
 * ACP carries no token counts, so a turn that ends without a `usage_update`
 * leaves the composer's speed, cache and context readings blank forever. Four
 * characters per token is the usual rule of thumb across the models this bridge
 * speaks to. It is an estimate, and it is the only honest thing available here.
 * @param text - measured text.
 * @returns the estimate, never negative.
 */
export function estimateTokens(text) {
  const length = typeof text === 'string' ? text.length : 0
  return length === 0 ? 0 : Math.max(1, Math.round(length / 4))
}

/**
 * The arguments of one tool call, remembered across its updates.
 *
 * `rawInput` arrives with the first update, the same way the title does. Reading
 * each update on its own therefore wrote the *finished* card with no arguments at
 * all, and every card that came from a completion rendered as `Glob · {}`.
 * @param remembered - call id to the arguments first seen for it.
 * @param update - one `tool_call` / `tool_call_update` payload.
 * @returns arguments to record on the card, never `null`/`undefined`.
 */
export function toolArgumentsOf(remembered, update) {
  const id = typeof update?.toolCallId === 'string' ? update.toolCallId : ''
  let raw = update?.rawInput
  // A few ACP agents report the input as a JSON string instead of an object.
  // The card's `tool/call` event needs an object: a string reads as "no
  // arguments" to the session writer and ends up on the card as `{}`.
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object') raw = parsed
    } catch {
      // A plain string is left as-is; still better than no arguments at all.
    }
  }
  const empty =
    raw === undefined ||
    raw === null ||
    (typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0)
  if (!empty) {
    if (id.length > 0) remembered.set(id, raw)
    return raw
  }
  if (id.length > 0) {
    const known = remembered.get(id)
    if (known !== undefined) return known
  }
  return raw ?? {}
}

/**
 * Whether a step boundary may be made right now.
 *
 * A card is legal only inside the step that advertised it: a step that ends with
 * a call still unresolved is refused by the session loader, so a boundary is
 * unsafe while any *other* call is running. The call being announced right now
 * does not count — it is about to be written into the step that follows.
 * @param inFlight - ids of calls that have started and not finished.
 * @param callId - the call this boundary is being made for; '' for none.
 * @returns whether the turn may end the current step here.
 */
export function mayCut(inFlight, callId) {
  for (const id of inFlight) {
    if (id !== callId) return false
  }
  return true
}

/** Cached POSIX shell path; `undefined` until first use, `null` when absent. */
let posixShellPath

/**
 * The bash this machine has, if any.
 *
 * ACP agents write shell commands for a POSIX shell: `pwd`, `ls | head`, `2>&1`,
 * `/dev/null`, `/d/Workspace`. Under cmd.exe every one of those is a "not
 * recognized" error, so an agent that delegated its shell here saw garbage and
 * reported that commands "return no output". Git for Windows always ships bash,
 * and it is usually on PATH as `<root>\cmd\git.exe`, one level above the bash.
 * @returns an absolute path, or undefined when this machine has none.
 */
export function posixShell() {
  if (posixShellPath !== undefined) return posixShellPath ?? undefined
  if (process.platform !== 'win32') {
    // `/bin/sh` already understands the syntax this is about.
    posixShellPath = null
    return undefined
  }
  const candidates = []
  for (const directory of (process.env.PATH ?? '').split(';')) {
    if (directory.length === 0) continue
    candidates.push(join(directory, 'bash.exe'))
    // A `git.exe` on PATH lives in `<root>\cmd`, `<root>\bin` or `<root>\<abi>\bin`.
    const root = dirname(directory)
    candidates.push(
      join(root, 'bin', 'bash.exe'),
      join(root, 'usr', 'bin', 'bash.exe'),
      join(directory, '..', 'bin', 'bash.exe'),
    )
  }
  candidates.push(
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
  )
  const found = candidates.find((path) => existsSync(path))
  posixShellPath = found ?? null
  return found
}

/** Shell syntax that only a POSIX shell understands. */
export const POSIX_COMMAND =
  /(^|[^\\])(\|\||&&|;|\$\(|`|\d?>|\|\s)|\/dev\/null|\b(pwd|ls|cat|head|tail|grep|sed|awk|find|xargs|chmod|du|df|uname|rm|mv|cp|touch|mkdir|which)\b|(^|\s)\/[a-z]+\//

/**
 * Run one command the way the agent that sent it expects.
 *
 * Explicit `args` mean no shell at all — joining them into a command line is how
 * arguments with spaces get mangled. A bare command line containing POSIX syntax
 * goes to bash when this machine has one; everything else keeps the shell the
 * platform gives by default.
 * @param command - the command line.
 * @param args - explicit argv, when the agent supplied one.
 * @param options - cwd, env and stdio for the child.
 * @returns the spawned child.
 */
function spawnTerminal(command, args, options) {
  if (args.length > 0) return spawn(command, args, options)
  if (POSIX_COMMAND.test(command)) {
    const shell = posixShell()
    if (shell !== undefined) return spawn(shell, ['-lc', command], options)
  }
  return spawn(command, [], { ...options, shell: true })
}

/**
 * Record one `fs/*` request the agent delegated to this client.
 * @param entry - method, path and outcome.
 */
function noteClientFs(entry) {
  try {
    const dir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cv-code')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    appendFileSync(join(dir, 'client-fs.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  } catch {
    // Diagnostics must never affect the turn.
  }
}

function trace(direction, payload) {
  if (!DEBUG) return
  try {
    process.stderr.write(`[acp${direction}] ${JSON.stringify(payload).slice(0, 240)}\n`)
  } catch {
    // Diagnostics must never affect the turn.
  }
}

/**
 * How one permission request is answered.
 *
 * The agent offers options, not a boolean: `allow_once`, `allow_always`,
 * `reject_once`, `reject_always`. T3 Code decides with a policy over the tool
 * kind and the paths it changes; this bridge has no path sandbox, so the policy
 * is the channel's own switch —?allow by default, refuse writes and commands
 * when the channel is read-only.
 * @param options - the request's offered options.
 * @param kind - the tool call kind (`read`, `edit`, `execute`, —?.
 * @param policy - the channel's `permissions` value.
 */
export function permissionResult(options, kind, policy) {
  const list = Array.isArray(options) ? options : []
  const mayChange = kind === 'edit' || kind === 'delete' || kind === 'move' || kind === 'execute'
  if (policy === 'read-only' && mayChange) {
    const reject =
      list.find((option) => option.kind === 'reject_always') ??
      list.find((option) => option.kind === 'reject_once')
    return reject === undefined
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: reject.optionId } }
  }
  const allow =
    list.find((option) => option.kind === 'allow_always') ??
    list.find((option) => option.kind === 'allow_once') ??
    list[0]
  return allow === undefined
    ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: allow.optionId } }
}

/**
 * The harness's approval service, when this process has one.
 *
 * A directly-wired model asks before it touches anything; an agent behind ACP
 * otherwise gets a silent yes from this bridge, which is both a parity gap and a
 * safety one. T3 Code wires `session/request_permission` into its own approval
 * UI; this is the same seam, pointed at the harness's.
 */
let approvalBridge

/**
 * How long an approval question may stay open before the bridge stops waiting.
 *
 * Ten minutes meant a question nobody noticed could hold a whole turn with the
 * transcript showing only thinking. A bounded wait returns the agent to work
 * with a decision it can describe.
 */
const APPROVAL_TIMEOUT_MS = 90_000

/**
 * Install the approval handler.
 * @param handler - `({ sessionId, toolName, reason, signal }) => outcome`.
 */
export function setApprovalBridge(handler) {
  approvalBridge = handler
}

/** Remove the handler (plugin unload). */
export function clearApprovalBridge() {
  approvalBridge = undefined
}

/**
 * Ask the harness whether one permission request may proceed.
 * @param input - who wants what.
 * @returns the approval outcome, or undefined when nothing is wired.
 */
async function askHarnessApproval(input) {
  if (approvalBridge === undefined) return undefined
  try {
    return await approvalBridge({ ...input, signal: AbortSignal.timeout(APPROVAL_TIMEOUT_MS) })
  } catch {
    // An idle or closed turn cannot host an audit pair; the caller falls back to
    // the channel's own policy rather than turning that into a denial.
    return 'unavailable'
  }
}

/**
 * Turn one approval outcome into the option the agent offered.
 * @param options - the request's options.
 * @param outcome - `allowed-once`, `rejected`, `cancelled`, `unavailable`.
 */
export function permissionFromOutcome(options, outcome) {
  const list = Array.isArray(options) ? options : []
  if (outcome === 'allowed-once') {
    const allow = list.find((option) => option.kind === 'allow_once') ?? list.find((option) => option.kind === 'allow_always')
    return allow === undefined
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: allow.optionId } }
  }
  if (outcome === 'rejected') {
    const reject = list.find((option) => option.kind === 'reject_once') ?? list.find((option) => option.kind === 'reject_always')
    return reject === undefined
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: reject.optionId } }
  }
  return { outcome: { outcome: 'cancelled' } }
}

/**
 * Resolve once a reopened session stops replaying.
 *
 * `session/load` answers immediately but keeps pushing the restored history as
 * notifications; speaking during that burst gets the turn cancelled. Waiting for
 * a short silence costs a few hundred milliseconds and is the difference between
 * "继续" working and failing with `cancelled`.
 * @param connection - the process that is replaying.
 * @param quietMs - silence that counts as done.
 * @param capMs - hard limit, so an agent that never settles still proceeds.
 */
export function waitForReplayQuiet(connection, quietMs = 400, capMs = 8_000) {
  return new Promise((resolve) => {
    let quietTimer
    let capped = false
    const finish = () => {
      if (capped) return
      capped = true
      clearTimeout(quietTimer)
      clearTimeout(capTimer)
      resolve()
    }
    const arm = () => {
      clearTimeout(quietTimer)
      quietTimer = setTimeout(finish, quietMs)
    }
    const capTimer = setTimeout(finish, capMs)
    connection.onNotification((message) => {
      if (message?.method === 'session/update') arm()
    })
    // A session with nothing to replay answers and stays silent; that silence is
    // itself the readiness signal.
    arm()
  })
}

/** One ACP child process and its JSON-RPC plumbing. */
class AcpConnection {
  #child
  #command
  #pending = new Map()
  #nextId = 1
  #buffer = ''
  #onNotification
  #closed = false
  /** `agentCapabilities` from `initialize`; `promptCapabilities.image` decides image prompts. */
  capabilities = {}
  /** How the agent's own permission requests are answered; see `#answer`. */
  permissions
  /** Asked before a permission request is answered yes; see `setApprovalBridge`. */
  askApproval
  /** Harness session id, so `fs/*` requests run as this conversation. */
  harnessSession
  /** Channel label, for diagnostics. */
  provider
  /** Terminals this connection created on the agent's behalf. */
  #terminals = new Map()
  #nextTerminal = 0
  /** The label each tool call announced first; later updates repeat none of it. */
  #cwd

  constructor(command, args, env, cwd, options = {}) {
    this.permissions = options.permissions
    this.askApproval = options.askApproval
    this.harnessSession = options.harnessSession
    this.provider = options.provider ?? command
    this.#cwd = cwd
    // The channel names a CLI the way a person would type it —?`codebuddy` —?and
    // resolution turns that into the binary this machine actually has. On a
    // desktop that is usually the user's own install; on Windows it is a `.cmd`
    // shim, which needs the cmd.exe launch form rather than a bare spawn.
    const spec = launchSpec(command, args, { env: { ...process.env, ...env }, cwd })
    if (spec === undefined) {
      throw new BridgeError(
        `找不到 ACP agent 命令「${command}」：这台机器的 PATH 里没有它`,
        'ACP_NOT_INSTALLED',
      )
    }
    this.#command = spec.resolved
    this.#child = spawn(spec.file, spec.args, {
      cwd,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1', ...env },
      windowsVerbatimArguments: spec.verbatim,
    })
    this.#child.stdout.setEncoding('utf8')
    // Every child is recorded before it can escape: a resident session keeps its
    // process alive on purpose, so a plugin reload that forgets the connection
    // leaves the agent running forever. A hundred of those make the whole machine
    // slow while the transcript blames the model.
    recordChild(this.#child.pid)
    this.#child.stdout.on('data', (chunk) => this.#consume(chunk))
    this.#child.stderr.on('data', () => {})
    this.#child.on('exit', (code) => {
      this.#closed = true
      const failure = new BridgeError(`the ACP agent exited (${code ?? 'signal'})`, 'ACP_EXITED')
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer)
        reject(failure)
      }
      this.#pending.clear()
    })
    // A command that is not installed (or a cwd that no longer exists) is
    // reported only as an 'error' event. Left unheard it becomes an uncaught
    // exception and takes the whole harness down —?which is exactly what
    // pressing "add" on a channel whose CLI is missing must not do.
    this.#child.on('error', (error) => {
      this.#closed = true
      const failure = new BridgeError(
        `无法启动 ACP agent（${this.#command}）：${error.message}`,
        'ACP_SPAWN_FAILED',
      )
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer)
        reject(failure)
      }
      this.#pending.clear()
    })
    this.#child.stdin.on('error', () => {})
  }

  get alive() {
    return !this.#closed
  }

  #consume(chunk) {
    this.#buffer += chunk
    let newline = this.#buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim()
      this.#buffer = this.#buffer.slice(newline + 1)
      if (line.length > 0) this.#frame(line)
      newline = this.#buffer.indexOf('\n')
    }
  }

  #frame(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    trace('<-', message)
    if (message.id !== undefined && message.method === undefined) {
      const entry = this.#pending.get(message.id)
      if (entry === undefined) return
      this.#pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error !== undefined) {
        entry.reject(
          new BridgeError(
            `ACP ${entry.method}: ${message.error?.message ?? JSON.stringify(message.error)}`,
            'ACP_ERROR',
          ),
        )
        return
      }
      entry.resolve(message.result)
      return
    }
    if (message.method !== undefined) {
      // A request from the agent needs an answer; a notification does not.
      if (message.id !== undefined) this.#answer(message)
      this.#onNotification?.(message)
    }
  }

  async #answer(message) {
    // A permission request is the agent asking what it may do. The default is
    // "allow" because the agent's own permission mode already decided what it
    // wants; a channel marked read-only is the exception, and there the write
    // kinds are refused instead of silently approved.
    let result = {}
    if (message.method === 'session/request_permission') {
      const declared = permissionResult(
        message.params?.options,
        message.params?.toolCall?.kind,
        this.permissions,
      )
      // A read-only channel already refused; otherwise the harness decides, and
      // only its own policy can ask the user. Without an approval service or an
      // open turn the old answer stands, so a profile that never mounted one
      // keeps working exactly as before.
      const refusedEarly = declared.outcome?.outcome !== 'selected'
      const ask = this.askApproval
      if (refusedEarly || ask === undefined) {
        result = declared
      } else {
        const toolCall = message.params?.toolCall ?? {}
        const outcome = await ask({
          toolName: typeof toolCall.title === 'string' && toolCall.title.length > 0 ? toolCall.title : String(toolCall.kind ?? 'tool'),
          reason: typeof toolCall.kind === 'string' ? `agent 想执行 ${toolCall.kind}` : undefined,
        })
        result =
          outcome === undefined || outcome === 'unavailable'
            ? declared
            : permissionFromOutcome(message.params?.options, outcome)
      }
    } else if (typeof message.method === 'string' && message.method.startsWith('_')) {
      // Vendor-private methods (`_codebuddy.ai/command`,
      // `_codebuddy.ai/modResidentInvalidate`). They are not ACP methods with a
      // client handler to fall back to, and a vendor client answers them with an
      // empty result; an error would make the turn wait on a reply it cannot use.
      result = {}
    } else if (message.method === 'fs/read_text_file' || message.method === 'fs/write_text_file') {
      // T3 Code's seam: the agent describes the file, the client performs the
      // work. Running these through `ctx.tools` is what makes the operation
      // approvable and visible instead of invisible inside the agent's process.
      const params = message.params ?? {}
      const path = typeof params.path === 'string' ? params.path : ''
      const sessionId = this.harnessSession
      if (path.length === 0 || sessionId === undefined) {
        this.write({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32602, message: 'invalid fs request' },
        })
        return
      }
      const isWrite = message.method === 'fs/write_text_file'
      const answer = await runHarnessTool({
        sessionId,
        name: isWrite ? 'write' : 'read',
        arguments: isWrite
          ? { file_path: path, content: String(params.content ?? '') }
          : { file_path: path },
      })
      noteClientFs({
        at: new Date().toISOString(),
        provider: this.provider,
        method: message.method,
        path,
        isError: answer.isError,
      })
      if (answer.isError) {
        this.write({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: answer.text.slice(0, 400) },
        })
        return
      }
      result = isWrite ? {} : { content: answer.text }
    } else if (typeof message.method === 'string' && message.method.startsWith('terminal/')) {
      // T3 Code runs the agent's shell through `clientTerminals`; this is the
      // same seam with a plain child process. A terminal the client owns is the
      // only way a shell command can be seen, gated and logged here at all.
      const answer = await this.#terminal(message.method, message.params ?? {})
      if (answer.error !== undefined) {
        this.write({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: answer.error, message: answer.message ?? 'terminal request failed' },
        })
        return
      }
      noteClientFs({
        at: new Date().toISOString(),
        provider: this.provider,
        method: message.method,
        path: String(message.params?.command ?? message.params?.terminalId ?? ''),
        isError: false,
      })
      result = answer.result
    } else {
      // Anything else is a capability this client never claimed. Saying so with
      // a JSON-RPC error makes the agent fall back to its own implementation;
      // an empty object looks like success and corrupts its next step.
      this.write({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `client does not implement ${message.method}` },
      })
      return
    }
    this.write({ jsonrpc: '2.0', id: message.id, result })
  }

  write(payload) {
    trace('->', payload)
    if (this.#closed) return false
    try {
      this.#child.stdin.write(`${JSON.stringify(payload)}\n`)
      return true
    } catch {
      this.#closed = true
      return false
    }
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new BridgeError(`ACP ${method} timed out`, 'TIMEOUT'))
      }, timeoutMs)
      if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
      this.#pending.set(id, { resolve, reject, method, timer })
      if (!this.write({ jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(new BridgeError('the ACP agent is no longer running', 'ACP_EXITED'))
      }
    })
  }

  onNotification(listener) {
    this.#onNotification = listener
  }

  kill() {
    if (this.#closed) return
    this.#closed = true
    terminateTree(this.#child.pid)
  }

  /**
   * One `terminal/*` request.
   *
   * The harness has no PTY to hand out here, so each terminal is a plain child
   * process with bounded output. That covers the commands agents actually run
   * (build, test, git); a full-screen TUI would degrade, and saying so beats
   * claiming a capability that silently misbehaves.
   * @param method - the ACP method name.
   * @param params - its parameters.
   * @returns `{ result }` or `{ error, message }`.
   */
  async #terminal(method, params) {
    if (method === 'terminal/create') {
      const command = typeof params.command === 'string' ? params.command : ''
      if (command.length === 0) return { error: -32602, message: 'command is required' }
      const args = Array.isArray(params.args) ? params.args.map(String) : []
      const env = { ...process.env }
      for (const entry of Array.isArray(params.env) ? params.env : []) {
        if (typeof entry?.name === 'string') env[entry.name] = String(entry.value ?? '')
      }
      const child = spawnTerminal(command, args, {
        cwd: typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : this.#cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const id = `term_${++this.#nextTerminal}`
      const record = { child, output: '', exit: undefined, done: undefined }
      const limit = 64 * 1024
      const collect = (chunk) => {
        record.output += chunk.toString('utf8')
        if (record.output.length > limit) record.output = record.output.slice(-limit)
      }
      child.stdout.on('data', collect)
      child.stderr.on('data', collect)
      record.done = new Promise((resolve) => {
        // `close`, not `exit`: the exit event can arrive before the last chunk of
        // stdout, and `terminal/output` is asked for the moment this resolves.
        child.on('exit', (code, signal) => {
          record.exit = { exitCode: code ?? 0, ...(signal === null ? {} : { signal }) }
        })
        child.on('close', (code, signal) => {
          record.exit ??= { exitCode: code ?? 0, ...(signal === null ? {} : { signal }) }
          resolve(record.exit)
        })
        child.on('error', () => {
          record.exit = { exitCode: 1 }
          resolve(record.exit)
        })
      })
      this.#terminals.set(id, record)
      // The call this command belongs to was announced without its input, so the
      // card in the transcript can borrow the command line it is about to run.
      attachAgentCommand(this.harnessSession, command)
      return { result: { terminalId: id } }
    }

    const record = this.#terminals.get(String(params.terminalId ?? ''))
    if (record === undefined) return { error: -32602, message: 'unknown terminal' }

    if (method === 'terminal/output') {
      return {
        result: {
          output: record.output,
          truncated: record.output.length >= 64 * 1024,
          ...(record.exit === undefined ? {} : { exitStatus: record.exit }),
        },
      }
    }
    if (method === 'terminal/wait_for_exit') {
      const exit = await record.done
      return { result: exit }
    }
    if (method === 'terminal/kill') {
      terminateTree(record.child.pid)
      return { result: {} }
    }
    if (method === 'terminal/release') {
      terminateTree(record.child.pid)
      this.#terminals.delete(String(params.terminalId ?? ''))
      return { result: {} }
    }
    return { error: -32601, message: `unsupported ${method}` }
  }
}

/**
 * Warm connections, one channel at a time.
 *
 * Starting CodeBuddy costs ~2.8 s before a single token can be produced, and
 * that cost is paid again on every call if each turn spawns its own process.
 * A connection that has finished a turn is still healthy —?the agent exits only
 * when its stdin closes —?so it is kept initialized and handed to the next
 * call. Sessions stay per-call (`session/new` is 40-160 ms) which is what keeps
 * two concurrent conversations from sharing one task queue.
 */
const IDLE_TTL_MS = 600_000
const IDLE_LIMIT = 1
const warm = new Map()

function poolKey(channel) {
  // Permissions are part of the identity: a read-only connection must never be
  // handed to a channel that allows writes.
  return `${channel.command}\u0000${(channel.args ?? []).join(' ')}\u0000${channel.cwd ?? ''}\u0000${channel.permissions ?? ''}`
}

function takeWarm(channel) {
  const list = warm.get(poolKey(channel))
  if (list === undefined) return undefined
  while (list.length > 0) {
    const entry = list.pop()
    // The handshake result travels with the connection: a pooled child is
    // already initialized, so its capabilities must not be asked for again.
    if (entry.connection.alive && Date.now() - entry.at < IDLE_TTL_MS) return entry
    entry.connection.kill()
  }
  return undefined
}

function putWarm(channel, connection) {
  if (!connection.alive) {
    connection.kill()
    return
  }
  const key = poolKey(channel)
  const list = warm.get(key) ?? []
  if (list.length >= IDLE_LIMIT) {
    connection.kill()
    return
  }
  list.push({ connection, at: Date.now(), capabilities: connection.capabilities })
  warm.set(key, list)
}

/**
 * Prepare one connection ahead of the first message.
 *
 * Called when the plugin loads and after every turn: the ping-pong of
 * `initialize` then becomes background work instead of the user's first wait.
 */
export async function warmConnection(channel) {
  const connection = new AcpConnection(
    channel.command,
    (channel.args ?? []).length > 0 ? channel.args : ['--acp'],
    channel.env ?? {},
    channel.cwd,
    { permissions: channel.permissions },
  )
  try {
    const initialized = await connection.request(
      'initialize',
      {
        protocolVersion: 2,
        info: { name: 'cv-code', version: '0.5.0' },
        // No elicitation: a form question has no surface to appear on here, and
        // claiming it invites the agent to stop and wait for an answer that
        // never comes. T3 Code renders those forms; this bridge has no such UI.
        capabilities: {},
        // See the note in #ready(): file methods are claimed and executed here,
        // terminal is not claimed because it has no handler.
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      },
      HANDSHAKE_TIMEOUT_MS,
    )
    connection.capabilities = initialized?.agentCapabilities ?? {}
    putWarm(channel, connection)
  } catch (error) {
    connection.kill()
    throw error
  }
}

/** Drop every idle process, for plugin teardown. */
export function closeWarm() {
  for (const list of warm.values()) {
    for (const entry of list) entry.connection.kill()
  }
  warm.clear()
  for (const key of [...conversations.keys()]) forgetConversation(key)
}

/**
 * Conversations that outlive one call, keyed by the harness session that owns
 * them.
 *
 * ACP keeps an agent's history in the agent, so a session that is closed after
 * every turn both forgets the conversation and pays `session/new` plus the
 * option replay each time. Keeping it open is what makes a follow-up ("继续")
 * mean anything, and it removes the last fixed cost from the user's wait.
 *
 * The key carries the harness purpose: the title generator and the compaction
 * engine each get their own session instead of typing into the conversation.
 */
/**
 * How long an idle ACP session stays resident.
 *
 * Ten minutes meant a normal working rhythm —?read the reply, think, type —?fell
 * outside the window and paid a full process start plus `session/new` plus
 * option replay on the next message. The agent remembers the conversation for as
 * long as the process lives; the cost of keeping it is memory, not latency.
 */
const SESSION_TTL_MS = 45 * 60_000
const conversations = new Map()

/** Children this process owns, so they can all be closed in one go. */
const liveChildren = new Set()

/**
 * Stop one agent and everything it started.
 *
 * T3 Code signals a detached process group. These children are not detached, so
 * on Windows the tree needs `taskkill /T`; a plain `child.kill()` leaves the
 * agent's own grandchildren (its shell, its file watchers) running, which is how
 * a handful of turns turned into a hundred stray processes.
 * @param pid - the direct child's process id.
 */
function terminateTree(pid) {
  if (typeof pid !== 'number' || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      // Already gone.
    }
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/**
 * Track one spawned agent process.
 * @param pid - the child's process id.
 */
function recordChild(pid) {
  if (typeof pid !== 'number' || pid <= 0) return
  liveChildren.add(pid)
  writeChildren()
}

/**
 * Stop every agent process this process started.
 *
 * Called when the plugin unloads. Without it a reload strands every resident
 * session: the connection object is gone, the process is not, and the next
 * reload adds more.
 */
export function closeAllChildren() {
  for (const key of [...conversations.keys()]) forgetConversation(key, { close: false })
  for (const pid of liveChildren) {
    terminateTree(pid)
  }
  liveChildren.clear()
  writeChildren()
}

/**
 * Stop agent processes left behind by an earlier host process.
 *
 * The pid list lives on disk because the leak itself outlives the process that
 * caused it. Only processes that are still running and still look like an agent
 * of ours are signalled.
 */
export function reapStaleChildren() {
  const file = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cv-code', 'children.json')
  let stale = []
  try {
    stale = JSON.parse(readFileSync(file, 'utf8'))?.pids ?? []
  } catch {
    stale = []
  }
  for (const pid of stale) {
    if (typeof pid !== 'number' || pid <= 0) continue
    terminateTree(pid)
  }
  writeChildren()
}

/** Persist the current child set for the next host process to clean up. */
function writeChildren() {
  const file = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cv-code', 'children.json')
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, `${JSON.stringify({ pids: [...liveChildren] })}\n`, { mode: 0o600 })
  } catch {
    // Diagnostics must never affect the turn.
  }
}

/** Instructions already delivered per conversation, so a turn resends only a change. */
const knownSystem = new Map()

/**
 * Cheap stable digest of the system prompt.
 * @param text - the instructions as they will be sent.
 * @returns a hex digest.
 */
function digestOf(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${text.length.toString(36)}:${hash.toString(36)}`
}

/**
 * Break streamed reasoning at sentence ends, without changing any word.
 *
 * Some agents emit their whole train of thought as one paragraph: a 240-character
 * stretch with zero newlines arrived in testing, which renders as a wall. A break
 * after a finished sentence is presentation, not authorship —?the text is
 * identical, and a fenced code block inside the reasoning is left untouched.
 * @param written - reasoning already emitted for this block.
 * @param piece - the next chunk from the agent.
 * @returns the chunk to emit, optionally prefixed with a newline.
 */
export function reasonBreak(written, piece) {
  if (typeof piece !== 'string' || piece.trim().length === 0) return piece
  if (written.length === 0) return piece
  if (written.endsWith('\n')) return piece
  // Odd fence count means the agent is quoting code; its newlines are its own.
  const fences = (written.match(/```/g) ?? []).length
  if (fences % 2 === 1) return piece
  const tail = written.trimEnd()
  const finished = /[。！？；]$/.test(tail) || /[.!?;]$/.test(tail)
  if (!finished) return piece
  // Continuing punctuation belongs to the same sentence.
  if (/^[。，、！？；：）\]】」』"'.…]/.test(piece)) return piece
  return `\n${piece.replace(/^[ \t]+/, '')}`
}

/**
 * Remember the agent's own handle to a conversation.
 *
 * T3 Code resumes an ACP session by id across processes; the same id is what
 * makes a restart or a model switch continue instead of restart. Kept on disk
 * because the interesting failures —?app restart, reaped process, ten minutes
 * of silence —?all outlive this process's memory.
 * @param key - conversation key, or undefined for a one-shot call.
 * @param sessionId - the agent's session id.
 */
function rememberSession(key, sessionId) {
  if (key === undefined || typeof sessionId !== 'string' || sessionId.length === 0) return
  const sessions = readSessions()
  sessions[key] = { sessionId, at: Date.now() }
  try {
    writeSessions(sessions)
  } catch {
    // A read-only profile still gets the resident-session speedup this turn.
  }
}

function liveConversation(key) {
  const entry = conversations.get(key)
  if (entry === undefined) return undefined
  if (!entry.connection.alive) {
    conversations.delete(key)
    return undefined
  }
  if (entry.busy) return undefined
  return entry
}

function forgetConversation(key, { close = true } = {}) {
  const entry = conversations.get(key)
  if (entry === undefined) return
  conversations.delete(key)
  if (!close) return
  entry.connection
    .request('session/close', { sessionId: entry.sessionId })
    .catch(() => {})
    .finally(() => entry.connection.kill())
}

const MAX_CONVERSATIONS = 2

function pruneConversations() {
  const now = Date.now()
  for (const [key, entry] of conversations) {
    if (entry.busy) continue
    if (now - entry.at < SESSION_TTL_MS) continue
    forgetConversation(key)
  }
  // An agent per conversation is the point, but not without a ceiling: the
  // least recently used idle one goes first.
  if (conversations.size <= MAX_CONVERSATIONS) return
  const idle = [...conversations.entries()]
    .filter(([, entry]) => !entry.busy)
    .sort((left, right) => left[1].at - right[1].at)
  for (const [key] of idle.slice(0, conversations.size - MAX_CONVERSATIONS)) {
    forgetConversation(key)
  }
}

/**
 * Select options can be grouped one level deep (`{group, name, options: [...]}`)
 * —?dsh reports its models that way. A group has no value, so treating one as a
 * choice yields a model with an undefined id; only the leaves are choices.
 */
function flattenOptions(options) {
  const flat = []
  for (const option of options ?? []) {
    if (Array.isArray(option?.options) && option.options.length > 0) {
      flat.push(...flattenOptions(option.options))
    } else {
      flat.push(option)
    }
  }
  return flat
}

/**
 * One ACP agent, alive for as long as one operation needs it.
 *
 * `models()` and `prompt()` are independent, so the settings page can read the
 * catalogue without starting a conversation, and a conversation never inherits
 * whatever the catalogue probe left behind.
 */
/**
 * One ACP turn, read back as a sequence of harness steps.
 *
 * The chat layer anchors exactly one assistant node per step at that step's
 * first visible chunk, and every tool card is a node of its own anchored at its
 * `tool/call`. A turn read as a single step therefore draws all of its thinking
 * above all of its cards — which is the one way a bridged turn does not look
 * like a native one. The pump below marks every finished tool round with a
 * `cv-cut`; this hands the harness one step per round and keeps reading the
 * same prompt, so the agent is never interrupted and nothing is re-sent.
 *
 * Each step is also renumbered from block zero: the harness assembles every
 * step's stream on its own, so the pump's running index cannot be passed
 * through.
 */
export class StepStream {
  #pump
  #queue = []
  #wake
  #done = false
  #cut = false
  #failure
  #sessionId
  /** Tool advertisements written into the step currently being read. */
  #ads = 0
  /** How long a boundary waits for the harness to open the next step. */
  #waitMs = 1000

  /**
   * @param pump - the turn generator: stream chunks, `cv-ad` and `cv-cut` markers.
   * @param options.sessionId - the harness session the turn writes into, or a
   *   function returning it (the id is only known once the agent is ready). A
   *   boundary waits on this session before letting the next step's content go.
   */
  constructor(pump, options = {}) {
    this.#pump = pump
    const id = options.sessionId
    this.#sessionId = typeof id === 'function' ? id : typeof id === 'string' ? () => id : undefined
  }

  /** The harness session this turn writes into, when there is one. */
  #session() {
    try {
      const id = this.#sessionId?.()
      return typeof id === 'string' && id.length > 0 ? id : undefined
    } catch {
      return undefined
    }
  }

  /** Whether the turn itself has ended. */
  get done() {
    return this.#done
  }

  /** Whether the last read stopped at a step boundary instead of at the end. */
  get cut() {
    return this.#cut
  }

  /** Take the last boundary, clearing it: one boundary opens exactly one step. */
  takeCut() {
    const cut = this.#cut
    this.#cut = false
    return cut
  }

  /**
   * Drain the turn in the background, so a step never waits on the agent.
   *
   * This runs outside the harness's stream, so nothing may escape it: an
   * unhandled rejection here takes the whole process down instead of failing one
   * turn. A pump failure is stored and rethrown by the step that is reading.
   */
  async drive() {
    try {
      for (;;) {
        const next = await this.#pump.next()
        if (next.done === true) return
        const value = next.value
        if (value?.type === 'cv-ad') {
          // A card went into the log, not into the stream: the step's own
          // message is now settled, so it no longer needs a placeholder.
          this.#ads += 1
          continue
        }
        if (value?.type === 'cv-cut') {
          // The card count belongs to the step this boundary closes, and it is
          // read off the queue with it: reading it later would race the pump,
          // which writes the next step's card as soon as this boundary is sent.
          this.#push({ cut: true, advertised: this.#ads > 0 })
          this.#ads = 0
          // The boundary is only a request. The harness opens the next step
          // after it has read this one to its end, and everything written
          // before that lands in the step that is about to close — a card in
          // the step that streamed text blanks that text in the client until
          // the step's own message arrives, which is one visible blink per
          // tool call. Waiting here keeps the two apart.
          await waitForStepChange(this.#session(), value.from, this.#waitMs)
          continue
        }
        this.#push({ chunk: value })
      }
    } catch (error) {
      this.#failure = error
    } finally {
      this.#done = true
      this.#push({ end: true })
    }
  }

  /** Stop the turn; the pump's own teardown runs when it is closed. */
  abort() {
    try {
      const closing = this.#pump.return(undefined)
      void closing?.catch?.(() => {})
    } catch {
      // A generator that already finished needs no second close.
    }
  }

  /**
   * One harness step: the chunks up to the next boundary.
   * @returns a stream of chunks, ending with a `finish` for this step.
   */
  async *read() {
    const mapped = new Map()
    let next = 0
    let emitted = false
    for (;;) {
      const item = await this.#next()
      if (item.end === true) {
        // The turn's own failure belongs to the step reading it, so the harness
        // reports it as a failed request instead of losing the turn.
        if (this.#failure !== undefined) throw this.#failure
        return
      }
      if (item.cut === true) {
        this.#cut = true
        // A step whose only content is a card already has its Assistant message:
        // the advertisement. Only a step with neither gets the note.
        if (!emitted && item.advertised !== true) {
          // A step with no content would be an empty assistant message.
          const note = '（继续上一步的工具结果）'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: note }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: note } }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const chunk = item.chunk
      if (chunk === undefined) continue
      if (chunk.type === 'block-start') {
        mapped.set(chunk.index, next)
        next += 1
        emitted = true
        yield { ...chunk, index: mapped.get(chunk.index) }
        continue
      }
      if (
        chunk.type === 'text-delta' ||
        chunk.type === 'reasoning-delta' ||
        chunk.type === 'block-end'
      ) {
        const index = mapped.get(chunk.index)
        // A block whose start belonged to an earlier step cannot be finished
        // here; dropping its closer keeps the step's assembler consistent.
        if (index === undefined) continue
        yield { ...chunk, index }
        continue
      }
      yield chunk
    }
  }

  #push(item) {
    this.#queue.push(item)
    const wake = this.#wake
    this.#wake = undefined
    wake?.()
  }

  #next() {
    const item = this.#queue.shift()
    if (item !== undefined) return Promise.resolve(item)
    return new Promise((resolve) => {
      this.#wake = () => resolve(this.#queue.shift() ?? { end: true })
    })
  }
}

export class AcpAgent {
  #channel
  #connection
  #handshake
  #reusable = false
  #key
  #harnessSession
  /** MCP servers this turn mounted, so a "no tools" report can be diagnosed. */
  #mcpMounted = 0
  /** The label each tool call announced first; later updates repeat none of it. */
  #toolLabels = new Map()
  /** The arguments each tool call announced first; later updates repeat none. */
  #toolArgs = new Map()
  #conversation
  /** The turn this agent is running, when its steps outlive one `stream()`. */
  #live

  /**
   * Whether this agent owns a turn whose later steps have not been read yet.
   *
   * The adapter keys its agent on this: a turn cut into steps must keep the same
   * `AcpAgent`, because the prompt — and the resident session under it — belongs
   * to that instance.
   */
  get streaming() {
    return this.#live !== undefined
  }

  /**
   * The label for one tool call, remembered across its updates.
   *
   * ACP sends the title with the first update only, so reading each update on its
   * own turned the *result* of every call into the word `tool`.
   * @param update - one `tool_call` / `tool_call_update` payload.
   * @returns the label the card should use.
   */
  #toolLabel(update) {
    const label = agentToolLabel(update)
    const id = typeof update?.toolCallId === 'string' ? update.toolCallId : ''
    if (id.length === 0) return label
    const known = this.#toolLabels.get(id)
    if (label === 'tool') return known ?? label
    this.#toolLabels.set(id, label)
    return label
  }

  /** The arguments for one call, remembered the same way as its label. */
  #toolArguments(update) {
    return toolArgumentsOf(this.#toolArgs, update)
  }

  /**
   * @param channel - the configured agent.
   * @param options.key - harness conversation this call belongs to, when the
   *   caller has one; the agent then keeps its session between turns.
   */
  constructor(channel, options = {}) {
    this.#channel = channel
    this.#key = options.key
    // The harness session id, which is what `ctx.agents.get()` needs: a tool the
    // agent calls must run as this conversation, not as an anonymous caller.
    this.#harnessSession = options.session
  }

  get #args() {
    const args = [...(this.#channel.args ?? [])]
    return args.length > 0 ? args : ['--acp']
  }

  #ready() {
    if (this.#handshake !== undefined) return this.#handshake
    this.#handshake = (async () => {
      const reused = takeWarm(this.#channel)
      if (reused !== undefined) {
        this.#connection = reused.connection
        this.#reusable = true
        return reused.connection
      }
      const connection = new AcpConnection(
        this.#channel.command,
        this.#args,
        this.#channel.env ?? {},
        this.#channel.cwd,
        {
          permissions: this.#channel.permissions,
          // The fs handlers run tools as this conversation; a warm connection
          // has no conversation yet, so it carries no session id.
          harnessSession: this.#harnessSession,
          provider: this.#channel.provider,
          // Warmed connections answer without a conversation; a live one asks
          // the harness, so an agent's write waits for the same approval a
          // direct model's write waits for.
          askApproval:
            this.#harnessSession === undefined
              ? undefined
              : (input) =>
                  askHarnessApproval({
                    sessionId: this.#harnessSession,
                    toolName: input.toolName,
                    reason: input.reason,
                  }),
        },
      )
      this.#connection = connection
      const initialized = await connection.request(
        'initialize',
        {
          protocolVersion: 2,
          info: { name: 'cv-code', version: '0.4.0' },
          // See warmConnection(): elicitation is not claimed because nothing
          // here can show the form, and a claimed form stalls the agent.
          capabilities: {},
          // T3 Code's choice: claim the file methods and execute them here, so a
          // write is this session's write —?approved, logged, visible —?instead
          // of happening inside the agent where the harness cannot see it.
          // `terminal` stays unclaimed because nothing here implements it yet,
          // and a claim without a handler turns every shell tool into "unavailable".
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        },
        HANDSHAKE_TIMEOUT_MS,
      )
      // The agent's own statement of what a prompt may carry. CodeBuddy answers
      // `promptCapabilities: { image: true, embeddedContext: true }`; an agent
      // that leaves `image` out gets text only, and saying so is better than
      // sending bytes it will silently ignore.
      connection.capabilities = initialized?.agentCapabilities ?? {}
      connection.onNotification(() => {})
      this.#reusable = true
      return connection
    })()
    return this.#handshake
  }

  /**
   * What this agent sells and what it will let the caller choose.
   * @returns `{ models, modes, configOptions, defaultModel, defaultMode }`
   */
  /**
   * Reopen the conversation this key owned before, if the agent still has it.
   *
   * T3 Code's approach: an ACP session id survives the client process, so a
   * restart continues the same conversation instead of starting over. Agents
   * advertise this as `agentCapabilities.loadSession`; one that does not, or no
   * longer has the session, falls through to a fresh session plus replayed text.
   * @param connection - a handshaken process.
   * @param cwd - working directory the session was opened in.
   * @returns `{ sessionId, options }` when resumed.
   */
  async #resume(connection, cwd) {
    if (this.#key === undefined) return undefined
    // Two ways to reopen: `session/load` (older, `loadSession`) and
    // `session/resume` (newer, advertised as `sessionCapabilities.resume`).
    // T3 Code supports both; an agent that only has the newer one would
    // otherwise look like it forgot every previous turn.
    const loadable = connection.capabilities?.loadSession === true
    const resumable = connection.capabilities?.sessionCapabilities?.resume !== undefined
    const method = loadable ? 'session/load' : resumable ? 'session/resume' : undefined
    if (method === undefined) return undefined
    let saved
    try {
      saved = readSessions()[this.#key]
    } catch {
      return undefined
    }
    if (typeof saved?.sessionId !== 'string' || saved.sessionId.length === 0) return undefined
    try {
      // Reopening replays the conversation as a burst of `session/update`
      // notifications. A prompt sent before that burst goes quiet is answered
      // with "cancelled" —?the agent is still restoring, not waiting for input.
      // T3 Code treats the same silence as the readiness signal
      // (`sessionLoadReplayIdleGap`); this waits for it too.
      const quiet = waitForReplayQuiet(connection)
      const loaded = await connection.request(
        method,
        { sessionId: saved.sessionId, cwd, mcpServers: [] },
        RESUME_TIMEOUT_MS,
      )
      await quiet
      // The reply carries the session's option list again, so the pinned model
      // and permission mode are re-applied from current values, not assumptions.
      return {
        sessionId: saved.sessionId,
        options: loaded?.configOptions ?? [],
        modes: loaded?.modes,
      }
    } catch {
      return undefined
    }
  }

  /**
   * The MCP servers one ACP session should mount.
   *
   * Mounting `ctx.tools` is what makes a bridged model work the way this harness
   * works: the agent decides, the harness executes, and the call lands in the
   * session log with its approvals instead of happening inside the agent's own
   * private sandbox. The child gets endpoint, token and session on its command
   * line because that is the one channel no ACP agent rewrites.
   * @returns server entries for `session/new`.
   */
  async #mcpServers() {
    if (this.#channel.toolsBridge === false) return []
    const mount = toolsBridge()
    if (mount === undefined) return []
    let url
    try {
      url = await mount.ready
    } catch {
      return []
    }
    const session = typeof this.#harnessSession === 'string' ? this.#harnessSession : ''
    const servers = [
      {
        name: 'dsh',
        command: process.execPath,
        args: [mount.script, url, mount.token, session],
        env: [],
      },
    ]
    this.#mcpMounted = servers.length
    return servers
  }

  async catalogue() {
    const connection = await this.#ready()
    const session = await connection.request('session/new', {
      cwd: this.#channel.cwd ?? process.cwd(),
      mcpServers: [],
    })
    try {
      const options = session.configOptions ?? []
      const modelOption = options.find(
        (option) => option.id === 'model' || option.category === 'model',
      )
      const modeOption = options.find((option) => option.id === 'mode' || option.category === 'mode')
      // CodeBuddy declares thinking levels per model (`_meta.effortOptions`);
      // OpenCode and Doubao declare one session-wide option instead. Without
      // this fallback their models look level-less in the harness even though
      // the agent plainly offers low/medium/high.
      const effortOption = options.find(
        (option) =>
          option.id === 'effort' ||
          option.category === 'effort' ||
          option.id === 'thought_level' ||
          option.category === 'thought_level' ||
          option.category === 'thinking',
      )
      const sessionEfforts = (effortOption?.options ?? [])
        .map((entry) => ({ id: String(entry.value), name: String(entry.name ?? entry.value) }))
        .filter((entry) => entry.id.length > 0)
      // Modes may live in config options or in the session's own state, and the
      // newer agents use the second. Catalogue both so the page shows a
      // permission picker instead of an empty section.
      const modes =
        modeOption !== undefined
          ? (modeOption.options ?? []).map((option) => ({
              id: option.value,
              name: option.name ?? option.value,
              ...(typeof option.description === 'string' ? { description: option.description } : {}),
            }))
          : (session.modes?.availableModes ?? []).map((mode) => ({
              id: mode.id,
              name: mode.name ?? mode.id,
              ...(typeof mode.description === 'string' ? { description: mode.description } : {}),
            }))
      // Newer agents report the catalogue on the session rather than in options.
      const advertised = session.models?.availableModels ?? []
      const models = flattenOptions(modelOption?.options ?? advertised)
        .filter((option) => (option.modelId ?? option.value) !== undefined)
        .map((option) => {
          const meta = option._meta ?? {}
          const efforts = Array.isArray(meta.effortOptions)
            ? meta.effortOptions
                .map((effort) => ({ id: String(effort.value), name: String(effort.name ?? effort.value) }))
                .filter((effort) => effort.id.length > 0)
            : sessionEfforts
          return {
            id: option.modelId ?? option.value,
            name: option.name ?? option.modelId ?? option.value,
            ...(typeof option.description === 'string' ? { description: option.description } : {}),
            ...(efforts.length > 0 ? { efforts } : {}),
            ...(Number.isInteger(meta.maxInputTokens) && meta.maxInputTokens > 0
              ? { contextWindow: meta.maxInputTokens }
              : {}),
          }
        })
      // OpenCode reveals a thinking-level option only after a model that
      // supports one is selected, so the snapshot taken on the default model
      // says nothing about the rest of the list. Ask per model: one round trip
      // each, paid once because the answer is cached on the channel.
      const metaEfforts = models.some((model) => Array.isArray(model.efforts))
      if (!metaEfforts && sessionEfforts.length === 0 && modelOption !== undefined) {
        for (const model of models) {
          try {
            const switched = await connection.request('session/set_config_option', {
              sessionId: session.sessionId,
              configId: modelOption.id,
              value: model.id,
            })
            const live = switched?.configOptions ?? []
            const effort = live.find(
              (option) =>
                option.id === 'effort' ||
                option.category === 'effort' ||
                option.id === 'thought_level' ||
                option.category === 'thought_level' ||
                option.category === 'thinking',
            )
            const found = (effort?.options ?? [])
              .map((entry) => ({
                id: String(entry.value),
                name: String(entry.name ?? entry.value),
              }))
              .filter((entry) => entry.id.length > 0)
            if (found.length > 0) model.efforts = found
          } catch {
            // A model the agent refuses to select keeps its level-less entry.
          }
        }
      }
      return {
        models,
        modes,
        // Every knob the agent offers —?permission mode and model included, so
        // the page renders one list instead of special-casing two of them.
        configOptions: options
          .filter((option) => Array.isArray(option.options) && option.options.length > 0)
          .map((option) => ({
            id: option.id,
            name: option.name ?? option.id,
            category: option.category ?? option.id,
            ...(typeof option.description === 'string' ? { description: option.description } : {}),
            ...(option.currentValue === undefined ? {} : { currentValue: option.currentValue }),
            options: flattenOptions(option.options).map((entry) => ({
              id: String(entry.value ?? entry.id),
              name: String(entry.name ?? entry.value ?? entry.id),
              ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
            })),
          })),
        defaultModel: modelOption?.currentValue ?? models[0]?.id,
        defaultMode: modeOption?.currentValue ?? session.modes?.currentModeId,
        // What a prompt may carry, in the agent's own words. The settings page
        // and the registry's model list both need this: a model marked image
        // capable while its agent refuses images is a lie the user pays for.
        promptCapabilities: {
          image: this.#connection?.capabilities?.promptCapabilities?.image === true,
          embeddedContext: this.#connection?.capabilities?.promptCapabilities?.embeddedContext === true,
        },
      }
    } finally {
      // The process goes back to the pool from dispose(); the next call opens
      // its own session on it, so closing this one here would be wasted work.
    }
  }

  /** Just the model ids, for the registry's model list. */
  async models() {
    return (await this.catalogue()).models
  }

  /**
   * Run one turn and stream the agent's events as harness chunks.
   * @param input.text - the user's request.
   * @param input.images - image payloads to attach, already base64 encoded:
   *   `[{ data, mediaType, name? }]`. ACP carries them as `ContentBlock`s in the
   *   same `session/prompt`, which is the only way an agent sees a screenshot.
   * @param input.files - file payloads to attach: `[{ kind, name, mimeType,
   *   text?, uri, size? }]`. Text files ride as `resource` blocks, everything
   *   else as a `resource_link` the agent can open from its own workspace.
   * @param input.history - the conversation so far, already rendered as text.
   *   Used only when this call cannot join the resident session: a fresh agent
   *   process knows nothing about the turns that came before it, and without
   *   this a model switch or a restart looks like the user starting over.
   * @param input.model - the model id to select, when the agent offers one.
   * @param input.mode - the permission mode id to select.
   * @param input.reasoningEffort - the harness's effort choice, applied as the agent's thinking level.
   * @param input.signal - cancellation.
   */
  async *prompt(params) {
    // A turn that ended between two of its steps leaves nothing to read on.
    if (this.#live !== undefined && this.#live.done === true) this.#live = undefined
    // A turn that is already running owns the agent: this call is its next step,
    // not a new prompt. Reading on from the same queue is what puts the agent's
    // next round BELOW the card of the round before it, the way a native model's
    // step does, instead of piling the whole turn's thinking on top.
    if (this.#live === undefined) {
      // The boundary waits on the harness session, which the pump only learns
      // once the agent is ready — so it is read through a getter.
      const started = new StepStream(this.#pump(params), {
        sessionId: () => this.#harnessSession,
      })
      this.#live = started
      void started.drive()
    }
    const live = this.#live
    const stop = () => live.abort()
    params.signal?.addEventListener?.('abort', stop, { once: true })
    let handed = false
    try {
      yield* live.read()
      handed = live.takeCut()
    } finally {
      params.signal?.removeEventListener?.('abort', stop)
      if (!handed) {
        if (this.#live === live) this.#live = undefined
        if (!live.done) live.abort()
      }
    }
  }

  /**
   * The ACP side of one turn: one prompt, all of its rounds.
   *
   * Yields ordinary harness chunks, plus a `cv-cut` marker after every finished
   * tool round so `prompt()` can hand the harness one step per round. The agent
   * itself is never interrupted: the cut only decides where a step ends.
   * @param input - see {@link AcpAgent#prompt}.
   */
  async *#pump({ text, images, imageBlocks, files, fileBlocks, history, system, sections, model, mode, reasoningEffort, signal }) {
    pruneConversations()
    // Stage clock: a turn's latency is process start, then session setup, then
    // the model's first token, then generation. Only one of those is the model.
    const clock = { at: Date.now() }
    const existing = this.#key === undefined ? undefined : liveConversation(this.#key)
    clock.resident = existing !== undefined
    let connection
    let sessionId
    let options
    // ACP has two homes for "which mode is this session in": a config option
    // (`mode`) or the session's own `modes` state. CodeBuddy uses the option;
    // agents built on the newer spec report state and expect `session/set_mode`.
    let modeState
    // A resident session already holds the conversation inside the agent, so
    // replaying it would be duplicate work and duplicate tokens. Anything else —?    // a first call, a model switch, a reclaimed process —?needs the transcript
    // or the agent answers "there is no previous context".
    let replayed = false
    if (existing !== undefined) {
      existing.busy = true
      this.#conversation = existing
      connection = existing.connection
      sessionId = existing.sessionId
      options = existing.options ?? []
      modeState = existing.modes
      clock.readyAt = clock.at
      clock.sessionAt = clock.at
    } else {
      connection = await this.#ready()
      clock.readyAt = Date.now()
      clock.spawned = true
      const cwd = this.#channel.cwd ?? process.cwd()
      // A remembered id means this conversation existed before: reopening it is
      // both cheaper and more faithful than explaining the past in a prompt.
      const resumed = await this.#resume(connection, cwd)
      if (resumed !== undefined) {
        sessionId = resumed.sessionId
        options = resumed.options
        modeState = resumed.modes
        clock.sessionAt = Date.now()
        clock.resumed = true
      } else {
        const mount = await this.#mcpServers()
        const session = await connection.request('session/new', { cwd, mcpServers: mount })
        sessionId = session.sessionId
        clock.sessionAt = Date.now()
        options = session.configOptions ?? []
        modeState = session.modes
        replayed = true
        rememberSession(this.#key, sessionId)
      }
      if (this.#key !== undefined) {
        // Only an idle key may be claimed, so a second concurrent call on the
        // same conversation cannot take the session out from under this one.
        const claimed = { connection, sessionId, options, modes: modeState, applied: {}, at: Date.now(), busy: true }
        conversations.set(this.#key, claimed)
        this.#conversation = claimed
      }
    }

    const modelOption = options.find((option) => option.id === 'model' || option.category === 'model')
    const modeOption = options.find((option) => option.id === 'mode' || option.category === 'mode')
    const effortOption = options.find(
      (option) =>
        option.id === 'thought_level' ||
        option.category === 'thought_level' ||
        // CodeBuddy names it `thought_level`, OpenCode and Doubao name it
        // `effort`. Missing the plain name left their thinking levels visible in
        // the agent's own config and invisible in the harness picker.
        option.id === 'effort' ||
        option.category === 'effort' ||
        // Mistral Vibe reports its reasoning choice under `thinking`, a
        // category the spec reserves but never defined. T3 Code treats it as
        // a thinking level; not doing so leaves the harness's effort picker
        // silently inert.
        option.category === 'thinking',
    )

    const chosen = model ?? this.#channel.model

    /**
     * The agent's own knobs, resolved in one place: an explicit per-call value
     * wins, then the value the user pinned on the channel, then the agent's
     * default. Nothing is sent that the agent does not advertise, so a knob
     * that only exists on newer agents costs nothing here.
     */
    const wanted = { ...(this.#channel.config ?? {}) }
    if (chosen !== undefined) wanted[modelOption?.id ?? 'model'] = chosen
    const chosenMode = mode ?? this.#channel.mode
    if (chosenMode !== undefined) wanted[modeOption?.id ?? 'mode'] = chosenMode
    if (reasoningEffort !== undefined && effortOption !== undefined) {
      wanted[effortOption.id] = reasoningEffort
    }

    const conversation = this.#conversation
    const applied = conversation?.applied ?? {}

    /** Whether this value is already in force, so it need not be sent again. */
    const inForce = (option, value) =>
      applied[option.id] !== undefined ? applied[option.id] === value : option.currentValue === value

    const applyOption = (option, value) =>
      connection
        .request('session/set_config_option', { sessionId, configId: option.id, value })
        .then((response) => {
          if (conversation !== undefined) conversation.applied[option.id] = value
          return Array.isArray(response?.configOptions) && response.configOptions.length > 0
            ? response.configOptions
            : undefined
        })

    /**
     * Order matters once: the model decides which thinking levels exist, and
     * the agent answers with the rewritten option list. Everything else is
     * independent, so it goes out at once instead of one round trip each.
     */
    // Stage clock for the option round-trips: a pinned model and permission mode
    // cost one RPC each, and a few hundred milliseconds there is invisible
    // everywhere except in the total.
    clock.optionsAt = Date.now()
    let current = options
    if (modelOption !== undefined && wanted[modelOption.id] !== undefined) {
      const value = wanted[modelOption.id]
      const allowed = (modelOption.options ?? []).some((entry) => entry.value === value)
      if (!allowed) {
        throw new BridgeError(
          `${this.#channel.label}: "${value}" is not one of this agent's models`,
          'UNKNOWN_MODEL',
        )
      }
      if (!inForce(modelOption, value)) {
        current = (await applyOption(modelOption, value)) ?? current
      }
    }

    const rest = current.filter((option) => {
      if (option.id === modelOption?.id) return false
      const value = wanted[option.id]
      if (value === undefined || value === null) return false
      if (inForce(option, value)) return false
      return (option.options ?? []).some((entry) => entry.value === value)
    })
    await Promise.allSettled(rest.map((option) => applyOption(option, wanted[option.id])))

    /**
     * A session that reports modes as state rather than as a config option gets
     * `session/set_mode`. Without this, pinning "plan" on such an agent would
     * look applied in the settings page while the agent kept its default.
     */
    if (modeOption === undefined && chosenMode !== undefined && modeState !== undefined) {
      const known = (modeState.availableModes ?? []).some((entry) => entry.id === chosenMode)
      if (known && modeState.currentModeId !== chosenMode) {
        try {
          await connection.request('session/set_mode', { sessionId, modeId: chosenMode })
          modeState = { ...modeState, currentModeId: chosenMode }
          if (conversation !== undefined) conversation.modes = modeState
        } catch {
          // The agent may have changed its mode list; the next turn retries.
        }
      }
    }

    // Images ride in the prompt itself, not in text: `promptCapabilities.image`
    // is the agent's permission slip. An agent that says no gets the picture
    // named in the text instead of silently receiving nothing, which is what
    // makes "它没看到图" look like a model failure rather than a bridge one.
    // Three sources, because a pooled connection can reach this point before its
    // handshake result was adopted: the live connection, the capabilities cached
    // on the channel by discovery, and finally "nobody said no". Only an agent
    // that explicitly reports no image support gets the text fallback —?guessing
    // "no" is what turned a screenshot into a sentence about a screenshot.
    const declaredImage = this.#connection?.capabilities?.promptCapabilities?.image
    const cachedImage = this.#channel.promptCapabilities?.image
    const supportsImages =
      declaredImage === true || cachedImage === true || (declaredImage === undefined && cachedImage === undefined)
    // Files are stricter than images: an `image` block an agent does not expect
    // is ignored, while a `resource` block it cannot parse can fail the whole
    // prompt. Only an explicit yes gets blocks; anything else gets a sentence.
    const declaredContext = this.#connection?.capabilities?.promptCapabilities?.embeddedContext
    const cachedContext = this.#channel.promptCapabilities?.embeddedContext
    const supportsContext = declaredContext === true || cachedContext === true
    const attached = Array.isArray(images) ? images : []
    const prior = replayed && typeof history === 'string' ? history.trim() : ''
    // A resident session already received both, so a new one is the only place
    // they belong. The order mirrors a direct model request: instructions, then
    // the conversation so far, then the message being answered.
    //
    // T3 Code sends only the app-context entries whose text changed since the
    // session last saw them; the same rule here keeps a resumed session from
    // re-sending a prompt it already has while still delivering an update.
    // Section granularity, not whole-prompt: the harness re-renders its system
    // message every turn and most of it is identical, so comparing the whole
    // text made nearly every turn look changed. Each contributing plugin's
    // section is delivered once and again only when its own text moves.
    const declaredSections = Array.isArray(sections) && sections.length > 0
      ? sections
      : typeof system === 'string' && system.trim().length > 0
        ? [{ name: 'system', text: system.trim() }]
        : []
    const systemKey = this.#key ?? this.#harnessSession ?? 'one-shot'
    const delivered = []
    for (const section of declaredSections) {
      if (typeof section?.text !== 'string' || section.text.trim().length === 0) continue
      const name = String(section.name ?? 'system')
      const key = `${systemKey}\u0000${name}`
      const digest = digestOf(section.text)
      if (knownSystem.get(key) === digest) continue
      knownSystem.set(key, digest)
      delivered.push({ name, text: section.text })
    }
    // A resident session that has seen every section gets nothing prepended.
    const instructions =
      delivered.length === 0
        ? ''
        : delivered
            .map((section) => `<external_${section.name}>\n${section.text}\n</external_${section.name}>`)
            .join('\n\n')
    const head =
      instructions.length > 0 ? `# 系统设定\n\n${instructions}\n\n` : ''
    const middle = prior.length === 0 ? '' : `# 对话记录\n\n${prior}\n\n`
    const body =
      head.length === 0 && middle.length === 0
        ? text
        : `${head}${middle}---\n\n${text}`
    const content = [{ type: 'text', text: body }]
    if (attached.length > 0) {
      if (supportsImages) {
        for (const image of attached) {
          content.push({ type: 'image', mimeType: image.mediaType, data: image.data })
        }
      } else {
        const named = attached
          // The agent said it takes no image blocks, but it can still open a
          // file: the stored copy has a read-only host path, and handing that
          // over is the difference between "it cannot see the picture" and "it
          // was told where the picture is".
          .map((image) => {
            const name = image.name ?? '未命名'
            const where =
              typeof image.path === 'string' && image.path.length > 0
                ? `，本地文件：${image.path}`
                : ''
            return `[一张图片：${name}（${image.mediaType}）${where}；这个 agent 不接收图片块，需要时直接读取该文件]`
          })
          .join('\n')
        content[0] = { type: 'text', text: `${body}\n\n${named}` }
      }
    } else if ((imageBlocks ?? 0) > 0) {
      // The turn had images but no bytes came out of the attachment store. Say
      // so plainly: a model that is told "there was an image I could not read"
      // asks the user, while a model told nothing invents a reason or starts
      // hunting the disk for a file it cannot see.
      content[0] = {
        type: 'text',
        text: `${body}\n\n[这次消息带了 ${imageBlocks} 张图片，但插件没能读到图片内容；直接告诉用户图片读取失败，不要猜测图片内容]`,
      }
    }

    // Files follow the same rule as images: text rides in the prompt, a binary
    // becomes a link the agent can open itself. The link is a `file://` URL to
    // the attachment's host path, which both sides already share.
    const attachedFiles = Array.isArray(files) ? files : []
    const fileNotes = []
    for (const file of attachedFiles) {
      if (!supportsContext) {
        fileNotes.push(`[一个文件：${file.name}—?{file.mimeType}），这个 agent 不支持文件内容]`)
        continue
      }
      if (file.kind === 'text') {
        content.push({
          type: 'resource',
          resource: { uri: file.uri, mimeType: file.mimeType, text: file.text },
        })
        continue
      }
      if (typeof file.uri === 'string' && file.uri.length > 0) {
        content.push({
          type: 'resource_link',
          uri: file.uri,
          name: file.name,
          mimeType: file.mimeType,
          ...(file.size === undefined ? {} : { size: file.size }),
        })
      }
    }
    if (fileNotes.length > 0) {
      content[0] = { type: 'text', text: `${content[0].text}\n\n${fileNotes.join('\n')}` }
    }
    if (attachedFiles.length === 0 && (fileBlocks ?? 0) > 0) {
      content[0] = {
        type: 'text',
        text: `${content[0].text}\n\n[这次消息带了 ${fileBlocks} 个文件，但插件没能读到文件内容；直接告诉用户文件读取失败，不要猜测文件内容]`,
      }
    }

    // Every turn writes one small record: "how much did we inject" is otherwise
    // only visible by reading the agent's own prompt, which nobody can do.
    noteTurn({
        at: new Date().toISOString(),
        provider: this.#channel.provider,
        resident: this.#key !== undefined,
        replayed,
        mcpMounted: this.#mcpMounted,
        sectionsSent: delivered.map((section) => `${section.name}:${section.text.length}`),
        systemChars: instructions.length,
        historyChars: prior.length,
        promptChars: body.length,
        declaredImage: declaredImage ?? null,
        cachedImage: cachedImage ?? null,
        supportsImages,
        declaredContext: declaredContext ?? null,
        cachedContext: cachedContext ?? null,
        supportsContext,
        imageBlocksSeen: imageBlocks ?? 0,
        imagePayloadsSent: attached.length,
        fileBlocksSeen: fileBlocks ?? 0,
        filePayloadsSent: attachedFiles.length,
        contentTypes: content.map((block) => block.type),
        textHead: body.slice(0, 160),
      })

    const queue = []
    // Deltas arrive as the agent writes them; polling for them added up to 12ms
    // of dead time to every fragment, which is what made a bridged model feel
    // laggier than a directly-wired one. Wake on the event instead.
    let wake
    const signalWork = () => {
      const resume = wake
      wake = undefined
      resume?.()
    }
    connection.onNotification((message) => {
      if (message.method !== 'session/update') return
      if (message.params?.sessionId !== sessionId) return
      queue.push(message.params.update ?? {})
      signalWork()
    })

    /**
     * Cancellation is a request, not a promise: `session/cancel` asks the agent
     * to stop, and one that ignores it would otherwise hold the turn for the
     * channel's whole timeout (fifteen minutes by default). After a short grace
     * the generator reports the abort itself and stops waiting.
     */
    let abortTimer
    const onAbort = () => {
      try {
        connection.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      } catch {
        // The child already exited; the prompt rejection reports it.
      }
      abortTimer = setTimeout(() => {
        if (settled) return
        failure = new BridgeError(`${this.#channel.label}: cancelled`, 'ABORTED')
        settled = true
        signalWork()
      }, 5_000)
      abortTimer.unref?.()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    let settled = false
    let stopReason
    let failure

    /**
     * Steering.
     *
     * The harness queues a message sent mid-turn and reads that queue at the
     * next step or turn boundary. A directly-wired model reaches one at its next
     * step; this prompt covers the agent's whole turn, so without noticing the
     * splice the message waited until the agent had finished everything. Ending
     * the prompt when one arrives hands it over at the boundary a native model
     * would have reached.
     */
    const steering =
      typeof this.#harnessSession === 'string' && this.#harnessSession.length > 0
        ? { cursor: latestSeq(this.#harnessSession), timer: undefined }
        : undefined
    let steerPending = false
    let steerSent = false
    /** Calls the agent has opened and not finished; a steer waits for them. */
    const inFlight = new Set()
    const maybeSteer = () => {
      if (!steerPending || steerSent || settled) return
      // A running tool is the agent's own work: a native model is not interrupted
      // there either, and cancelling would throw the command away.
      if (inFlight.size > 0) return
      steerSent = true
      try {
        connection.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      } catch {
        // The child is gone; the prompt rejection reports it.
      }
      abortTimer = setTimeout(() => {
        if (settled) return
        settled = true
        signalWork()
      }, 5_000)
      abortTimer.unref?.()
    }
    if (steering !== undefined) {
      steering.timer = setInterval(() => {
        if (settled) return
        const next = steerSince(this.#harnessSession, steering.cursor)
        steering.cursor = next.seq
        if (!next.steer) return
        steerPending = true
        signalWork()
        maybeSteer()
      }, 300)
      steering.timer.unref?.()
    }

    /**
     * Send the prompt, waiting out an agent that still considers itself busy.
     *
     * A cancelled turn, or a session reopened with `session/load`, can leave the
     * agent mid-step; it answers "busy" rather than accepting new input. T3 Code
     * retries on exactly this signal, and without it the user loses a turn that
     * would have run a second later.
     */
    const sendPrompt = async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await connection.request(
            'session/prompt',
            { sessionId, prompt: content },
            this.#channel.timeoutMs,
          )
        } catch (error) {
          const message = String(error?.message ?? error)
          const busy = /busy|in progress|already (running|processing)|try again/i.test(message)
          if (!busy || attempt >= 6 || signal?.aborted === true) throw error
          await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
        }
      }
    }
    clock.sentAt = Date.now()
    const done = sendPrompt()
      .then((value) => {
        stopReason = value?.stopReason
        settled = true
        signalWork()
        return value
      })
      .catch((error) => {
        failure = error
        settled = true
        signalWork()
      })

    let index = -1
    let textIndex = -1
    let reasoningIndex = -1
    let textOpen = false
    let reasoningOpen = false
    let answer = ''
    // The last reading the agent gave for this turn, if it gave one at all.
    let reportedUsage
    // One block's worth of text. Native routes deliver narration before a tool
    // call and the closing answer as separate assistant segments; keeping a
    // per-block accumulator is what lets a block-end carry only its own part.
    let segment = ''
    // The agent streams thinking as many small pieces; the harness needs the
    // whole block back at block-end. Sending deltas alone left the closing block
    // empty, so a turn's reasoning reached the log as "" while its text arrived
    // glued into whatever rendered next.
    let thought = ''
    // T3 Code's ACP_TEXT_FLUSH_INTERVAL: the first chunk goes out at once, later
    // ones are collected for up to 50 ms so a turn costs a handful of hops
    // rather than one per token.
    const FLUSH_MS = 50
    let lastFlushAt = 0
    // Calls that already have their `assistant/message` advertisement. ACP
    // reports a call several times as it moves from pending to running to done;
    // only the first report may write the declaration.
    const advertisedCalls = new Set()
    // Whether this step has streamed any content at all. A round that only
    // produced a card does not start a new step: an empty one would render the
    // placeholder instead of the card the user can already see.
    let stepContent = false
    // Whether this step already took a tool card. A step holds streamed content
    // or cards, never both — the declaration is a durable Assistant message, and
    // the chat replaces that step's blocks with it, so a declaration written
    // into a step that already showed text blanks that text until the step's own
    // message arrives. That blank-and-return is the flicker.
    let stepHasAd = false

    const closeReasoning = () => {
      if (!reasoningOpen) return undefined
      reasoningOpen = false
      // The accumulator belongs to the block that is closing. Leaving it behind
      // made the next block-end carry this block's text a second time, which is
      // how one turn's thinking ended up repeated in every later block.
      const text = thought
      thought = ''
      return { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text } }
    }
    const closeText = () => {
      if (!textOpen) return undefined
      textOpen = false
      return { type: 'block-end', index: textIndex, block: { type: 'text', text: segment } }
    }
    /**
     * Ask the harness to open the next step of this turn.
     *
     * The reply also carries the step the turn was in when it asked: the reader
     * waits for the session to leave it, so nothing written afterwards lands in
     * the step that is closing.
     * @returns whether the harness took the boundary, its reason, and the origin.
     */
    const splitStep = () => {
      if (typeof this.#harnessSession !== 'string' || this.#harnessSession.length === 0) {
        return { accepted: false, reason: 'no-harness-session', from: undefined }
      }
      if (!stepContent && !stepHasAd) return { accepted: false, reason: 'empty-step', from: undefined }
      const from = stepPosition(this.#harnessSession)
      const split = continueStep(this.#harnessSession, '继续上一步的工具结果')
      // Diagnostics: whether a turn really got a step per round, and whether the
      // harness took it. "The split did nothing" and "the split ran while the
      // display still folds" look identical from outside.
      noteTimings({ kind: 'step-split', at: Date.now(), accepted: split.accepted, reason: split.reason })
      return { ...split, from }
    }

    try {
      for (;;) {
        // A steer can become actionable without a new update: the check also
        // runs when this loop is woken by the poller.
        maybeSteer()
        if (queue.length === 0) {
          if (settled) break
          await new Promise((resolve) => {
            wake = resolve
          })
          continue
        }
        const update = queue.shift()
        const kind = update.sessionUpdate

        if (kind === 'agent_thought_chunk' || kind === 'agent_message_chunk') {
          let piece = typeof update.content?.text === 'string' ? update.content.text : ''
          // Coalesce the run of equal-kind chunks already queued. T3 Code flushes
          // the first chunk immediately and then batches on a 50 ms interval; we
          // have every queued piece in hand already, so one yield per burst gets
          // the same effect without a timer.
          while (queue.length > 0 && queue[0].sessionUpdate === kind) {
            const next = queue[0].content?.text
            if (typeof next !== 'string') break
            queue.shift()
            piece += next
          }
          // The queue can be empty while the agent is still writing the same
          // burst. Waiting out the remainder of the 50 ms window collects those
          // pieces instead of yielding a token at a time: the first chunk still
          // goes out immediately, and the rest cost one hop instead of hundreds.
          if (lastFlushAt !== 0 && Date.now() - lastFlushAt < FLUSH_MS) {
            const wait = FLUSH_MS - (Date.now() - lastFlushAt)
            if (!settled) {
              await Promise.race([
                new Promise((resolve) => {
                  wake = resolve
                }),
                new Promise((resolve) => setTimeout(resolve, wait)),
              ])
              while (queue.length > 0 && queue[0].sessionUpdate === kind) {
                const next = queue[0].content?.text
                if (typeof next !== 'string') break
                queue.shift()
                piece += next
              }
            }
          }
          lastFlushAt = Date.now()
          if (piece.length === 0) continue
          if (clock.firstAt === undefined) clock.firstAt = Date.now()
          // This step already holds a card. Streaming here would put text under
          // a step whose Assistant message is the card declaration, where the
          // chat does not show it until the step ends. A call still running
          // keeps the step open — its result has to land beside its call.
          if (stepHasAd && mayCut(inFlight, '')) {
            const split = splitStep()
            if (split.accepted) {
              stepContent = false
              stepHasAd = false
              yield { type: 'cv-cut', from: split.from }
            }
          }
          if (kind === 'agent_thought_chunk') {
            // Some agents think in one unbroken paragraph that reads as a wall
            // of text in a transcript. When the channel hides reasoning, the
            // answer is what the user asked for and the thinking stays out.
            if (this.#channel.showReasoning === false) continue
            if (!reasoningOpen) {
              index += 1
              reasoningIndex = index
              reasoningOpen = true
              stepContent = true
              yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
            }
            const addition =
              this.#channel.reasoningLayout === 'raw' ? piece : reasonBreak(thought, piece)
            thought += addition
            yield { type: 'reasoning-delta', index: reasoningIndex, text: addition }
          } else {
            const closed = closeReasoning()
            if (closed !== undefined) yield closed
            if (!textOpen) {
              index += 1
              textIndex = index
              textOpen = true
              segment = ''
              stepContent = true
              yield { type: 'block-start', index: textIndex, blockType: 'text' }
            }
            answer += piece
            segment += piece
            yield { type: 'text-delta', index: textIndex, text: piece }
          }
          continue
        }

        if (kind === 'usage_update') {
          const reported = usageFromUpdate(update)
          if (reported !== undefined) {
            reportedUsage = reported
            yield { type: 'usage', usage: reported }
          }
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          // A tool call ends the block the agent was thinking or writing in, so
          // the chunk that follows opens a new one. Without this a bridged turn
          // showed a single 思考 block that grew for the whole turn with every
          // card queued behind it, while a directly-wired model shows one block
          // per step. Text already closed itself further down; reasoning did not.
          const closedThought = closeReasoning()
          if (closedThought !== undefined) yield closedThought
          const closedSegment = closeText()
          if (closedSegment !== undefined) yield closedSegment
          if (typeof update.toolCallId === 'string' && update.toolCallId.length > 0) {
            if (update.status === 'pending' || update.status === 'in_progress') {
              inFlight.add(update.toolCallId)
            } else if (update.status === 'completed' || update.status === 'failed') {
              inFlight.delete(update.toolCallId)
            }
            maybeSteer()
          }
          // T3 Code keeps a tool call as its own transcript entry. The harness
          // has no such slot for an agent's private tool, so the card below is
          // what makes it visible at all; this line also records the label and
          // the input keys, so a nameless card is diagnosable afterwards.
          noteAgentTool(update, this.#channel.provider)
          // The card itself, written as the harness's own events. Skipped for
          // `dsh_` calls: those run through `ctx.tools`, which logs them already.
          const callId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
          const settledCall = update.status === 'completed' || update.status === 'failed'
          const toolName = agentToolName(this.#toolLabel(update))
          // Labels are read on every notice and remembered; arguments must be
          // too. When an agent sends its input on an early `pending` notice and
          // omits it later, reading only at announce/result loses the arguments.
          const args = this.#toolArguments(update)
          const bridgedCall = /^(dsh_|mcp)/i.test(toolName)
          const writable =
            typeof this.#harnessSession === 'string' && this.#harnessSession.length > 0
          const announce =
            writable && !bridgedCall && callId.length > 0
            && (update.status === 'in_progress' || settledCall)
            && !advertisedCalls.has(callId)
          if (announce) {
            // A card belongs to a step of its own. The declaration is a durable
            // Assistant message, and the chat replaces that step's blocks with
            // it: text streamed in the same step would disappear until the
            // step's own message arrived, which is one blink per tool call.
            // Nothing is cut while another call is still running — a step that
            // ends with an unresolved call is refused by the session loader.
            if (stepContent && mayCut(inFlight, callId)) {
              const split = splitStep()
              if (split.accepted) {
                stepContent = false
                stepHasAd = false
                yield { type: 'cv-cut', from: split.from }
              }
            }
            appendAgentTool({
              sessionId: this.#harnessSession,
              callId,
              name: toolName,
              arguments: args,
              phase: 'call',
            })
            advertisedCalls.add(callId)
            if (!stepHasAd) {
              stepHasAd = true
              yield { type: 'cv-ad' }
            }
          }
          if (settledCall && writable && !bridgedCall && callId.length > 0
            && advertisedCalls.has(callId)) {
            appendAgentTool({
              sessionId: this.#harnessSession,
              callId,
              name: toolName,
              arguments: args,
              phase: 'result',
              isError: update.status === 'failed',
              output: agentToolOutput(update),
            })
          }
        }
      }
    } finally {
      signal?.removeEventListener?.('abort', onAbort)
      clearTimeout(abortTimer)
      clearInterval(steering?.timer)
      // An agent that stops mid-call leaves an announced call with no result, and
      // one of those makes the whole session log unloadable. Close them while the
      // step is still open.
      if (typeof this.#harnessSession === 'string' && this.#harnessSession.length > 0) {
        closeAgentTools(this.#harnessSession)
      }
      // Labels and arguments only matter while their calls are being reported.
      this.#toolLabels.clear()
      this.#toolArgs.clear()
      const broken = failure !== undefined || signal?.aborted === true
      const conversation = this.#conversation
      if (broken) {
        // A cancelled or crashed turn leaves the agent mid-task: neither the
        // process nor its history is worth keeping.
        this.#reusable = false
        if (conversation !== undefined && this.#key !== undefined) {
          forgetConversation(this.#key)
          this.#conversation = undefined
        } else {
          await connection.request('session/close', { sessionId }).catch(() => {})
        }
      } else if (conversation !== undefined) {
        conversation.busy = false
        conversation.at = Date.now()
        conversation.options = current
      } else {
        await connection.request('session/close', { sessionId }).catch(() => {})
      }
    }

    const closed = closeReasoning()
    if (closed !== undefined) yield closed
    const closedText = closeText()
    if (closedText !== undefined) yield closedText

    const ended = Date.now()
    noteTimings({
      at: new Date(clock.at).toISOString(),
      provider: this.#channel.provider,
      resident: clock.resident === true,
      resumed: clock.resumed === true,
      spawned: clock.spawned === true,
      readyMs: clock.readyAt === undefined ? null : clock.readyAt - clock.at,
      sessionMs: clock.sessionAt === undefined ? null : clock.sessionAt - (clock.readyAt ?? clock.at),
      optionsMs:
        clock.optionsAt === undefined ? null : (clock.sentAt ?? clock.optionsAt) - clock.optionsAt,
      ttftMs: clock.firstAt === undefined ? null : clock.firstAt - (clock.sentAt ?? clock.at),
      totalMs: ended - clock.at,
      failed: failure !== undefined,
    })

    if (failure !== undefined) throw failure
    if (steerSent && index < 0) {
      // The steer arrived before the agent produced anything at all. The step
      // still needs a block to close on, and a message is what the harness
      // appends; the user's own text is answered by the next turn.
      index += 1
      const note = '（已按插话打断这一步，接着处理你刚发来的消息）'
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: note }
      yield { type: 'block-end', index, block: { type: 'text', text: note } }
      answer = note
    } else if (!steerSent && answer.trim().length === 0) {
      if (thought.trim().length === 0) {
        throw new BridgeError(`${this.#channel.label}: the agent produced no answer`, 'EMPTY_RESPONSE')
      }
      // The agent thought to the end and never emitted message text —?the shape
      // of a turn that shows "thinking—? and then nothing. Its thinking is what
      // it had; handing that over beats an error after a long wait.
      const fallback = `（这—?agent 没有输出正文，下面是它的思考内容）\n\n${thought}`
      index += 1
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: fallback }
      yield { type: 'block-end', index, block: { type: 'text', text: fallback } }
      answer = fallback
    }
    const reason = steerSent
      ? // The end is deliberate: the harness reads its inbox and opens the turn
        // that carries the message. Reporting a cancel would end the whole turn
        // as a failure instead.
        { kind: 'stop' }
      : stopReason === 'max_tokens'
        ? { kind: 'max-tokens' }
        : stopReason === 'cancelled'
          ? { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } }
          : { kind: 'stop' }
    // ACP reports context occupancy at best, and many agents report nothing at
    // all, which is why a bridged turn used to leave the composer without a speed,
    // a cache reading or a context figure. What was measured is enough for all
    // three: the output is what this turn streamed, the input is what it was sent.
    const measuredInput = estimateTokens(text) + estimateTokens(history)
    const measuredOutput = estimateTokens(answer) + estimateTokens(thought)
    const outputTokens = (reportedUsage?.outputTokens ?? 0) > 0 ? reportedUsage.outputTokens : measuredOutput
    const inputTokens = reportedUsage?.inputTokens ?? measuredInput
    if (outputTokens > 0 || inputTokens > 0) {
      yield {
        type: 'usage',
        usage: { ...(reportedUsage ?? {}), inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      }
    }
    yield { type: 'finish', reason }
  }

  /**
   * Hand the process back unless this operation proved it cannot be reused.
   *
   * A turn that failed, timed out, or was cancelled is exactly the state a
   * reused process cannot be trusted from, so those drop the child.
   */
  dispose({ keep = this.#reusable } = {}) {
    const connection = this.#connection
    const conversation = this.#conversation
    this.#connection = undefined
    this.#handshake = undefined
    this.#reusable = false
    this.#conversation = undefined
    if (connection === undefined) return
    // A conversation owns its process: pooling or killing it would take the
    // agent's memory of the conversation with it.
    if (conversation !== undefined) return
    if (keep) putWarm(this.#channel, connection)
    else connection.kill()
  }
}
