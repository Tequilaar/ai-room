# Claude 母对话与子任务分工

2026-12-01。打开本目录的 [index.html](./index.html)，在本机 Chrome 中即可操作。模型目录、额度、状态读数及回执均为合成数据。这个入口使用独立的本地记录，不要求 Claude 登录或启动终端。

## 在预览里走一遍

1. 在「母对话」选择 Claude Opus 5.5 · High 并保存。创建一条母对话任务，填写“整理项目说明”，模拟发送。
2. 在「创建分工」选子任务，关联刚才的母任务，填写“提取三个标题”，选择由母对话按任务分配。发送前可见具体型号、档位和来源。该示例使用 Sonnet 4.6 · Medium，母对话仍显示 Opus 5.5 · High。
3. 再建一项子任务，选「由 Yan 指定」，单独指定型号和档位。也可在尚未派发的子任务上展开「调整子任务分工」，用 Yan 的选择覆盖母对话建议。
4. 在该任务的「模拟条件」选「手选型号不可用」，点「模拟发送」。查看卡片的停止原因和派发计数。改成正常条件后，只有再次明确点击发送才会继续。
5. 用新任务选择「回执报告降档」或「模拟派发后断线」，点一次发送，再关闭并重新打开同一文件。任务应停在「结果待核对」，派发计数保持原值。展开「事件记录」可追溯原文、任务号、分配及派发意图。

## 本阶段的验收标准

母对话保存 Yan 在 AI Room 明确选择的具体型号与推理档位。首次没有选择时等待 Yan。之后正常发送和重开都沿用它。手动变更作用于后续母对话发送。已派发操作的选择和已创建子任务的分配各自留存。

| 情况 | 预期结果 |
| --- | --- |
| 子任务由母对话分配 | 创建前展示建议，依各子任务自己的选择核对。模拟分工将含“复核”“审阅”“验收”的任务分给 Opus High，其余分给 Sonnet Medium。 |
| 子任务显式沿用母对话 | 创建时保存当前母对话的型号和档位。之后改母对话选择时，已有子任务仍显示原分配。 |
| Yan 为某个子任务指定型号和档位 | 只影响对应子任务。母对话的重新分工无法覆盖 Yan 的指定。 |
| 型号不可用、档位未确认或不匹配、读数来自别的任务 | 派发前显示原因，该操作派发次数为零。 |
| 订阅额度不足、需付费余额、费用路径未知 | 停在发送前。已有余额同样受此约束。 |
| 普通完成回执缺少档位字段 | 若同一操作已取得匹配的发送前有效读数，且完成回执对应原会话和输入，则允许完成。界面分别保留证据来源与回执实报字段。 |
| 明确回退、降档或本次请求的观测显示有效档位无法确认 | 已派发的操作进入待核对。保留原分配、回执实报与停止原因，不切换备用或再次派发。 |
| 断线、重复回执、关闭浏览器后重开 | 用本机事件记录恢复任务。已写入的派发意图只计一次，结果未知时等 Yan 核对或结束本地跟进。 |
| 所属母任务中止、预检受阻或结果待核对 | 已关联的未发送子任务停止派发，此时不能新增隶属该母任务的分工。其他独立任务按各自状态处理。 |

真实实现只需核对该母任务或该子任务对外可见的有效选择，以及入口明确报告的偏差。另一项已公开分配的子任务使用不同模型，符合验收标准。旧预检报告中的“全轮每个内部调用相同”是此前标准的历史记录。

## Claude 官方入口

