/**
 * The known ACP agents, and what "add a channel" defaults to.
 *
 * A preset is only a starting point: every field can be changed afterwards from
 * the settings page, and the agent is the authority on its own models, modes and
 * capabilities.
 */

export const PRESETS = {
  codebuddy: {
    label: 'CodeBuddy',
    command: 'codebuddy',
    args: ['--acp'],
    risk: 'low',
    note: 'WorkBuddy 的 CLI，用它自己的登录态',
    install: ['npm', 'install', '-g', '@tencent-ai/codebuddy-code'],
  },
  doubao: {
    label: '豆包 CLI',
    command: 'doubao',
    args: ['acp', 'serve'],
    risk: 'low',
    note: '字节跳动的豆包 CLI，先 doubao login，用它自己的登录态',
    install: ['npm', 'install', '-g', '@bytedance/doubao-cli'],
  },
  claude: {
    label: 'Claude Code',
    command: 'claude',
    args: ['--acp'],
    risk: 'low',
    note: '需要支持 ACP 的 Claude Code 版本',
    install: ['npm', 'install', '-g', '@anthropic-ai/claude-code'],
  },
  gemini: {
    label: 'Gemini CLI',
    command: 'gemini',
    args: ['--acp'],
    risk: 'low',
    install: ['npm', 'install', '-g', '@google/gemini-cli'],
  },
  opencode: {
    label: 'OpenCode',
    command: 'opencode',
    args: ['acp'],
    risk: 'low',
    install: ['npm', 'install', '-g', 'opencode-ai'],
  },
  copilot: {
    label: 'GitHub Copilot',
    command: 'copilot',
    args: ['--acp'],
    risk: 'low',
    install: ['npm', 'install', '-g', '@github/copilot'],
  },
  dsh: {
    label: 'DeepSeek Harness',
    command: 'dsh',
    args: ['--profile', 'acp'],
    risk: 'low',
    note: '把另一个 DSH 实例当 agent 用',
  },
}

/** The name without a Windows shim extension, so `codebuddy.cmd` still matches. */
function commandName(command) {
  return command.replace(/\.(cmd|exe|bat)$/i, '')
}

/**
 * The preset a command belongs to, when this is one of ours.
 * @param command - the executable a channel spawns.
 */
export function presetForCommand(command) {
  if (typeof command !== 'string' || command.length === 0) return undefined
  // A path names the same CLI as its bare name, and the default label should
  // not degrade to "my-agent" just because the user pointed at one copy.
  const wanted = commandName(command.trim()).replace(/^.*[/\\]/, '')
  for (const preset of Object.values(PRESETS)) {
    if (commandName(preset.command) === wanted) return preset
  }
  return undefined
}

/**
 * How to install the CLI behind a channel, when we know it.
 *
 * Looked up by the command the channel runs, never taken from the request: the
 * page may only ask for "install channel X", and the argv comes from this table.
 * A channel whose command was typed by hand has no recipe, so the page offers
 * no install button rather than guessing a package name.
 * @param command - the executable a channel spawns.
 * @returns the argv to run, or undefined when this command is not ours to install.
 */
export function installRecipeFor(command) {
  if (typeof command !== 'string' || command.length === 0) return undefined
  // A path is a deliberate choice about which binary to run; a global install
  // would put a package somewhere else and change nothing here.
  if (/[\\/]/.test(command)) return undefined
  const wanted = commandName(command)
  for (const preset of Object.values(PRESETS)) {
    if (preset.install === undefined) continue
    if (commandName(preset.command) === wanted) return preset.install
  }
  return undefined
}

/** Fields a person edits, with what the page should offer for each. */
export const EDITABLE_FIELDS = [
  {
    key: 'label',
    label: '名称',
    hint: '模型选择器里显示的名字',
    type: 'text',
  },
  {
    key: 'command',
    label: '命令',
    hint: 'ACP agent 的可执行文件',
    type: 'text',
  },
  {
    key: 'args',
    label: '启动参数',
    hint: '一行一个，默认 --acp',
    type: 'list',
  },
  {
    key: 'cwd',
    label: '工作目录',
    hint: 'agent 在哪里干活；留空用当前目录',
    type: 'text',
  },
  {
    key: 'mode',
    label: '权限模式',
    hint: '由 agent 自己报告可用值',
    type: 'select',
    from: 'modes',
  },
  {
    key: 'model',
    label: '默认模型',
    hint: '留空则由 agent 决定',
    type: 'select',
    from: 'models',
  },
  {
    key: 'timeoutMs',
    label: '超时',
    hint: '毫秒，长任务要留够',
    type: 'number',
  },
  {
    key: 'contextWindow',
    label: '上下文窗口',
    hint: 'tokens，留空按 200000',
    type: 'number',
  },
]

/** Env vars are a separate editor because they are a key/value list. */
export const ENV_HINT = '注入给 agent 的环境变量，例如 CODEBUDDY_API_KEY'
