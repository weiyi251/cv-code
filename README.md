# CV Code

把你已经登录的 coding agent 接成模型通道：一个界面里用上所有订阅的额度，不用来回换软件。

只走 **ACP（Agent Client Protocol）**。这是厂商自己的客户端主动提供的标准协议——agent 保留它自己的登录、模型目录、权限策略和工具循环，插件不伪造任何请求。

## 一条通道就是一个 agent

在 设置 → **订阅模型** 里：

| 操作 | 说明 |
|---|---|
| 添加 | 6 个预设（CodeBuddy / Claude Code / Gemini CLI / OpenCode / Copilot / 另一个 DSH），也可以自定义命令 |
| 启停 | 左侧列表每行一个开关：停用只是不出现在模型选择器里，配置和登录态都留着 |
| 参数 | 名称、命令、启动参数（逐行增删）、工作目录、超时、上下文窗口 |
| 环境变量 | 逐行增删的 KEY / VALUE，值可以掩码显示 |
| 模型 | 筛选、单条启停、上下移动排序、全部停用/启用、添加自定义模型 |
| 可选项 | agent 上报什么就显示什么：权限模式、思考强度、沙箱、输出风格……不用认识它们也能改 |
| 安装 | 命令不存在时，按钮用预置的 npm 包名把它装上；只对预置生效，自定义命令不猜包名 |
| 能力 | 查一次模型目录并存下来；之后打开页面不再重复询问 |
| 测试 | 发一次真实请求，回显回答和思考过程 |
| 登录 | 拉起厂商自己的登录页（`--serve` 带密码的 Web UI），完成后回来点检查状态 |

改动**立即生效**，不用重启 harness。

## 提供方页面

版式照 T3 Code 的 Providers 页：左边是提供方列表，右边是选中那一项的详情；窄到放不下时两栏上下叠。

- **列表**给出 T3 那三样信息：名字旁边的版本号（来自 `--version`，缓存五分钟，右上角「重新检查」强制刷新）、状态（可用 / 已停用 / 未安装 / 需要处理 + 原因）、以及一行一个的开关。
- **详情**按同样的顺序分组：状态、显示名称（⊕ 恢复默认名）、设置（账户：`在 <主机名> 上登录` + 登录/状态）、运行环境（ACP 来源、可执行文件、参数）、环境（变量）、模型。
- **模型**是真正的偏好，不是页面状态：顺序就是模型选择器的顺序，停用的模型 `listModels` 不会返回，自定义模型在「重新发现」之后仍然保留（agent 不列出它不代表用户不要它）。
- 停用的通道不注册路由、不预热进程，所以它从模型选择器里消失，但配置、密钥和会话映射都还在。

后台这些字段都在 `channels.json` 里：`enabled` 只在为 `false` 时落盘，`models[]` 每项带 `disabled` / `custom` / `contextWindow`。


## 手机上装，电脑上用

两种宿主，要求正好相反：

- **手机（dshgo）**：没有用户可用的终端，"安装"是唯一的路——用预置的 npm 包名在这台机器上跑一次 `npm install -g`。包管理器按三处找：PATH、node 可执行文件所在目录、`$DSH_RUNTIME_DIR/primary-runtime/dependencies/npm`（dshgo 自带的运行时）。都找不到时才报错，并在提示里写明查过哪三处。
- **电脑**：用户早就装好了 codebuddy、opencode 这些东西，再装一份到私有目录只会多出第二个版本、第二份登录态。所以先找、找到就用。

打开 设置 → 订阅模型 → 添加，预置按钮上直接标出生效状态：**已装在本机**（点一下就用你现有的安装）、**已经接入**、**未安装**（这时才出现「安装」按钮）。通道展开后显示解析到的绝对路径和 `--version`，所以"我现在连的到底是哪一个"不用猜。

解析规则在 `lib/exec.js`：PATH + 已知安装目录（npm 全局 prefix 就在 node 旁边、`~/.local/bin`、`~/.bun/bin`、Homebrew、volta、pnpm 家目录…），Windows 上按 PATHEXT 补 `.exe`/`.cmd`/`.bat`。Windows 的 `.cmd` 是批处理，Node 不肯直接 spawn（20.12 起报 EINVAL，之前是 ENOENT），所以统一走 `cmd.exe /d /s /c "…"` 那一种形式。

