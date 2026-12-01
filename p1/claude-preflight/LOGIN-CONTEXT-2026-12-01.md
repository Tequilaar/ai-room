# Claude 登录差异核对 · 前台对照已完成

2026 年 12 月 1 日 22:16:01（本地时间，21:16:01 UTC），Yan 在普通 Mac 终端运行了 AI Room 的固定只读入口。原版 Claude Code 2.1.317 返回退出码 0、`loggedIn=true`、`authMethod=claude.ai`、`apiProvider=firstParty`、`subscriptionType=max`、`config_directory_matches=true`，模型消息 0 条。Max 5× 和 Usage credits Off 另有 Yan 此前的确认；本回执只报告 Max 套餐类别。[前台原始脱敏回执](./evidence/login-context-omc446j4.json)

## 前后台对照

| 固定脚本的启动上下文 | 本地时间 | 启动器有 TTY | 启动器从主目录运行 | CLI 结果 |
| --- | --- | --- | --- | --- |
| Work Mode | 22:14:31 | 否 | 否 | 退出 1，登录不可见 |
| Work Mode 伪终端 | 22:14:35 | 是 | 是 | 退出 1，登录不可见 |
| Yan 的普通终端 | 22:16:01 | 是 | 是 | 退出 0，个人 Max 登录可见 |

三份记录的可执行文件 SHA-256、CLI 参数和 macOS 安全会话 ID 逐项一致。进程用户与桌面控制台用户一致，launchd 均为 Aqua，HOME 均与用户记录匹配。CLI 均在临时空目录运行，报告的配置目录均匹配默认目录。三个入口均未传入 `--bare` 或 `CLAUDE_CODE_SIMPLE`，也未设置 `CLAUDE_CONFIG_DIR`。

实际差异是启动来源、运行时间及认证结果。三个启动器的 POSIX 进程会话号不同；记录不足以说明这个差异导致认证结果变化，也不足以判定钥匙串权限或内部拒绝原因。后台此前去掉 safe mode、恢复默认设置来源及改变 CLI 的工作目录，也没有恢复登录。旧配置夹具用过 bare mode，身份检查未使用。[后台记录](./evidence/login-context-qp9s0nq7.json) · [后台伪终端](./evidence/login-context-t856s63w.json) · [参数对照](./evidence/login-context-controls-20261201.json)

## 同一发送进程的预检

前台脚本调用的唯一成功子命令是 `auth status --json`。它已退出，没有创建可继续使用的发送会话。现有单发准备页是一张静态核对单，没有启动或发送动作。检查了项目的声明依赖、本地 Node 依赖和该前台脚本使用的系统 Python；三处均没有可直接调用的官方 Agent SDK 包。CLI 本身仍是候选入口。本轮只复核了已有脱敏回执、入口实现与公开合同，没有启动 Claude 进程。[固定入口](./auth-status.command) · [准备页验收记录](../claude-delegation/evidence/single-shot-preparation.json)

| 需要核对 | 官方给出的证据途径 | 在已完成的前台操作中 |
| --- | --- | --- |
| 完整型号与 High | Sonnet 5.5 要求 CLI 2.1.284 起且支持 High。发送会话初始化的 `model` 表示当时选用的型号；目录中的 `supportedEffortLevels` 仅代表支持的档位。普通应用收到的 init 会省略有效 effort，候选读数是同进程中已确认为内置命令的 `/effort status`。 | 已核对版本兼容。具体型号、有效档位均未知。 |
| 标准速度、工具与候补 | 初始化可报告 `fast_mode_state`、工具、MCP 和子代理。候补策略还需核对同进程生效配置和明确偏差。 | 没有初始化记录，均未实证。 |
| 套餐内用量 | 官方区分 Claude 计划登录与关联 Console API key 两条用量路线。发送进程需绑定个人身份，并核对模型权益和套餐内可用性。合格会话的用量报告可有 `extra_usage.is_enabled`；缺失或 null 仍是未知。 | 认证进程识别个人 Max。无发送进程的套餐余量、计费渠道或 Credits 状态读数。 |

单独再开交互窗口或再次运行认证脚本都不会给现有记录增加同一发送进程的读数。官方 `--init-only` 执行启动钩子后退出，也不会留下可发送的会话。官方说明，非交互 CLI 的 SessionStart 钩子可通过 `initialUserMessage` 启动首轮，即使启动参数没有提示词；safe mode 下部分受管钩子仍然生效。本机资料没有证明配置了此类钩子，也没有排除它们。仅传空输入不足以证明零生成，因此没有以这种方式启动真实发送进程。[钩子文档](https://code.claude.com/docs/en/hooks#sessionstart-decision-control) · [safe mode](https://code.claude.com/docs/en/cli-reference)

**下一步。** 本轮前台操作已完成，Yan 无需重登或重复核对。若继续接入，下一步是从普通 Mac 前台启动计划实际使用的官方 CLI 发送进程，保留其输入控制，在首条业务输入前采集上述读数；当前项目只有状态脚本和准备页，没有这个持续运行的入口。收集不到的字段继续记为未知。即使以后预检齐全，也须另行确认真实单发。

[官方型号、档位与回退](https://code.claude.com/docs/en/model-config) · [会话元数据](https://code.claude.com/docs/en/headless#read-session-metadata) · [官方初始化与回执协议](https://code.claude.com/docs/en/agent-sdk/typescript) · [CLI 参数](https://code.claude.com/docs/en/cli-reference) · [订阅与 API credits 的计量路径](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
