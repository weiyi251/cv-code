/**
 * Host half of CV Code.
 *
 * Registers every configured ACP agent as a model provider route, serves the
 * settings page's data plane, and gives the agent one tool that shares every
 * mutation with that page.
 *
 * Routes the user adds or removes take effect immediately: the adapter's route
 * set is replaced in place, so no restart is involved.
 */

import { BridgeError, normalizeChannels } from './lib/channels.js'
import { BridgeAdapter } from './lib/adapter.js'
import { warmConnection, closeWarm, closeAllChildren, reapStaleChildren } from './lib/acp.js'
import { bridgeTool } from './lib/tool.js'
import { handleApi } from './lib/api.js'
import { readStore, writeStore } from './lib/store.js'
import { fileURLToPath } from 'node:url'
import { setSessionAccessors, setToolsBridge, startToolsBridge } from './lib/tools-bridge.js'
import { clearApprovalBridge, setApprovalBridge } from './lib/acp.js'

export const name = 'cv-code'

export const inject = ['llm', 'tools']

export function apply(ctx, config) {
  const logger = ctx.logger ?? console

  // The profile patch seeds the list; the plugin's own store, once written, is
  // what the user last chose.
  let seeded = []
  try {
    seeded = normalizeChannels(config ?? {})
  } catch (error) {
    logger.error(`[cv-code] ignored an invalid configured channel list: ${error.message}`)
  }

  let raw = Array.isArray(config?.channels) ? config.channels.map((entry) => ({ ...entry })) : []
  let channels = seeded

  const stored = readStore()
  if (stored !== undefined) {
    try {
      channels = normalizeChannels({ channels: stored })
      raw = stored.map((entry) => ({ ...entry }))
    } catch (error) {
      logger.error(`[cv-code] ignored an invalid stored channel list: ${error.message}`)
    }
  }

  const adapter = new BridgeAdapter(ctx, channels)
  let registration

  const applyRoutes = () => {
    // A disabled channel is configuration the user kept, not a provider: it
    // must disappear from the model picker without being deleted.
    const providers = channels
      .filter((channel) => channel.enabled !== false)
      .map((channel) => channel.provider)
    if (providers.length === 0) {
      if (registration !== undefined) {
        try {
          registration()
        } catch {
          // Already released, e.g. during teardown.
        }
        registration = undefined
      }
      return
    }
    if (registration === undefined) {
      registration = ctx.llm.registerAdapter(providers, adapter)
      ctx.effect(() => () => {
        try {
          registration?.()
        } catch {
          // An already-disposed registration needs no second release.
        }
      })
      return
    }
    registration.replace(providers)
  }

  adapter.setChannels(channels)
  applyRoutes()

  // Starting an ACP agent costs seconds and produces nothing the user asked
  // for, so it happens here and after every turn instead of when the first
  // message arrives.
  // A reload cannot reclaim the processes the previous instance owned, so the
  // first thing this one does is stop whatever was left running.
  reapStaleChildren()

  const warm = () => {
    if (process.env.CV_CODE_NO_WARM === '1') return
    for (const channel of channels) {
      if (channel.enabled === false) continue
      warmConnection(channel).catch(() => {
        // A missing binary or a signed-out agent reports itself on use.
      })
    }
  }
  warm()
  ctx.effect(() => () => {
    closeWarm()
    closeAllChildren()
  })
  logger.info(
    channels.length === 0
      ? '[cv-code] installed with no agents; open Settings → 订阅模型 to add one'
      : `[cv-code] serving ${channels.map((channel) => channel.id).join(', ')}`,
  )

  const dependencies = {
    ctx,
    getChannels: () => channels,
    getRaw: () => raw,
    adapter: () => adapter,
    /** Persist a new raw list and make it live in this process. */
    commit: (nextRaw) => {
      const normalized = normalizeChannels({ channels: nextRaw })
      writeStore(nextRaw)
      raw = nextRaw.map((entry) => ({ ...entry }))
      channels = normalized
      adapter.setChannels(channels)
      applyRoutes()
      return channels
    },
  }

  ctx.effect(() => ctx.tools.register(bridgeTool(ctx, dependencies)))

  // Tools the bridged agent calls land here and run as this session. The ACP
  // layer mounts the endpoint through `session/new`; without a harness `tools`
  // service there is nothing to offer, so the mount stays off.
  const bridgeScript = fileURLToPath(new URL('./lib/mcp-bridge.js', import.meta.url))
  // `agents`, `sessions` and `approval` are read through optional lookups: a
  // profile without one keeps working, and cordis refuses plain property access
  // to a service this plugin never declared.
  const agentRegistry = ctx.get?.('agents')
  const sessionRegistry = ctx.get?.('sessions')

  // The cards an agent's own tool calls become need only the session registry:
  // they are harness events appended to the running session. Tying them to the
  // tool-listing capability below is what made a phone show no tool calls at
  // all — this harness lists tools by another name, but the cards were skipped
  // along with the bridge.
  if (sessionRegistry !== undefined) {
    setSessionAccessors({
      agents: agentRegistry,
      sessions: sessionRegistry,
      tools: ctx.tools,
    })
    ctx.effect(() => () => setSessionAccessors(undefined))
  }

  // The MCP endpoint needs to enumerate this profile's tools, and harnesses
  // differ in how: `getAll()` in some, `schemas()`/`definitions()` in others.
  // Any of the three is enough to serve `/list`.
  const canEnumerate =
    typeof ctx.tools?.getAll === 'function' ||
    typeof ctx.tools?.schemas === 'function' ||
    typeof ctx.tools?.definitions === 'function'
  if (canEnumerate) {
    const bridge = startToolsBridge({
      tools: ctx.tools,
      agents: agentRegistry,
      sessions: sessionRegistry,
    })
    setToolsBridge({ ready: bridge.ready, token: bridge.token, script: bridgeScript })
    ctx.effect(() => () => {
      setToolsBridge(undefined)
      void bridge.close()
    })
  }

  // An agent asking "may I write this file" is the same question a directly
  // wired model asks, so it goes to the same approval service: the session's
  // policy decides, the answer is audited, and a policy of "ask" reaches the user.
  const approval = ctx.get?.('approval')
  const agents = ctx.get?.('agents')
  if (typeof approval?.request === 'function') {
    setApprovalBridge(async ({ sessionId, toolName, reason }) => {
      const agent = agents?.get?.(sessionId)
      if (agent === undefined) return 'unavailable'
      // A session on the deterministic `never` policy rejects every request
      // without ever showing it, and an ACP agent reads that rejection as "stop
      // the turn" (CodeBuddy does, with ABORTED). The agent's own permission
      // mode already allowed the call, and this bridge cannot confine the
      // agent's process anyway, so that mode stands. Otherwise "no prompts"
      // would mean "no tools" for every bridged agent.
      try {
        if (approval.effectivePolicy?.(agent.session) === 'never') return 'unavailable'
      } catch {
        // A missing projection is not a policy; ask as usual.
      }
      try {
        return await approval.request({ agent, toolName, reason })
      } catch {
        return 'unavailable'
      }
    })
    ctx.effect(() => () => clearApprovalBridge())
  }

  // The settings page's data plane. `webServer` mounts after this plugin in the
  // composed tree, so the route waits for it rather than sampling it once.
  ctx.inject(['webServer'], (child) => {
    child.effect(() =>
      child.webServer.register({
        kind: 'prefix',
        path: '/cv-code',
        handler: (req, res) => handleApi(req, res, dependencies),
      }),
    )
  })
}

export { BridgeError }