**工作目录**也不再用 `process.cwd()`：那是 harness 自己的安装/配置目录，不是你在干活的地方。现在按 通道 `cwd` → 会话的 workspace 目录 → `process.cwd()` 依次取值，选 `bridge-codebuddy` 就等于在同一个项目目录里干活。

手机上没法自己开终端装 CLI，所以「安装」是把官方的 npm 包名拿到这台机器上跑一次 `npm install -g`（走这台机器已配好的 registry，五分钟封顶）。命令从预置表按通道的命令反查，请求里只带通道 id——页面不能要求插件跑任意命令。装完会再探一次命令：npm 退出码为 0 但可执行文件不在 PATH 里时，页面会直说，而不是显示成已安装。

## 只问一次

发现能力要起一个进程（CodeBuddy 约 2.3 秒），所以结果写进通道自己的存储：模型清单、可选项、每个模型的思考档和上下文窗口都在里面。页面、模型选择器、注册表的 `listModels` 全都读这份缓存，只有点 **重新发现** 才会再问一次。

思考强度不写在插件里：agent 用 `thought_level` 上报它支持哪些档，harness 的强度选择器被选中的值会映射到这一项。Mistral 一类把这一项叫 `thinking` 的，也按思考强度处理。模型自己报的 `maxInputTokens` 也会当成上下文窗口。

没做过发现的通道（新装的手机、第二台机器）以前会丢掉这些档：模型清单能从 agent 的实时回答里拿到，思考档却在同一个回答里被扔了——于是模型能选，档位是空的。现在这种情况会在第一次被问到时读一次并记住十分钟，一个通道只起一个进程，之后不再问。失败的读取只记一分钟，免得没装 CLI 的通道每选一个模型就试一次。

权限模式也一样有两条路：CodeBuddy 放在 configOptions 的 `mode` 里，新版 agent 放在 `session/new` 的 `modes` 状态里。插件两边都读；应用时没有 config 选项就走 ACP 的 `session/set_mode`，否则设置页看起来改了、agent 还在用默认档。

## 图片

截图能进到 agent 手里，靠的是三件事，缺一件就变成"我看不到图"：

1. **按 agent 自己的声明发**。`initialize` 返回的 `agentCapabilities.promptCapabilities.image` 决定要不要附图片块——CodeBuddy 报 `true`，OpenCode 也报 `true`。没报的 agent 只收文字，插件会把你附的图**按名字写进提示里**，而不是悄悄丢掉。
2. **字节要真的读出来**。harness 只存一份图，消息里带的是引用，所以 `lib/adapter.js` 通过 `attachments.readImageRequest()` 取一份请求用的副本（会缩放、重编码、校验），没有这个后端时退回 `imageHostPath()` 直接读文件。
3. **按 ACP 的格式发**。`session/prompt` 的 `prompt` 数组里是 `{ type: 'image', mimeType, data }`，`data` 是 base64——和 T3 Code 采用的同一条路径。

发现过一次之后，设置页的通道行会标出 **支持图片 / 仅文字**，模型选择器也据此声明 `inputModalities`。

## 文件

文字类附件（日志、JSON、代码、Markdown…）按 T3 Code 的映射走 ACP 的 `resource` 块，内容直接进 prompt；其它文件发 `resource_link`，给 agent 一个 `file://` 地址，让它自己的 Read 打开。两种都以 `promptCapabilities.embeddedContext` 为前提，没声明的 agent 只会收到一句"带了某个文件"。

- 字节来源：`attachments.fileHostPath()` 直接读；后端没有 host path 时退回 `readFileStream()`。
- 类型靠文件名推断——`FileAttachmentRef` 只带名字和字节数。未知类型按二进制处理，不会把可执行文件当 UTF-8 读成乱码。
- 单个文本超过 256 KB 不再嵌入，改发链接。
- 实测：`node test/acp-file.mjs codebuddy` 让 CodeBuddy 读出临时文件里的暗号。

## 工具：让 agent 走本机的工具

桥接开的时候，harness 的工具会以 `dsh_` 前缀通过 MCP 交给 agent：`/list` 从 `ctx.tools` 取当前会话可见的工具，去掉 `cv_code` 自己（会让 agent 调到自己）和 `deferLoading` 的（那些要先 `ToolSearch` 才可调）。调用回到 `/call`，在 host 里执行，所以审批、cwd、日志都还是这个会话的。

