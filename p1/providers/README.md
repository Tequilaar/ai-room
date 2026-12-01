# AI Room · Claude Code 与 Codex 订阅接入预检

2026-12-01，Yan 的 Mac，个人本机使用。本阶段结论为**两家均阻断真实派发**。如果只追踪一个候选，优先 Claude Code。它有明确的个人订阅 CLI 使用方式、账户级付费 credits 开关和客户端模型限制。Codex 的官方说明则明确允许运行中的回合跨过额度边界继续。本轮均未向模型发送消息。

双击本目录的 [index.html](./index.html)，选供应商和剧本，再点「运行离线检查」。默认页显示本次真实放行判断。其余剧本使用虚构的模型、账号条件和协议消息。成功剧本中的担保是测试输入，不能拿来放行供应商。

## 本机观察

| 工具 | 实际入口与结果 | 核对范围 |
| --- | --- | --- |
| Claude Code | `~/.local/bin/claude` → `2.1.317` | 在空临时配置下运行版本、帮助、认证子命令的帮助。`--bare` 跳过 OAuth 和钥匙串。帮助列出完整型号、`--effort`、明确指定的候补列表及恢复选项。[本机记录](evidence/claude-local.json) |
| Codex | `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex` → `0.171.0-alpha.13.2` | 当前 shell 的 PATH 中没有独立入口。桌面包启动器与内部原生程序分别生成的 331 份稳定协议定义逐字节相同。另核对含实验项的 483 份定义。只运行版本、帮助和静态代码生成。[路径、字段和协议指纹](evidence/codex-local.json) |

两份二进制的 macOS 原生签名严格验证均返回失败，原因待定。独立离线检查核对了发布者的 CMS 签名、通向系统公开 Apple 根证书的证书链，以及 Claude 的 19,054 个和 Codex 的 72,308 个代码页。系统信任判定、公证及吊销状态仍未核实。

