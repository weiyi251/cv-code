/**
 * A channel is one ACP agent this plugin can call.
 *
 * There is deliberately one kind. ACP is the vendor's own protocol: the agent
 * keeps its login, its model catalogue, its permission policy and its tool
 * loop, so the plugin never has to model any of that itself. Anything that is
 * not ACP is out of scope rather than half-supported.
 */

/** Failures the user can act on; `code` survives failure normalization. */
export class BridgeError extends Error {
  constructor(message, code = 'BRIDGE_ERROR', extra = {}) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    Object.assign(this, extra)
  }
}

const PROVIDER_PREFIX = 'bridge-'
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const DEFAULT_TIMEOUT_MS = 900_000
const DEFAULT_CONTEXT_WINDOW = 200_000

function fail(message) {
  throw new BridgeError(message, 'INVALID_CONFIG')
}

/** Credential variable a channel uses when it needs a key at all. */
export function credentialNameFor(id) {
  return `${id.toUpperCase().replace(/-/g, '_')}_API_KEY`
}

function normalizeArgs(raw) {
  if (raw === undefined) return ['--acp']
  if (!Array.isArray(raw)) fail('args must be a list')
  const args = raw.map(String)
  return args.length === 0 ? ['--acp'] : args
}

/** `[{id, name}]` as an agent advertised it, tolerating a bare id list. */
function normalizeNamed(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => (typeof item === 'string' ? { id: item, name: item } : item))
    .filter((item) => typeof item?.id === 'string' && item.id.length > 0)
    .map((item) => ({
      id: item.id,
      name: typeof item.name === 'string' && item.name.length > 0 ? item.name : item.id,
      ...(Array.isArray(item.efforts) && item.efforts.length > 0
        ? { efforts: normalizeNamed(item.efforts) }
        : {}),
    }))
}

/**
 * One option an ACP agent lets the caller choose, kept as advertised.
 *
 * These are agent-owned — permission mode, thinking depth, sandbox, output
 * style, tool mode — and the plugin renders them without knowing what any of
 * them mean, which is what keeps a vendor's new knob from needing a release.
 */
function normalizeConfigOptions(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((option) => typeof option?.id === 'string' && option.id.length > 0)
    .map((option) => ({
      id: option.id,
      name: typeof option.name === 'string' && option.name.length > 0 ? option.name : option.id,
      category: typeof option.category === 'string' ? option.category : option.id,
      ...(typeof option.description === 'string' && option.description.length > 0
        ? { description: option.description }
        : {}),
      ...(option.currentValue === undefined ? {} : { currentValue: option.currentValue }),
      options: normalizeNamed(option.options ?? []).map((entry) => ({
        id: entry.id,
        name: entry.name,
      })),
    }))
    .filter((option) => option.options.length > 0)
}

/**
 * The models a channel offers, in the order the model picker shows them.
 *
 * Discovery writes what the agent reported; the page then lets the user hide a
 * model or move one up. Both decisions belong to this list, so they survive a
 * restart and a re-discovery instead of being a UI-only preference. `custom`
 * marks a model the user typed in, which re-discovery must not delete just
 * because the agent does not advertise it.
 */
export function normalizeModels(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const models = []
  for (const item of raw) {
    const entry = typeof item === 'string' ? { id: item } : item
    if (typeof entry?.id !== 'string' || entry.id.length === 0) continue
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    models.push({
      id: entry.id,
      name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id,
      ...(entry.disabled === true ? { disabled: true } : {}),
      ...(entry.custom === true ? { custom: true } : {}),
      ...(Number.isInteger(entry.contextWindow) && entry.contextWindow > 0
        ? { contextWindow: entry.contextWindow }
        : {}),
      ...(Array.isArray(entry.efforts) && entry.efforts.length > 0
        ? { efforts: normalizeNamed(entry.efforts) }
        : {}),
    })
  }
  return models
}

/** The values the user pinned, keyed by the agent's own option id. */
function normalizeConfig(raw) {
  if (raw === undefined || raw === null || typeof raw !== 'object') return {}
  const config = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' && value.length > 0) config[key] = value
    else if (typeof value === 'boolean') config[key] = value
  }
  return config
}

/**
 * Turn one configured entry into a servable channel.
 * @param raw - one `channels[]` entry from configuration or the plugin's store.
 * @param index - position, used only in diagnostics.
 */
