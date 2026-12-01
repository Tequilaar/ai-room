# Claude Code 2.1.317 · 本机签名与发送前策略

2026-12-01，macOS arm64。**当前决定是阻断真实请求。** 文件与公开分发记录已对上，当前沙箱中的 macOS 原生验签仍然失败。即使以后取得正常终端的验签通过结果，个人订阅入口仍缺少覆盖整个回合的型号、推理档位与费用保证。

双击 [index.html](./index.html) 查看本机结论，或选一个合成配置，查看每个条件为何通过、失败或证据不足。所有场景都停在发送前。下文的“本机观察”来自实际诊断，“官方行为”来自文档，“合成场景”只描述 AI Room 如何判断。

## 1. 原生签名失败到哪一层

| 已查项目 | 观察与结论 |
| --- | --- |
| 入口与真实文件 | `~/.local/bin/claude` 指向 `~/.local/share/claude/versions/2.1.317`。解引用后设备与 inode 相同。目标是独立的单架构 arm64 Mach-O，路径上无外层 .app。 |
| 苹果校验器 | 对链接与真实文件，普通、严格、严格全架构和显式 arm64 校验的 `codesign` 退出码均为 **1**，原始诊断均为 `invalid signature (code or signature have been modified)`、`In architecture: arm64`。同一错误不依赖链接、外壳或 strict 选项。 |
| 系统 API | 静态代码对象创建成功。Security.framework 对同一对象返回 **−67061**，未附更深层 CFError。这是签名检查报告的失败，单靠错误文字无法判定本地文件曾被修改。 |
| 当前执行环境 | 对 `com.apple.trustd`、`com.apple.trustd.agent` 和 `com.apple.securityd` 的服务名称查找均返回 **1100 Permission denied**。单独提供公开证书链与已核对的系统根、禁网并排除用户钥匙串后，Apple 的独立证书信任评估仍失败，返回 **−26276**。这与原签名检查是两次独立调用；原始错误没有声明两者之间的因果关系。 |
| 对照 | 两个 Apple 系统程序也未通过当前环境的信任检查，错误为 `CSSMERR_TP_NOT_TRUSTED`。另一份 Developer ID 文件出现与 Claude 相同的错误。adhoc 签名对照通过，未签名样本被识别为 unsigned。过程中只静态检查这些文件。 |
| 文件内容 | 本机 SHA-256 为 `09f153b46b5df9e8b3454716d682a91901de020cbca630f61dec1a015b32b5e9`，与 Homebrew 固定提交中 Anthropic 同版同平台**裸文件**的 SHA-256 完全相同。此前核对的 19,054 个代码页全部匹配。本轮独立核对 CodeDirectory 的签名与所附 RFC 3161 时间戳，Apple 公钥验签在原始消息上通过，故意改动内存中的消息后失败。 |
| 官方发布链 | Anthropic 公开了该版本及发布流程，要求以指定 GPG 主密钥验证原始清单的分离签名，再比对 `platforms["darwin-arm64"].checksum`。公开网页服务未交付这三份元数据的完整原始字节，故未完成该项 GPG 验签。npm 包的摘要对应压缩包，不可与这里的裸文件直接比较。 |

