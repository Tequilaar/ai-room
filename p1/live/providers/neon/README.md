# 基米氖席

接入在 `seat.mjs`，走官方 `~/.local/bin/agy` 的 stream-json 模式，沿用这台 Mac 上 agy 已有的 Google 登录。没有使用 ACP：ACP 有单独的登录入口，可能需要另登一次。

- **启动**：`agy --input-format stream-json --output-format stream-json --model <型号> --effort <档位> --sandbox --disable-slash-commands --settings '{"useG1Credits":false|true,"permissions":{"allow":["mcp(codex-pacer_pacer_progress/report_progress)"]}}'`，接续时加 `--conversation <编号>`。agy 型号编号里带档位（如 `gemini-4-neon-high`），两者必须一致。
- **自己的 HOME**：子进程的 `HOME` 是 `p1/live/state/seats/neon/home`，里面只把 `~/Library` 链过去（沿用 Google 登录），插件只链接 `codex-pacer`。这样全局的其他插件和 MCP 进不来，也不用改全局插件设置。这一席的对话记录因此写在 `home/.gemini/antigravity-cli/conversations/` 下。
- **额度**：发送前用 `agy -p /usage --output-format json` 和 `/credits` 读 5 小时、每周剩余量和 AI Credits（不调用模型），额度用完且不允许 credits 时不发。
- **发送前**：agy 在读到任何消息之前回报会话编号和型号；型号与手选不一致就不发送。要接续的会话不存在时，改开新会话。
- **工作目录**是 `p1/live/state/seats/neon/`。用假用户目录离线验证过，agy 1.5.21 不认工作区里的 `.agents/plugins.json` 排除清单，`--settings` 也没有关闭插件的项，所以改用上面的私有 HOME。唯一放行的插件调用是 Pacer 的 `report_progress`（#215 因私有 HOME 里缺这条放行规则被拦下，补上后 #221 通过），其它插件或 MCP 调用会让回复作废。
- **核对**：只接受用户输入、回复、结束和续聊时插入的系统说明这几种步骤；出现不允许的工具、被拒操作、出错或其它会话的回执，回复都不采用。工具步骤本身出错只记进动手记录。
- **型号目录**来自 `agy models`，只列出带档位的编号。
- **credits**：房间的设置作为本次会话的 `useG1Credits` 传入。agy 的回复里没有这一条的计费读数，只能看发送前的额度读数。

**文件权限。** 可读或可读写时加 `--add-dir <工作文件夹>`，可读写时再加 `--mode accept-edits`。agy 把每个工具报告成 `step_type: "tool"`：文件工具的 `tool_info` 是 JSON 字符串，MCP 调用的是对象，两种都要处理。房间只放行文件工具（读：`read_file`、`view_file`、`list_dir`、`find_by_name`、`grep_search` 等；写：再加 `write_file`、`replace_file_content` 等），每个路径先规范化再核对是否在工作文件夹里。被拒绝的操作（`denied_actions`）记进动手记录。

agy 的 stream-json 模式没有审批通道，所以这一席没有“改动前问我”的一档；也不能在一轮中途接收补充，房间会把补充排在这一轮之后发出。

agy 的工具关不掉（启动时报告约 60 个），房间只能在看到不允许的工具时立刻停止这一轮、不采用回复；那一步可能已经执行。
