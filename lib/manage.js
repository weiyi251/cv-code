/**
 * Every mutation the settings page and the agent tool share, so the two can
 * never drift apart.
 */

import { BridgeError, normalizeChannels, normalizeModels } from './channels.js'
import { PRESETS, EDITABLE_FIELDS, ENV_HINT, installRecipeFor, presetForCommand } from './presets.js'
import { AcpAgent } from './acp.js'
import { probeCommand, runInstaller } from './cli.js'
import { resolveExecutable, versionOf } from './exec.js'

export { credentialNameFor } from './channels.js'
export { EDITABLE_FIELDS, ENV_HINT }

/** Probe whether a command resolves, without spawning a conversation. */
export { probeCommand }

/** Where a command resolves to on this machine, and what it reports as its version. */
export { resolveExecutable, versionOf }

/** The live channel list, normalized. */
export function channelsOf(deps) {
  return deps.getChannels()
}

/** Add one channel from a preset or an explicit definition. */
export async function addChannel(deps, args) {
  const current = deps.getRaw()
  const id =
    typeof args.id === 'string' && args.id.length > 0
      ? args.id
      : typeof args.preset === 'string' && PRESETS[args.preset] !== undefined
        ? args.preset
        : undefined
  if (id === undefined) {
    throw new BridgeError('需要通道 id 或预设名', 'INVALID_ARGS')
  }
  if (current.some((entry) => entry.id === id)) {
    throw new BridgeError(`通道 "${id}" 已存在`, 'INVALID_ARGS')
  }
  const preset = typeof args.preset === 'string' ? PRESETS[args.preset] : undefined
  if (typeof args.preset === 'string' && preset === undefined) {
    throw new BridgeError(`未知预设 "${args.preset}"`, 'INVALID_ARGS')
  }

  const entry = { id, ...(preset ?? {}) }
  delete entry.note
  // The recipe is the plugin's knowledge, not the channel's: storing it would
  // let a later edit pin an install command that is no longer ours.
  delete entry.install
  for (const field of ['label', 'command', 'cwd', 'mode', 'model', 'credential']) {
    if (typeof args[field] === 'string' && args[field].length > 0) entry[field] = args[field]
  }
  if (Array.isArray(args.args) && args.args.length > 0) entry.args = args.args.map(String)
  if (typeof args.timeoutMs === 'number' && args.timeoutMs > 0) entry.timeoutMs = args.timeoutMs
  if (Number.isInteger(args.contextWindow) && args.contextWindow > 0) {
    entry.contextWindow = args.contextWindow
  }
  if (args.env !== undefined && typeof args.env === 'object' && args.env !== null) {
    const env = {}
    for (const [name, value] of Object.entries(args.env)) {
      if (typeof value === 'string' && value.length > 0) env[name] = value
    }
    if (Object.keys(env).length > 0) entry.env = env
  }
  if (entry.command === undefined) throw new BridgeError('通道需要一个命令', 'INVALID_ARGS')

  const next = [...current, entry]
  normalizeChannels({ channels: next })
  deps.commit(next)
  return { id }
}