**可确定的边界**是当前执行环境的信任服务访问受限，且链接与真实文件的原生失败完全相同。尚不能确定在正常 Mac 用户会话中会得到什么结果，也未核实此文件的 Apple 公证票据或在线吊销状态。独立密码学验证没有覆盖系统信任策略。逐次退出码和脱敏错误保存在[本机签名记录](evidence/signature.json)。[Anthropic 官方发布规范](https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing) · [Homebrew 固定版本摘要](https://github.com/homebrew/homebrew-cask/commit/f614f8e0d4c0438776c7a6f398c2bb4ed72159af) · [发布链核对](evidence/release.md) · [Apple 代码签名结果码](https://developer.apple.com/documentation/security/code-signing-services-result-codes)

## 2. 请求前能证明什么

| 条件 | 在 2.1.317 可获得的证据 | AI Room 的处理 |
| --- | --- | --- |
| 用户手选完整型号 | `--model` 接受完整 ID。被策略排除的启动选择可能被丢弃，改走 Default。 | 记录完整具体 ID、上下文变体和档位。禁止自动选择。只看到启动参数时停发。 |
| 单一型号精确清单 | 有效 managed 来源中的 `availableModels` 可配合 `availableModelsMatch: "exact"` 限制版本。后一项从普通 `--settings`、用户或项目设置传入会被忽略。家族名仍可覆盖多型号；匹配还可接受同版日期写法并忽略 `[1m]`。 | 分别核对生效来源、唯一候选、实际解析结果及变体。能解析合成 JSON 不代表本机个人订阅加载了相同策略。本轮没有部署 managed 策略。 |
| 不可用即拒绝 | 特定受限 Default 无合规候选时会拒绝启动。其他路径会改用 Default；`enforceAvailableModels` 有重新选择首个允许项、没有可用项时跳过 enforcement 的规则。 | 没有“这个手选 ID 可用且已生效”的前置证据即停。不能只凭允许清单键值宣称供应商会拒绝所有替代。 |
| 可用性回退 | 有效候补链为空时，过载可先用同一型号重试，最终报错。漏传 `--fallback-model` 无法排除已保存的候补链。 | 单独检查有效链与重试策略。AI Room 遇结果未知不重发。 |
| 分类回退 | 非交互主会话在 `switchModelsOnFlag: false` 下需要询问时以拒绝结束。2.1.317 的 Agent 工具子代理仍可能在可用替代项上重跑，2.1.318 才改变此行为。`PreModelSwitch` 能拦截显式切换，自动回退和恢复不触发该前置钩子。 | 单模型候选必须核清工具、子代理及辅助调用的范围。显式切换回调或事后通知均不能替代整轮路由保证。 |
| 推理档位不下降 | CLI 遇到超过有效上限的档位可直接按上限运行。结构化输出下，相关降档警告可能只进 debug。离线 SDK 设置快照也可能缺策略助手与服务端设置。 | 核对所选档位、已解析的档位及针对该模型的有效上限。实际值、时机或服务端承诺任一未知即停。 |

本机从绝对路径运行 **21 次非会话 CLI 诊断**，使用临时空 HOME 与合成设置，没有输入业务消息。`doctor` 对若干错误类型报告配置问题，但仍退出 0。冲突的型号与清单、低于手选档位的上限没有产生有效型号或档位的回读。另一次传入 `--effort fixture-invalid`，CLI 明示将忽略并使用默认档位，退出码仍为 0。`auto-mode config` 能回读合成的自动权限规则标记，证明该输入被读取；这一输出涵盖的只是分类规则。未启动订阅会话。已禁用非必要流量和更新，未做抓包。详见[逐命令合成输入、退出码与诊断](evidence/cli-config.json)。

[Anthropic 模型配置](https://code.claude.com/docs/en/model-config) · [设置参考](https://code.claude.com/docs/en/settings-reference) · [换模前置钩子](https://code.claude.com/docs/en/hooks#premodelswitch) · [SDK 设置快照](https://code.claude.com/docs/en/agent-sdk/typescript#resolvesettings) · [按版本核对的策略证据](evidence/policy-official.md)

## 3. 下一步与 Yan 的确认范围

如需进一步定位 macOS 原生失败，最小的补充证据是**普通终端**对相同文件的严格校验；这两行在同一个 zsh 终端运行，不会启动 Claude。仅需反馈退出码和错误类型，免发截图、账户名称或完整日志。

```sh
(cd "$HOME/.local/share/claude/versions" && /usr/bin/codesign --verify --strict --verbose=4 ./2.1.317)
echo $?
```

取得正常终端结果只解决签名分支。官方发布清单如能取得原始文件，可将 `claude-code.asc`、`manifest.json`、`manifest.json.sig` 放在同一目录，在项目根目录运行 `python3 -B p1/claude-preflight/verify_release.py <目录>`。程序只使用本地文件和隔离的临时 GPG 公钥环，固定官方主钥指纹、版本和平台，最后读取已安装的真实文件进行比对。缺少原始字节或签名不符时返回失败。

现阶段无需 Yan 登录或更改计费。若以后能核清整轮约束，再一次确认下列非敏感事实，并由 Yan **另外批准**一条合成消息。

1. 这次使用原版 Claude Code 的个人订阅登录。非交互启动也须排除 API key、凭据助手或其他供应商优先接管认证。后者应由实际启动入口保证，单凭账户页面不能验证。`--bare` 跳过 OAuth/Keychain，仅适合这次隔离诊断。
2. 个人计划的 **Usage credits 为关闭**。停止自动充值只能防止新购；开启 Usage credits 仍可能动用已有余额。
3. **标准速度，Fast mode 关闭**。Fast mode 可在套餐还有额度时直接消耗 credits。
4. Yan 手选的准确型号、上下文变体与推理档位。截图或一次成功回包无法证明整轮以及未来请求都会遵循同一组合。

[个人订阅与非交互 CLI](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) · [认证优先级](https://code.claude.com/docs/en/authentication) · [Usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) · [Fast mode](https://code.claude.com/docs/en/fast-mode)

## 4. 离线复核入口

本轮通过 **16 项策略断言、5 项发布清单检查**。清单测试覆盖签名状态解析、版本与平台摘要绑定、缺文件和无效公钥的拒绝路径；其中的合成正例没有验证真实 Anthropic 清单。在本机 Chrome 的文件入口完成 **23 个场景**（默认判断及 22 个合成场景）和 **5 个证据链接**的验收。每个场景均为零拟发送、零真实请求。既有 P0 状态测试 21 项、P1 离线测试 164 项也已通过。

从项目根目录运行前两行可复核策略和发布清单检查。后两行重新生成本目录的页面，从本地 Chrome 实际打开并点击剧本、刷新、打开证据文件。浏览器测试记录保存在[逐场结果](evidence/browser.json)。旧版入口及发布包均无需重建。

```sh
node --test p1/claude-preflight/policy.test.mjs
python3 -B -m unittest discover -s p1/claude-preflight -p test_verify_release.py
node p1/claude-preflight/build-preview.mjs
node p1/claude-preflight/browser.test.mjs
```
