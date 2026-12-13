/**
 * The adapter the LLM registry serves for every configured ACP agent.
 *
 * A plain object rather than a subclass, because the bundle must resolve without
 * importing a harness package: the registry only calls these methods, and duck
 * typing keeps the bundle installable wherever it is mounted.
 */

import { BridgeError, channelByProvider, DEFAULT_CONTEXT_WINDOW } from './channels.js'
import { AcpAgent } from './acp.js'
import { toolsBridge } from './tools-bridge.js'
import { readFile } from 'node:fs/promises'

/** A section above this many characters is skipped in lean mode. */
const LEAN_SECTION_LIMIT = 4000

/**
 * How long a catalogue read from the agent itself stays usable.
 *
 * Settings-page discovery persists what the agent sells into the channel, but a
 * fresh install (a phone, a second machine) has never run it: the models show up
 * from the live answer while their thinking levels, which also come from that
 * same answer, would stay missing. Ten minutes is long enough to cover a picker
 * opening and a turn, short enough to notice a new model without a restart.
 */
const CATALOGUE_TTL_MS = 10 * 60 * 1000
/** A failed read is remembered briefly so a missing CLI is not spawned per model. */
const CATALOGUE_FAIL_TTL_MS = 60 * 1000
/** Last catalogue each channel advertised: `{ at, ok, models }`. */
const catalogues = new Map()
/** A read already in flight, so one picker does not start N agent processes. */
const catalogueReads = new Map()

/**
 * The agent serving each conversation whose turn is still being read.
 *
 * A bridged turn hands the harness one step per tool round, and every step is a
 * separate `stream()` call. The prompt belongs to the instance that started it,
 * so the later steps of one turn have to find that same instance here.
 */
const openTurns = new Map()

/**
 * Sections worth forwarding in compact mode.
 *
 * T3 Code hands an agent its own small app context and nothing else; it does not
 * forward a host's entire documentation set. The same rule here: identity,
 * persona and project context travel, while per-tool manuals (the MCP schemas
 * already declare them), UI conventions and hosted-app notes stay home.
 */
const COMPACT_KEEP = ['harness:identity', 'deployment:persona', 'context:file-reference']
const COMPACT_SECTION_LIMIT = 2000
import { pathToFileURL } from 'node:url'

/**
 * The user's own words, without the harness's injected context.
 *
 * A user turn carries system-reminder blocks (available skills, environment
 * notes) alongside what the person typed, and later turns carry runtime-context
 * records as their own messages. Forwarding those to another agent hands it a
 * task list instead of a request, and it starts planning rather than answering.
 * Only `source.kind === 'user'` is a human turn; everything else is injection.
 */
export function acpRequestText(messages) {
  return acpRequestParts(messages).text
}

/**
 * The user's words plus the images and files that came with them.
 *
 * ACP carries images as `ContentBlock`s in the same `session/prompt`, so the
 * bridge must keep them: dropping them here is the difference between "看了图
 * 再回答" and "我看不到图". Files are the same story — a pasted log or a
 * screenshot saved as `.txt` used to vanish, and the agent answered as if the
 * message had been one line long. An `offloaded` block is already represented
 * by placeholder text the runtime wrote, so it is not forwarded as bytes.
 * @param messages - the request history, newest last.
 * @returns `{ text, images, files, index }`: attachments are message blocks
 *   (not bytes) and `index` is the message this prompt belongs to, so a caller
 *   can render everything before it as history.
 */
export function acpRequestParts(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    if (message.source?.kind !== 'user') continue
    const kept = []
    const images = []
    const files = []
    for (const block of message.content ?? []) {
      if (block?.type === 'image' && block.attachment !== undefined && block.offloaded !== true) {
        images.push(block)
        continue
      }
      if (block?.type === 'file' && block.attachment !== undefined && block.offloaded !== true) {
        files.push(block)
        continue
      }
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      if (/^\s*<[a-z-]+-reminder>/i.test(block.text)) continue
      const trimmed = block.text.trim()
      if (trimmed.length > 0) kept.push(trimmed)
    }
    const joined = kept.join('\n\n')
    if (joined.length > 0 || images.length > 0 || files.length > 0) {
      return { text: joined, images, files, index }
    }
  }
  // No human turn in range: fall back to the last message with the injected
  // reminder blocks stripped out, so a resumed session still reaches the agent.
  const fallback = messages.at(-1)?.content ?? []
  const text = []
  const images = []
  const files = []
  for (const block of fallback) {
    if (block?.type === 'image' && block.attachment !== undefined && block.offloaded !== true) {
      images.push(block)
      continue
    }
    if (block?.type === 'file' && block.attachment !== undefined && block.offloaded !== true) {
      files.push(block)
      continue
    }
    if (block?.type === 'text' && typeof block.text === 'string') text.push(block.text)
  }
  return {
    text: text
      .join('\n')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
      .trim(),
    images,
    files,
    index: messages.length - 1,
  }
}