/** Change one field of one channel. */
export async function updateChannel(deps, args) {
  const current = deps.getRaw()
  const index = current.findIndex((entry) => entry.id === args.id)
  if (index < 0) throw new BridgeError(`没有通道 "${args.id}"`, 'INVALID_ARGS')

  const editable = new Set([
    ...EDITABLE_FIELDS.map((field) => field.key),
    'enabled',
    'models',
    'permissions',
    'env',
    'credential',
    'config',
  ])
  const entry = { ...current[index] }
  for (const [key, value] of Object.entries(args.patch ?? {})) {
    if (!editable.has(key)) continue
    if (key === 'enabled') {
      // `true` is the default, so the file only carries the exception.
      if (value === false) entry.enabled = false
      else delete entry.enabled
      continue
    }
    if (key === 'models') {
      // The page sends the fields it shows — id, name, shown/hidden, order.
      // Merging onto the stored entry keeps what it does not show, such as the
      // thinking-effort menu a model advertised, from being erased by a toggle.
      const before = new Map(
        (Array.isArray(entry.models) ? entry.models : []).map((model) => [model.id, model]),
      )
      const models = normalizeModels(value).map((model) => {
        const prior = before.get(model.id)
        if (prior === undefined) return model
        const merged = { ...prior, ...model }
        if (model.disabled !== true) delete merged.disabled
        return merged
      })
      if (models.length > 0) entry.models = models
      else delete entry.models
      continue
    }
    if (key === 'config') {
      const config = {}
      for (const [name, item] of Object.entries(value ?? {})) {
        if (typeof item === 'string' && item.length > 0) config[name] = item
        else if (typeof item === 'boolean') config[name] = item
      }
      if (Object.keys(config).length > 0) entry.config = config
      else delete entry.config
      continue
    }
    if (key === 'env') {
      const env = {}
      for (const [name, item] of Object.entries(value ?? {})) {
        if (typeof item === 'string' && item.length > 0) env[name] = item
      }
      if (Object.keys(env).length > 0) entry.env = env
      else delete entry.env
      continue
    }
    if (key === 'args') {
      const list = Array.isArray(value) ? value.map(String).filter((item) => item.length > 0) : []
      if (list.length > 0) entry.args = list
      else delete entry.args
      continue
    }
    if (key === 'timeoutMs' || key === 'contextWindow') {
      const number = Number(value)
      if (Number.isFinite(number) && number > 0) entry[key] = Math.round(number)
      else delete entry[key]
      continue
    }
    if (typeof value === 'string' && value.length > 0) entry[key] = value
    else delete entry[key]
  }

  const next = [...current]
  next[index] = entry
  normalizeChannels({ channels: next })
  deps.commit(next)
  return { id: entry.id }
}

/** Remove one channel. Its stored key is left alone. */
export async function removeChannel(deps, args) {
  const current = deps.getRaw()
  if (!current.some((entry) => entry.id === args.id)) {
    throw new BridgeError(`没有通道 "${args.id}"`, 'INVALID_ARGS')
  }
  deps.commit(current.filter((entry) => entry.id !== args.id))
  return { id: args.id }
}

/** Channel ids with an install in flight. */
const installing = new Set()

/**
 * Install the CLI behind one channel with its preset's own recipe.
 *
 * On a phone there is no terminal in the user's hands, so the page has to be
 * able to do what "npm install -g …" does. Only known presets qualify: the
 * request names a channel, the argv comes from `installRecipeFor`, and the
 * result is checked by probing the command again rather than trusting npm's
 * exit code (a successful install can still land outside PATH).
 */
export async function installChannel(deps, { id }) {
  const channel = deps.getChannels().find((candidate) => candidate.id === id)
  if (channel === undefined) throw new BridgeError(`没有通道 "${id}"`, 'INVALID_ARGS')

  const recipe = installRecipeFor(channel.command)
  if (recipe === undefined) {
    throw new BridgeError(
      `${channel.command} 不在预置清单里，不知道怎么装；请手动安装后再回来`,
      'NO_INSTALLER',
    )
  }

  // Two tabs (or an impatient second click) used to mean two npm processes
  // writing the same global prefix. One install per channel at a time.
  if (installing.has(id)) throw new BridgeError('这个通道正在安装，等它跑完', 'INSTALLING')
  installing.add(id)
  try {
    const result = await runInstaller(recipe)
    const installed = await probeCommand(channel.command)
    return {
      id,
      installer: recipe.join(' '),
      installed,
      ok: result.ok,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      detail: result.detail,
      output: result.output.slice(-1500),
    }
  } finally {
    installing.delete(id)
  }
}

/** Store a channel's key in the credential store. */
export async function storeKey(ctx, { id, secret }, channels) {
  const channel = channels.find((candidate) => candidate.id === id)
  if (channel === undefined) throw new BridgeError(`没有通道 "${id}"`, 'INVALID_ARGS')
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new BridgeError('需要一个密钥', 'INVALID_ARGS')
  }
  const name = channel.credential ?? `${id.toUpperCase().replace(/-/g, '_')}_API_KEY`
  const credentials = ctx.get?.('credentials')
  if (credentials === undefined) throw new BridgeError('这个 profile 没有凭据库', 'NO_CREDENTIALS')
  await credentials.set(name, secret.trim())
  const info = await credentials.describe(name)
  return { id, credential: name, configured: info?.configured === true }
}

