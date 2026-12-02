# Claude 席

接入在 `send.mjs`（启动官方 CLI、逐帧核对一轮回复、读型号目录）和 `index.mjs`（房间调用的 `inspect`、`probe`、`authorize`、`catalog`）。

- **看房间时**不启动任何进程，只检查完整型号（如 `claude-sonnet-5-5`）、档位和 `~/.local/bin/claude` 是否存在。别名（如 `sonnet`）不接受。
- **被点名时**运行一次只读的 `claude auth status --json`。必须是 `claude.ai` 登录、Anthropic 直连、有订阅类型、没有 API key 来源。只保留枚举和布尔值，不保留邮箱或组织。
- **发送**：`claude --print --output-format stream-json --include-partial-messages --safe-mode --setting-sources '' --tools '' --strict-mcp-config --model <型号> --effort <档位>`，新会话用 `--session-id`，接续用 `--resume`。正文从标准输入传入，工作目录是 `p1/live/state/seats/claude/`。
- **核对**：启动回执和应答的型号等于手选；API key 来源为 `none`；工具和 MCP 为空；标准速度、Anthropic 直连、单次模型调用；动用了超额时按房间的 credits 设置决定是否采用。接续的会话不存在时，CLI 在发出前就报错，房间记为“没有发出”并让这一席下次开新会话。
- **型号目录**来自 SDK 的 initialize 握手，不产生模型请求。
- **回执里的读数**：API key 来源、渠道、速度、5 小时和 7 天窗口用量、是否动用超额。

**文件权限。** 可读时只给 `Read`、`Glob`、`Grep`，可读写时加 `Edit`、`Write`；加 `--add-dir <工作文件夹>`、`--permission-mode dontAsk`，并通过 `--settings` 给出只限工作文件夹的规则 `Read(//文件夹/**)`、`Edit(//文件夹/**)`。启动回执里的工具清单必须和这一席的权限一致。被拒绝的操作（`permission_denials`）记进动手记录。没有命令行工具。

官方 CLI 不回报实际档位，账本里记为“按请求指定”。超额用量只能在 Claude 账号里开关。

此前“发送前先取证”的调查记录在 git 基线提交 `65b3c39` 里。
