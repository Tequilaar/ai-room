# AI Room 本机房间

Yan、基米氖、Claude 和 Codex 共用同一份任务与交接记录。正式入口可记录普通发言、保存各席的手选型号和档位、单独召请一个席位或开始三席接力。**三席都已接通**：2026-12-01 经正式房间入口各发出一条真实消息并收到真实回复（账本 #11–#15 为 Claude，#17–#21 为 Codex，#22–#26 为基米氖）。真实的三席接力也已跑通一次（账本 #29–#41：三次派发、三份产物、三份回执、两次交接，Codex 验收通过）；接力时每席会被告知自己的分工（`providers/prompt.mjs`）。用真实供应商的断线恢复还没有验证。

**各席会接续上一轮会话，并能看到房间里的其它发言。** 同一席在型号和档位不变时，下次点名接续它上一次成功回复所在的原生会话（Claude 用 `--resume`，Codex 用 `thread/resume`，基米氖用 `--conversation`），并只补发它上次发言之后房间里的发言、点名和其它席的回复；第一次点名、换了型号或档位、点了“开新会话”（终端 `新会话 <席位>`），或者这一席上一轮已发出但没拿到可用回复时，改开新会话并附上最近的房间记录（最多 40 条、约 2.4 万字，更早的省略）。三席都经正式房间验证过：能答出自己上一轮写的内容，也能答出房间里别人说的话（账本 #42–#75）。派发记录里的 `resumed` 和 `contextLines` 记下每次是否接续、带了几条未读。

**订阅额度用完后是否使用 credits** 按席位单独设置，默认关闭，记在账本里。界面在“席位设置”里勾选，终端用 `额度 <neon|claude|codex> <开|关>`。基米氖：作为本次会话的 `useG1Credits` 设置传给官方 CLI。Codex：关闭时额度窗口用到 95% 就在发送前停下，且本轮前后 credits 余额变化的回复不采用；开启后两项都放行并记入回执。Claude：超额用量要在 Claude 账号里开启，CLI 不能按次开关；这里的设置只决定动用了超额的回复是否采用，关闭时也无法阻止已发生的扣费。

## 打开房间

在项目目录中双击 `p1/live/Open AI Room.command`，它会在默认浏览器打开仅限本机的地址。保留启动窗口以运行房间服务。从同一标签页刷新只读取状态。若关闭服务，重新双击入口会重新打开原账本；一次仅允许一个进程持有写锁。本次使用已有的 Node.js 24.20.0 和内置 SQLite。

也可以在项目根目录运行 `node p1/live/terminal.mjs` 使用同一个房间。输入 `发言 文本` 记录原文，`选择 claude claude-sonnet-5-5 high` 保存手选项，`@claude 文本` 显式召请该席，`任务 文本` 发起基米氖整理、Claude 执行、Codex 验收的任务。在浏览器中使用输入框旁的收件人控件进行相同操作。没有有效选择或供应商证据不足时，当前任务显示停止原因。单房一次只允许一个活跃任务；要另起独立任务，可先中止当前任务。

## 实现与验收