/** Whether one channel's declared key is present. */
export async function keyStateOf(ctx, name) {
  if (name === undefined) return { configured: false }
  const credentials = ctx.get?.('credentials')
  if (credentials === undefined) {
    const present = typeof process.env[name] === 'string' && process.env[name].length > 0
    return { configured: present, source: present ? 'env' : undefined }
  }
  try {
    const info = await credentials.describe(name)
    return { configured: info?.configured === true, source: info?.source }
  } catch {
    return { configured: false }
  }
}

/** What an agent reports about itself: models, permission modes, defaults. */
export async function catalogueOf(channel) {
  const agent = new AcpAgent(channel)
  try {
    return await agent.catalogue()
  } finally {
    agent.dispose()
  }
}

/**
 * Ask one agent what it sells, and keep the answer.
 *
 * Discovery costs a process start, so the result is written into the channel
 * entry instead of being asked again on every visit: the page, the model picker
 * and the registry's `listModels` all read the stored answer. `重新发现` is the
 * only path that runs it again.
 */
export async function discoverChannel(deps, args) {
  const current = deps.getRaw()
  const index = current.findIndex((entry) => entry.id === args.id)
  if (index < 0) throw new BridgeError(`没有通道 "${args.id}"`, 'INVALID_ARGS')
  const channel = deps.getChannels().find((candidate) => candidate.id === args.id)
  const catalogue = await catalogueOf(channel)

  const entry = { ...current[index] }
  // Discovery answers "what does the agent sell"; the user answers "which of
  // them do I want, and in what order". Keeping the previous order and the
  // hidden flags is what lets 重新发现 stay a refresh rather than a reset.
  const previous = Array.isArray(entry.models) ? entry.models : []
  const before = new Map(previous.map((model) => [model.id, model]))
  const discovered = new Map()
  for (const model of catalogue.models) {
    const prior = before.get(model.id)
    discovered.set(model.id, {
      id: model.id,
      name: model.name,
      ...(model.efforts === undefined ? {} : { efforts: model.efforts }),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(prior?.disabled === true ? { disabled: true } : {}),
      ...(prior?.custom === true ? { custom: true } : {}),
    })
  }
  const ordered = []
  for (const model of previous) {
    const hit = discovered.get(model.id)
    if (hit === undefined) continue
    ordered.push(hit)
    discovered.delete(model.id)
  }
  ordered.push(...discovered.values())
  // A custom model is the user's own declaration; the agent not listing it is
  // not evidence that it stopped existing.
  for (const model of previous) {
    if (model.custom !== true) continue
    if (ordered.some((candidate) => candidate.id === model.id)) continue
    ordered.push(model)
  }
  entry.models = ordered
  entry.modes = catalogue.modes.map((mode) => ({ id: mode.id, name: mode.name }))
  entry.promptCapabilities = catalogue.promptCapabilities
  entry.configOptions = catalogue.configOptions
  // A pinned value the agent no longer offers would be silently dropped at
  // call time; forgetting it here keeps the page honest about what it shows.
  const known = new Map(catalogue.configOptions.map((option) => [option.id, option]))
  const config = {}
  for (const [key, value] of Object.entries(entry.config ?? {})) {
    const option = known.get(key)
    if (option === undefined) continue
    if (!option.options.some((item) => item.id === value)) continue
    config[key] = value
  }
  if (Object.keys(config).length > 0) entry.config = config
  else delete entry.config

  const next = [...current]
  next[index] = entry
  deps.commit(next)
  return { ...catalogue, saved: true }
}

/**
 * The channel list the page renders. Model catalogues are fetched separately so
 * this stays fast: discovering one takes a process start.
 */
