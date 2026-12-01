# Claude 席：现在怎么发送

2026-12-01 起，Claude 席按“直接调用官方 CLI、只回文字、发送后核对型号”工作，已经过正式房间入口的一次真实往返验证。

- **看房间时**（`inspect`）不启动任何进程，只检查已选完整型号（如 `claude-sonnet-5-5`）、档位（`low`、`medium`、`high`、`xhigh`、`max`），以及 `~/.local/bin/claude` 是否存在。别名（如 `sonnet`）会被拒绝，因为它会解析成另一个型号。
- **被点名时**（`probe`）运行一次 `claude auth status --json`，只读，不产生模型请求。必须是 `claude.ai` 登录、Anthropic 直连、有订阅类型、没有 API key 来源，否则在发送前停下。只保留枚举和布尔值，不保留邮箱或组织。
- **发送**（`authorize` 给出的一次性许可）运行 `claude --print --output-format stream-json --safe-mode --setting-sources '' --tools '' --strict-mcp-config --model <型号> --effort <档位> --session-id <新会话>`，正文从标准输入传入。子进程环境只有 `HOME`、`USER`、`LOGNAME`、`PATH`、`LANG`、`DISABLE_AUTOUPDATER`，不继承任何 `ANTHROPIC_*` 或 `CLAUDE_CODE_*` 变量。工作目录是 `p1/live/state/seats/claude/`。
- **核对回复**（`send.mjs` 的 `createTurnReader`）：启动回执和应答里的型号必须等于手选型号；API key 来源必须为 `none`；工具和 MCP 必须为空；不得动用超额用量；必须是标准速度、Anthropic 直连、单次模型调用。任一不符，回复不采用，房间把该操作记为“结果待核对”，不重发。
- **回执里保存的渠道读数**：API key 来源、渠道、速度、限额窗口及状态、是否动用超额。

没有做到的：官方 CLI 不回报实际档位，账本里档位的来源记为 `request`（按请求指定）。每次点名开一个新会话。`AIROOM_OFFLINE=1` 会关闭真实发送，测试和浏览器验收都设了它。

运行 `node --test p1/live/providers/claude/*.test.mjs` 可重跑测试；测试用假的 CLI 替身，不会真发消息。

`native-probe.mjs` 是此前“发送前先握手取证”的做法，现已不再被房间引用。下面的内容是那一阶段的调查记录，保留作参考，不代表当前行为。

---

## 早期调查记录（Claude Code 2.1.317）