/**
 * A whole conversation flattened into one prompt, for compaction.
 *
 * The harness asks for a summary by replaying the transcript and appending a
 * final instruction as another user message. An ACP agent has no way to see
 * that replay, so the transcript is rendered here; the instruction is already
 * the last message and stays last. DSH's own window is larger than any one
 * prompt an agent will accept, so the oldest turns are dropped first.
 */
const TRANSCRIPT_BUDGET = 120_000
const TOOL_RESULT_BUDGET = 2_000

function blockText(block) {
  if (block?.type === 'text' && typeof block.text === 'string') return block.text.trim()
  if (block?.type === 'tool-call') return `[called ${block.name ?? block.toolName ?? 'a tool'}]`
  if (block?.type === 'image') return '[an image the user attached]'
  if (block?.type === 'file') return '[a file the user attached]'
  return ''
}

export function acpTranscriptText(messages) {
  const lines = []
  for (const message of messages) {
    const role = message?.role
    if (role !== 'user' && role !== 'assistant' && role !== 'tool' && role !== 'developer') continue
    const parts = []
    for (const block of message.content ?? []) {
      const text = blockText(block)
      if (text.length === 0) continue
      parts.push(role === 'tool' && text.length > TOOL_RESULT_BUDGET
        ? `${text.slice(0, TOOL_RESULT_BUDGET)}…[truncated]`
        : text)
    }
    if (parts.length === 0) continue
    lines.push(`${role === 'tool' ? 'TOOL RESULT' : role.toUpperCase()}: ${parts.join('\n')}`)
  }
  const transcript = lines.join('\n\n')
  if (transcript.length <= TRANSCRIPT_BUDGET) return transcript
  return `[…earlier turns dropped to fit…]\n\n${transcript.slice(-TRANSCRIPT_BUDGET)}`
}

/**
 * The prompt one call should send.
 *
 * A normal turn sends the newest human message only: an ACP agent keeps its own
 * conversation, and the harness's injected context is a task list that makes it
 * plan instead of answer. Compaction is the exception — it is a summarisation
 * request whose whole point is the replayed transcript.
 */
export function promptFor(options) {
  if (options.purpose === 'compaction') return acpTranscriptText(options.messages ?? [])
  return acpRequestText(options.messages ?? [])
}

/**
 * What one request carries: text for the agent to answer, and images to look at.
 *
 * Compaction replays a transcript and never attaches images; a normal turn takes
 * the newest human message, images included, because that is the only place a
 * screenshot can appear.
 */
function promptParts(options) {
  if (options.purpose === 'compaction') {
    return { text: acpTranscriptText(options.messages ?? []), images: [], files: [], index: -1 }
  }
  return acpRequestParts(options.messages ?? [])
}

/**
 * The instructions the harness gives its own models.
 *
 * A directly-wired model reads the system prompt every turn; an agent behind ACP
 * otherwise answers as its own product, with its own rules and no idea which
 * project or tools this conversation has. Sending it once, when the session is
 * created, is what makes the two routes behave the same.
 * @param messages - the request's messages, system ones included.
 * @returns concatenated system/developer text, or an empty string.
 */
export function systemPromptText(messages) {
  const parts = []
  for (const message of messages ?? []) {
    if (message?.role !== 'system' && message?.role !== 'developer') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text.length > 0) parts.push(text)
  }
  return parts.join('\n\n')
}

/**
 * The system prompt split the way the harness itself splits it.
 *
 * A system message carries `source.sections`, each naming one contributing
 * plugin and the content index of its text. T3 Code sends its app context as
 * named entries and re-sends only the ones whose text changed; the same
 * granularity is available here, and it is the difference between shipping 3 KB
 * of unchanged instructions on every turn and shipping nothing.
 * @param messages - the request's messages.
 * @returns `[{ name, text }]`, in prompt order.
 */
