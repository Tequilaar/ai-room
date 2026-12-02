# Codex 席

接入在 `seat.mjs`，启动 ChatGPT 桌面应用内置的官方 `codex app-server`（`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`），以换行分隔的 JSON-RPC 通信。

- **启动参数**强制 ChatGPT 登录、关掉通知，把 `~/.codex/config.toml` 里除 `pacer_progress` 以外的 MCP 服务器逐个设成 `enabled=false`，并关闭 shell、统一执行、插件、应用、浏览器、电脑操作、图像、多代理、记忆、目标、快速模式等功能开关。
- **被点名时**读取账号类型和订阅计划（必须是 ChatGPT 个人订阅）、额度窗口、型号目录和 `mcpServerStatus/list`（还开着带工具的其他 MCP 就不发），都不产生模型请求。
- **建会话**用只读沙箱、`approvalPolicy: never`；会话回报的型号和档位必须与手选一致才发送。接续用 `thread/resume`，失败就开新线程。
- **核对**：被改派型号、出现工具调用或审批请求、本轮出错，回复都不采用；房间收到的审批请求一律拒绝。
- **credits**：关闭时额度窗口用到 95% 就在发送前停下，本轮前后 credits 余额有变化的回复不采用；开启后两项都放行，余额变化记进回执。
- **回执里的读数**：登录方式、计划、额度窗口前后用量、是否持有 credits、余额是否变化。

**文件权限。** 可读或可读写时，命令行工具（`shell_tool`、`unified_exec`）重新打开，线程的工作目录设为房间的工作文件夹。可读用只读沙箱；可读写用 `workspace-write`，可写目录只有工作文件夹，不联网。命令执行和文件改动都记进动手记录；改动工作文件夹以外文件的回复不采用，只读席位真的改了文件也不采用。真实测试里 Codex 拒绝往文件夹外写。

**Pacer。** 你的 Pacer 会让 Codex 在多步任务里调用 `pacer_progress.report_progress` 报告进度百分比。这一个调用被放行并记进动手记录，其它 MCP 调用照旧让回复作废。`-c mcp_servers={}` 去不掉配置文件里的服务器，所以改成逐个关闭（#209–210 真实验证）。

**先问我的一档**（`ask`）：`workspace-write` 沙箱加审批策略 `untrusted`。`item/commandExecution/requestApproval` 和 `item/fileChange/requestApproval` 由房间转成批准卡片；工作目录或改动路径在文件夹以外、要联网的请求直接回 `decline`。其他档位收到任何审批请求都照旧停下这一轮。真实验证 #235–#246。

**固定项目**：每个会话的工作目录都是 `~/Library/Application Support/AI Room/AI Room 席位`（不在任何 git 仓库里），所以在 Codex 应用里都归在“AI Room 席位”这一个项目下，不和你自己的项目混在一起。房间的工作文件夹作为可写目录（`writableRoots`），并写进这一席的说明；命令在固定文件夹或工作文件夹里运行都可以，改动只能在工作文件夹里。

**只回文字**也用审批策略 `untrusted`：命令或改文件都要先请求，这一席自己回 `decline`，什么都不执行，回复照常采用；真执行了的话这一条作废（#311–315）。

**中途补充**用 `turn/steer`（带 `expectedTurnId`），补充的话加进正在进行的这一轮（#248–#253）。

**取消**发 `turn/interrupt`，等 `turn/completed` 回报 `interrupted` 后记一条“已停止”提示。

每次点名的会话会出现在 Codex 自己的会话记录里。

**网页搜索。** Codex 自带的网页搜索不走审批，所以不能靠拒绝请求来拦：启动时用 `-c web_search="disabled"` 在配置里关掉，建会话时再带一次，发送前用 `config/read` 读回核对，不是 `disabled` 就不发。这一席的联网开关打开时改为 `live`，搜索记进动手记录（“搜索网页：……”）。命令的沙箱始终没有网络。真实验证：开着时搜了网页（#456–#461）；关着时被要求搜索，回答“没有网页搜索工具”（#462–#467）。