agent 自带的工具（CodeBuddy 的 `Bash` / `PowerShell`、OpenCode 的 `bash`）不经过这条路，它们跑在 agent 自己进程里。能把它们显示出来，靠的是 ACP 的 `tool_call` / `tool_call_update` 通知，写成和原生模型同样的三件事：`assistant/message`（带 `tool-call` 块）声明 → `tool/call` → `tool/result`。顺序不是讲究：格式要求每个 `tool/call` 之前先有声明，否则整份日志会加载失败。

卡片上那行内容有两处容易错，都已经按实际报文修正：

| 显示 | 来源 | 之前错在哪 |
|---|---|---|
| 执行的命令 | `terminal/create` 的 `command` | agent 只在第一次通知里给标题、不给 `rawInput`，卡片于是显示 `{}` |
| 命令输出 | `content` 块里的 `content.content.text`（ACP 是嵌套的） | 读 `block.text` 读不到，回落到工具名，每张卡片都写着 `tool` |

命令交给谁执行也按 agent 的写法决定：带 `;` `|` `2>&1` `/dev/null` `pwd` `ls` 这类 POSIX 语法的，Windows 上走 Git 自带的 `bash -lc`，其余走平台默认 shell。之前一律 cmd.exe，`pwd; ls | head` 一条都跑不出来，agent 回报的就是"命令工具没有任何输出"。

审批只在 agent 主动发 `session/request_permission` 时才介入。`never` 策略（`danger-full-access` 预设）下不询问也不拦，回落到通道自己的权限模式——否则每次请求都被秒拒，agent 会把整轮当失败中止。

**一个 step 只放一样东西：要么是流出来的内容，要么是一张卡片。** 聊天区给每个 step 只画一条 `assistant-step` 节点，锚点是这一步第一条可见增量；工具卡片是各自的节点，锚在自己的 `tool/call` 上。所以整轮塞在一个 step 里时，所有思考必然画在一条节点上（在上面），所有卡片必然画在它后面（在下面）——这就是"它一直在那个思考里想，卡片全排在后面"。

而且卡片不能和文字挤在同一步里，这不是排版偏好，是渲染机制决定的：卡片必须先写一条带 `tool-call` 块的 `assistant/message` 作声明（会话格式要求，否则整份日志加载失败），而客户端收到一条 `assistant/message` 就把这一步的块**整份替换**成这条消息的内容（`dsh-client-ui-chat` 的 `assistant-step`：`settleMessage`）。于是声明写在有文字的那一步里时，那一步的文字会**先消失**，直到这一步自己的消息到达才回来——每个工具调用闪一次，长回合里就是一直在闪、行高反复塌陷，看起来像整块重渲染。

桥接的做法因此是"换场"：内容要来了、这一步已经是卡片 → 先把这一步结束掉；卡片要来了、这一步已经有内容 → 同样先结束掉。边界靠往 harness 的 `next-step` 注入一条 `runtime-context` 消息（harness 只在 step 边界读这个队列，也从不把它写进聊天记录，所以它只是一次边界，不是一条用户消息）。agent 完全不受影响——`session/prompt` 一直在跑，下一步只是继续读同一个 prompt 的后续通知。每个 step 的块号从 0 重新编号，因为 harness 每步单独组装流。

边界只是"请求"：harness 读完当前这一步才会开下一步，在那之前写进去的东西都算在前一步里。所以切完要等一下——插件盯住会话里最新的 `step/start`，位置变了才继续往下流，卡片才真的落在新的一步里。调用还没收尾时不切（一个 step 带着未结算的调用会让整份日志加载失败）；注入不可用时不切，行为回落到"整轮一步"。

思考块也跟着切：工具调用到达时正在写的思考块收尾，下一段思考另起一块，所以每一步的思考和它自己的卡片是挨着的。

