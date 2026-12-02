# AI Room 与同类项目对比

2026-12-02 整理。别人的功能只按各项目 README（少数看了源码目录）记录，没有安装试用；AI Room 一列按本仓库代码和真实验证记录。

符号：✅ 有 · ◐ 部分或做法不同 · — README 里没找到（不等于一定没有）

## 一、最接近的：多家 Agent 同房间协作

星数和最近更新取自 GitHub，2026-12-02。

| | AI Room | [Clowder（猫咖）](https://github.com/zts212653/clowder-ai) | [Agentrove](https://github.com/Mng-dev-ai/agentrove) | [Codync](https://github.com/leepokai/Codync) | [OneBrain Rooms](https://github.com/0xTaoZ/onebrain-rooms) | [Solace](https://github.com/Kryhr/solace-agentic-chats) | [AIGIT](https://github.com/beyondworks/aigit) | [Agent Room](https://github.com/robinAKL/agent-room) |
|---|---|---|---|---|---|---|---|---|
| 规模 | 自用 | 4.1k 星 | 345 星 | 2.6k 星 | 41 星 | 新项目 | 新项目 | 120 星 |
| 形态 | macOS 应用 + 本机网页 + 终端 | 桌面安装包 / 本机网页 | Docker 网页、macOS、iOS | 桌面三平台 + 手机 + 终端 | Mac 应用 | 本机网页 | 本机网页 + Claude 插件 | 托管 MCP + 网页，可自建 |
| 走本机订阅登录，不用 API key | ✅ | ✅ | ◐ 经 ACP 适配器 | ✅ | ✅ | ✅（也可接 API） | ✅ | ◐ 各客户端自己登录 |
| 反重力 / Gemini | ✅ 官方 agy（Neon） | ✅ 有反重力专项 | ✅ 反重力适配器 | ◐ Gemini（ACP） | ◐ Gemini CLI | ◐ Gemini CLI | ✅ 反重力 + Gemini CLI | ✅ 反重力 |
| 点名单席 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ◐ |
| 固定顺序接力，带交接产物 | ✅ | ✅ 结构化交接 | ◐ 主控派子线程 | — | — | ◐ | ◐ | ✅ sequential 模式 |
| 群聊轮流发言，可略过 | ✅ PASS | ◐ 专家组 | ✅ 回复或略过 | ✅ 轮流、最多 3 轮 | ◐ | — | ◐ @all | ✅ 三种轮次模式 |
| 席位互相点名 | ✅ 最多 3 跳，默认关 | ✅ | ✅ 经 MCP | ✅ | — | ◐ | ✅ | ✅ |
| 没点名时自动决定谁接 | ✅ 小模型判断（本轮新增） | ✅ 拆任务、建议分派 | ✅ 主控 Agent | — | — | — | — | ◐ 主持人模式 |
| 分工 / 人设预设 | ✅ 6 组 + 自定义 | ✅ 固定身份 | ✅ personas | ✅ 常驻指令 | — | ◐ | — | ✅ |
| 每席手选型号和档位 | ✅ | ✅ | ✅ | ◐ | — | ✅ | — | — |
| 核对实际生效的型号 | ✅ 发送前读生效值（Claude）+ 应答型号核对 | ◐ 事后核对 | — | — | — | — | — | — |
| 额度读数 | ✅ 三家 | ✅ 额度面板 | — | ✅ 不调用模型读取 | ◐ token 统计 | — | — | — |
| 额度用完后是否用 credits，按席开关 | ✅ | — | — | — | — | — | — | — |
| 每席文件权限 + 工作文件夹 | ✅ 只回文字 / 读 / 写 | ◐ | ✅ 沙箱 + 权限模式 | ✅ 文件夹 + 权限策略 | ✅ | ✅ 权限级别 | ◐ | — |
| 运行中逐项审批 | ✅ 三席（“改动前问我”；基米氖经 agy 钩子） | — | ✅ | ✅ 审批卡片 | ✅ | — | — | — |
| 只放行指定 MCP（其余关掉） | ✅ 只放行 Pacer | — | — | — | — | — | — | — |
| 断线恢复，已发的不重发 | ✅ 账本 + 操作编号 | ◐ | ◐ | ◐ 全局版本号 | — | — | — | — |
| 排队 / 取代 | ✅ | ✅ | ✅ | — | — | — | — | — |
| 回复中途转向（steer） | ✅ Codex、Claude；◐ 基米氖在下一次调用模型前或回复结束前送到，同一轮接着写 | ✅ | — | — | — | — | — | — |
| 会话接续，只补未读 | ✅ | ✅ 可接入已有会话 | ✅ | ✅ | ✅ 每席读游标 | — | — | ✅ 项目记忆 |
| 跨会话的团队记忆 | ✅ 房间记忆（回复里写“记住：”也算） | ✅ 证据库、决策日志 | ◐ 自定义指令 | ✅ 每个 bot 的记忆 | ✅ git 管理的 Markdown | — | — | ✅ |
| git worktree 隔离 / 撤销 | ✅ 每任务一个 worktree（可选）；每轮快照，逐个文件撤销 | ✅ | ✅ worktree | ✅ 线程用 worktree | ✅ 每次运行可撤销 | — | — | — |
| 多房间 | ✅ 后台同时运行 | ✅ | ✅ | ✅ | ✅ | ◐ 按项目 | ✅ | ✅ |
| 手机 / 远程访问 | ◐ 手机经 Tailscale 打开房间页面（配对，只能看说批）；没有推送 | ✅ 飞书、Telegram | ✅ iOS | ✅ 手机 + 加密中继 | — | — | ✅ SSH 其他电脑 | ✅ 跨机器 |
| 定时任务 / 事件唤醒 | ✅ 定时；拉取请求状态（本机 gh 轮询）；本机 webhook | ✅ 定时 + GitHub 事件 | — | — | ✅ 定时 | — | — | ✅ webhook 唤醒 |
| 投票 / 专家组 | ✅ 评审：各自回答、匿名互评、主席汇总；商议：轮流发言到一致，定稿后批准再执行 | ✅ 专家组 + /vote | — | — | — | — | — | ◐ 决策汇总 |
| 导出纪要 | ✅ Markdown | ✅ 长图 / Markdown | — | — | — | — | — | ✅ 纪要、ADR、PR 描述 |
| 证据验收任务板 | ✅ 看板；改了文件的任务由另一席凭证据验收，严格模式下没通过不能合并 | ◐ 建议卡片 | — | — | — | — | — | ✅ 换一家 Agent 才能验收 |
| 工具活动展示 | ✅ 动手记录 | ✅ | ✅ | ✅ | ◐ | ✅ | — | ◐ |
| 内置编辑器 / 终端 / diff | ✅ 终端、逐文件 diff、文本文件编辑（不是完整的代码编辑器） | ◐ | ✅ | ◐ 远程屏幕 | ◐ | — | — | — |

## 二、相关但定位不同

| 项目 | 做什么 | 可借鉴 |
|---|---|---|
| [Claude Squad](https://github.com/smtg-ai/claude-squad)（8.9k 星，AGPL） | 终端里并行开多个 Agent，tmux + git worktree 各占一份代码 | 写文件的席位各用一个 worktree |
| [Conductor](https://conductor.build) | macOS 上并行跑 Claude Code、Codex，worktree 隔离；商业产品 | 同上，加 diff 审阅 |
| Vibe Kanban | 给 Agent 用的看板；据报道 2026-04 公司关闭，转社区维护 | 把排队请求做成看板 |
| [PAL MCP（原 Zen MCP）](https://github.com/BeehiveInnovations/pal-mcp-server)（11.9k 星） | 在一个 CLI 里调用其他 CLI（clink）、多模型 consensus 辩论 | consensus 的“先各自想、再辩论”流程 |
| [llm-council](https://github.com/karpathy/llm-council)（27k 星） | 多模型各答一遍，匿名互评排名，再由主席模型汇总；走 OpenRouter API | 匿名互评 + 主席汇总，可做成一种讨论轮 |
| [AgentPipe](https://github.com/kevinelliott/agentpipe) | 终端里让几个 CLI 在一个房间对话：轮流、按需、自由三种模式；带监控指标 | 轮次模式选择 |

## 三、我们有、别人少见的

- **发送前核对**：Claude 席在发出前读 CLI 实际生效的型号、档位、沙箱和额度；三席都核对应答型号，不符就不采用（自动分派也一样）。
- **按席的 credits 开关**：订阅额度用完后是否继续用 credits，每席单独决定，默认关。
- **不重发**：每次派发先写账本和操作编号，断线后只核对、不重发。
- **只放行一个 MCP**：Codex 逐个关掉已配置的 MCP 并在发送前核实；基米氖用私有 HOME，只链接 Pacer 插件。
- **反重力走官方 agy**：不拿 Gemini CLI 冒充 Neon。

## 四、缺什么，按值得做的程度排

2026-12-02 已补上第 1–7 项（见各项后的“已做”）；第 8 项除手机访问外也做了；之后又做了看板、另一席验收、事件触发、文件编辑、按席的联网开关（见 [DESKTOP-PARITY.md](./DESKTOP-PARITY.md) 末尾）。还没有的：手机访问（决定不做）、席位操作浏览器、GitHub 直接推送的 webhook（现在是本机轮询）。

1. **运行中审批卡片**（Agentrove、Codync、OneBrain 都有）。已做：Claude、Codex 的“改动前问我”一档。现在只能预先定“只回文字 / 读 / 写”。Claude 有权限提示工具，Codex app-server 会发审批请求，可以把这两家先接成卡片；agy 要另查。
2. **写文件时的隔离和撤销**（worktree 或每次运行打 git 快照）。已做：每轮快照和撤销。现在可写的席位直接改工作文件夹。
3. **房间级团队记忆**（已做）：把决定、规则、交接写进房间文件夹里的 Markdown（OneBrain、Clowder 的做法），新会话只读索引和需要的文件。
4. **导出纪要**（已做）：把一段对话导出成 Markdown 纪要（Agent Room、Clowder）。
5. **回复中途转向**（已做，Codex 用 turn/steer，Claude 停下后接着回应）：Clowder 有。要先确认三家官方接口能否在一轮中途追加消息。
6. **额度用完自动转交别席**（Clowder；已做，房间开关）：现在额度用完只会停下。
7. **评审轮**（已做）：llm-council 的匿名互评 + 主席汇总、Clowder 的投票，可以作为讨论轮的一种。
8. **定时任务、手机访问、内置编辑器**：2026-12-02 按和三个桌面端对齐的清单做了定时任务、终端、文件树和预览、worktree、计划模式等（见 [DESKTOP-PARITY.md](./DESKTOP-PARITY.md)）；手机访问按 Yan 的决定不做。

## 来源

- 各项目 GitHub README（链接见表头），用 `gh api repos/<名>/readme` 读取，2026-12-02。
- Clowder 的反重力、额度面板、排队转向、定时、导出等功能另据其源码目录 `docs/features/` 下的文件名。
- Vibe Kanban 的现状来自 [Nimbalyst 的对比文章](https://nimbalyst.com/blog/best-agent-management-tools-2026/) 等第三方文章，未核实。
