# Claude 席

接入在 `send.mjs`（启动官方 CLI、逐帧核对一轮回复、读型号目录）和 `index.mjs`（房间调用的 `inspect`、`probe`、`authorize`、`catalog`）。

- **看房间时**不启动任何进程，只检查完整型号（如 `claude-sonnet-5-5`）、档位和 `~/.local/bin/claude` 是否存在。别名（如 `sonnet`）不接受。
- **被点名时**运行一次只读的 `claude auth status --json`。必须是 `claude.ai` 登录、Anthropic 直连、有订阅类型、没有 API key 来源。只保留枚举和布尔值，不保留邮箱或组织。
- **发送前**：`claude --print --verbose --input-format stream-json --output-format stream-json --include-partial-messages --safe-mode --setting-sources '' --tools '' --strict-mcp-config --model <型号> --effort <档位>`，新会话用 `--session-id`，接续用 `--resume`，工作目录是 `p1/live/state/seats/claude/`。进程起来后先不发消息，用控制请求 `initialize`、`get_settings`（生效的型号和档位、沙箱）、`get_usage`（5 小时和 7 天窗口、是否开了超额）核对；生效值和手选不一致、要用命令却没开沙箱、窗口用满且不允许超额时就关掉进程，不发。
- **发送**：核对通过后在同一个进程里写入这一条用户消息，收到结果就结束输入。取消时发 `interrupt` 控制请求，等 CLI 确认后记一条“已停止”提示。
- **核对**：启动回执和应答的型号等于手选；API key 来源为 `none`；工具和 MCP 为空；标准速度、Anthropic 直连、单次模型调用（用量按型号记的 `modelUsage` 是整个会话的累计：接续会话时 CLI 把之前的累计从会话文件里恢复出来，恢复的那几项不带 `provider`。所以只核对带 `provider` 的项，也就是这一轮真正调用过的型号；手选型号必须在其中）；动用了超额时按房间的 credits 设置决定是否采用。接续的会话不存在时，CLI 在发出前就报错，房间记为“没有发出”并让这一席下次开新会话。
- **型号目录**来自 SDK 的 initialize 握手，不产生模型请求。
- **回执里的读数**：API key 来源、渠道、速度、5 小时和 7 天窗口用量、是否动用超额。

**文件权限。** 可读时只给 `Read`、`Glob`、`Grep`，可读写时加 `Edit`、`Write`、`Bash`；加 `--add-dir <工作文件夹>`、`--permission-mode dontAsk`，并通过 `--settings` 给出只限工作文件夹的规则 `Read(//文件夹/**)`、`Edit(//文件夹/**)`，可读写时再打开 CLI 自带的命令沙箱（`sandbox.enabled`、`autoAllowBashIfSandboxed`、`allowUnsandboxedCommands: false`）。启动回执里的工具清单必须和这一席的权限一致。被拒绝的操作（`permission_denials`）记进动手记录。用 CLI 直接验证过：读工作文件夹外被拒，沙箱里写外部报 operation not permitted，联网被拦。

**先问我的一档**（`ask`）：同样的工具，但 `--permission-mode default` 加 `--permission-prompt-tool stdio`。CLI 规则没放行的步骤会发 `can_use_tool` 控制请求，房间转成批准卡片，等 Yan 允许或拒绝；路径在工作文件夹以外的直接拒绝；等待期间不算回复超时。不加 `--permission-prompt-tool stdio` 时 CLI 会自己拒绝（真实记录 #257）。

**Pacer**：有文件权限、且这台 Mac 上有 Pacer 的文件时，以 `pacer` 的名字加载 `~/.claude/pacer/plugin/pacer/progress_mcp.py`，`--settings` 里只带 Pacer 的 `PreToolUse` 钩子（匹配 `mcp__pacer__report_progress`），`--allowedTools` 放行这一个工具，并在说明里请它做多步任务时报告进度。`--safe-mode` 会关掉所有 MCP 和钩子（离线验证过），所以这时不加它；`--setting-sources ''` 仍然挡住用户和项目设置。只回文字时照旧 `--safe-mode`。

**中途补充**：发 `interrupt`，收到这一轮的终态后在同一个进程、同一个会话里写入补充的话，读下一次终态作为回复。

档位在发送前从生效设置读到，账本里记为“会话”来源；回复本身不带档位。超额用量只能在 Claude 账号里开关。

此前“发送前先取证”的调查记录在 git 基线提交 `65b3c39` 里。

**联网**（这一席的开关打开时）。工具多出 CLI 自带的 `WebSearch` 和 `WebFetch`，并写进允许规则；只回文字的一档也可以开，这时 `--tools` 只有这两个。命令沙箱不变，命令仍然不联网。`WebFetch` 读网页时 CLI 会用它自己的小模型做摘要，所以这一档允许用量记录里出现手选之外的型号，记在回执的 `helperModels` 里；回复本身的每一帧仍然要来自手选的型号，否则不采用。真实验证 #450–#455。

**桌面端记忆**（这一席的开关打开时）：`memory.mjs` 按 Claude Code 自己的规则找到房间所附每个文件夹的记忆文件夹（路径里非字母数字都换成 `-`；在 git 仓库里时按仓库最上层文件夹；超过 200 个字符时按前 200 个字符找唯一的那个），只读地读出 `MEMORY.md` 和同一文件夹里的其他 `.md`（不跟随链接，单个文件超过 200 KB 不读，总共最多 4 万字），加上 `~/.claude/CLAUDE.md`（有的话），附在 `--append-system-prompt` 后面。每轮都按当时的文件读，所以总是最新的；系统提示不变时走缓存。回执记 `desktopMemory`、`memoryChars`、`memorySources`。Claude Code 自己的自动记忆一直关着（环境里只多一个 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`），这一席不会读写它自己工作目录下的记忆。

**预测下一句**（房间选了由 Claude 预测时）。启动加 `--prompt-suggestions=true`，CLI 在这一轮的终态之后单独发一帧 `prompt_suggestion`。回复照常在终态时交回房间，进程多留最多 20 秒等这一帧，收到就交给房间并结束进程。真实验证 #492–#498。

**token 和进度。** 回执带这一轮的 token 数，取自终态帧的 `usage`：输入是 `input_tokens` 加写入缓存的部分，缓存读取单列。Pacer 的 `report_progress` 调用里的百分比同时交给房间，写进活动文件。