**但最终排版还由 DSH 自己的「对话显示方式」决定。** 桌面端默认是 `standard`（`dsh-client-ui-chat`：`stepGrouping: 'collapsed'`、`foldCompletedTurns: true`），这个模式**故意把整轮所有步骤的过程——思考加工具卡片——收进同一个折叠组**，原生模型也一样。要看到「思考 → 卡片 → 思考 → 卡片」逐条交替，得把 设置 → 通用 → 显示 → 对话显示方式 切成 `verbose`（详细），那是唯一 `stepGrouping: 'none'`、`foldCompletedTurns: false` 的模式。切了之后如果桥接的回合仍然全堆在一起而原生正常，那就是切 step 没生效，问题在插件侧。

插话能在当前任务里生效，靠的是盯住会话里的 `agent/inbox/spliced`：用户在中途发的消息先进 durable inbox，harness 只在 step / turn 边界读它。直接接入的模型下一个 step 就到边界，而 ACP 一次 prompt 覆盖整轮，不到边界就永远看不见。所以插件每 300ms 检查一次，发现有人的消息进来、且当前没有正在跑的工具，就 `session/cancel` 把这一步收掉，让 harness 立刻开下一轮带上这条消息——和原生模型在工具结束后看到它的时机一致。运行上下文（`source.kind = runtime-context`）走同一个队列，不算插话。

## 系统提示注入的三档

## 与 T3 Code 的设计对齐

T3 Code 是这个插件的参照实现：它把厂商 CLI 当 ACP agent 接入，界面里看到的一切都来自同一套协议。逐项对照如下。

| T3 的设计 | 这里的实现 | 状态 |
|---|---|---|
| 三条独立流：正文、思考、工具条目 | `block-start` + `text-delta` / `reasoning-delta` / 工具行 | ✅ |
| 首块立即发，之后 50ms 合批（`ACP_TEXT_FLUSH_INTERVAL`） | 同窗口合批，首块不等 | ✅ |
| 会话常驻，`session/load` 跨进程恢复 | session id 落盘 + `session/load` / `session/resume` | ✅ |
| 回放安静才算就绪（`sessionLoadReplayIdleGap`） | 400ms 静默、8s 封顶 | ✅ |
| agent 忙时重试（`sendPromptWhenIdle`） | `busy / in progress` 识别，6 次递增退避 | ✅ |
| 上下文按条目增量发送（`<external_key>`） | 按 `source.sections` 逐段摘要，只发变化段 | ✅ |
| token 区分 cache / reasoning（`clampSubset`） | 按 harness 的 disjoint 契约折算 | ✅ |
| 客户端执行 `fs/*`、`terminal/*` | 声明并实现，走 `ctx.tools` | ✅（依赖 agent 委托） |
| `session/request_permission` → 审批 UI | 接 `ctx.approval`，结果映射回选项 | ✅ |
| 终止整棵进程树 | Windows `taskkill /T`，启动时回收残留 | ✅ |
| 工具调用落成卡片 | 先写 `assistant/message`（带 `tool-call` 块）声明，再写 `tool/call` + `tool/result` | ✅ |

工具卡片这条不是随便写的三连：会话格式要求**每个 `tool/call` 都由同一 step 里更早的一条 `assistant/message` 用 `tool-call` 块声明**（id / name / arguments 三者一致）。直接接线时是模型自己写的这条消息；ACP agent 自己跑工具，harness 侧没有这条消息可挂，所以插件必须补写。少写这一步不会有任何报错——事件照常进日志——但那个会话从此**再也打不开**：加载时校验器在 `relationships.ts` 抛 `tool/call … has no advertised tool lifecycle`，整份日志被判为坏日志。同理，被声明过的调用必须在同一个 step 里收到 `tool/result`，否则 `step/end` 会因“有未结算的调用”而拒绝加载，所以回合结束时由 `closeAgentTools()` 补一条中断结果。

### 两处已知差异

1. **拦截取决于 agent 是否委托**。OpenCode 和 CodeBuddy 自带工具链，实测 `client-fs.jsonl` 为空——它们自己读写文件、自己跑命令。T3 的 agent（Claude Code / Codex）愿意委托，所以能拦。要强制纳入审批，只能把通道的 permission mode 固定在会询问的档位（`default` / `plan`）。
2. **turn 级重试与子代理**。T3 自己拥有 agent 状态机和会话模型，能做插话、重试、`childSessionId`；这里的每轮由 harness 驱动，没有对应入口。

桥接默认是 `compact`，做法与 T3 Code 一致：只把外部 agent 自己发现不了的事实交过去。