export function systemPromptSections(messages, options = {}) {
  const lean = options.lean === true
  const compact = options.compact === true
  const sections = []
  /** Tool names are in the section names, so compact mode can list them cheaply. */
  const toolNames = []
  for (const message of messages ?? []) {
    if (message?.role !== 'system' && message?.role !== 'developer') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    const texts = blocks.map((block) =>
      block?.type === 'text' && typeof block.text === 'string' ? block.text : '',
    )
    const declared = message.source?.sections
    if (Array.isArray(declared) && declared.length > 0) {
      for (const section of declared) {
        if (section?.state !== 'active') continue
        const sectionName = String(section.name)
        if (sectionName.startsWith('tool:')) toolNames.push(sectionName.slice('tool:'.length))
        const text = texts[section.contentIndex] ?? ''
        if (text.trim().length === 0) continue
        // A single plugin can contribute more instructions than the rest
        // combined (the computer-use section runs to 16 KB). Lean mode drops the
        // outsized ones and names them, instead of silently shipping them.
        if (compact) {
          const name = sectionName
          // Prefix, not exact: the harness names its sections `deployment:persona-prefix`
          // and `deployment:persona-suffix`, so a colon-only rule silently dropped both.
          const keep = COMPACT_KEEP.some((prefix) => name.startsWith(prefix))
          if (!keep || text.length > COMPACT_SECTION_LIMIT) continue
          sections.push({ name, text })
          continue
        }
        if (lean && text.length > LEAN_SECTION_LIMIT) {
          sections.push({ name: `${section.name}#omitted`, text: `(整段 ${text.length} 字符，lean 模式下未注入)` })
          continue
        }
        sections.push({ name: String(section.name), text })
      }
      continue
    }
    const joined = texts.filter((text) => text.trim().length > 0).join('\n\n')
    if (joined.length > 0) sections.push({ name: 'system', text: joined })
  }
  // What a host forwards in the T3 sense: the few facts an outside agent cannot
  // discover for itself — where it is, and which tools this harness will run on
  // its behalf. Tool manuals are dropped, but their names are what an agent
  // needs in order to ask for one.
  if (compact) {
    const environment = options.environment ?? {}
    const lines = [
      `工作目录：${environment.cwd ?? process.cwd()}`,
      `平台：${process.platform}`,
    ]
    if (toolNames.length > 0) {
      lines.push(`本 harness 可代执行的工具（MCP 里以 dsh_ 前缀出现）：${toolNames.join(', ')}`)
    }
    sections.push({ name: 'bridge:environment', text: lines.join('\n') })
  }
  return sections
}

/**
 * Point the agent at the harness's tools instead of its own.
 *
 * An agent handed MCP tools still reaches first for what it was trained on, so
 * one paragraph names the prefix. Using them is the point: those calls are
 * visible in the transcript, approvable, and logged to this session.
 * @param channel - the configured agent.
 * @returns the guidance paragraph, or an empty string when bridging is off.
 */
export function bridgeGuidance(channel) {
  if (channel?.toolsBridge === false) return ''
  if (toolsBridge() === undefined) return ''
  return [
    '# 工具',
    '',
    '本会话提供一组 `dsh_` 前缀的工具，由 DeepSeek Harness 在本机执行（带审批与会话日志）。',
    '需要动手时优先用它们：读文件、改文件、执行命令、搜索、抓网页都有对应的 `dsh_` 工具。',
    '不要改用你自带的同类工具，也不要在正文里描述一个你并没有执行的命令。',
    '',
    '操作电脑本身（看屏幕、截图、移动鼠标、点击、敲键盘、拖动窗口）只能用 `dsh_cua_run_code`。',
    '不要用 shell、PowerShell 或任何自动化脚本去驱动桌面：那样既不进审批，也不会出现在会话记录和交付物里，用户无从知道屏幕上发生了什么。',
    '看不懂界面时先用 `dsh_cua_run_code` 取一次无障碍树或截图，再决定下一步。',
  ].join('\n')
}

/** Resolve the key one channel injects, when it declares one. */
export async function resolveSecret(ctx, channel) {
  if (channel.credential === undefined) return undefined
  const store = ctx.get?.('credentials')
  if (store !== undefined) {
    try {
      const hit = await store.resolve(channel.credential)
      if (typeof hit?.value === 'string' && hit.value.length > 0) return hit.value
    } catch {
      // Fall through to the environment.
    }
  }
  const env = process.env[channel.credential]
  return typeof env === 'string' && env.trim().length > 0 ? env.trim() : undefined
}

