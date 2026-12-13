/**
 * The agent-facing tool. It shares every mutation with the settings page
 * through `lib/manage.js`, so what the tool does and what the page does cannot
 * diverge.
 */

import { BridgeError } from './channels.js'
import {
  addChannel,
  removeChannel,
  updateChannel,
  discoverChannel,
  detectPresets,
  ledger,
  presetsForUi,
} from './manage.js'
import { PRESETS } from './presets.js'

/** Render the channel list as the short text a chat answer wants. */
async function inventoryText(ctx, channels) {
  const routes = await ledger(ctx, channels)
  if (routes.length === 0) {
    return [
      '还没有接入任何 agent。',
      '',
      '常用做法：',
      '  action=add preset=codebuddy',
      '  action=add id=claude preset=claude',
      '',
      `可用预设：${Object.keys(PRESETS).join(', ')}`,
      '设置 → 订阅模型 里有同样的界面。',
    ].join('\n')
  }
  const lines = ['已接入的 agent：']
  for (const route of routes) {
    lines.push('', `• ${route.id} — ${route.label}${route.enabled === false ? '（已停用）' : ''}`,
      `  命令 ${route.command} ${route.args.join(' ')}`)
    if (route.cwd !== undefined) lines.push(`  目录 ${route.cwd}`)
    if (route.mode !== undefined) lines.push(`  权限 ${route.mode}`)
    if (route.model !== undefined) lines.push(`  默认模型 ${route.model}`)
    const live = route.models.filter((model) => model.disabled !== true)
    if (route.models.length > 0) {
      lines.push(`  模型 ${live.length} / ${route.models.length} 个可用`)
    }
    lines.push(`  可用 ${route.installed ? '✓' : '✗ 未安装'}`)
  }
  return lines.join('\n')
}

/**
 * Build the tool definition object the registry accepts.
 * @param ctx - plugin context.
 * @param deps - live channel accessors and the adapter instance.
 */
export function bridgeTool(ctx, deps) {
  return {
    name: 'cv_code',
    description:
      'Manage the ACP agents this harness can call as models. Each channel is a signed-in ' +
      'vendor client (CodeBuddy, Claude Code, Gemini CLI, OpenCode, …) driven over the Agent ' +
      'Client Protocol, so its own login, model catalogue and permission policy apply. ' +
      'Actions: list, presets, detect (which of them this machine already has), ' +
      'add, update (change one field: enabled, command, args, cwd, mode, model, env, timeoutMs, ' +
      'models — a list of {id, name, disabled} in picker order), ' +
      'remove, catalogue (what the agent says it can do), probe (one real turn). ' +
      'Prefer this or Settings → 订阅模型 over editing configuration files.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          required: true,
          description: 'list | presets | detect | add | update | remove | catalogue | probe',
        },
        id: { type: 'string', description: 'Channel id, such as "codebuddy".' },
        preset: { type: 'string', description: 'Preset name for action=add.' },
        label: { type: 'string', description: 'Display name in the model picker.' },
        command: { type: 'string', description: 'Executable that speaks ACP.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Startup arguments.' },
        cwd: { type: 'string', description: 'Directory the agent works in.' },
        mode: { type: 'string', description: 'Permission mode id reported by the agent.' },
        model: { type: 'string', description: 'Default model id.' },
        env: { type: 'object', description: 'Environment variables for the agent.' },
        timeoutMs: { type: 'number', description: 'Per-turn timeout in milliseconds.' },
        patch: { type: 'object', description: 'Field changes, for action=update.' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const channels = deps.getChannels()
      switch (args.action) {
        case 'list':
          return inventoryText(ctx, channels)
        case 'presets':
          return presetsForUi()
            .map((preset) => `• ${preset.id} — ${preset.label}（${preset.command} ${preset.args.join(' ')}）`)
            .join('\n')
        case 'detect': {
          // The desktop question: use what is already here instead of installing.
          const found = detectPresets(deps)
          const lines = ['这台机器上的 agent：']
          for (const entry of found) {
            const where = entry.detected ? entry.path : '—— 没找到'
            lines.push(`  ${entry.detected ? '✓' : '·'} ${entry.id.padEnd(9)} ${entry.label}：${where}`)
            if (entry.added) lines.push('      已经接入')
          }
          lines.push('', '接一个已检测到的：action=add preset=<id>')
          return lines.join('\n')
        }
        case 'add': {
          const result = await addChannel(deps, args)
          return `已添加 agent ${result.id}。下一步：action=catalogue id=${result.id} 看它能做什么。`
        }
        case 'update': {
          const result = await updateChannel(deps, { id: args.id, patch: args.patch ?? args })
          return `已更新 ${result.id}。`
        }
        case 'remove': {
          const result = await removeChannel(deps, { id: args.id })
          return `已移除 ${result.id}（密钥没有删）。`
        }
        case 'catalogue': {
          const channel = channels.find((candidate) => candidate.id === args.id)
          if (channel === undefined) throw new BridgeError(`没有通道 "${args.id}"`, 'INVALID_ARGS')
          // Discovery is what caches models, modes and prompt capabilities on
          // the channel; asking twice for a process start is the waste the
          // store exists to avoid, so this call is the one that saves it.
          const catalogue = await discoverChannel(deps, { id: args.id })
          const lines = [`${channel.label} 自己报告的：`]
          lines.push(`  模型 ${catalogue.models.length} 个：${catalogue.models.map((m) => m.id).slice(0, 8).join(', ')}${catalogue.models.length > 8 ? ' …' : ''}`)
          lines.push(`  权限档 ${catalogue.modes.length} 个：${catalogue.modes.map((m) => m.id).join(', ')}`)
          if (catalogue.defaultModel !== undefined) lines.push(`  默认模型 ${catalogue.defaultModel}`)
          if (catalogue.defaultMode !== undefined) lines.push(`  默认权限 ${catalogue.defaultMode}`)
          lines.push(
            `  图片输入 ${catalogue.promptCapabilities?.image === true ? '✓ 支持' : '✗ 不支持（附图会以文字说明转交）'}`,
          )
          return lines.join('\n')
        }
        case 'probe': {
          const channel = channels.find((candidate) => candidate.id === args.id)
          if (channel === undefined) throw new BridgeError(`没有通道 "${args.id}"`, 'INVALID_ARGS')
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 120_000)
          let text = ''
          try {
            for await (const chunk of deps.adapter().stream({
              provider: channel.provider,
              model: args.model ?? channel.models.find((entry) => entry.disabled !== true)?.id ?? channel.model,
              messages: [
                { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '回复 ok' }] },
              ],
              signal: controller.signal,
            })) {
              if (chunk.type === 'text-delta') text += chunk.text
            }
          } catch (error) {
            return `${channel.label}：失败 —— ${error?.message ?? String(error)}`
          } finally {
            clearTimeout(timer)
            controller.abort()
          }
          const trimmed = text.trim()
          return trimmed.length === 0
            ? `${channel.label}：连上了，但没有返回文本。`
            : `${channel.label}：✓ 通了 —— "${trimmed.slice(0, 80)}"`
        }
        default:
          throw new BridgeError(`unknown action "${args.action}"`, 'INVALID_ARGS')
      }
    },
  }
}