export async function ledger(ctx, channels) {
  const routes = []
  for (const channel of channels) {
    const recipe = installRecipeFor(channel.command)
    // Resolution is the honest answer to "can this run here": the name the
    // channel spells may live anywhere on PATH, or be a .cmd shim npm installed
    // next to node rather than in PATH at all.
    const path = resolveExecutable(channel.command)
    routes.push({
      id: channel.id,
      label: channel.label,
      // What the name reverts to; the page's ⊕ button needs it without knowing
      // which preset a hand-typed command came from.
      defaultLabel: presetForCommand(channel.command)?.label ?? channel.id,
      enabled: channel.enabled !== false,
      command: channel.command,
      path,
      args: channel.args,
      cwd: channel.cwd,
      mode: channel.mode,
      permissions: channel.permissions,
      model: channel.model,
      env: channel.env ?? {},
      timeoutMs: channel.timeoutMs,
      contextWindow: channel.contextWindow,
      credential: channel.credential,
      key: await keyStateOf(ctx, channel.credential),
      installed: path !== undefined,
      ...(recipe === undefined ? {} : { installer: recipe.join(' ') }),
      models: channel.models.map((model) => ({
        id: model.id,
        name: model.name,
        ...(model.disabled === true ? { disabled: true } : {}),
        ...(model.custom === true ? { custom: true } : {}),
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        // Thinking levels belong to the model and the page shows them beside
        // it: dropping them here hid what the agent had already told us.
        ...(Array.isArray(model.efforts) && model.efforts.length > 0
          ? {
              efforts: model.efforts.map((effort) => ({
                id: effort.id,
                name: effort.name ?? effort.id,
              })),
            }
          : {}),
      })),
      modes: channel.modes,
      promptCapabilities: channel.promptCapabilities,
      configOptions: channel.configOptions,
      config: channel.config,
    })
  }
  return routes
}

/** Preset catalogue for the add form. */
export function presetsForUi() {
  return Object.entries(PRESETS).map(([id, preset]) => ({
    id,
    label: preset.label,
    command: preset.command,
    args: preset.args ?? [],
    note: preset.note,
  }))
}

/**
 * Every preset, and whether this machine already has it.
 *
 * This is the desktop answer to "what can I use right now": a path means the
 * user's own installation — the binary they would run in their own terminal —
 * not something this plugin put there. No process is started: a version costs a
 * spawn, so `scanChannel` asks for one channel at a time when the page wants it.
 * @param deps - live raw channel list, for the `added` flag.
 */
export function detectPresets(deps) {
  const added = new Set((deps.getRaw?.() ?? []).map((entry) => entry.id))
  return Object.entries(PRESETS).map(([id, preset]) => {
    const path = resolveExecutable(preset.command)
    return {
      id,
      label: preset.label,
      command: preset.command,
      args: preset.args ?? [],
      note: preset.note,
      path,
      detected: path !== undefined,
      added: added.has(id),
      installable: preset.install !== undefined,
    }
  })
}

/**
 * Ask one command what it is.
 *
 * Used where a version is worth a process start — a channel's detail panel —
 * never during the list refresh the whole page shares.
 * @param deps - live channel list, so an id can stand for its command.
 * @param args - `{ id?, command? }`.
 */
export async function scanChannel(deps, args) {
  const channel = deps.getChannels().find((candidate) => candidate.id === args?.id)
  const command = channel?.command ?? args?.command
  if (typeof command !== 'string' || command.length === 0) {
    throw new BridgeError('需要通道 id 或命令', 'INVALID_ARGS')
  }
  const result = await versionOf(command)
  return { id: channel?.id ?? null, command, ...result }
}

/**
 * The version behind every channel, for the list's "v2.5.1" line.
 *
 * Each answer costs a process start, so the result is cached for a few minutes
 * and the page's 检查 button is what forces a fresh look. The cache key includes
 * the command, so pointing a channel at another binary re-asks immediately.
 */
const SCAN_CACHE_MS = 5 * 60_000
let scanCache = { key: '', at: 0, results: [] }

export async function scanAll(deps, { force = false } = {}) {
  const channels = deps.getChannels()
  const key = channels
    .map((channel) => `${channel.id}:${channel.command}:${(channel.args ?? []).join(' ')}`)
    .join('|')
  if (!force && scanCache.key === key && Date.now() - scanCache.at < SCAN_CACHE_MS) {
    return { checkedAt: scanCache.at, results: scanCache.results }
  }
  const results = await Promise.all(
    channels.map(async (channel) => {
      const result = await versionOf(channel.command, {
        env: { ...process.env, ...(channel.env ?? {}) },
        cwd: channel.cwd,
        timeoutMs: 8_000,
      })
      return { id: channel.id, command: channel.command, ...result }
    }),
  )
  scanCache = { key, at: Date.now(), results }
  return { checkedAt: scanCache.at, results }
}