/**
 * The directory the conversation itself runs in.
 *
 * Falling back to `process.cwd()` hands the agent the harness's own install or
 * profile directory, which is never where the person is working. The Session
 * header carries the directory the harness gave that conversation, so a channel
 * that names no cwd of its own inherits the workspace — the same place the
 * built-in tools would run.
 * @param ctx - plugin context, for the optional session store.
 * @param sessionId - the harness session this call belongs to.
 */
function sessionCwd(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  const sessions = ctx.get?.('sessions')
  const cwd = sessions?.get?.(sessionId)?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

/**
 * Turn image blocks into the base64 payloads an ACP prompt carries.
 *
 * The harness stores an image once and everything else refers to it, so the
 * bytes have to be fetched here. `readImageRequest` is the adapter-facing door:
 * it returns a request-sized copy (resized, re-encoded, verified), which is also
 * what keeps a 12 MP screenshot from blowing the agent's own limit. The host
 * path is the fallback for a backend that has no request transform.
 * @param ctx - plugin context, for the optional attachment service.
 * @param blocks - image blocks from the request messages.
 * @param signal - cancellation.
 */
/**
 * A read-only path for one stored image, when the backend can name one.
 *
 * An agent that refuses image blocks can still open the file itself, so the path
 * is what makes "this agent cannot see images" recoverable instead of final.
 * @param store - attachment service.
 * @param ref - image reference.
 */
function safeHostPath(store, ref) {
  try {
    const path = store.imageHostPath?.(ref)
    return typeof path === 'string' && path.length > 0 ? path : undefined
  } catch {
    return undefined
  }
}

export async function resolveImagePayloads(ctx, blocks, signal) {
  if (blocks.length === 0) return []
  const store = ctx.get?.('attachments')
  if (store === undefined) return []

  const limits = store.imageLimits ?? {}
  const maxBytes = limits.maxImageBytes ?? 4 * 1024 * 1024
  const payloads = []
  for (const block of blocks) {
    const ref = block.attachment
    if (ref === undefined) continue
    const target = {
      width: Math.min(ref.width ?? 2048, 2048),
      height: Math.min(ref.height ?? 2048, 2048),
      maxImageBytes: maxBytes,
      imageTargetBytes: maxBytes,
    }
    try {
      const request = await store.readImageRequest(ref, target, signal)
      payloads.push({
        mediaType: request.mediaType ?? ref.mediaType,
        data: Buffer.from(request.data).toString('base64'),
        name: ref.name,
        ...(typeof store.imageHostPath === 'function'
          ? { path: safeHostPath(store, ref) }
          : {}),
      })
      continue
    } catch {
      // A backend without request transforms: read the stored object directly.
    }
    let path
    try {
      path = store.imageHostPath?.(ref)
    } catch {
      path = undefined
    }
    if (typeof path === 'string' && path.length > 0) {
      try {
        const bytes = await readFile(path)
        payloads.push({
          mediaType: ref.mediaType,
          data: bytes.toString('base64'),
          name: ref.name,
          path,
        })
      } catch {
        // An unreadable image is reported by its absence, not by failing a turn
        // the user can still get an answer from.
      }
    }
  }
  return payloads
}

/**
 * File extensions worth sending as text.
 *
 * The attachment reference carries no media type — only a name and a byte
 * count — so the extension is what decides between "paste the contents" and
 * "point at the file". A wrong guess here is not fatal: a binary read as UTF-8
 * would be garbage, so anything not on this list travels as a link instead.
 */
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'rst', 'log', 'csv', 'tsv',
  'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'xml', 'html', 'htm', 'css', 'scss', 'less', 'svg',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'svelte',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'm', 'mm',
  'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'lua', 'pl', 'r',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql',
  'graphql', 'gql', 'proto', 'diff', 'patch', 'gitignore', 'dockerignore',
])

/** Names without an extension that are still text. */
const TEXT_NAMES = new Set([
  'dockerfile', 'makefile', 'cmakelists.txt', 'procfile', 'gemfile', 'rakefile',
  '.gitignore', '.dockerignore', '.env', '.editorconfig', '.npmrc',
])