export function normalizeChannel(raw, index) {
  if (raw === null || typeof raw !== 'object') fail(`channels[${index}] must be an object`)
  const id = raw.id
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    fail(`channels[${index}].id must match ${ID_PATTERN} (lowercase letters, digits, hyphens)`)
  }
  if (typeof raw.command !== 'string' || raw.command.length === 0) {
    fail(`channel "${id}" needs a command`)
  }

  const channel = {
    id,
    provider: PROVIDER_PREFIX + id,
    label: typeof raw.label === 'string' && raw.label.length > 0 ? raw.label : id,
    // A disabled channel keeps its settings and its place in the list but is
    // not offered as a provider: the toggle is the difference between "not for
    // this task" and "delete my configuration".
    enabled: raw.enabled !== false,
    kind: 'acp',
    command: raw.command,
    args: normalizeArgs(raw.args),
    risk: raw.risk === 'high' ? 'high' : 'low',
    credential:
      typeof raw.credential === 'string' && raw.credential.length > 0 ? raw.credential : undefined,
    models: normalizeModels(raw.models),
    modes: normalizeNamed(raw.modes),
    // What the agent said a prompt may carry; written by 重新发现, read by the
    // adapter to decide whether an image travels as bytes or as a named file.
    ...(raw.promptCapabilities !== undefined && typeof raw.promptCapabilities === 'object'
      ? {
          promptCapabilities: {
            ...(typeof raw.promptCapabilities.image === 'boolean'
              ? { image: raw.promptCapabilities.image }
              : {}),
            ...(typeof raw.promptCapabilities.embeddedContext === 'boolean'
              ? { embeddedContext: raw.promptCapabilities.embeddedContext }
              : {}),
          },
        }
      : {}),
    configOptions: normalizeConfigOptions(raw.configOptions),
    config: normalizeConfig(raw.config),
    timeoutMs:
      typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : DEFAULT_TIMEOUT_MS,
  }

  // ACP agents do not report a window for every model, so this is a declared
  // assumption the user can override: the harness compacts against it, and a
  // value above the agent's real limit means the vendor rejects a request that
  // looked affordable.
  if (Number.isInteger(raw.contextWindow) && raw.contextWindow > 0) {
    channel.contextWindow = raw.contextWindow
  }

  if (typeof raw.cwd === 'string' && raw.cwd.length > 0) channel.cwd = raw.cwd
  if (raw.env !== undefined && typeof raw.env === 'object' && raw.env !== null) {
    const env = {}
    for (const [name, value] of Object.entries(raw.env)) {
      if (typeof value === 'string') env[name] = value
    }
    if (Object.keys(env).length > 0) channel.env = env
  }
  // The permission mode the agent runs under; the ACP session reports which
  // values it accepts, so an unknown one is a configuration mistake the agent
  // will reject rather than something to guess at here.
  if (typeof raw.mode === 'string' && raw.mode.length > 0) channel.mode = raw.mode
  // What the client does when the agent asks to write or execute: the default
  // is to allow, because the agent's own mode already decided. `read-only`
  // refuses those requests instead, which is how a reviewer uses an agent that
  // would otherwise edit files.
  if (raw.permissions === 'read-only') channel.permissions = 'read-only'
  if (typeof raw.model === 'string' && raw.model.length > 0) channel.model = raw.model
  // Agents differ in how much they think out loud, and some narrate in a single
  // unbroken paragraph. Storing the choice keeps the answer readable without
  // discarding the agent's reasoning from the log when the user wants it.
  if (raw.showReasoning === false) channel.showReasoning = false
  // Reasoning arrives as one unbroken paragraph from some agents. Breaking it at
  // sentence ends keeps the thinking readable without touching a single word;
  // 'raw' is for anyone who wants the bytes exactly as the agent sent them.
  if (raw.reasoningLayout === 'raw') channel.reasoningLayout = 'raw'
  // Mounting `ctx.tools` as MCP is what makes a bridged agent work through this
  // harness. Off is for anyone who wants the agent's own toolbelt untouched.
  if (raw.toolsBridge === false) channel.toolsBridge = false
  // `compact` is the default, the way T3 Code hands an outside agent a small app
  // context rather than the host's whole documentation set. `full` forwards every
  // section for maximum behavioural parity, `lean` keeps everything under 4 KB.
  if (raw.systemPrompt === 'lean' || raw.systemPrompt === 'full') {
    channel.systemPrompt = raw.systemPrompt
  }

  return channel
}

/**
 * Normalize the whole `channels` list, rejecting duplicate ids.
 * @param config - an object with a `channels` array.
 */
export function normalizeChannels(config) {
  const raw = config?.channels
  if (raw === undefined) return []
  if (!Array.isArray(raw)) fail('channels must be a list')
  const seen = new Set()
  const channels = []
  for (const [index, entry] of raw.entries()) {
    const channel = normalizeChannel(entry, index)
    if (seen.has(channel.id)) fail(`channel id "${channel.id}" is declared twice`)
    seen.add(channel.id)
    channels.push(channel)
  }
  return channels
}

/** Find one channel by the provider route the LLM registry knows. */
export function channelByProvider(channels, provider) {
  return channels.find((channel) => channel.provider === provider)
}

export { DEFAULT_CONTEXT_WINDOW }
