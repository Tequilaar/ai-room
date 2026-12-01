# Neon ACP 入口

房间刷新时 `inspect` 仅读取原版二进制状态和最近一次预检结果。点名 Neon 时 `probe` 在当前 Mac 用户下启动指纹匹配的官方 agy，发送一条 ACP `initialize`。调用使用私有空目录、固定参数、隔离的工作进程及关闭的遥测，日志定向到 `/dev/null`。初始化回执可以确认协议版本及支持的登录方式；它没有选中账号或订阅的可用额度。预检不提交 `authenticate`、`session/new` 或 `session/prompt`。[已有核对记录](../../../neon/README.md) · [官方 ACP](https://antigravity.google/docs/ide/extensions/acp/)

用户已在交互 CLI 核实个人 Google AI Pro、Neon High 和 Credits Off。Google 说明 ACP 复用 CLI 的登录，个人额度用尽后，关闭 Credits 可阻止自动使用额外额度。还需把实际会话的有效选择绑定到这条个人路线。本机全局插件声明了 MCP 配置，空任务目录和编辑器传入的空 MCP 列表仍不能排除原生插件连接，故预检在建立 Agent 会话前停止。房间只检查插件描述文件是否存在，不读其连接参数。[个人额度设置](https://antigravity.google/docs/cli/credits) · [全局插件发现](https://antigravity.google/docs/customization-discovery/) · [插件 MCP](https://antigravity.google/docs/build-plugins/#mcp-servers)

生产工厂声明的原版命令为 `~/.local/bin/agy acp --sandbox --disable-telemetry`。ACP 客户端拒绝文件、终端和权限请求，新会话不配置 MCP。Google 说明代理侧预先允许的动作可以不发权限请求，终端沙箱也只约束终端。上述启动参数单独不足以放行。[Google ACP 文档](https://antigravity.google/docs/ide/extensions/acp/)

`acp.mjs` 以两条 Node 字节流承载 ACP v1，一次连接只允许一轮。它先核对会话返回的选项，按需设置明确选择的型号及档位，再接收属于该会话的文本和匹配请求 ID 的终态。两项选值属于发出提示之前的会话配置。协议结果中的响应型号和响应档位留空。超时、断流、配置变化或意外工具调用均会停止；仅原提示请求返回 `cancelled` 后记录 ACP 对端确认取消，云端计算与账单结果仍未知。[会话选项](https://agentclientprotocol.com/protocol/v1/session-config-options) · [取消语义](https://agentclientprotocol.com/protocol/v1/prompt-turn#cancellation)

从项目根目录执行 `node --test p1/live/providers/neon/acp.test.mjs` 可在内存中验证协议。合成对端只由测试导入。协议联测可直接使用 `createFixturePeer` 并向 `runAcpTurn` 传入 reader、writer 对应的 `readable`、`writable`，不得以合成结果放行生产入口。