const MIME_BY_EXTENSION = {
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  log: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  svg: 'image/svg+xml',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  py: 'text/x-python',
  go: 'text/x-go',
  rs: 'text/x-rust',
  java: 'text/x-java',
  c: 'text/x-c',
  h: 'text/x-c',
  cpp: 'text/x-c++',
  hpp: 'text/x-c++',
  sh: 'text/x-sh',
  bash: 'text/x-sh',
  ps1: 'text/x-powershell',
  sql: 'text/x-sql',
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

/** How much of one text file is worth embedding; longer files travel as a link. */
const FILE_TEXT_BUDGET = 256 * 1024

function extensionOf(name) {
  const match = /\.([a-z0-9]+)$/i.exec(typeof name === 'string' ? name : '')
  return match === null ? '' : match[1].toLowerCase()
}

function mimeForFile(name) {
  const ext = extensionOf(name)
  if (MIME_BY_EXTENSION[ext] !== undefined) return MIME_BY_EXTENSION[ext]
  const lower = typeof name === 'string' ? name.toLowerCase() : ''
  return TEXT_EXTENSIONS.has(ext) || TEXT_NAMES.has(lower) ? 'text/plain' : 'application/octet-stream'
}

/**
 * Turn file blocks into ACP resources.
 *
 * ACP has two shapes for this: `resource` embeds the text, `resource_link`
 * names a file the agent can open itself. Both run on the same machine, so the
 * host path is a URL the agent's own Read tool can follow — which is why a
 * large log costs a line instead of a prompt full of bytes. The shapes match
 * T3 Code's attachment mapping.
 * @param ctx - plugin context, for the optional attachment service.
 * @param blocks - file blocks from the request messages.
 * @param signal - cancellation.
 * @returns `[{ kind, name, mimeType, text?, uri, size? }]`.
 */
export async function resolveFilePayloads(ctx, blocks, signal) {
  if (blocks.length === 0) return []
  const store = ctx.get?.('attachments')
  if (store === undefined) return []

  const payloads = []
  for (const block of blocks) {
    const ref = block.attachment
    if (ref === undefined) continue
    const name = typeof ref.name === 'string' && ref.name.length > 0 ? ref.name : 'attachment'
    const mimeType = mimeForFile(name)
    const textish = mimeType.startsWith('text/') || mimeType === 'application/json'

    let hostPath
    try {
      hostPath = store.fileHostPath?.(ref)
    } catch {
      hostPath = undefined
    }
    const usable = typeof hostPath === 'string' && hostPath.length > 0

    if (usable && textish && (ref.bytes === undefined || ref.bytes <= FILE_TEXT_BUDGET)) {
      try {
        const text = await readFile(hostPath, 'utf8')
        payloads.push({ kind: 'text', name, mimeType, text, uri: pathToFileURL(hostPath).href })
        continue
      } catch {
        // Unreadable as text; fall through to a link.
      }
    }
    if (usable) {
      payloads.push({
        kind: 'link',
        name,
        mimeType,
        ...(typeof ref.bytes === 'number' && ref.bytes >= 0 ? { size: ref.bytes } : {}),
        uri: pathToFileURL(hostPath).href,
      })
      continue
    }

    // A store without host paths: read the bytes and embed the text ones.
    if (textish && typeof store.readFileStream === 'function') {
      try {
        const chunks = []
        let total = 0
        for await (const chunk of store.readFileStream(ref, signal)) {
          const buffer = Buffer.from(chunk)
          total += buffer.length
          if (total > FILE_TEXT_BUDGET) break
          chunks.push(buffer)
        }
        if (total <= FILE_TEXT_BUDGET) {
          payloads.push({
            kind: 'text',
            name,
            mimeType,
            text: Buffer.concat(chunks).toString('utf8'),
            uri: `urn:cv-code:${encodeURIComponent(String(ref.attachmentId))}`,
          })
        }
      } catch {
        // An unreadable file is reported by its absence, not by failing the turn.
      }
    }
  }
  return payloads
}

/**
 * Whether a channel's models accept images.
 *
 * The agent's own `promptCapabilities.image`, cached on the channel by
 * 重新发现. Unknown counts as yes: the prompt path still degrades to naming the
 * image in text when the agent turns out to refuse, which is better than never
 * offering the paperclip.
 */
function modalities(channel) {
  return channel.promptCapabilities?.image === false ? ['text'] : ['text', 'image']
}

export class BridgeAdapter {
  #ctx
  #channels

  constructor(ctx, channels) {
    this.#ctx = ctx
    this.#channels = channels
  }

  /** Swap the served channel list without re-registering routes. */
  setChannels(channels) {
    this.#channels = channels
  }

  #channel(provider) {
    const channel = channelByProvider(this.#channels, provider)
    if (channel === undefined) {
      throw new BridgeError(`no channel serves provider "${provider}"`, 'UNKNOWN_PROVIDER')
    }
    return channel
  }

  /** One process per operation: an ACP agent runs one task at a time. */
  async #withAgent(channel, work) {
    const agent = new AcpAgent(channel)
    try {
      return await work(agent)
    } finally {
      agent.dispose()
    }
  }

  /**
   * What the agent says it sells, asked at most once per channel per window.
   *
   * Discovery in the settings page writes this into the channel, but a channel
   * nobody has opened the page for — a fresh install, a phone — has an empty
   * stored list. The model picker asks for the models anyway, and the thinking
   * levels live in the same `session/new` answer, so dropping it there is what
   * made a phone show level-less models while a desktop did not.
   * @param channel - the served channel, used as the cache key.
   * @returns models as `catalogue()` reported them; `[]` when the agent fails.
   */
  #discoveredModels(channel) {
    const key = `${channel.id}\u0000${channel.command}\u0000${(channel.args ?? []).join('\u0000')}`
    const hit = catalogues.get(key)
    if (hit !== undefined && Date.now() - hit.at < (hit.ok ? CATALOGUE_TTL_MS : CATALOGUE_FAIL_TTL_MS)) {
      return Promise.resolve(hit.models)
    }
    const pending = catalogueReads.get(key)
    if (pending !== undefined) return pending
    const read = this.#withAgent(channel, (agent) => agent.models())
      .then((models) => {
        catalogues.set(key, { at: Date.now(), ok: true, models })
        return models
      })
      .catch(() => {
        // Keep the last good answer rather than wiping a catalogue a warm
        // process already served: one failed spawn is not a changed lineup.
        const models = hit?.ok === true ? hit.models : []
        catalogues.set(key, { at: Date.now(), ok: false, models })
        return models
      })
      .finally(() => {
        catalogueReads.delete(key)
      })
    catalogueReads.set(key, read)
    return read
  }

  providerInfo(provider) {
    const channel = this.#channel(provider)
    return { id: provider, name: channel.label }
  }

  providerRetryPolicy() {
    return undefined
  }

  /**
   * Every base-class member the registry calls directly must exist here, even
   * when it answers with nothing: the registry calls `adapter.imageRequestPricing`
   * without an optional chain, so a missing one turns every measurement during
   * context compaction into a TypeError that aborts the whole call.
   */
  imageRequestPricing() {
    return undefined
  }

  /** Forward request images exactly as the harness normalized them. */
  imageRequestTarget(_provider, _model, image) {
    // The shape `attachments.readImageRequest` expects: a size cap and a
    // preferred byte target, not just what the block happens to be.
    const attachment = image?.attachment ?? image ?? {}
    const maxImageBytes = 4 * 1024 * 1024
    return {
      width: attachment.width ?? 1568,
      height: attachment.height ?? 1568,
      maxImageBytes,
      imageTargetBytes: maxImageBytes,
    }
  }

  async listModels(provider) {
    const channel = this.#channel(provider)
    // A stored catalogue is the user's list: hidden models stay hidden, and an
    // empty result is a real answer rather than an invitation to re-discover.
    if (channel.models.length > 0) {
      return channel.models
        .filter((model) => model.disabled !== true)
        .map((model) => ({
          provider,
          id: model.id,
          name: model.name,
          inputModalities: modalities(channel),
        }))
    }
    const discovered = await this.#discoveredModels(channel)
    return discovered.map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: modalities(channel),
    }))
  }

  async resolveModel(provider, model) {
    const channel = this.#channel(provider)
    const declared = channel.models.find((entry) => entry.id === model)
    // A channel nobody has discovered — a fresh install, a phone — has an empty
    // stored list. The agent still reports each model's thinking levels next to
    // its id, and dropping that is what made a phone show level-less models
    // while a desktop (whose page had run discovery) showed them. Ask once for
    // that case only: a discovered channel's stored answer is the user's list,
    // and re-reading it on every turn would pay for a process start.
    let efforts = Array.isArray(declared?.efforts) ? declared.efforts : undefined
    let contextWindow = declared?.contextWindow
    if (channel.models.length === 0) {
      const advertised = await this.#discoveredModels(channel)
      const hit = advertised.find((entry) => entry.id === model)
      if (hit !== undefined) {
        if (Array.isArray(hit.efforts) && hit.efforts.length > 0) efforts = hit.efforts
        if (Number.isInteger(hit.contextWindow)) contextWindow = hit.contextWindow
      }
    }
    const window = contextWindow ?? channel.contextWindow ?? DEFAULT_CONTEXT_WINDOW
    return {
      provider,
      id: model,
      name: declared?.name ?? model,
      inputModalities: modalities(channel),
      context: { contextWindow: window },
      ...(Array.isArray(efforts) && efforts.length > 0
        ? {
            reasoning: {
              efforts: efforts.map((effort) => ({ id: effort.id, name: effort.name })),
            },
          }
        : {}),
    }
  }

  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal)
    return { model: resolved, stream: (options) => this.stream(options) }
  }

  stream(options) {
    const channel = this.#channel(options.provider)
    // The generator below is not a method of this class, so nothing inside it
    // may touch `this`: the context a session lookup needs is captured here.
    const owner = this.#ctx
    const secret = resolveSecret(owner, channel)
    const parts = promptParts(options)
    const text = parts.text
    // Everything before the message being answered, for the case where this call
    // cannot join a resident ACP session. The agent only replays it then; a
    // resident session already remembers, and resending would double the tokens.
    const messages = options.messages ?? []
    const history =
      parts.index > 0 ? acpTranscriptText(messages.slice(0, parts.index)) : ''
    const system = systemPromptText(messages)
    const guidance = bridgeGuidance(channel)
    const mode = channel.systemPrompt ?? 'compact'
    const sections = systemPromptSections(messages, {
      lean: mode === 'lean',
      compact: mode === 'compact',
      environment: { cwd: channel.cwd ?? process.cwd() },
    })
    if (guidance.length > 0) sections.push({ name: 'bridge:tools', text: guidance })

    return (async function* run() {
      const injected = await secret
      const env = { ...(channel.env ?? {}) }
      if (injected !== undefined && channel.credential !== undefined) {
        env[channel.credential] = injected
      }
      // One ACP session per harness conversation, not per call: the agent's
      // own history is what makes a follow-up mean the previous turn, and it
      // removes the per-turn session setup from the user's wait.
      // Only the conversation itself gets a resident session. Title generation
      // and compaction are one-shot, and every resident session is a whole
      // agent process (~330 MB), so they borrow a warm one and leave.
      const chatTurn = options.purpose === undefined || options.purpose === 'chat'
      const key =
        chatTurn && typeof options.sessionId === 'string' && options.sessionId.length > 0
          ? `${channel.provider}\u0000${options.sessionId}\u0000chat`
          : undefined
      const cwd = channel.cwd ?? sessionCwd(owner, options.sessionId) ?? process.cwd()
      // A turn that hands the harness one step per tool round keeps streaming
      // between those steps, so the same agent has to serve them all: its prompt
      // is the turn. A fresh instance per call would send a second prompt at an
      // agent that is still working and the turn would die between two cards.
      const running = key === undefined ? undefined : openTurns.get(key)
      const agent =
        running !== undefined && running.streaming
          ? running
          : new AcpAgent({ ...channel, env, cwd }, { key, session: options.sessionId })
      if (key !== undefined) openTurns.set(key, agent)
      try {
        // Attachments are fetched only when the turn has any: a plain text turn
        // must not pay for an attachment lookup.
        const [images, files] = await Promise.all([
          resolveImagePayloads(owner, parts.images ?? [], options.signal),
          resolveFilePayloads(owner, parts.files ?? [], options.signal),
        ])
        yield* agent.prompt({
          text,
          history,
          sections,
          system,
          imageBlocks: parts.images.length,
          images,
          fileBlocks: parts.files.length,
          files,
          model: options.model ?? channel.model,
          mode: channel.mode,
          reasoningEffort: options.reasoningEffort,
          signal: options.signal,
        })
      } finally {
        // Disposing between two steps would take the conversation, and the
        // process under it, away from the step that is about to read from it.
        if (!agent.streaming) {
          if (key !== undefined && openTurns.get(key) === agent) openTurns.delete(key)
          agent.dispose()
        }
      }
    })()
  }
}