- **日常客户端。** 普通聊天在发送按钮旁显示模型和档位，手动变更从下一次回复生效。官方桌面深链接支持预填草稿或打开现有对话，没有给出读取普通聊天当前型号与档位的接口。AI Room 单独保存 Yan 在本房间的选择。[客户端选择器](https://support.claude.com/en/articles/8664678-change-the-model-effort-and-thinking-settings) · [桌面深链接](https://support.claude.com/en/articles/14729294-open-claude-desktop-with-a-link)
- **内部接入候选。** 原版 Claude Code 支持具体模型 ID 和会话 effort。2.1.205 起内置 `/effort status` 可在 `-p` 使用。候选适配器需在同一个官方进程取得型号和本次发送将生效的档位，待本地状态命令返回后才提交业务消息。普通 SDK 初始化省略 effort，启动参数和另一个会话的读数均不能补足该项。状态栏会报告不受支持的档位实际解析为何值，其读数仅覆盖对应会话。这个同进程握手尚未在 Yan 的实际订阅入口验证。[内置命令](https://code.claude.com/docs/en/commands) · [状态栏字段](https://code.claude.com/docs/en/statusline) · [SDK 初始化](https://code.claude.com/docs/en/agent-sdk/typescript#sdksystemmessage)
- **原生子代理。** 子代理定义支持具体模型 ID、继承与独立 effort，调用时的覆盖或更高优先级配置可改变解析结果。母对话读数不能证明子任务选择。2.1.317 有一个实际版本差异：被标记的原生子代理请求可能在可用候补上重跑，2.1.318 起才调整这一行为。若后续接入子任务，可给每项安排独立、可核对的 CLI 会话，或者在原生子代理路径上核对该子任务自己的有效分配。当前只完成离线验证。[子代理](https://code.claude.com/docs/en/sub-agents) · [版本与回退](https://code.claude.com/docs/en/model-config#subagents-switch-or-fail-without-asking)
- **回执与停止。** 官方 `model_refusal_fallback` 表示替代模型的重试已经发生。AI Room 应在收到报告时停止后续派发，保存已经发生的操作。合成回执分别模拟精确匹配的请求观测、普通终态和明确冲突。模拟包的本地操作编号及请求观测由夹具注入，未验证实际入口能提供相同覆盖。本地停止跟进也不能作为云端已取消的证明。[SDK 事件](https://code.claude.com/docs/en/agent-sdk/typescript)

## 同一入口的三家原生协议对照

在「创建分工」选子任务，再选择原生协议样本。样本沿用现有任务卡、发送按钮和事件记录。每项分别展示指派来源、用户或母对话分配的目标、原生字段的种类与原值、所属会话和操作，以及模拟读数或回执。样本中的 Codex 和 Antigravity 型号仅用于演练，没有读取账户模型目录。

| 入口 | 官方公开的语义 | 离线验收判据 |
| --- | --- | --- |
| Claude Desktop / Agent | Desktop Code 可在会话中选择模型。Agent 调用的 `model` 接受家族别名，自定义子代理可在定义中指定完整 ID 和 effort。允许列表可使原本请求的子模型被替代。[桌面端](https://code.claude.com/docs/en/desktop) · [子代理的型号、档位与允许列表](https://code.claude.com/docs/en/sub-agents#choose-a-model) | 分别保留所选完整型号、原生别名或定义、子项报告的实际型号。别名不足以确认精确版本；明确指定被替代时只停止该项，母对话和兄弟任务仍可继续。 |
| Codex App Server / 子代理 | `thread/fork` 创建历史分支。新线程可能与原线程共享根 `sessionId`；`turn/start` 的模型和 effort 可成为同一线程以后各回合的默认值。未配置子代理时可继承母设置；显式 spawn 只设型号时，可能采用该型号默认 effort。[App Server](https://developers.openai.com/codex/app-server) · [子代理](https://developers.openai.com/codex/subagents) | 分别记录线程、回合、子任务和分配来源。创建分支、报告进度、原始根会话相同，都不足以确认子任务完成。指定子任务的型号或档位不从别的线程回填。 |
| Antigravity 子代理 / 独立 CLI 会话 | 原生子代理的 `model` 是 `inherit`、`flash` 或 `pro`。面板可以查看进度并进入子对话发消息。独立 CLI 会话接受 `--model` 与 `--effort`。[子代理](https://antigravity.google/docs/subagents) · [CLI](https://antigravity.google/docs/cli/reference) | `pro` 不能证明跑的是具体 Neon，也不能证明 High。子任务的定向跟进只归该会话；精确指定采用独立会话作为候选，仅做合成演练。 |

在 Claude 家族别名样本中，只有额外注入该子任务自己的精确生效读数，才可进入模拟派发。仅有别名的情况可以单独测试。Codex 样本的根会话、线程和回合均有独立字段；同一线程以后各轮如何沿用覆盖值，本轮只核对官方文档。Antigravity 的跟进消息和进度保存在对应合成子会话内，不会唤醒供应商。

汇总中同时出现多款模型，只能说明汇总覆盖了多种用量。确认某项完成，需要其子任务、会话和本次操作能够关联。独立线程内的明确替代报告只影响所关联的子项。界面展示的归属字段是 AI Room 对各入口证据所作的统一记录，三家真实协议没有一套相同的回执格式。

## 一次真实单发所需的确认

1. **Yan 在客户端确认** Claude 个人订阅、Claude 自己的 Usage credits 关闭、准备使用的具体型号和档位，并单独授权一条合成消息。标准速度、Fast mode 关闭。仅关闭自动充值不能排除使用已有余额。
2. **AI Room 在发送前核对** 原版 CLI 的实际订阅路由、所选型号及上下文变体使用套餐内额度、该会话标准速度、没有启用主动候补，同一次操作能读到匹配的生效型号及档位。核对时仅保留非敏感结论。任何一项不确定就保留手动交接。Fable 的某些非交互请求可能直接动用 credits，不能靠是否弹窗判断费用。
3. 首次实测限定一条无真实资料的合成消息，仅测母对话，关闭工具和子代理。记录原输入和会话关联，退出、断线或回退时不自动补发。以上是单次验证的边界。没有核实本机账户权益、云端实际执行、未暴露的重试或内部路由。Yan 之前在普通 Mac 终端报告 2.1.317 严格验签退出码为 0，证据只覆盖该文件在该用户会话下的严格验签。

[订阅登录与非交互 CLI](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) · [Usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) · [标准速度与 Fast mode](https://code.claude.com/docs/en/fast-mode) · [模型与费用条件](https://code.claude.com/docs/en/model-config)

## 复核入口

- 严格 TypeScript 构建通过，房间状态、重启恢复、普通回执与子任务回执归属的 55 项测试全部通过。
- 本机 Chrome 从同一文件入口运行 15 组验收，覆盖 12 种原生协议样本。Yan 指定的完整型号被替代或不可用时，该项派发为零，母对话和兄弟项仍能完成。浏览器进程重开后仍为 134 条事件、22 次模拟派发，子会话的跟进原文也保留。浏览器错误、非本地请求和真实模型请求均为 0。该项使用隔离浏览器配置，未点测 Safari 或 Finder 自身的窗口。[浏览器验收记录及构建摘要](./evidence/browser.json)
- 开发者可使用项目既有依赖运行专项构建 `node p1/claude-delegation/build.mjs`，离线逻辑测试 `node --experimental-strip-types --test p1/claude-delegation/room.test.mjs p1/claude-delegation/receipt.test.mjs p1/claude-delegation/scoped-receipt.test.mjs`，以及浏览器回归 `node p1/claude-delegation/browser.test.mjs`。日常打开预览无需这些命令。