打开或刷新房间时，`inspect` 仅读取两份固定指纹的历史回执。显式召请个人 Max 的 Sonnet 5.5 / High 时，`probe` 可以在当前 Mac 账号下启动固定原版 2.1.317，在私有空工作目录中向原生 stream-json 入口发送一次 `initialize` 控制帧。它从匹配的回执仅保留套餐、渠道、速度、手选型号和档位是否出现在目录等非身份字段，然后结束进程。目录支持某档位不能证实其已生效。缺少套餐内扣费和有效档位凭据时，此入口发出的模型提示数为零。子进程用独立空 `ANTHROPIC_CONFIG_DIR` 隔离 ant CLI profile，同时保留原用户的 Claude Code 配置目录供官方登录发现。[官方 SDK 初始化返回值](https://code.claude.com/docs/en/agent-sdk/typescript#sdkcontrolinitializeresponse) · [Anthropic profile 目录](https://platform.claude.com/docs/en/manage-claude/wif-reference#configuration-directory)

| 证据来源 | 2.1.317 下可以记录 | 仍无法确定 |
|---|---|---|
| 已退出的交互进程 | Max 标签、完整型号 `claude-sonnet-5-5`、有效档位 `high`、MCP 面板未报告服务器 | 新进程的状态；此次 `/fast` 没有保留下来的明确读数 |
| `/status` | 明确标为当前的 Max 登录方式；另一个凭据可能标为未在使用 | 仅有 Max 或 firstParty 字样时，生效渠道仍未知。此面板无法预先签发下一条请求的扣费回执 |
| `/fast` | 完整面板中明确的 on、off 或 cooldown。cooldown 之后可恢复 fast | 产品说明中 Sonnet 不支持 fast。会话是否显式报告 off 须单独读取 |
| `/usage` | 当前套餐窗口及其使用率。Credits 行显示 0% 时也可以是已开启；个人无消费上限时可显示 Unlimited | 缺行、缓存、错误和不完整输出不能给出显式 Off。套餐进度未满无法保证特定模型请求会受理。Session 美元数是本地估价 |
| 官方 SDK 协议 | 同进程 init 的 `tools`、`mcp_servers`、`fast_mode_state`；满足条件的 `/usage` 回执可有 `extra_usage.is_enabled` | 普通 TUI 无相同 JSON 合同。即便 SDK 报告 `apiKeySource=none`，仍须区分 Claude 登录、其他 bearer 认证和云渠道。缺字段保持未知 |

### 下次允许启动时

上次没有打开 `/usage`。若需要核实套餐窗口，可将以下读数合并在一次专门批准的空白前台会话内。启动仍需通过既有的固定原版、私有空目录、无工具、严格空 MCP、受管策略、无候补和无异步唤醒检查。启动器应只保留枚举和布尔值，原始终端画面不写入项目。

1. 在空输入框确认内置 `/status`，读取正在使用的个人订阅认证方式，忽略标为未启用的凭据。型号与档位只对这个新进程绑定，不继承已退出进程的读数。
2. 打开内置 `/fast` 并查看当前状态，以 Esc 返回。空格或确认键可能开启 fast 并改变模型。面板只显示不支持、选项说明或冷却时维持阻断。
3. 打开一次内置 `/usage`。保留服务器用量窗口是否可读及 Credits 行状态。缓存、报错、限额耗尽、无法完整读取或付费路径出现时停止。不按重试键 `r`，不按 `f`，后者会改档或生成模型提示。不打开 `/usage-credits` 管理页。
4. 只读检查结束即退出。同一面板缺少显式字段时结束此路径。若验收需要对下一条请求作准确扣费担保，该担保在零发送的 TUI 中不可取得。任何真实发送须独立批准，不能用历史回执、表单字段或模拟包授权。

**认证失效的边界。** 官方说明，个人订阅 OAuth 到期且无法刷新时，没有其他已存凭据则请求失败；有另一份可用凭据时，请求可能转给它所对应的组织计费。官方变更记录也提到已保存的 Console key 或 `ant auth login` profile 这种情况。本机检查没有读取或判定 Yan 是否保存其他凭据。干净的启动环境只能排除环境变量提供的来源，`/usage` 用量报告只能反映查询当时的账户情况。当前没有对后续每次请求都强制“仅个人订阅，否则拒绝”的已验证运行时保证。出现过期、续登、其他活跃 profile、Console 或外部账单提示时，立即结束该分支。[OAuth 到期行为](https://code.claude.com/docs/en/authentication#after-the-login-expires) · [官方变更记录](https://code.claude.com/docs/en/changelog#2-1-323)

### 数据处理与验证

**可行的订阅接入路径。** Anthropic 明确说明，以个人计划登录的原版 `claude -p` 可以使用订阅额度。对于现有 2.1.317，可以设计仅有个人 Max 登录的独立运行环境，同时排除 Console profile、API key、凭据助手与其他云渠道。单换任务目录或清空子进程环境无法证明这个条件。官方说明，在登录过期且无法刷新、没有其他凭据时请求会失败。新环境可能需要用户亲自在原版 CLI 登录一次；本次没有创建环境或登录。[个人订阅计量](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) · [登录过期与渠道优先级](https://code.claude.com/docs/en/authentication#after-the-login-expires)

另一条候选是 **2.1.329 及以上**的机器级受管设置 `enforceAnthropicSignIn`。现有 2.1.317 不支持，写进项目设置也不会生效。采用前须在专用测试环境确认其覆盖实际发送入口，并分别核对个人 Max、Credits Off、标准速度和有效型号档位。这项设置可能影响同机的 Claude Desktop 会话。当前房间没有启用它，也没有签发真实调用许可。[官方设置说明](https://code.claude.com/docs/en/settings-reference#enforceanthropicsignin)

#### 备选方案：专用 Mac 标准用户（已取消）

Yan 已取消这次创建用户的操作。当前没有待办的专用账号登录步骤。以下是备选入口的使用说明，仅供将来重新选择时参考。

在 macOS「系统设置 → 用户与群组 → 添加用户」中，类型选择「标准」，全名填写 `AI Room`，账户名称填写 `airoom`。密码由机器所有者在系统界面设置。通过 macOS 切换用户进入新账号的桌面，使用新用户自己的主目录和钥匙串。

在新账号的终端执行登录入口：

```sh
"~/Projects/AI Room/p1/live/providers/claude/Max-login.command"
```

登录仅用于现有个人 Claude Max。若页面要求选择 Console、创建 API Key、充值或开通新套餐，退出即可。在主账号运行此入口时，它会在启动 Claude 之前退出。登录完成后，真实发送仍需要在发送进程内核对订阅渠道、标准速度、Sonnet 5.5 与 High。这里的账号创建与登录步骤本身没有真实模型回执。[Apple 添加用户](https://support.apple.com/guide/mac-help/mchl3e281fc9/mac) · [Anthropic CLI 登录](https://code.claude.com/docs/en/cli-reference)

`signals.mjs` 接受完整的、已确认来源的单个面板或解码后的 SDK 消息。面板的 `complete` 表示可信采集端已经完成屏幕重绘并读全所有相关行，不能由浏览器作为放行声明。原始 PTY 字节流可能含旧画面、滚动区、ANSI 重绘和账户标识，不能直接交给这些函数。

`createResultReader({sessionId,inputUuid,model})` 对独立单发母会话的原生 stream-json 帧做关联校验。逐条调用 `push(frame)`，在传输完成或断线处调用 `finish()`。只有同一输入、主会话、型号、文本和一次成功终态均匹配才返回正文。重放不增加执行；未知、重试、拒绝、工具、换模及异常退出没有可交付正文。不依赖跨模型用量汇总来归属子任务。回执判读不能证明账单、服务端内部执行或未报告的有效档位。生产 `inspect` 不接受这些包作为输入。

### 官方输出传输候选

`stream-output.mjs` 提供 `inspectUsageOutput(output, { sessionId, inputUuid, model, signal, timeoutMs })`。供已拥有合法会话的宿主读取官方 `stream-json` 输出。这需要独占的一路 stdout **副本**，以及由宿主事先绑定的 session、完整型号和已确认内置 `/usage` 的输入 UUID。普通交互终端没有该输出，已退出的 TUI 也无法切换成这种协议。输入命令的安全识别和授权属于宿主，没有这些条件时无需创建会话。

消费端使用按行分帧的 UTF-8 字节流，无 stdin 能力。它核对 `system:init` 的版本、型号、速度、工具与 MCP，再关联该输入的 `SDKAssistantMessage.usage_report` 和原生 `result`。结构化报告要求符合条件的 claude.ai 凭据、已知套餐类型或 `user:profile` scope，以及非 usage-based 账户。报告可缺少 `extra_usage`；`is_enabled:false` 仅证明当时相应 Credits 无法支付。官方协议没有给该投影提供用量新鲜度和下次扣费锁定字段，所以即使返回 `state:"observed"`，`dispatchAllowed` 始终为 false。超时、取消和中断仅结束本地观察，宿主仍拥有其进程。收到控制审批、重试、变更会话、缺报文字段或无关输入时立即停止。

本地运行 `node --test p1/live/providers/claude/*.test.mjs`。测试读取项目内脱敏回执，用 Node 双工字节流注入公开协议形状的合成帧，核对整段读取期间返回给 peer 的字节数为零。未启动 Claude，未验证真实订阅端点。

[认证方式](https://code.claude.com/docs/en/authentication) · [速度与模型支持](https://code.claude.com/docs/en/fast-mode) · [用量、缓存与 Credits](https://code.claude.com/docs/en/costs#check-your-usage-credits-spend) · [订阅与 API credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) · [SDK 状态和回执合同](https://code.claude.com/docs/en/agent-sdk/typescript)
