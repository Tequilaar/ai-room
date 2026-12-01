# AI Room P1 第一阶段 · Neon 可行性

2026-12-01。已在本机验证独立 CLI 1.5.21 的版本命令与 ACP 帮助入口。真实 ACP 握手和模型请求均为 0。本阶段的协议验证在内存中完成。P0 浏览器入口仍是原来的 `dist/index.html`。

## 在浏览器里选择模型

用 Chrome 打开 [P1 模型选择预览](../model-selection/preview/index.html)。页面和模型目录都在本地，目录只供模拟。发送区显示本条消息的接收席位、具体型号和思考档位。首次为该席位选一次，以后直接发送即可；改选仅影响之后的消息。交互 CLI 中看到的 Neon (High) 不会自动成为 AI Room 的首次选择。

同一浏览器配置、同一文件路径下，一个本地房间分别保存 Neon、Claude、Codex 上次明确选择的组合。刷新后恢复三份选择和原有消息。自动接力按接收席自己的选择校验；缺少选择、所选组合已下架、额度已耗尽或安全条件未确认时，在该席位停下，保留选择并显示原因。选好模型或把模拟场景恢复为正常，都不会自动补发。每条已送达的模拟消息保留当时使用的型号和档位。

可在“模拟场景”中单独改变当前席位的条件来验证停发。该控件仅用于本地演练，真实连接始终关闭。未来实机派发仍须在发送前独立核对账号和计费路径、实际模型与档位、整轮禁回退及其余安全条件，用户选中某个型号本身不会放行。

## 本机观察

| 项目 | 结果 |
| --- | --- |
| 桌面应用 | `/Applications/Antigravity.app` 的版本字段为 2.36.0。资源目录中可见桌面助手和语言服务器。 |
| 独立 CLI | 当前 shell 已解析到 `~/.local/bin/agy`，目标是可执行的 macOS arm64 文件。 |
| 来源与版本 | 使用绝对路径运行版本和 ACP 帮助命令，均返回 0；版本 1.5.21，ACP 默认使用 stdio。已离线验证 Google LLC 的 Developer ID 代码签名（团队 ID `EQHXZ8M8AV`），14,108 个代码页的摘要全部匹配，签名证书链可追溯至 Apple Root CA。该可执行文件 SHA-256 为 `fcfb9a1f8858539d5614be91dd7466becaeeb7df48ef046c6bfa13594478c905`。此次未核验在线吊销、公证或 Gatekeeper 结论。 |
| 当前交互 CLI 的订阅、型号与档位 | Yan 依据本机 CLI 1.5.21 的截图确认界面显示个人 Google AI Pro、Gemini 4 Neon (High)。此前只读运行 `agy models` 时遇到目录权限错误，没有取得 ACP 会话的型号 ID 或档位 ID。 |
| 当前交互 CLI 的超额设置 | Yan 确认界面显示 `Use AI Credits = off (current)`。记录仅含转述的非敏感值。该开关控制个人额度用尽后是否使用 AI credits。真实 ACP 会话的身份、计费路径及有效策略尚未实测。 |
| P0 成品 | 预检与验收记录的 SHA-256 一致，`e46428b7fe91d1c5d2537a100c59bcd83a47bfeb80d4c3cf1e35b45b2fb8ed39`。 |

## 可以验证到哪一层