| 档位 | 发送内容 | 首轮体积 |
|---|---|---|
| `compact`（默认） | `harness:identity`、`deployment:persona*`、`context:file-reference`，加一段生成的 `bridge:environment`（工作目录、平台、可代执行的工具名） | 约 300 字符 |
| `lean` | 全部段，但超过 4000 字符的段替换成一行说明 | 约 8 KB |
| `full` | 每一段都原样转发，最大行为一致 | 约 24 KB |

无论哪一档，**同一段只发一次**：按段名做摘要，常驻会话里没变就什么都不前置。工具手册在 `compact` 下省略——MCP 的 JSON Schema 已经把参数声明给 agent 了。

桥接默认把 `ctx.tools` 挂成 MCP 服务器交给 agent（`session/new` 的 `mcpServers`），工具名带 `dsh_` 前缀。调用链是：

```
agent ──MCP stdio──> lib/mcp-bridge.js ──127.0.0.1 + 令牌──> lib/tools-bridge.js ──> ctx.tools.execute
```

- **执行发生在 harness 里**：`scope` 用会话对应的 Agent，所以审批策略、工作目录、会话日志都是这一场对话的，而不是 agent 自己的沙箱。
- **浏览器里看得见**：走桥接的调用由 `ctx.tools.execute` 按当前 turn/step 记进会话日志，审批和结果都在 DSH 里；agent 自己的私有工具调用留在它内部，只有 `toolsBridge: false` 时才以一行进度出现在思考流里。
- **自带工具仍在**：agent 不会失去它的私有工具，但系统提示里会明确要求优先用 `dsh_`。想完全不挂载，把通道的 `toolsBridge` 设为 `false`。
- **停就是停**：agent 发 MCP 的 `notifications/cancelled` 时，桥接会 abort 掉 harness 侧的工具；调用方断开 HTTP 也会 abort。用户点了停止，就不会留下一个还在跑的命令。
- **端点只在本机**：`127.0.0.1` 随机端口 + 每进程随机令牌，令牌和地址通过 MCP 子进程的命令行传入（ACP 会把 `command`/`args` 原样透传）。

### 审批

agent 的 `session/request_permission` 现在交给 harness 的审批服务（`ctx.approval.request`），和直连模型问的是同一个问题：

- 会话策略是 `ask` 时，用户会在 DSH 里看到这一问；`never` 时直接放行，与原生一致。
- 结果映射回 agent 提供的选项：`allowed-once` → `allow_once`，`rejected` → `reject_once`，其余 → `cancelled`。
- 通道标记为 `read-only` 的写/执行请求，在问之前就被拒。
- 没有审批服务、或当前没有打开的 turn（审批必须落在两段审计事件之间）时，回退到通道自己的策略，行为与之前一致。

## 响应为什么快

起一个 CodeBuddy 到能说话要 **2.8 秒**，这段和模型无关，是 CLI 自己加载插件；每次调用都重来一遍，就等于每条消息先罚站 3 秒。所以：

- **进程温热**：插件加载时和每轮结束后各起一个就绪进程放进池子，下一条消息直接接管。
- **会话常驻**：harness 的 session 对应一个 ACP session，跑完不关。agent 自己记着上文，所以「继续」有东西可继续；`session/new` 和选项重放也不再每轮付一次。
- **会话可恢复**：session id 落盘（`$DSH_HOME/cv-code/sessions.json`），缓存过期、进程回收、甚至 harness 重启之后，用 ACP 的 `session/load`（新版 agent 用 `session/resume`）把同一个会话要回来——这是 T3 Code 用的同一条路（它的 `resumeSessionId`）。agent 声称支持却恢复失败、或者根本不支持时，退回把 transcript 拼成一条 prompt 发过去。
- **取消不硬等**：停止只发 `session/cancel`；agent 五秒内不回应就按已停处理，不会把这一轮占满通道默认的 15 分钟超时。
- **代价说清楚**：一个就绪 agent 约 330 MB。所以常驻会话只给对话本身（标题生成和压缩是一次性的，用完归还池子），池子留 1 个，常驻最多 2 个，10 分钟没动静就回收。
- **选项并发**：模型之外的可选项（权限、思考强度）同时下发，不再逐个往返。
- **发现一次**：模型目录和可选项查一次就落盘，页面打开不再问。

