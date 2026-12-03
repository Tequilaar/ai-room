# 基米氖席

接入在 `seat.mjs`，走官方 `~/.local/bin/agy` 的 stream-json 模式，沿用这台 Mac 上 agy 已有的 Google 登录。没有使用 ACP：ACP 有单独的登录入口，可能需要另登一次。

- **启动**：`agy --input-format stream-json --output-format stream-json --model <型号> --effort <档位> --sandbox --disable-slash-commands --settings '{"useG1Credits":false|true,"permissions":{"allow":["mcp(codex-pacer_pacer_progress/report_progress)"]}}'`，接续时加 `--conversation <编号>`。agy 型号编号里带档位（如 `gemini-4-neon-high`），两者必须一致。
- **自己的 HOME**：子进程的 `HOME` 是状态文件夹里的 `seats/neon/home`（`~/Library/Application Support/AI Room/state/seats/neon/home`），里面只把 `~/Library` 链过去（沿用 Google 登录），插件只链接 `codex-pacer`。这样全局的其他插件和 MCP 进不来，也不用改全局插件设置。这一席的对话记录因此写在 `home/.gemini/antigravity-cli/conversations/` 下。
- **额度**：发送前用 `agy -p /usage --output-format json` 和 `/credits` 读 5 小时、每周剩余量和 AI Credits（不调用模型），额度用完且不允许 credits 时不发。
- **发送前**：agy 在读到任何消息之前回报会话编号和型号；型号与手选不一致就不发送。要接续的会话不存在时，改开新会话。
- **工作目录**是 `p1/live/state/seats/neon/`。用假用户目录离线验证过，agy 1.5.21 不认工作区里的 `.agents/plugins.json` 排除清单，`--settings` 也没有关闭插件的项，所以改用上面的私有 HOME。唯一放行的插件调用是 Pacer 的 `report_progress`（#215 因私有 HOME 里缺这条放行规则被拦下，补上后 #221 通过），其它插件或 MCP 调用会让回复作废。
- **核对**：只接受用户输入、回复、结束和续聊时插入的系统说明这几种步骤；出现不允许的工具、被拒操作、出错或其它会话的回执，回复都不采用。工具步骤本身出错只记进动手记录。Google 那边的一次模型请求失败（比如型号暂时没有容量，HTTP 503），agy 记成一个 `error_message` 系统步骤，然后自己重试；这一步不是工具，席位记进动手记录后接着等。重试后来了回复就照常采用，最终还是失败就写明原因，比如“Google 服务端暂时没有 gemini-4-neon-medium 的容量（503）”。12-03 以前席位把这一步当成“未识别的步骤，可能是工具调用”，当场关掉 agy，它也就没机会重试（日常房间 #130、#136）。
- **型号目录**来自 `agy models`，只列出带档位的编号。
- **credits**：房间的设置作为本次会话的 `useG1Credits` 传入。agy 的回复里没有这一条的计费读数，只能看发送前的额度读数。

**文件权限。** 可读或可读写时加 `--add-dir <工作文件夹>`，可读写时再加 `--mode accept-edits`。agy 把每个工具报告成 `step_type: "tool"`：文件工具的 `tool_info` 是 JSON 字符串，MCP 调用的是对象，两种都要处理。房间只放行文件工具（读：`read_file`、`view_file`、`list_dir`、`find_by_name`、`grep_search` 等；写：再加 `write_file`、`replace_file_content` 等），每个路径先规范化再核对是否在工作文件夹里。被拒绝的操作（`denied_actions`）记进动手记录。

**工具钩子。** 私有 HOME 里有 AI Room 自己写的 `~/.gemini/config/hooks.json`（agy 读这个位置；全局的不受影响）。`PreToolUse` 每一步工具执行前运行 `hook.mjs`，它经本地 socket（环境变量 `AIROOM_NEON_HOOK`）问席位：只回文字只放行 Pacer 的进度上报；读写档只放行工作文件夹里的文件工具；“改动前问我”把改文件和跑命令送到房间等 Yan 批准。连不上席位时一律拒绝。被钩子拒绝的步骤不会执行，回复照常采用（#316–320）。“改动前问我”在会话设置里放行 `command(*)`，因为 agy 自己的检查会拒掉所有命令、并让这一轮没有正文（#329、#354）；命令由钩子把关，未经批准就执行了的话这一条不采用（#357–368）。

**图片和 PDF 附件。** agy 的无界面输入每条消息只收一个文本块（“must contain exactly 1 text content block”，#428–#430），所以图片不能放进消息。改为把这一轮附的图片和 PDF 复制到工作目录下这一轮专用的 `inbox/turn-…/`，消息里写明路径，请它用 agy 自己的 `view_file` 打开（模型看到的是图片和 PDF 本身）。不论权限档位，这一轮只额外放行 `view_file`、`read_file` 打开这几个副本，原文件和别的路径照旧拒绝；轮次结束删除副本。真实验证 #433–#437。

**中途补充**：`PreInvocation` 在每次调用模型前问席位有没有要补充的话，有就作为一条系统消息送进去。只有一段文字的回复没有下一次调用：这时由 `Stop` 钩子在回复快结束（`terminationReason` 是 `NO_TOOL_CALL`）时回答 `{"decision":"continue","reason":补充的话}`，agy 把它作为系统消息送进去并在同一轮里接着写；agy 最后给的正文是这一轮各段回答连起来的（#438–#443）。agy 的无界面模式没有打断正在生成的回答的接口，所以补充不会当场生效。两个钩子都没送到（比如进程中断）时，补充才排成下一条。

**用量**：agy 最终结果里的 token 数是整个会话累计的（接续的会话会把前几轮也算进去），所以回执用每个回答步骤完成时带的那一次调用的用量：这一轮各次调用相加得到输入、输出、思考、缓存，上下文用量取最后一次调用读到和写出的总和。额度在发送前后各读一次 `/usage`（不调用模型），用报告里每个窗口的小数（`remaining_fraction`）相减，精确到 0.01%，同时记下回复后两个窗口各剩多少和用掉的 AI Credits（前后两次 `/credits` 相减）。账号的读数有时晚一点才更新，看起来什么都没用掉时隔 2.5 秒再读一次；窗口在这期间刷新（后一次读数更高）时不给数字。同一个 Google 账号在别处同时使用，会算进这一条里。取消后隔一分钟读两次额度，判断是否已经停下。agy 不报告型号的上下文窗口大小，所以没有百分比。

**联网**（这一席的开关打开时）。钩子放行 agy 自带的 `search_web` 和 `read_url_content`，会话设置里允许 `read_url(*)`；浏览器类的工具始终不放行。搜了什么、读了哪个网址记进动手记录（#444–#449）。

调试时可以设 `AIROOM_NEON_TRACE=<文件>` 记录每一轮的原始帧（含正文）。

工具清单（agy 启动时报告约 60 个）里，房间只放行文件工具、Pacer 的进度上报和“改动前问我”下批准过的命令；其余都由钩子在执行前拒绝。原先的兜底仍在：真执行了的不允许的工具会让这一条作废。

agy 的工具关不掉（启动时报告约 60 个），房间只能在看到不允许的工具时立刻停止这一轮、不采用回复；那一步可能已经执行。

**进度。** Pacer 的 `report_progress` 调用里的百分比交给房间，写进活动文件：这一席的记录在私有目录里，别的程序读不到，所以由房间转出去。agy 没有预测下一句的功能。