Claude 的账户状态命令可能输出身份字段，Codex 的 `account/read` 也可能返回邮箱或用户标识。`refreshToken=false` 仅表示不要求主动刷新。现有资料不足以保证这些入口在实际配置下全程不触及或刷新凭据，因此本轮没有运行账户查询、额度查询、登录或真实服务。两家在本机的有效身份、当前订阅权益、余额及计费设置均为未知。[Claude CLI](https://code.claude.com/docs/en/cli-reference) · [Codex 账户协议](https://developers.openai.com/codex/app-server/)

## Claude Code

| 问题 | 官方行为以及对 AI Room 的影响 |
| --- | --- |
| 能否用自己的订阅 | 用户本人在原版 Claude Code 登录个人计划后，`claude -p` 可以使用订阅包含的额度。非交互启动时已有的 API key 等认证来源可能优先，改走另一种计费。CLI 可运行与这次调用走订阅是两项不同的事实。第三方应用不得代管个人 Claude 登录或代用户转发其凭据。[订阅](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) · [认证顺序](https://code.claude.com/docs/en/authentication) · [原版 CLI 与认证边界](https://code.claude.com/docs/en/legal-and-compliance) |
| 是否会扣已有 credits | 对个人订阅，关闭 **Usage credits** 后，官方将可用量限制在套餐之内。打开后，超出订阅额度可消耗已有 credits。仅关闭自动充值不能保护余额。开启 Fast mode 甚至可在订阅还有余额时直接扣 credits。`--max-budget-usd` 与结果中的费用估算不足以证明零额外支出，结算和一整轮在途消耗也不能据此推断。[订阅用量](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) · [Fast mode](https://code.claude.com/docs/en/fast-mode) · [成本记录](https://code.claude.com/docs/en/agent-sdk/cost-tracking) |
| 型号与推理档位 | 可显式传完整型号及 effort。单一具体型号的 `availableModels` 配合 `availableModelsMatch: "exact"` 可以收窄客户端选项。家族别名仍可覆盖多个型号，`opusplan` 本身可能分阶段换模。若请求档位高于有效上限，CLI 可按上限运行；结构化输出下警告可只进调试日志。当前账号对目标组合的支持、服务端整轮执行档位均无实测证据。[模型与档位](https://code.claude.com/docs/en/model-config) · [可选型号限制](https://code.claude.com/docs/en/settings-reference) |
| 回退与重试 | 可用性候补列表和分类触发的切换是两条独立路径。没有配置可用性候补时，客户端会重试原型号并在失败后报错；只省略命令行参数无法证明保存的候补列表为空。主会话可以配置遇到分类切换时询问，非交互无法询问时以拒绝结束，目标被型号清单排除也可提前拒绝。本机 2.1.317 早于 2.1.318，官方明确旧版本的子代理在目标可用时仍可能换模。最小候选只考虑禁用工具及子代理的主会话。官方还记录了瞬态故障重试，部分最多十次；真实环境的整轮型号、档位和尝试次数仍无法预先签定。[模型回退](https://code.claude.com/docs/en/model-config) · [重试](https://code.claude.com/docs/en/errors) |
| 事后可查什么 | 会话初始化可报告配置；没有证据表明真实首个 prompt 提交前一定能拿到适用字段。换模事件、额度拒绝、结果的分模型用量与费用有助审计，但收到信号时尝试可能已经发生。协议中的可选字段或能力需以实际版本支持为准。[SDK 消息](https://code.claude.com/docs/en/agent-sdk/typescript) |
| 取消及恢复 | `interrupt()` 的队列回执可能仍列出待运行的输入。核对原会话、原输入 UUID 和匹配的结果终态；终态只确认该执行循环结束。队列未清、掉线、缺终态均需待核对。官方还支持在特定配置下恢复未完成的轮次，本方案只读核对历史，不自动 resume 或补发。[中断与队列](https://code.claude.com/docs/en/agent-sdk/typescript) · [恢复设置](https://code.claude.com/docs/en/env-vars) |

## Codex

| 问题 | 官方行为以及对 AI Room 的影响 |
| --- | --- |
| 能否用自己的订阅 | 原生 Codex 支持 ChatGPT 个人订阅。OpenAI 对已有本地或开源 app-server 集成有继续使用的说明；对新的接入，应单独核对 Sign in with ChatGPT 的适用方式。符合条件的合作工具共享订阅需要用户明确选择；个人计划允许参与应用使用付费 credits 的选项默认关闭，低于 100% 的应用用量上限也会阻止该应用用 credits。这些是参与应用的规则。当前桌面 CLI 与 AI Room 均未核实具备相应应用资格或授权。[合作工具的计费控制](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)在这一阶段未注册或连接应用。[个人订阅](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan) · [app-server 认证](https://developers.openai.com/codex/app-server/) · [新接入方式](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) |
| 是否会扣已有 credits，额度能否硬停 | 个人原生路径在用完包含额度后可自动用已有 credits。关闭自动充值只控制新购买。官方还明确，正在进行的回合触限后可以继续，受公平使用限制；是否会对某一次继续执行扣费仍未知。账户额度与 `spendControlReached` 等字段是快照，未发现能为当前回合预留额度并设置零付费预算的条件。[个人 credits](https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans) · [在途触限](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan) |
| 型号与推理档位 | 本机协议的 `model/list` 描述支持的 effort，`thread/start` 的响应报告分配的型号、档位，`turn/start` 接受显式 `model` 与 `effort`。`serviceTier` 是服务速度/价格层级，不能拿来验证推理档位。在官方所述新集成路径中，列表可来自内置目录，成功推理才验证那一次的型号访问资格。目录和请求参数均不能证明整轮后端始终按所选组合执行。[协议](https://developers.openai.com/codex/app-server/) · [模型目录限定](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) |
| 回退与重试 | `model/rerouted` 是已发生路由后的通知，本机协议给出的原因范围有限，不能把它当作所有换模的事前审批。部分用户在普通额度耗尽后可能获得仅适用 Luna 的 Reserve；是否对 Yan 开放未知。额度读取的 `supportsLunaReserve` 可能向后端声明参与该体验，本次没有调用。协议能报告 `error.willRetry`，HTTP 请求重试与流重连另有配置。本地只提交一次不能据此保证供应商只尝试一次。[路由和重试事件](https://developers.openai.com/codex/app-server/) · [重试配置](https://developers.openai.com/codex/config-reference/) · [Luna Reserve](https://help.openai.com/en/articles/20001499-luna-reserve-in-codex-and-chatgpt-work) |
| 取消及恢复 | `turn/interrupt` 返回空确认后，仍应等原线程、原轮次的 `turn/completed(interrupted)`。终态不提供云端停算时间或费用封账。断线后可按原编号使用只读的 `thread/read`、`thread/turns/list` 核对；查不到结果时保留未知。`clientUserMessageId` 可做关联，本机协议没有承诺凭它重发仍只执行一次。[中断、终态与读取历史](https://developers.openai.com/codex/app-server/) |

## 离线验收与后续条件

| 验收点 | 判据 |
| --- | --- |
| 当前预检、只有手选值、已有 credits 且关闭自动充值 | 两家均在派发前阻断，模拟发送 0 次。 |
| Claude Fast mode 与档位被压低，Codex Luna Reserve 与在途触限可继续 | 每家有各自的可点击反例，均在模拟提交前解释阻断原因。 |
| 换模、内部重试、额度拒绝 | 收到信号后停止交付，不改型号、不补发。远端结果未知。 |
| 取消、掉线与重开 | 控制回执不够，必须匹配原轮次终态。没有结果凭据时只读核对派发记录，重开模拟发送 0 次。 |
| 虚构正例 | 仅当夹具提供覆盖整个轮次的担保时才模拟一次。Claude 核对结果和型号，Codex 暂存最终消息后等待相同轮次完成。每个剧本实际模型请求均为 0。 |

在项目根目录运行下列命令可复核。第二行重新生成本目录的独立页面，第三行从实际文件入口重跑离线浏览器验收并生成逐场记录。

```sh
node --test p1/providers/fixtures.test.mjs
node p1/providers/build-preview.mjs
node p1/providers/browser.test.mjs
```

本轮通过 42 项供应商契约测试，离线 Chrome 152 从文件入口通过 24 个供应商/场景组合，并能打开本报告。页面外部请求和浏览器错误均为 0。另跑通 21 项 P0 状态测试，以及 122 项已有 P1 选型、Neon 协议、接力与归档测试。P0 预览、P1 选型预览、接力预览及接力发布包的 SHA-256 均与验收基线一致。

[浏览器逐场记录](evidence/browser.json) · [夹具断言](fixtures.test.mjs)

**此时无需 Yan 操作。** 如果以后能证明指定 Claude 型号与档位在实际版本、整轮重试和回退路径中均能提前锁定，并核清客户端来源与有效认证路径，再合并请 Yan 确认个人订阅入口、Usage credits 关闭、标准速度和想测试的准确型号/档位，并单独授权一条合成消息。只需非敏感结论。确认账户页面不能补足供应商的协议缺口，一次成功回包也只能说明那一次的结果。Codex 需要适用的新接入授权和可强制执行的套餐内计费、指定路由、在途硬停条件，才值得进入同一候选流程。