实测（同一条消息，本机）：

| | 首字延迟 |
|---|---|
| 每次新起进程 | 5.1–7.1 秒 |
| 温进程 + 常驻会话 | 2.4–2.5 秒 |

剩下的时间是厂商网关的排队和模型自己的推理，插件这边只剩约 150 毫秒的固定开销。

## 为什么 ACP

- **不封号**：官方客户端、官方登录、官方网关。和你在终端里手敲 `codebuddy` 是同一条路径。
- **不用维护协议**：模型列表、权限档、思考过程、用量都由 agent 自己上报，厂商升级模型你不用改代码。
- **能干活**：agent 保留自己的工具循环，harness 只负责派任务和收结果。

## 三个坑值得记下来

CodeBuddy 的 ACP 入口是 **`codebuddy --acp`**。同包的 `codebuddy-acp-server` 说同样的协议，但它只在 HTTP 传输下广播会话事件——stdio 调用方能看到配置更新，永远收不到助手文本。选错入口会表现为“能连上、没反应”。

ACP agent 一次只处理一个任务。harness 会在一次用户动作里同时发起多个模型调用（会话标题生成和对话本身），所以每个调用必须用**独立进程**。共享一个进程会让两个 session 的广播互相串台，双方都拿不到回复。

`initialize` 里的 `clientCapabilities` 不能虚报。写上 `fs` 或 `terminal`，agent 就把 Read / Write / Bash 委托给客户端（`fs/read_text_file`、`terminal/create`…），而客户端只回一个空 `{}`，agent 拿不到 `content`，工具立刻失败，模型于是回答“我没有这些工具”。所以这里固定发 `clientCapabilities: {}`，让 agent 跑它自己的实现；未声明的客户端请求一律回 `-32601`，而不是空对象——空对象会被当成成功，把下一步弄坏。

适配器是鸭子类型的，但 harness 的注册表**不加可选链**直接调 `adapter.imageRequestPricing()`。少这一个方法，表现不是“没有定价”，而是切换模型时压缩上下文的整个调用炸掉：`this.adapters.get(...)?.adapter.imageRequestPricing is not a function`。`test/apply.mjs` 的第 5 节把这组方法固定住了。

## 压缩上下文怎么办

切换模型时 harness 会先压缩历史：把整段对话重放一遍，末尾追加一条“你是压缩引擎”的指令。ACP agent 看不见这次重放，所以这条路径单独渲染——把 transcript 拼成一条 prompt（工具结果截断，超长先丢最早的轮次）。普通对话仍然只发最后一句人话，因为注入的 system-reminder 会让 agent 去执行任务清单而不是回答问题。

上下文窗口 agent 自己不报，默认按 200000 算，可以在通道参数里改：填大了厂商会拒绝请求，填小了 harness 会过早压缩。

## 数据存在哪

- 通道配置：`$DSH_HOME/cv-code/channels.json`（用户增删的结果）
- 初始种子：插件行配置里的 `channels`，只在没有存储文件时生效
- 密钥：凭据库，按通道声明的环境变量名存

## 自测

```bash
node test/manage.mjs     # 增删改、参数编辑、密钥、清单
node test/apply.mjs      # 装配：空配置、坏配置、路由注册
node test/providers.mjs  # 启停、模型排序/隐藏/自定义、停用不进选择器
node test/api.mjs        # 页面数据面：/state 形状、启停与模型的往返
node test/attachments.mjs # 图片与文件的两种形态（含 resource / resource_link）
node test/permission.mjs # 审批结果映射、只读通道拒写、无可选项不静默放行
node test/tools-bridge.mjs # 工具列表/调用/断开即 abort
node test/mcp-bridge.mjs   # MCP stdio 转发（tools/list、tools/call、取消）
node test/step-order.mjs   # 一步只放内容或卡片：假 agent 跑一轮，逐步检查写进日志的东西
```

真实链路验证（需要装好 agent 并登录）：

```bash
node test/acp-mcp.mjs codebuddy   # agent 通过 MCP 调用了 dsh_echo
node test/acp-file.mjs codebuddy  # 文本附件的内容到达 agent
node test/acp-image.mjs codebuddy # 图片的颜色被认出来
dsh --profile headless --patch <把默认模型指向 bridge-<通道 id>> "说一句话"
```