**入口与登录。** Google 提供 `agy acp`，使用标准输入输出上的 JSON-RPC。官方说明 ACP 可以使用已有的 CLI 登录。协议握手的服务器自报信息只用于兼容性检查。验证官方未修改的运行时，需要检查实际启动的 CLI 本体及其可信分发来源。[Google ACP 文档](https://antigravity.google/docs/ide/extensions/acp/) · [官方入门](https://antigravity.google/docs/getting-started?tab=cli)

**模型和档位。** 本次核对独立 Gemini 4 Neon (High)。Google 的 ACP 服务公开两个会话选项，分别是型号和思考档位。会话返回的选中值可供客户端在发 prompt 前比对。保存的型号失效时，普通 CLI 可能警告并选用默认型号。无头模式显式指定未知型号则会在启动时失败。两者都没有定义 ACP 处理已识别型号在执行中遇到限流或错误时的路由行为。[Google ACP 文档](https://antigravity.google/docs/ide/extensions/acp/) · [保存的模型](https://antigravity.google/docs/settings) · [无头模式](https://antigravity.google/docs/cli/headless)

| 时点 | 官方提供的能力 | 对 AI Room 的含义 |
| --- | --- | --- |
| 发送 ACP prompt 前 | `session/set_config_option` 返回会话当前配置。`session/prompt` 的标准参数是 `sessionId`、`prompt` 和可选扩展元数据 `_meta`。 | 没有把“本轮只准此型号和档位，否则报错”写入请求的标准字段。Google 公布的 ACP 选项和参数里也未找到具备此保证的扩展。[ACP v1 请求结构](https://agentclientprotocol.com/protocol/v1/schema#promptrequest) · [Google ACP 参数](https://antigravity.google/docs/ide/extensions/acp/#flags) |
| CLI 准备调用模型时 | Google 的 `PreInvocation` 钩子可检查 `modelName`，返回 `terminationBehavior: "terminate"` 可在本机调用前阻止执行。 | 对 CLI 看得见的不匹配调用可提前拦截。官方没有保证云端替代路由或内部重试也逐次经过该钩子。插件命令钩子自身非零退出时，错误会被记录并忽略。本次没有配置或运行钩子。[Google Hooks](https://antigravity.google/docs/hooks/#preinvocation) · [插件钩子错误处理](https://antigravity.google/docs/build-plugins) |
| 发送 ACP prompt 后 | Agent 可发 `config_option_update`。ACP v1 把限流或出错后换模列为可能的通知原因。 | 已报告的变化可触发本地停止。没有收到变化通知也不能证明实际云端型号。规范里的例子没有证明 Google 一定回退。[ACP v1 会话配置](https://agentclientprotocol.com/protocol/v1/session-config-options) |

**额外消费。** 交互 CLI 已确认个人订阅和 credits 关闭。Google 将该开关定义为个人基础额度用尽后的 credits 消费控制。对尚未建立的 ACP 会话，有效身份和计费路径仍未知。Cloud PAYG 独立于个人订阅，此次没有找到 ACP 标准中的逐请求货币上限或费用收据。[订阅超额规则](https://antigravity.google/docs/plans) · [CLI Credits](https://antigravity.google/docs/cli/credits/) · [Cloud PAYG](https://antigravity.google/docs/pay-as-you-go/)

**只读和停止。** 客户端可以关闭文件、终端与 MCP 能力并拒绝权限请求。Agent 已有规则可能预先允许某些动作，未来实机验证还需确认其工具和工作目录。AI Room 在本地停止派发、丢弃未交付文本，连接仍可用时发一次 `session/cancel`。这条通知自身没有响应。只有原 `session/prompt` 请求 ID 收到 `stopReason: cancelled` 才记为 ACP Agent 确认取消。确认前可能还有在途更新。超时、进程退出或断流且没有匹配回执时，取消结果未知。即使拿到回执，云端何时停止计算、是否已有消耗仍无独立凭证。[Google ACP 权限](https://antigravity.google/docs/ide/extensions/acp/) · [ACP v1 取消语义](https://agentclientprotocol.com/protocol/v1/prompt-turn#cancellation)

## 离线复核

从项目根目录运行以下两个入口，均只使用 Node 自带模块。

```sh
node p1/neon/preflight.mjs
node --test p1/neon/probe.test.mjs
```

`preflight.mjs` 只检查命令候选文件的元数据和 P0 成品哈希。即使以后找到名为 agy 的文件，也只报告路径。`probe.mjs` 消费合成证据和预先编写的协议帧，产生内存中的拟发送帧。它没有真实传输。夹具中的模型 ID、认证证据、零费用策略、超时及额度信号都是测试输入，不能用来为实机放行。

成功路径只拟发送一次固定的合成文本，并在收到预期文本和匹配的结束响应后交付结果。前置证据缺失则拟发送帧数为 0。出现工具请求、配置变化、断流、取消、额度异常或错配响应时，丢弃未确认文本，停止本轮，禁止自动重试。

ACP 夹具的 74 项 Node 测试通过（含参数化子用例）。夹具显式接收本轮选定的型号和档位，再独立核对策略和会话配置。没有明确选择时拟发送 0 帧。手动切换后，旧型号的担保不能放行新型号。正例使用虚构的、只对指定组合整轮有效的供应方禁回退策略；内存中记录 `initialize → session/new → session/prompt`，返回 `ACK`。把策略替换成 CLI 界面值、会话配置、调用前钩子或变更通知，拟发送帧数均为 0。模拟在部分文本后报告换模时，客户端停止发布文本、发一次取消，只按原请求的终止回执更新取消状态。

模型选择状态测试另有 15 项，通过浏览器入口检验了首次选择、连续发送、单独改档、换型号、接力、异常停发、刷新及多标签页。可用以下命令重跑，构建输出位于 P1 目录。

```sh
node --test p1/model-selection/room.test.mjs
node p1/model-selection/build.mjs
node p1/model-selection/browser.test.mjs
```

## 安装后的接入状态

真实 Neon 默认阻断。交互界面的三项核对已完成。要按现有规则放行，还缺少适用于官方个人订阅 ACP、覆盖整轮且在调用替代模型之前强制拒绝的依据。真实 ACP 握手和模型请求仍为 0，现阶段无需 Yan 重复核对或保持终端开启。