| 交付项 | 本机结果 | 还缺的验证 |
|---|---|---|
| Claude | **真实往返已通过。** 点名时先只读确认官方 CLI 是订阅登录，再用清空环境变量、无工具、无 MCP 的 `claude -p` 发送；回复里的应答型号、API key 来源、限额窗口、是否动用超额、速度逐项核对，任一不符就不采用回复。详见 [Claude 席说明](./providers/claude/README.md) | 档位（如 High）官方 CLI 不回报，只能记为“按请求指定”。每次点名是一个新会话，还没有接续上一轮会话；各席也还看不到房间里的其它发言 |
| 基米氖 | **真实往返已通过。** 接入在 `providers/neon/seat.mjs`，走官方 `agy` 的流式 JSON 模式（不是 ACP，ACP 可能需要另行登录）：清空环境变量、`--sandbox`、按会话传入 `useG1Credits`。agy 在读到任何消息之前先回报会话编号和型号，型号与手选一致才发送；出现工具调用、被拒操作、出错或属于其它会话的回执，回复都不采用 | agy 的输出里没有计费或额度读数，是否动用 credits 只能靠传入的设置保证。agy 的工具不能关闭（启动时报告 60 个），只能在出现工具调用时弃用回复。全局插件 `codex-pacer` 通过工作目录的排除清单略过，这一点没有单独验证 |
| Codex | **真实往返已通过。** 接入在 `providers/codex/seat.mjs`：点名时启动 ChatGPT 桌面应用内置的官方 `codex app-server`（强制 ChatGPT 登录、清空环境变量、只读沙箱、关闭 shell、插件、应用、MCP、记忆和快速模式），先读账号类型、订阅计划、额度窗口和型号目录，再建会话；会话回报的型号和档位必须与手选一致才发送。被改派型号、出现工具调用或审批请求、本轮前后 credits 余额变化，任一成立就不采用回复 | 账号里有 credits。官方协议没有“本轮禁用 credits”的开关，所以改为：额度窗口用到 95% 就在发送前停下（账号没有 credits 时为 100%）。Codex 不能像 Claude 那样把工具彻底关掉，只能关功能开关并在出现工具调用时弃用回复。每次点名是新会话，会出现在 Codex 的会话记录里 |
| 共同房间 | 各席独立保存型号和档位，普通发言静默。终端入口已通过回归。2026-12-01，Yan 在普通 Mac 用户会话运行浏览器验收，正式入口的发送前阻断、模拟接力、重开恢复、暂停、单席召请五项均通过 | 浏览器验收已完成。真实供应商联调见下一行 |
| 三席接力与断线 | 本地协议对端跑通一条任务，取得三份合成回执和两次交接。逐席模拟失联及房间进程强制终止，重开后无重发。已完成阶段和下一项未派发阶段可区分 | 尚无真实供应商三席联调或云端取消回执 |

房间使用新账本 `p1/live/state/room.sqlite`。P0 浏览器历史和此前 P1 的验收数据保留在原入口；这个入口不会导入旧浏览器历史。`dispatch` 表示发送意图已经落盘；回执缺失时进入 `interrupted_needs_review`，重开不重发。只有确认尚未派发的阶段才允许手动继续。浏览器掉线与供应商断线不同：服务仍运行时既有操作可以结束；暂停仅表示本机停止继续派发，远端是否取消需独立回执。

## 可复核证据

- 本轮 Node 测试逐组结果、实际测试入口、环境限制及原验收文件哈希复核见 [acceptance.json](./acceptance.json)。
- [relay-evidence.json](./relay-evidence.json) 保存两份完整合成账本，包括同一任务成功接力，及 Claude 缺少终态后重开。可按 `task_id`、`event_id`、`native_session_map` 和 `handoff_refs` 追溯原始任务、产物与回执。
- 在项目根目录执行 `node --test p1/live/*.test.mjs p1/live/providers/*.test.mjs p1/live/providers/*/*.test.mjs p1/live/wire-test/*.test.mjs` 可重跑新增测试。在允许本机监听且已有 Chrome/Chromium 的普通 Mac 会话运行 `node p1/live/web/browser-check.mjs` 可从真实浏览器入口验收；使用临时账本和浏览器配置，无真实模型生成。
- 三家的证据分别见 [Claude 回执与渠道](./providers/claude/README.md)、[基米氖 ACP](./providers/neon/README.md) 和 [Codex 原有本机检查](../providers/README.md)。账户认证失效后的官方行为、ACP 权限与账户 credits 的使用规则分别见 [Anthropic](https://code.claude.com/docs/en/authentication#after-the-login-expires)、[Google](https://antigravity.google/docs/cli/acp)、[OpenAI](https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans)。
