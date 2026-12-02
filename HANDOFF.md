# AI Room 交接

更新于 2026-12-02。项目在 `~/Projects/AI Room`，是一个 git 仓库：`main` 是已合并的稳定版本，之后的工作在 `work/` 开头的分支上。

## 目标

在现有的 Mac 用户下打开一个应用，Yan 和三席（基米氖 Gemini Neon、Claude、Codex）在同一个群聊房间里：单独点名、按分工接力、自动分派、主动讨论、席位互相点名，必要时让席位读写一个指定的工作文件夹。三席用各自的官方 CLI 和这台 Mac 上已登录的订阅发送。

## 用户定下的约束

- 只走现有订阅。不建新的 macOS 用户，不改系统或全局设置（包括各家 CLI 的全局插件设置），不读取、复制或转发凭据，不要求重新登录。
- 订阅额度用完后是否用 credits：每席一个开关，默认关。
- 不静默换型号：没保存新选择就沿用旧的；回复报告的型号与手选不符就不采用。
- 席位默认只回文字；读写文件要在席位设置里逐席打开，而且只限房间的工作文件夹。
- 发出去的消息不自动重发；结果未知时停下，等 Yan 决定。
- 测试消息不含私人数据。

## 现在的状态

功能、各席的发送方式、验证情况和已知限制都写在 [p1/live/README.md](./p1/live/README.md)；三席的细节在 `p1/live/providers/*/README.md`。逐项验证记录在 `p1/live/acceptance.json`，账本片段在 `p1/live/real-evidence.json`。

应用在 `p1/live/app/build/AI Room.app`，由 `p1/live/app/build.sh` 构建（不进 git）。房间有两个：“测试记录”（全部测试历史，真实测试也放这里）和当前的“日常”。

2026-12-02 这一批加了：分工预设（六组 + 自定义）、小模型自动分派（默认 Claude Haiku 5.5，low）、重做的界面（三栏各自滚动、右栏分页、输入框固定在底部）和新图标、给 Pacer Plus 读的活动文件（`~/Library/Application Support/AI Room/activity.json`）。同类项目对比在 [docs/COMPARISON.md](./docs/COMPARISON.md)。

同一天补上了对比文档第四节的 1–7 项：运行中审批卡片（Claude、Codex 的“改动前问我”一档）、每轮快照与撤销、房间记忆、导出纪要、回复中途补充、额度用完自动转交（房间开关，默认关）、评审轮。除额度转交外都在“测试记录”里真实验证过（#235–#310），见 `p1/live/README.md`。

随后又补上：只回文字的 Codex 和三档基米氖的工具都在执行前拦下（基米氖经席位 HOME 里 AI Room 自己的 agy 钩子），基米氖也有了“改动前问我”和中途补充、每条用量和取消后的停止判断；自动分派附上最近记录；第二个入口打开正在运行的房间；`build.sh` 支持正式签名和公证。真实验证 #311–#374。还剩的见 [docs/OPEN-ISSUES.md](./docs/OPEN-ISSUES.md)。

## 接手时先做的事

1. 确认只有一个执行者在改这个项目。2026-12-01 曾两次出现两个代理同时改同一批文件。用 `git status` 和文件修改时间核实。
2. 跑一遍离线测试和浏览器验收（命令在 `p1/live/README.md`），都不联系真实供应商。
3. 真实发送会消耗 Yan 的订阅额度。发之前先说明要发几条、发给谁，测试放在“测试记录”房间。

## 做不到或没有做的

每项的现状和可选方案在 [docs/OPEN-ISSUES.md](./docs/OPEN-ISSUES.md)。要点：

- Codex 和基米氖的工具不能事先关掉，只能事后停止并作废回复（有在执行前拒绝的方案，各需 1–2 条真实消息验证）。
- 基米氖每条回复的计费读不到，只在发送前读额度。
- 取消后只有 Claude 和 Codex 能确认已停止。
- Pacer Plus 读不到基米氖席的数据（它在席位自己的 HOME 里）、也读不了被独占锁住的账本；AI Room 这边已加活动文件，其余在 [docs/PACER-PLUS-HANDOFF.md](./docs/PACER-PLUS-HANDOFF.md)。

已解决：Claude 的生效档位（发送前读）、agy 插件隔离（私有 HOME）、Claude 席的命令行工具（CLI 沙箱里）。

## 其它目录

- `docs/P0-HANDOFF.md`、`docs/P0-AI-PROMPT.md`：最早的 P0 模拟原型的需求，原型本身在 `dist/` 和 `src/`。
- `p1/relay`、`p1/claude-delegation`、`p1/model-selection`、`p1/claude-preflight`、`p1/neon`、`p1/providers`：接通三席之前的离线原型和预检记录，已不被 `p1/live` 使用，保留作参考。
